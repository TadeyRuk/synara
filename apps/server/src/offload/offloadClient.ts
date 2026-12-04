// FILE: offloadClient.ts
// Purpose: Sends work to the operator's own machines listed in offload-hosts.json.
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  OFFLOAD_AUTO_HOST_ID,
  OffloadChat,
  OffloadChatsResponse,
  type OffloadActInput,
  type OffloadChatsResult,
  type OffloadJob,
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
import { chooseHost, countBusyChats, hostLimits, type HostLoad } from "./offloadBalancer.ts";
import { platformForUrl, readTailnetPlatforms } from "./tailnetPlatforms.ts";

interface HostConfig {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly secret: string;
  readonly workspace?: { readonly environmentId: string };
  /** Agents this machine may run at once for "auto" placement. Defaults to 2. */
  readonly maxRunning?: number;
  /** Higher means less preferred for "auto" placement. Defaults to 1. */
  readonly weight?: number;
}
const decodeChats = Schema.decodeUnknownSync(OffloadChatsResponse);
const decodeChat = Schema.decodeUnknownSync(OffloadChat);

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

async function request(host: HostConfig, pathname: string, init: RequestInit, timeoutMs: number) {
  const url = new URL(pathname, assertTailnetUrl(host.url));
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: "error",
      headers: { ...init.headers, authorization: `Bearer ${host.secret}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new OffloadError(
      `${host.label} did not respond. Check that it is awake and on Tailscale.`,
    );
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    throw new OffloadError(
      typeof body?.error === "string"
        ? `${host.label}: ${body.error}`
        : `${host.label} refused the request (${response.status}).`,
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

export function makeOffloadClient(baseDir: string) {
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
  // Agents handed to a machine but not yet visible in its chat list, per machine.
  const placing = new Map<string, number>();
  let picking: Promise<unknown> = Promise.resolve();
  const probeLoad = async (host: HostConfig): Promise<HostLoad | null> => {
    try {
      const response = await request(host, "/api/offload/chats", { method: "GET" }, 6_000);
      const { chats } = decodeChats(await response.json());
      return {
        id: host.id,
        busy: countBusyChats(chats) + (placing.get(host.id) ?? 0),
        ...hostLimits(host),
      };
    } catch {
      return null;
    }
  };
  /** Resolves a named machine, or for "auto" the least loaded one that answers and has room. */
  const placeHost = (hostId: string): Promise<{ host: HostConfig; release: () => void }> => {
    if (hostId !== OFFLOAD_AUTO_HOST_ID)
      return findHost(hostId).then((host) => ({ host, release: () => undefined }));
    // One pick at a time, so two quick starts cannot both see the same free slot.
    const pick = picking.then(async () => {
      const configured = await hosts();
      const loads = (await Promise.all(configured.map(probeLoad))).filter(
        (load): load is HostLoad => load !== null,
      );
      const id = chooseHost(loads);
      if (!id)
        throw new OffloadError(
          loads.length === 0
            ? "No machine answered. Check that they are awake and on Tailscale."
            : "Every machine is at its limit of running agents. Try again when one finishes.",
        );
      placing.set(id, (placing.get(id) ?? 0) + 1);
      return {
        host: configured.find((entry) => entry.id === id)!,
        release: () => {
          const left = (placing.get(id) ?? 1) - 1;
          if (left > 0) placing.set(id, left);
          else placing.delete(id);
        },
      };
    });
    picking = pick.catch(() => undefined);
    return pick;
  };
  const withTemp = async <T>(run: (file: string) => Promise<T>) => {
    const dir = await mkdtemp(path.join(tmpdir(), "synara-offload-"));
    try {
      return await run(path.join(dir, "work.bundle"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  return {
    list: async (cwd: string) => {
      const root = await repoRoot(cwd).catch(() => null);
      return {
        hosts: (await hosts()).map(({ id, label }) => ({ id, label })),
        jobs: (await jobs())
          .filter((job) => job.root === root)
          .map(publicJob)
          .reverse()
          .slice(0, 20),
      };
    },
    start: (input: OffloadStartInput): Promise<OffloadJob> =>
      withTemp(async (bundle) => {
        const placed = await placeHost(input.hostId);
        const host = placed.host;
        try {
          const id = randomBytes(6).toString("hex");
          const { root, skipped } = await createSnapshot(input.cwd, id, bundle);
          try {
            if ((await stat(bundle)).size > OFFLOAD_MAX_BUNDLE_BYTES)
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
            const response = await request(
              host,
              "/api/offload/receive",
              {
                method: "POST",
                body,
                headers: { "content-type": "application/octet-stream" },
              },
              600_000,
            );
            const { threadId } = (await response.json()) as { threadId: string };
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
            };
            await updateJobs((current) => [...current, job]);
            return publicJob(job);
          } catch (error) {
            await dropSnapshot(root, id);
            throw error;
          }
        } finally {
          placed.release();
        }
      }),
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
              const response = await request(host, "/api/offload/chats", { method: "GET" }, 6_000);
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
      const response = await request(
        await findHost(hostId),
        `/api/offload/chat/${encodeURIComponent(threadId)}`,
        { method: "GET" },
        15_000,
      );
      return decodeChat(await response.json());
    },
    act: async (input: OffloadActInput) => {
      await request(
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
        const response = await request(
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
