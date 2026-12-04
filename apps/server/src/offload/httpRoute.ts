// FILE: httpRoute.ts
// Purpose: Receives offloaded work. Absent unless SYNARA_OFFLOAD_SECRET is set on this machine.
// Safety: the secret is valid on the offload routes only; work lands in new folders under
// ~/SynaraOffload and always starts in approval mode, whatever the request says.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CommandId,
  MessageId,
  OffloadChatAction,
  type OffloadCapacity,
  OffloadReceiveMeta,
  type OffloadRefusalCode,
  ProjectId,
  ThreadId,
} from "@synara/contracts";
import { Effect, FileSystem, Layer, Option, Schema, Semaphore } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import { extractBearerToken } from "../agentGateway/bearerToken.ts";
import {
  type CapacityInputs,
  countRunning,
  describeCapacity,
  OFFLOAD_MIN_FREE_BYTES,
  pruneAccepted,
  readFreeBytes,
  readMachineStats,
  refusal,
  resolveMaxRunning,
} from "./offloadCapacity.ts";
import { describeChat, pendingApprovals, refuseAction, summarizeChat } from "./offloadChats.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderHealth } from "../provider/Services/ProviderHealth.ts";
import {
  exportResult,
  OFFLOAD_MAX_BUNDLE_BYTES,
  OffloadError,
  unpackSnapshot,
} from "./offloadGit.ts";

const MAX_META_BYTES = 512 * 1024;
const MAX_BODY_BYTES = OFFLOAD_MAX_BUNDLE_BYTES + MAX_META_BYTES + 4;
const slots = Effect.runSync(Semaphore.make(1));
const actionSlots = Effect.runSync(Semaphore.make(1));
const decodeMeta = Schema.decodeUnknownSync(OffloadReceiveMeta);
/** Offloads accepted here whose turn may not show up as running yet: thread id to time. */
const accepted = new Map<string, number>();

/** A refusal the sender may retry on another machine (HTTP 503 with a code). */
export class OffloadRefusal extends OffloadError {
  constructor(
    message: string,
    readonly code: OffloadRefusalCode,
  ) {
    super(message);
  }
}

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

export function offloadAuthorized(secret: string | undefined, header: string | undefined): boolean {
  if (!secret || secret.length < 32) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(secret), digest(extractBearerToken(header) ?? ""));
}

export function decodeFrame(body: Uint8Array) {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const length = body.byteLength >= 4 ? view.getUint32(0) : 0;
  if (length === 0 || length > MAX_META_BYTES || 4 + length >= body.byteLength)
    throw new OffloadError("The offload request is malformed.");
  let meta: OffloadReceiveMeta;
  try {
    meta = decodeMeta(JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length))));
  } catch {
    throw new OffloadError("The offload request is malformed.");
  }
  if (meta.modelSelection.provider !== "claudeAgent" && meta.modelSelection.provider !== "codex")
    throw new OffloadError("Offload supports Claude and Codex.");
  return { meta, bundle: body.subarray(4 + length) };
}

async function offloadRoot(homeDir: string): Promise<string> {
  const root = path.join(homeDir, "SynaraOffload");
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory())
    throw new OffloadError("The offload folder is not usable.");
  return root;
}

