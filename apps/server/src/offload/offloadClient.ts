// FILE: offloadClient.ts
// Purpose: Sends work to the operator's own machines listed in offload-hosts.json.
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  OFFLOAD_AUTO_HOST_ID,
  OffloadCapacity,
  OffloadChat,
  OffloadChatsResponse,
  type OffloadActInput,
  type OffloadChatsResult,
  type OffloadHostLoad,
  type OffloadJob,
  type OffloadPlacement,
  type OffloadReceiveMeta,
  type OffloadStartInput,
} from "@synara/contracts";
import { Schema } from "effect";

import {
  createSnapshot,
  dropSnapshot,
  importResult,
  OFFLOAD_MAX_BUNDLE_BYTES,
  OffloadError,
  repoRoot,
} from "./offloadGit.ts";
import {
  classifyFetchError,
  countBusyChats,
  describeSkipped,
  HostBreaker,
  type HostLoad,
  hostWeight,
  legacyMaxRunning,
  nextStep,
  type OffloadProviderKind,
  rankHosts,
  type SendFailure,
} from "./offloadBalancer.ts";
import {
  onlineForUrl,
  platformForUrl,
  readTailnetOnline,
  readTailnetPlatforms,
} from "./tailnetPlatforms.ts";

interface HostConfig {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly secret: string;
  readonly workspace?: { readonly environmentId: string };
  /** Higher means less preferred for automatic placement. Defaults to 1. */
  readonly weight?: number;
  /** Only for machines too old to report their own limit. Defaults to 2. */
  readonly maxRunning?: number;
}
const decodeChats = Schema.decodeUnknownSync(OffloadChatsResponse);
const decodeChat = Schema.decodeUnknownSync(OffloadChat);
const decodeCapacity = Schema.decodeUnknownSync(OffloadCapacity);

type StoredJob = OffloadJob & { readonly root: string };

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new OffloadError(`Could not read ${path.basename(file)}.`);
  }
}

export function assertTailnetUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".ts.net"))
    throw new OffloadError("Offload only connects to HTTPS addresses on your tailnet.");
  return url;
}

/** A failed request to one machine, sorted by what the sender may do next. */
export class OffloadHostError extends OffloadError {
  constructor(
    message: string,
    readonly failure: SendFailure,
    readonly status?: number,
  ) {
    super(message);
  }
}

export type OffloadFetch = (url: URL, init: RequestInit) => Promise<Response>;

