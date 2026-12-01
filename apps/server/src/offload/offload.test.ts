import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { OffloadReceiveMeta } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { chatSteps, describeChat, pendingApprovals, refuseAction } from "./offloadChats.ts";
import { decodeFrame, offloadAuthorized } from "./httpRoute.ts";
import { assertTailnetUrl, encodeFrame } from "./offloadClient.ts";
import {
  createSnapshot,
  exportResult,
  importResult,
  looksLikeSecret,
  stripAttribution,
  unpackSnapshot,
} from "./offloadGit.ts";

const ID = "abcdef012345";
let temp: string;
let repo: string;
const run = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const put = (dir: string, name: string, text: string) => writeFileSync(path.join(dir, name), text);

beforeEach(() => {
  temp = mkdtempSync(path.join(tmpdir(), "offload-test-"));
  repo = path.join(temp, "repo");
  run(temp, "init", "-q", "-b", "main", repo);
  put(repo, "a.txt", "one\n");
  put(repo, "gone.txt", "x\n");
  put(repo, ".gitignore", "ignored.txt\n");
  put(repo, "old-secret.txt", "HISTORY_SECRET\n");
  run(repo, "add", "-A");
  run(repo, "commit", "-qm", "first");
  run(repo, "rm", "-q", "old-secret.txt");
  run(repo, "commit", "-qm", "second");
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

async function send() {
  const bundle = path.join(temp, "out.bundle");
  const { skipped } = await createSnapshot(repo, ID, bundle);
  const remote = path.join(temp, "remote");
  await unpackSnapshot(bundle, remote, ID);
  return { remote, skipped };
}
async function returnWork(remote: string) {
  const bundle = path.join(temp, "back.bundle");
  await exportResult(remote, bundle);
  return importResult(repo, ID, bundle);
}

describe("offload round trip", () => {
  it("sends uncommitted work without touching the checkout, and brings back a branch", async () => {
    put(repo, "a.txt", "dirty\n");
    put(repo, "staged.txt", "staged\n");
    run(repo, "add", "staged.txt");
    put(repo, "new [file].txt", "new\n");
    put(repo, "ignored.txt", "no\n");
    put(repo, ".env", "KEY=1\n");
    rmSync(path.join(repo, "gone.txt"));
    const state = () => [
      run(repo, "status", "--porcelain=v1"),
      run(repo, "rev-parse", "HEAD"),
      run(repo, "branch", "--list"),
      readFileSync(path.join(repo, "a.txt"), "utf8"),
    ];
    const before = state();
    const { remote, skipped } = await send();
    expect(state()).toEqual(before);
    expect(skipped).toEqual([".env"]);
    expect(readFileSync(path.join(remote, "a.txt"), "utf8")).toBe("dirty\n");
    expect(existsSync(path.join(remote, "staged.txt"))).toBe(true);
    expect(existsSync(path.join(remote, "new [file].txt"))).toBe(true);
    for (const name of ["ignored.txt", ".env", "gone.txt"])
      expect(existsSync(path.join(remote, name))).toBe(false);
    expect(run(remote, "branch", "--show-current")).toBe(`offload/${ID}`);

    put(remote, "a.txt", "agent\n");
    run(remote, "commit", "-qam", "Fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
    put(remote, "left.txt", "uncommitted\n");
    put(remote, ".env", "REMOTE=1\n");
    const result = await returnWork(remote);
    expect(result).toEqual({ branch: `offload/${ID}`, commits: 2 });
    expect([state()[0], state()[1], state()[3]]).toEqual([before[0], before[1], before[3]]);
    expect(run(repo, "show", `${result.branch}:a.txt`)).toBe("agent");
    expect(run(repo, "show", `${result.branch}:left.txt`)).toBe("uncommitted");
    expect(run(repo, "ls-tree", "-r", "--name-only", result.branch)).not.toContain(".env");
    expect(run(repo, "log", "--format=%B", result.branch)).not.toContain("Co-Authored-By");
    expect(run(repo, "merge-base", "main", result.branch)).toBe(run(repo, "rev-parse", "main"));
  });

  it("does not send history", async () => {
    const { remote } = await send();
    expect(run(remote, "rev-list", "--count", "HEAD")).toBe("1");
    const blob = run(repo, "rev-parse", "HEAD~1:old-secret.txt");
    expect(() => run(remote, "cat-file", "-e", blob)).toThrow();
  });

  it("never moves an existing branch", async () => {
    const { remote } = await send();
    put(remote, "a.txt", "agent\n");
    const first = await returnWork(remote);
    const tip = run(repo, "rev-parse", first.branch);
    put(remote, "a.txt", "agent two\n");
    const second = await returnWork(remote);
    expect(second.branch).toBe(`offload/${ID}-2`);
    expect(run(repo, "rev-parse", first.branch)).toBe(tip);
  });

  it("rejects returned work that does not build on the snapshot", async () => {
    const { remote } = await send();
    run(remote, "checkout", "-q", "--orphan", "other");
    run(remote, "commit", "-qm", "unrelated");
    await expect(returnWork(remote)).rejects.toThrow("does not build on");
    expect(run(repo, "branch", "--list", "offload/*")).toBe("");
  });

  it("does not run hooks while receiving or exporting", async () => {
    const { remote } = await send();
    const marker = path.join(temp, "hook-ran");
    for (const hook of ["reference-transaction", "post-index-change"])
      writeFileSync(path.join(remote, ".git/hooks", hook), `#!/bin/sh\ntouch '${marker}'\n`, {
        mode: 0o755,
      });
    put(remote, "a.txt", "agent\n");
    await returnWork(remote);
    expect(existsSync(marker)).toBe(false);
  });

  it("works before the first commit and from a subfolder-free empty history", async () => {
    repo = path.join(temp, "fresh");
    run(temp, "init", "-q", "-b", "main", repo);
    put(repo, "a.txt", "one\n");
    const { remote } = await send();
    put(remote, "a.txt", "two\n");
    expect((await returnWork(remote)).commits).toBe(1);
  });

  it("refuses submodules and LFS", async () => {
    put(repo, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs\n");
    await expect(send()).rejects.toThrow("LFS");
    rmSync(path.join(repo, ".gitattributes"));
    run(
      repo,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${run(repo, "rev-parse", "HEAD")},sub`,
    );
    run(repo, "commit", "-qm", "sub");
    run(temp, "init", "-q", path.join(repo, "sub"));
    put(path.join(repo, "sub"), "x", "x");
    run(path.join(repo, "sub"), "add", "-A");
    run(path.join(repo, "sub"), "commit", "-qm", "x");
    await expect(send()).rejects.toThrow("submodules");
  });
});

describe("offload guards", () => {
  it("recognises credential files", () => {
    for (const name of [".env", "a/.env.local", "id_ed25519", "x.pem", ".npmrc"])
      expect(looksLikeSecret(name)).toBe(true);
    for (const name of [".env.example", "key.ts", "environment.ts"])
      expect(looksLikeSecret(name)).toBe(false);
  });
  it("strips agent attribution only", () => {
    expect(stripAttribution("Fix\n\nCo-Authored-By: Claude Opus <x@y>")).toBe("Fix");
    expect(stripAttribution("Fix\n\nCo-Authored-By: Ana <a@b>")).toContain("Ana");
  });
  it("authorizes only the exact configured secret", () => {
    const secret = "s".repeat(64);
    expect(offloadAuthorized(secret, `Bearer ${secret}`)).toBe(true);
    for (const header of [undefined, "", "Bearer ", `Bearer ${secret}x`, secret])
      expect(offloadAuthorized(secret, header)).toBe(false);
    expect(offloadAuthorized(undefined, "Bearer ")).toBe(false);
    expect(offloadAuthorized("short", "Bearer short")).toBe(false);
  });
  it("only sends to HTTPS tailnet addresses", () => {
    expect(assertTailnetUrl("https://a.b.ts.net:8445").port).toBe("8445");
    for (const url of ["http://a.ts.net", "https://example.com", "https://a.ts.net.evil.com"])
      expect(() => assertTailnetUrl(url)).toThrow();
  });
  it("rejects malformed requests and path tricks in the project name", () => {
    const meta = {
      id: ID,
      name: "repo",
      prompt: "go",
      modelSelection: { provider: "codex", instanceId: "codex", model: "m" },
      runtimeMode: "approval-required",
    } as OffloadReceiveMeta;
    const bundle = new Uint8Array([1, 2, 3]);
    expect(decodeFrame(encodeFrame(meta, bundle)).meta.id).toBe(ID);
    for (const change of [
      { name: "../x" },
      { name: ".." },
      { name: "." },
      { name: "a/b" },
      { id: "../../etc/pass" },
    ])
      expect(() => decodeFrame(encodeFrame({ ...meta, ...change }, bundle))).toThrow("malformed");
    for (const body of [new Uint8Array(0), new Uint8Array([255, 255, 255, 255, 1])])
      expect(() => decodeFrame(body)).toThrow("malformed");
  });
});

describe("remote chat actions", () => {
  const chat = (over: object = {}, payload: object = {}) =>
    ({
      id: "t1",
      title: "T",
      projectId: "p1",
      modelSelection: { provider: "codex", instanceId: "codex", model: "m" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      latestTurn: null,
      session: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
      messages: [],
      pendingInteractions: [
        {
          interactionKind: "approval",
          requestId: "r1",
          status: "pending",
          lifecycleGeneration: "g2",
        },
        {
          interactionKind: "approval",
          requestId: "r0",
          status: "resolved",
          lifecycleGeneration: "g1",
        },
      ],
      activities: [
        {
          kind: "approval.requested",
          summary: "Old",
          payload: { requestId: "r1", lifecycleGeneration: "g1", detail: "harmless" },
        },
        {
          kind: "approval.requested",
          summary: "Command approval requested",
          payload: { requestId: "r1", lifecycleGeneration: "g2", detail: "cat a.txt", ...payload },
        },
      ],
      ...over,
    }) as unknown as Parameters<typeof refuseAction>[0];
  const approve = { kind: "approval", requestId: "r1", decision: "accept" } as const;
  const decline = { ...approve, decision: "decline" } as const;
  const reply = { kind: "reply", text: "go on" } as const;

  it("shows and approves only the request that is waiting now", () => {
    expect(pendingApprovals(chat()).map((entry) => entry.detail)).toEqual(["cat a.txt"]);
    expect(describeChat(chat(), "P").status).toBe("approval");
    expect(refuseAction(chat(), approve)).toBeNull();
    expect(refuseAction(chat(), { ...approve, requestId: "r0" })).toContain("no longer waiting");
    expect(refuseAction(chat(), { ...approve, requestId: "zz" })).toContain("no longer waiting");
  });
  it("cannot drive a chat that does not ask for approval, but can stop it", () => {
    for (const runtimeMode of ["full-access", "auto"]) {
      const open = chat({ runtimeMode });
      for (const action of [reply, approve, decline])
        expect(refuseAction(open, action)).toContain("does not ask for approval");
      expect(refuseAction(open, { kind: "stop" })).toBeNull();
      expect(describeChat(open, "P").canAct).toBe(false);
    }
  });
  it("never approves what it cannot show in full", () => {
    for (const payload of [
      { detail: "" },
      { detail: `${"x".repeat(5_000)}...` },
      { permissionProfile: { fileSystem: "all" } },
      { approvalScope: "computer-task" },
    ]) {
      expect(refuseAction(chat({}, payload), approve)).toContain("full request");
      expect(refuseAction(chat({}, payload), decline)).toBeNull();
    }
  });

  it("lists finished steps, errors, and only the tool still running", () => {
    const tool = (id: string, kind: string, tone = "tool", detail = "ls") => ({
      id,
      kind,
      tone,
      summary: id,
      createdAt: id,
      payload: { detail },
    });
    const activities = [
      tool("a", "tool.started"),
      tool("b", "tool.completed"),
      tool("c", "context-window.updated", "info"),
      tool("d", "runtime.error", "error"),
      tool("e", "tool.started", "tool", "x".repeat(5_000)),
    ];
    const steps = (state: string) =>
      chatSteps({ activities, latestTurn: { state } } as unknown as Parameters<
        typeof chatSteps
      >[0]);
    expect(steps("running").map((step) => step.id)).toEqual(["b", "d", "e"]);
    expect(steps("running")[2]).toMatchObject({ running: true });
    expect(steps("running")[2]!.detail!.length).toBeLessThan(700);
    expect(steps("completed").map((step) => step.id)).toEqual(["b", "d"]);
  });
});