async function receive(homeDir: string, body: Uint8Array) {
  const { meta, bundle } = decodeFrame(body);
  const root = await offloadRoot(homeDir);
  const disk = await statfs(root);
  if (disk.bavail * disk.bsize < OFFLOAD_MIN_FREE_BYTES + bundle.byteLength * 4)
    throw new OffloadRefusal("Not enough free disk space.", "offload_low_disk");
  const parent = path.join(root, meta.id);
  await mkdir(parent, { mode: 0o700 }).catch(() => {
    throw new OffloadError("This work was already received.");
  });
  const temp = await mkdtemp(path.join(tmpdir(), "synara-offload-"));
  try {
    const file = path.join(temp, "work.bundle");
    await writeFile(file, bundle, { mode: 0o600 });
    const dir = path.join(parent, meta.name);
    await unpackSnapshot(file, dir, meta.id);
    return { meta, dir, parent };
  } catch (error) {
    await rm(parent, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function findWorkspace(homeDir: string, id: string): Promise<string> {
  const parent = path.join(await offloadRoot(homeDir), id);
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
  const only = entries.length === 1 ? entries[0] : undefined;
  if (!only?.isDirectory()) throw new OffloadError("That work is no longer on this machine.");
  return path.join(parent, only.name);
}

const failure = (cause: unknown) => {
  const error = cause instanceof OffloadError ? cause.message : "Offload failed on this machine.";
  const response =
    cause instanceof OffloadRefusal
      ? json({ error, code: cause.code }, 503)
      : json({ error }, cause instanceof OffloadError ? 409 : 500);
  return Effect.logWarning("offload request failed", { error: String(cause).slice(0, 500) }).pipe(
    Effect.as(response),
  );
};

const providerReady = (
  statuses: ReadonlyArray<{
    provider?: string | undefined;
    driver?: string | undefined;
    available: boolean;
    status: string;
    authStatus: string;
  }>,
  kind: keyof OffloadCapacity["providers"],
) =>
  statuses.some(
    (entry) =>
      (entry.driver ?? entry.provider) === kind &&
      entry.available &&
      entry.status !== "error" &&
      entry.authStatus !== "unauthenticated",
  )
    ? ("ready" as const)
    : ("missing" as const);

/** Everything the capacity answer and the admission check need, read fresh. */
const capacityInputs = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const query = yield* ProjectionSnapshotQuery;
  const health = yield* ProviderHealth;
  const snapshot = yield* query.getShellSnapshot();
  const statuses = yield* health.getStatuses;
  const now = Date.now();
  pruneAccepted(accepted, now);
  const chats = snapshot.threads
    .filter((thread) => !thread.archivedAt)
    .map((thread) => summarizeChat(thread, ""));
  const { machine, offloadFreeBytes } = yield* attempt(async () => ({
    machine: await readMachineStats(),
    offloadFreeBytes: await readFreeBytes(await offloadRoot(config.homeDir)),
  }));
  return {
    running: countRunning(chats, accepted, now),
    maxRunning: resolveMaxRunning(process.env.SYNARA_OFFLOAD_MAX_RUNNING, machine),
    machine,
    offloadFreeBytes,
    providers: {
      claudeAgent: providerReady(statuses, "claudeAgent"),
      codex: providerReady(statuses, "codex"),
    },
  } satisfies CapacityInputs;
});

const refuseIfFull = (inputs: CapacityInputs, provider?: keyof OffloadCapacity["providers"]) => {
  const refused = refusal(inputs, provider);
  return refused ? Effect.fail(new OffloadRefusal(refused.message, refused.code)) : Effect.void;
};

/** The thread an earlier receive of this id created, if any: makes retries safe. */
const previouslyReceived = (stateDir: string, id: string) =>
  attempt(() =>
    readFile(path.join(stateDir, `offload-${id}`), "utf8").then(
      (text) => text.trim() || null,
      () => null,
    ),
  );

const capacityRoute = HttpRouter.add(
  "GET",
  "/api/offload/capacity",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const secret = process.env.SYNARA_OFFLOAD_SECRET;
    if (!secret) return json({ error: "Not Found" }, 404);
    if (!offloadAuthorized(secret, request.headers.authorization))
      return json({ error: "Unauthorized" }, 401);
    return json(describeCapacity(yield* capacityInputs));
  }).pipe(Effect.catch(failure)),
);
const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => cause });