async function request(
  host: HostConfig,
  pathname: string,
  init: RequestInit,
  timeoutMs: number,
  fetcher: OffloadFetch = fetch,
) {
  const url = new URL(pathname, assertTailnetUrl(host.url));
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init,
      redirect: "error",
      headers: { ...init.headers, authorization: `Bearer ${host.secret}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new OffloadHostError(
      `${host.label} did not respond. Check that it is awake and on Tailscale.`,
      classifyFetchError(error),
    );
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: unknown;
      code?: unknown;
    } | null;
    const refused =
      response.status === 503 && typeof body?.code === "string" && body.code.startsWith("offload_");
    throw new OffloadHostError(
      typeof body?.error === "string"
        ? `${host.label}: ${body.error}`
        : `${host.label} refused the request (${response.status}).`,
      refused ? "refused" : "rejected",
      response.status,
    );
  }
  return response;
}

/** One body: 4-byte metadata length, metadata JSON, then the Git bundle. */
export function encodeFrame(meta: OffloadReceiveMeta, bundle: Uint8Array): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify(meta));
  const frame = new Uint8Array(4 + json.byteLength + bundle.byteLength);
  new DataView(frame.buffer).setUint32(0, json.byteLength);
  frame.set(json, 4);
  frame.set(bundle, 4 + json.byteLength);
  return frame;
}

export interface OffloadClientDeps {
  /** Test seam; production uses the global fetch. */
  readonly fetch?: OffloadFetch;
  /** Test seam; production asks Tailscale. */
  readonly readOnline?: () => Promise<ReadonlyMap<string, boolean>>;
  readonly now?: () => number;
}

export function makeOffloadClient(baseDir: string, deps: OffloadClientDeps = {}) {
  const fetcher = deps.fetch ?? fetch;
  const readOnline = deps.readOnline ?? readTailnetOnline;
  const now = deps.now ?? Date.now;
  const call = (host: HostConfig, pathname: string, init: RequestInit, timeoutMs: number) =>
    request(host, pathname, init, timeoutMs, fetcher);
  const jobsFile = path.join(baseDir, "offload-jobs.json");
  const hosts = () => readJson<HostConfig[]>(path.join(baseDir, "offload-hosts.json"), []);
  const jobs = () => readJson<StoredJob[]>(jobsFile, []);
  let writes: Promise<unknown> = Promise.resolve();
  const updateJobs = (change: (current: StoredJob[]) => StoredJob[]) => {
    const next = writes.then(async () => {
      const temporary = `${jobsFile}.${randomBytes(4).toString("hex")}`;
      await writeFile(temporary, JSON.stringify(change(await jobs()), null, 2), { mode: 0o600 });
      await rename(temporary, jobsFile);
    });
    writes = next.catch(() => undefined);
    return next;
  };
  const publicJob = ({ root: _root, ...job }: StoredJob): OffloadJob => job;
  const findHost = async (id: string) => {
    const host = (await hosts()).find((entry) => entry.id === id);
    if (!host) throw new OffloadError("That machine is not set up for Offload.");
    return host;
  };
  const withTemp = async <T>(run: (file: string) => Promise<T>) => {
    const dir = await mkdtemp(path.join(tmpdir(), "synara-offload-"));
    try {
      return await run(path.join(dir, "work.bundle"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  const breaker = new HostBreaker();
  // Sends this Mac has started but each machine may not count yet, per machine.
  const placing = new Map<string, number>();
  const reserve = (hostId: string) => {
    placing.set(hostId, (placing.get(hostId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (placing.get(hostId) ?? 1) - 1;
      if (left > 0) placing.set(hostId, left);
      else placing.delete(hostId);
    };
  };
  let planning: Promise<unknown> = Promise.resolve();

  /** One machine's load, or why it was passed over. Older machines fall back to their chats. */
  const probe = async (host: HostConfig): Promise<HostLoad | { hostId: string; why: string }> => {
    const base = { id: host.id, label: host.label, weight: hostWeight(host) };
    const pending = placing.get(host.id) ?? 0;
    try {
      const response = await call(host, "/api/offload/capacity", { method: "GET" }, 3_000);
      const capacity = decodeCapacity(await response.json());
      breaker.succeed(host.id);
      const { availableBytes, totalBytes } = capacity.memory;
      return {
        ...base,
        busy: capacity.running + pending,
        maxRunning: capacity.maxRunning,
        accepting: capacity.accepting,
        reason: capacity.reason,
        providers: capacity.providers,
        freeBytes: capacity.disk.offloadFreeBytes,
        ...(totalBytes > 0 ? { memoryPressure: 1 - availableBytes / totalBytes } : {}),
      };
    } catch (capacityError) {
      let error = capacityError;
      if (error instanceof OffloadHostError && error.status === 404) {
        try {
          const response = await call(host, "/api/offload/chats", { method: "GET" }, 6_000);
          const { chats } = decodeChats(await response.json());
          breaker.succeed(host.id);
          return {
            ...base,
            busy: countBusyChats(chats) + pending,
            maxRunning: legacyMaxRunning(host),
            accepting: true,
            reason: null,
          };
        } catch (legacyError) {
          error = legacyError;
        }
      }
      if (error instanceof OffloadHostError && error.failure === "rejected")
        return { hostId: host.id, why: `refused (${error.status ?? "error"})` };
      breaker.fail(host.id, now());
      return { hostId: host.id, why: "did not answer" };
    }
  };

  /** Each machine's load for the picker, in config order; never throws. */
  const hostLoads = async (configured: readonly HostConfig[]): Promise<OffloadHostLoad[]> => {
    const online = await readOnline().catch(() => new Map<string, boolean>());
    return Promise.all(
      configured.map(async (host): Promise<OffloadHostLoad> => {
        if (!onlineForUrl(online, host.url)) return { state: "offline" };
        if (breaker.waitMs(host.id, now()) > 0) return { state: "unreachable" };
        const result = await probe(host);
        if ("hostId" in result) return { state: "unreachable" };
        const full = result.busy >= result.maxRunning || !result.accepting;
        return { state: full ? "full" : "ok", busy: result.busy, maxRunning: result.maxRunning };
      }),
    );
  };

  /** Ranks the machines that can take this work; every other machine comes with a reason. */
  const plan = async (need: { provider: OffloadProviderKind; bundleBytes: number }) => {
    const [configured, online] = await Promise.all([hosts(), readOnline()]);
    if (configured.length === 0) throw new OffloadError("No machines are set up for Offload.");
    const skipped: { hostId: string; why: string }[] = [];
    const candidates: HostConfig[] = [];
    for (const host of configured) {
      const wait = breaker.waitMs(host.id, now());
      if (!onlineForUrl(online, host.url)) skipped.push({ hostId: host.id, why: "offline" });
      else if (wait > 0)
        skipped.push({
          hostId: host.id,
          why: `failed recently, retrying in ${Math.ceil(wait / 1000)}s`,
        });
      else candidates.push(host);
    }
    const loads: HostLoad[] = [];
    for (const result of await Promise.all(candidates.map(probe)))
      if ("hostId" in result) skipped.push(result);
      else loads.push(result);
    const ranked = rankHosts(loads, need);
    return {
      configured,
      ranked: ranked.ranked,
      skipped: [...skipped, ...ranked.skipped],
      labels: new Map(configured.map((host) => [host.id, host.label])),
    };
  };

  /** Sends to one machine, retrying once when the first try may or may not have arrived. */
  const sendTo = async (host: HostConfig, body: Uint8Array<ArrayBuffer>) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await call(
          host,
          "/api/offload/receive",
          { method: "POST", body, headers: { "content-type": "application/octet-stream" } },
          600_000,
        );
        breaker.succeed(host.id);
        return ((await response.json()) as { threadId: string }).threadId;
      } catch (error) {
        if (!(error instanceof OffloadHostError)) throw error;
        if (nextStep(error.failure, attempt) === "retry-same") continue;
        if (error.failure === "unreachable" || error.failure === "ambiguous")
          breaker.fail(host.id, now());
        throw error;
      }
    }
  };

  /** Delivers to the named machine, or for "auto" to the best one that accepts. */
  const deliver = async (
    hostId: string,
    body: Uint8Array<ArrayBuffer>,
    need: { provider: OffloadProviderKind; bundleBytes: number },
  ): Promise<{ host: HostConfig; threadId: string; placement?: OffloadPlacement }> => {
    if (hostId !== OFFLOAD_AUTO_HOST_ID) {
      const host = await findHost(hostId);
      return { host, threadId: await sendTo(host, body) };
    }
    // Plans run one at a time and hold a slot on their first choice before the next plan reads
    // the loads, so two quick starts do not both take the same free slot.
    const planned = planning.then(async () => {
      const result = await plan(need);
      const first = result.ranked[0];
      return { ...result, releaseFirst: first ? reserve(first.id) : () => undefined };
    });
    planning = planned.catch(() => undefined);
    const { configured, ranked, skipped, labels, releaseFirst } = await planned;
    const failed: { hostId: string; why: string }[] = [];
    try {
      for (const [index, load] of ranked.entries()) {
        const host = configured.find((entry) => entry.id === load.id)!;
        const release = index === 0 ? releaseFirst : reserve(load.id);
        try {
          const threadId = await sendTo(host, body);
          const reason = `${failed.length ? "next best" : "most room"}: ${load.busy}/${load.maxRunning} busy`;
          return { host, threadId, placement: { reason, skipped: [...skipped, ...failed] } };
        } catch (error) {
          if (!(error instanceof OffloadHostError) || error.failure === "rejected") throw error;
          failed.push({
            hostId: host.id,
            why:
              error.failure === "refused"
                ? error.message.replace(`${host.label}: `, "")
                : "did not answer",
          });
        } finally {
          release();
        }
      }
    } finally {
      releaseFirst();
    }
    throw new OffloadError(
      `No machine can take this now: ${describeSkipped([...skipped, ...failed], labels)}.`,
    );
  };

  return {
    list: async (cwd: string, options: { includeLoad?: boolean } = {}) => {
      const root = await repoRoot(cwd).catch(() => null);
      const configured = await hosts();
      const loads = options.includeLoad ? await hostLoads(configured) : null;
      return {
        hosts: configured.map(({ id, label }, index) => ({
          id,
          label,
          ...(loads ? { load: loads[index]! } : {}),
        })),
        jobs: (await jobs())
          .filter((job) => job.root === root)
          .map(publicJob)
          .reverse()
          .slice(0, 20),
      };
    },
    start: (input: OffloadStartInput): Promise<OffloadJob> =>
      withTemp(async (bundle) => {
        const id = randomBytes(6).toString("hex");
        const { root, skipped } = await createSnapshot(input.cwd, id, bundle);
        try {
          const bundleBytes = (await stat(bundle)).size;
          if (bundleBytes > OFFLOAD_MAX_BUNDLE_BYTES)
            throw new OffloadError("This project is over the 200 MB Offload limit.");
          const meta: OffloadReceiveMeta = {
            id,
            name:
              path
                .basename(root)
                .replace(/[^A-Za-z0-9._-]+/g, "-")
                .replace(/^\.+/, "")
                .slice(0, 80) || "project",
            prompt: input.prompt,
            modelSelection: input.modelSelection,
            runtimeMode: "approval-required",
          };
          const body = encodeFrame(meta, await readFile(bundle));
          const provider = input.modelSelection.provider as OffloadProviderKind;
          const { host, threadId, placement } = await deliver(input.hostId, body, {
            provider,
            bundleBytes,
          });
          const job: StoredJob = {
            id,
            hostId: host.id,
            hostLabel: host.label,
            url: new URL(`/${encodeURIComponent(threadId)}`, host.url).href,
            title: input.prompt.split("\n")[0]!.slice(0, 80),
            createdAt: new Date().toISOString(),
            skipped,
            branch: null,
            root,
            ...(input.sourceThreadId ? { sourceThreadId: input.sourceThreadId } : {}),
            ...(placement ? { placement } : {}),
          };
          await updateJobs((current) => [...current, job]);
          return publicJob(job);
        } catch (error) {
          await dropSnapshot(root, id);
          throw error;
        }
      }),
    /** The configured machine a workspace environment belongs to, if any. */
    hostForEnvironment: async (environmentId: string) => {
      const host = (await hosts()).find(
        (entry) => entry.workspace?.environmentId === environmentId,
      );
      return host ? { id: host.id, label: host.label } : null;
    },
    /** Every chat this Mac sent to another machine, with the repo and chat it came from. */
    remoteJobs: async () => {
      const configured = await hosts();
      return (await jobs()).flatMap((job) => {
        const host = configured.find((entry) => entry.id === job.hostId);
        const environmentId = host?.workspace?.environmentId;
        const threadId = (() => {
          try {
            return decodeURIComponent(new URL(job.url).pathname.slice(1));
          } catch {
            return "";
          }
        })();
        if (!environmentId || !threadId) return [];
        return [
          {
            hostId: job.hostId,
            hostName: job.hostLabel,
            environmentId,
            threadId,
            title: job.title,
            createdAt: job.createdAt,
            projectCwd: job.root,
            parentThreadId: job.sourceThreadId ?? null,
          },
        ];
      });
    },
    chats: async (): Promise<OffloadChatsResult> => {
      const [configured, platforms] = await Promise.all([hosts(), readTailnetPlatforms()]);
      return {
        hosts: await Promise.all(
          configured.map(async (host) => {
            const { id, label, url } = host;
            const platform = platformForUrl(platforms, url);
            const details = {
              ...(host.workspace?.environmentId
                ? { environmentId: host.workspace.environmentId }
                : {}),
              ...(platform ? { platform } : {}),
            };
            try {
              const response = await call(host, "/api/offload/chats", { method: "GET" }, 6_000);
              const { chats } = decodeChats(await response.json());
              return { id, label, url, ...details, error: null, chats };
            } catch (error) {
              const message =
                error instanceof OffloadError ? error.message : "Unexpected response.";
              return { id, label, url, ...details, error: message, chats: [] };
            }
          }),
        ),
      };
    },
    chat: async (hostId: string, threadId: string): Promise<OffloadChat> => {
      const response = await call(
        await findHost(hostId),
        `/api/offload/chat/${encodeURIComponent(threadId)}`,
        { method: "GET" },
        15_000,
      );
      return decodeChat(await response.json());
    },
    act: async (input: OffloadActInput) => {
      await call(
        await findHost(input.hostId),
        `/api/offload/chat/${encodeURIComponent(input.threadId)}`,
        {
          method: "POST",
          body: JSON.stringify(input.action),
          headers: { "content-type": "application/json" },
        },
        20_000,
      );
      return { ok: true as const };
    },
    bringBack: (cwd: string, id: string) =>
      withTemp(async (bundle) => {
        const root = await repoRoot(cwd);
        const job = (await jobs()).find((entry) => entry.id === id && entry.root === root);
        if (!job) throw new OffloadError("That offload does not belong to this project.");
        const response = await call(
          await findHost(job.hostId),
          `/api/offload/result/${id}`,
          { method: "GET" },
          600_000,
        );
        if (Number(response.headers.get("content-length") ?? 0) > OFFLOAD_MAX_BUNDLE_BYTES)
          throw new OffloadError("The returned work is over the 200 MB Offload limit.");
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > OFFLOAD_MAX_BUNDLE_BYTES)
          throw new OffloadError("The returned work is over the 200 MB Offload limit.");
        await writeFile(bundle, bytes, { mode: 0o600 });
        const result = await importResult(root, id, bundle);
        await updateJobs((current) =>
          current.map((entry) => (entry.id === id ? { ...entry, branch: result.branch } : entry)),
        );
        return { ...result, running: response.headers.get("x-synara-offload-running") === "1" };
      }),
  };
}
