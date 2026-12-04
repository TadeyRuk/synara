import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { OffloadCapacity } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { makeOffloadClient, type OffloadFetch } from "./offloadClient.ts";

type Handler = (pathname: string, attempt: number) => Response | Promise<Response>;

let temp: string;
let repo: string;
let baseDir: string;
let calls: string[];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const capacity = (running: number, over: Partial<OffloadCapacity> = {}): OffloadCapacity => ({
  protocol: 1,
  accepting: running < 2,
  reason: running < 2 ? null : `This machine is running ${running} of 2 agents.`,
  running,
  maxRunning: 2,
  cpu: { cores: 4, load1: 0.1 },
  memory: { availableBytes: 3e9, totalBytes: 6e9 },
  disk: { offloadFreeBytes: 4e10 },
  providers: { claudeAgent: "ready", codex: "ready" },
  ...over,
});
const unreachable = () =>
  Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));

/** A worker that reports `running` agents and accepts work, unless told otherwise. */
const worker =
  (running: number, receive?: Handler): Handler =>
  (pathname, attempt) =>
    pathname === "/api/offload/capacity"
      ? json(capacity(running))
      : (receive?.(pathname, attempt) ?? json({ threadId: `thread-${running}` }));

function client(handlers: Record<string, Handler>, offline: string[] = []) {
  const attempts = new Map<string, number>();
  const fetcher: OffloadFetch = async (url) => {
    const host = url.hostname.split(".")[0]!;
    const key = `${host}${url.pathname}`;
    calls.push(key);
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    const handler = handlers[host];
    if (!handler) throw new Error(`unexpected host ${host}`);
    return handler(url.pathname, attempt);
  };
  const online = new Map(offline.map((host) => [`${host}.tail0000.ts.net`, false]));
  return makeOffloadClient(baseDir, { fetch: fetcher, readOnline: async () => online });
}

const start = (offload: ReturnType<typeof makeOffloadClient>, provider = "claudeAgent") =>
  offload.start({
    cwd: repo,
    hostId: "auto",
    prompt: "Fix the tests",
    modelSelection: { provider, model: "m" } as never,
  });

beforeEach(() => {
  temp = mkdtempSync(path.join(tmpdir(), "offload-client-test-"));
  repo = path.join(temp, "repo");
  baseDir = path.join(temp, "base");
  calls = [];
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(path.join(repo, "a.txt"), "one\n");
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "add", "-A"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "first"], {
    cwd: repo,
  });
  execFileSync("mkdir", ["-p", baseDir]);
  const hosts = ["spare", "nas", "old"].map((id) => ({
    id,
    label: id[0]!.toUpperCase() + id.slice(1),
    url: `https://${id}.tail0000.ts.net:8445`,
    secret: "s".repeat(40),
    ...(id === "nas" ? { weight: 2 } : {}),
  }));
  writeFileSync(path.join(baseDir, "offload-hosts.json"), JSON.stringify(hosts));
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

describe("automatic placement", () => {
  it("sends to the machine with the most room and records why", async () => {
    const job = await start(client({ spare: worker(1), nas: worker(0), old: worker(1) }));
    // nas: 0/2 × weight 2 = 0 beats spare and old at 1/2.
    expect(job.hostId).toBe("nas");
    expect(job.placement).toEqual({ reason: "most room: 0/2 busy", skipped: [] });
  });

  it("moves on when a machine refuses, and says so", async () => {
    const full = () =>
      json({ error: "This machine is running 2 of 2 agents.", code: "offload_full" }, 503);
    const job = await start(client({ spare: worker(0, full), nas: worker(1), old: worker(1) }));
    expect(job.hostId).toBe("old");
    expect(job.placement?.reason).toBe("next best: 1/2 busy");
    expect(job.placement?.skipped).toEqual([
      { hostId: "spare", why: "This machine is running 2 of 2 agents." },
    ]);
  });

  it("skips offline machines without asking them", async () => {
    const job = await start(
      client({ spare: worker(0), nas: worker(0), old: worker(0) }, ["spare"]),
    );
    expect(job.hostId).toBe("old");
    expect(calls.some((call) => call.startsWith("spare"))).toBe(false);
    expect(job.placement?.skipped).toContainEqual({ hostId: "spare", why: "offline" });
  });

  it("stops asking a machine that did not answer for a while", async () => {
    const offload = client({ spare: unreachable, nas: worker(1), old: worker(1) });
    await start(offload);
    calls = [];
    const job = await start(offload);
    expect(calls.some((call) => call.startsWith("spare"))).toBe(false);
    expect(job.placement?.skipped[0]).toEqual({
      hostId: "spare",
      why: "failed recently, retrying in 30s",
    });
  });

  it("retries the same machine once when a send may have arrived", async () => {
    const flaky: Handler = (_pathname, attempt) =>
      attempt === 1
        ? Promise.reject(new DOMException("timed out", "TimeoutError"))
        : json({ threadId: "same" });
    const job = await start(client({ spare: worker(0, flaky), nas: worker(1), old: worker(1) }));
    expect(job.hostId).toBe("spare");
    expect(calls.filter((call) => call === "spare/api/offload/receive")).toHaveLength(2);
  });

  it("stops at a rejection another machine would also give", async () => {
    const denied = () => json({ error: "Unauthorized" }, 401);
    await expect(
      start(client({ spare: worker(0, denied), nas: worker(1), old: worker(1) })),
    ).rejects.toThrow("Spare: Unauthorized");
    expect(calls.filter((call) => call.endsWith("/receive"))).toEqual([
      "spare/api/offload/receive",
    ]);
  });

  it("reads an older machine's chats when it has no capacity endpoint", async () => {
    const legacy: Handler = (pathname) =>
      pathname === "/api/offload/capacity"
        ? json({ error: "Not Found" }, 404)
        : pathname === "/api/offload/chats"
          ? json({ chats: [] })
          : json({ threadId: "legacy" });
    const job = await start(client({ spare: worker(1), nas: worker(1), old: legacy }));
    expect(job.hostId).toBe("old");
  });

  it("passes over machines without the requested agent", async () => {
    const noCodex: Handler = (pathname) =>
      pathname === "/api/offload/capacity"
        ? json(capacity(0, { providers: { claudeAgent: "ready", codex: "missing" } }))
        : json({ threadId: "x" });
    const job = await start(client({ spare: noCodex, nas: worker(1), old: worker(1) }), "codex");
    expect(job.hostId).toBe("old");
    expect(job.placement?.skipped).toContainEqual({ hostId: "spare", why: "Codex not ready" });
  });

  it("explains why nothing could take the work", async () => {
    await expect(
      start(client({ spare: worker(2), nas: unreachable, old: worker(2) }, [])),
    ).rejects.toThrow(
      "No machine can take this now: Nas did not answer, Spare full (2/2), Old full (2/2).",
    );
  });
});

describe("named machines", () => {
  it("sends only to the named machine", async () => {
    const offload = client({ spare: worker(0), nas: worker(0), old: worker(0) });
    const job = await offload.start({
      cwd: repo,
      hostId: "old",
      prompt: "Fix the tests",
      modelSelection: { provider: "claudeAgent", model: "m" } as never,
    });
    expect(job.hostId).toBe("old");
    expect(job.placement).toBeUndefined();
    expect(calls).toEqual(["old/api/offload/receive"]);
  });
});