const receiveRoute = HttpRouter.add(
  "POST",
  "/api/offload/receive",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const secret = process.env.SYNARA_OFFLOAD_SECRET;
    if (!secret) return json({ error: "Not Found" }, 404);
    if (!offloadAuthorized(secret, request.headers.authorization))
      return json({ error: "Unauthorized" }, 401);
    const config = yield* ServerConfig;
    const engine = yield* OrchestrationEngineService;
    return yield* slots.withPermit(
      Effect.gen(function* () {
        // Admission is checked under the permit, so two senders cannot both take the last slot.
        const inputs = yield* capacityInputs;
        yield* refuseIfFull(inputs);
        const buffer = yield* request.arrayBuffer.pipe(
          Effect.provideService(HttpServerRequest.MaxBodySize, FileSystem.Size(MAX_BODY_BYTES)),
        );
        const body = new Uint8Array(buffer);
        const peek = yield* Effect.try({
          try: () => decodeFrame(body).meta,
          catch: (cause) => cause,
        });
        const earlier = yield* previouslyReceived(config.stateDir, peek.id);
        if (earlier) return json({ threadId: earlier });
        yield* refuseIfFull(inputs, peek.modelSelection.provider as "claudeAgent" | "codex");
        const { meta, dir, parent } = yield* attempt(() => receive(config.homeDir, body));
        const projectId = ProjectId.makeUnsafe(randomUUID());
        const threadId = ThreadId.makeUnsafe(randomUUID());
        const commandId = () =>
          CommandId.makeUnsafe(`offload:${meta.id}:${randomBytes(6).toString("hex")}`);
        const createdAt = new Date().toISOString();
        const title = meta.prompt.split("\n")[0]!.slice(0, 80);
        yield* engine
          .dispatch({
            type: "project.create",
            commandId: commandId(),
            projectId,
            kind: "project",
            title: `${meta.name} (offload ${meta.id.slice(0, 4)})`,
            workspaceRoot: dir,
            createWorkspaceRootIfMissing: false,
            defaultModelSelection: meta.modelSelection,
            isPinned: false,
            createdAt,
          })
          .pipe(
            Effect.tapError(() =>
              attempt(() => rm(parent, { recursive: true, force: true })).pipe(Effect.ignore),
            ),
          );
        yield* engine.dispatch({
          type: "thread.create",
          commandId: commandId(),
          threadId,
          projectId,
          title,
          modelSelection: meta.modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          envMode: "local",
          branch: `offload/${meta.id}`,
          worktreePath: null,
          createBranchFlowCompleted: false,
          isPinned: false,
          parentThreadId: null,
          subagentAgentId: null,
          subagentNickname: null,
          subagentRole: null,
          createdAt,
        });
        yield* attempt(async () =>
          writeFile(path.join(config.stateDir, `offload-${meta.id}`), threadId, { mode: 0o600 }),
        );
        yield* engine.dispatch({
          type: "thread.turn.start",
          commandId: commandId(),
          threadId,
          message: {
            messageId: MessageId.makeUnsafe(randomUUID()),
            role: "user",
            text: meta.prompt,
            attachments: [],
          },
          modelSelection: meta.modelSelection,
          dispatchMode: "queue",
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        });
        accepted.set(threadId, Date.now());
        return json({ threadId });
      }),
    );
  }).pipe(Effect.catch(failure)),
);

const resultRoute = HttpRouter.add(
  "GET",
  "/api/offload/result/:id",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const secret = process.env.SYNARA_OFFLOAD_SECRET;
    if (!secret) return json({ error: "Not Found" }, 404);
    if (!offloadAuthorized(secret, request.headers.authorization))
      return json({ error: "Unauthorized" }, 401);
    const id = new URL(request.url, "http://localhost").pathname.split("/").pop() ?? "";
    if (!/^[a-z0-9]{12}$/.test(id)) return json({ error: "Not Found" }, 404);
    const config = yield* ServerConfig;
    const query = yield* ProjectionSnapshotQuery;
    return yield* slots.withPermit(
      Effect.gen(function* () {
        const bytes = yield* attempt(async () => {
          const dir = await findWorkspace(config.homeDir, id);
          const temp = await mkdtemp(path.join(tmpdir(), "synara-offload-"));
          try {
            const file = path.join(temp, "work.bundle");
            await exportResult(dir, file);
            return new Uint8Array(await readFile(file));
          } finally {
            await rm(temp, { recursive: true, force: true });
          }
        });
        const threadId = yield* attempt(() =>
          readFile(path.join(config.stateDir, `offload-${id}`), "utf8"),
        );
        const thread = yield* query.getThreadShellById(ThreadId.makeUnsafe(threadId.trim()));
        const running =
          Option.isSome(thread) &&
          (thread.value.latestTurn?.state === "running" ||
            thread.value.session?.status === "running");
        return HttpServerResponse.uint8Array(bytes, {
          contentType: "application/octet-stream",
          headers: { "x-synara-offload-running": running ? "1" : "0", "cache-control": "no-store" },
        });
      }),
    );
  }).pipe(Effect.catch(failure)),
);

/** Shared guard for the chat routes: configured, authorized, and a well-formed thread id. */
const authorizedChatRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const secret = process.env.SYNARA_OFFLOAD_SECRET;
  if (!secret) return { refused: json({ error: "Not Found" }, 404) } as const;
  if (!offloadAuthorized(secret, request.headers.authorization))
    return { refused: json({ error: "Unauthorized" }, 401) } as const;
  const id = new URL(request.url, "http://localhost").pathname.split("/").pop() ?? "";
  return { request, id, refused: null } as const;
});

const chatsRoute = HttpRouter.add(
  "GET",
  "/api/offload/chats",
  Effect.gen(function* () {
    const access = yield* authorizedChatRequest;
    if (access.refused) return access.refused;
    const query = yield* ProjectionSnapshotQuery;
    const snapshot = yield* query.getShellSnapshot();
    const projects = new Map(snapshot.projects.map((project) => [project.id, project.title]));
    const chats = snapshot.threads
      .filter((thread) => !thread.archivedAt && !thread.parentThreadId)
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 50)
      .map((thread) => summarizeChat(thread, projects.get(thread.projectId) ?? ""));
    return json({ chats });
  }).pipe(Effect.catch(failure)),
);

const loadThread = (id: string) =>
  Effect.gen(function* () {
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(id)) return null;
    const query = yield* ProjectionSnapshotQuery;
    const thread = yield* query.getThreadDetailById(ThreadId.makeUnsafe(id));
    if (Option.isNone(thread)) return null;
    const project = yield* query.getProjectShellById(thread.value.projectId);
    return { thread: thread.value, project: Option.isSome(project) ? project.value.title : "" };
  });

const chatRoute = HttpRouter.add(
  "GET",
  "/api/offload/chat/:id",
  Effect.gen(function* () {
    const access = yield* authorizedChatRequest;
    if (access.refused) return access.refused;
    const loaded = yield* loadThread(access.id);
    if (!loaded) return json({ error: "That chat no longer exists." }, 404);
    return json(describeChat(loaded.thread, loaded.project));
  }).pipe(Effect.catch(failure)),
);

const decodeAction = Schema.decodeUnknownSync(OffloadChatAction);

const actRoute = HttpRouter.add(
  "POST",
  "/api/offload/chat/:id",
  Effect.gen(function* () {
    const access = yield* authorizedChatRequest;
    if (access.refused) return access.refused;
    const body = yield* access.request.json.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, FileSystem.Size(MAX_META_BYTES)),
    );
    const action = yield* Effect.try({
      try: () => decodeAction(body),
      catch: () => new OffloadError("The offload request is malformed."),
    });
    const engine = yield* OrchestrationEngineService;
    return yield* actionSlots.withPermit(
      Effect.gen(function* () {
        const loaded = yield* loadThread(access.id);
        if (!loaded) return json({ error: "That chat no longer exists." }, 404);
        const { thread } = loaded;
        const refusal = refuseAction(thread, action);
        if (refusal) return json({ error: refusal }, 409);
        const base = {
          commandId: CommandId.makeUnsafe(`offload:act:${randomUUID()}`),
          threadId: thread.id,
          createdAt: new Date().toISOString(),
        };
        if (action.kind === "stop") {
          yield* engine.dispatch({ type: "thread.turn.interrupt", ...base });
        } else if (action.kind === "reply") {
          yield* engine.dispatch({
            type: "thread.turn.start",
            ...base,
            message: {
              messageId: MessageId.makeUnsafe(randomUUID()),
              role: "user",
              text: action.text,
              attachments: [],
            },
            modelSelection: thread.modelSelection,
            dispatchMode: "queue",
            runtimeMode: "approval-required",
            interactionMode: thread.interactionMode,
          });
        } else {
          const request = pendingApprovals(thread).find(
            (entry) => entry.requestId === action.requestId,
          )!;
          yield* engine.dispatch({
            type: "thread.approval.respond",
            ...base,
            requestId: request.requestId,
            ...(request.lifecycleGeneration
              ? { lifecycleGeneration: request.lifecycleGeneration }
              : {}),
            decision: action.decision,
          });
        }
        return json({ ok: true });
      }),
    );
  }).pipe(Effect.catch(failure)),
);

export const offloadRouteLayer = Layer.mergeAll(
  capacityRoute,
  receiveRoute,
  resultRoute,
  chatsRoute,
  chatRoute,
  actRoute,
);
