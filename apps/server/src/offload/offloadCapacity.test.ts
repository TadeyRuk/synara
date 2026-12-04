import { describe, expect, it } from "vitest";

import {
  type CapacityInputs,
  countRunning,
  describeCapacity,
  type MachineStats,
  OFFLOAD_MIN_FREE_BYTES,
  parseMemAvailable,
  pruneAccepted,
  refusal,
  resolveMaxRunning,
} from "./offloadCapacity.ts";

const GiB = 1024 ** 3;
const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const machine = (over: Partial<MachineStats> = {}): MachineStats => ({
  cores: 4,
  load1: 0.5,
  totalBytes: 6 * GiB,
  availableBytes: 3 * GiB,
  ...over,
});
const inputs = (over: Partial<CapacityInputs> = {}): CapacityInputs => ({
  running: 0,
  maxRunning: 2,
  machine: machine(),
  offloadFreeBytes: 40 * GiB,
  providers: { claudeAgent: "ready", codex: "missing" },
  ...over,
});
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe("resolveMaxRunning", () => {
  it("uses a valid env value as is", () => {
    expect(resolveMaxRunning("5", machine())).toBe(5);
  });

  it("ignores invalid env values and takes the smaller of the core and memory limits", () => {
    for (const env of [undefined, "", "0", "-1", "1.5", "lots"])
      expect(resolveMaxRunning(env, machine())).toBe(2);
    expect(resolveMaxRunning(undefined, machine({ cores: 16, totalBytes: 15 * GiB }))).toBe(8);
    expect(resolveMaxRunning(undefined, machine({ cores: 16, totalBytes: 3 * GiB }))).toBe(2);
  });

  it("never goes below one", () => {
    expect(resolveMaxRunning(undefined, machine({ cores: 1, totalBytes: 1 * GiB }))).toBe(1);
  });
});

describe("countRunning", () => {
  it("counts running chats and recent waits, not idle, failed or long-forgotten ones", () => {
    const chats = [
      { threadId: "a", status: "running", updatedAt: ago(5 * 3600_000) },
      { threadId: "b", status: "approval", updatedAt: ago(10 * 60_000) },
      { threadId: "c", status: "input", updatedAt: ago(2 * 3600_000) },
      { threadId: "d", status: "idle", updatedAt: ago(0) },
      { threadId: "e", status: "error", updatedAt: ago(0) },
    ] as const;
    expect(countRunning(chats, new Map(), NOW)).toBe(2);
  });

  it("counts a just-accepted offload once, and not after the grace period", () => {
    const chats = [{ threadId: "a", status: "running", updatedAt: ago(0) }] as const;
    const accepted = new Map([
      ["a", NOW - 1_000],
      ["b", NOW - 1_000],
      ["old", NOW - 10 * 60_000],
    ]);
    expect(countRunning(chats, accepted, NOW)).toBe(2);
    pruneAccepted(accepted, NOW);
    expect([...accepted.keys()]).toEqual(["a", "b"]);
  });
});

describe("refusal", () => {
  it("refuses when full, then when disk is low, then when the provider is missing", () => {
    expect(refusal(inputs({ running: 2 }))?.code).toBe("offload_full");
    expect(refusal(inputs({ offloadFreeBytes: OFFLOAD_MIN_FREE_BYTES - 1 }))?.code).toBe(
      "offload_low_disk",
    );
    expect(refusal(inputs(), "codex")?.code).toBe("offload_provider_missing");
    expect(refusal(inputs(), "claudeAgent")).toBeNull();
    expect(refusal(inputs())).toBeNull();
  });
});

describe("describeCapacity", () => {
  it("reports accepting with no reason, or the refusal message", () => {
    expect(describeCapacity(inputs())).toMatchObject({ accepting: true, reason: null });
    expect(describeCapacity(inputs({ running: 2 }))).toMatchObject({
      accepting: false,
      reason: "This machine is running 2 of 2 agents.",
    });
  });
});

describe("parseMemAvailable", () => {
  it("reads MemAvailable in bytes and returns null when absent", () => {
    expect(parseMemAvailable("MemTotal: 100 kB\nMemAvailable:     2048 kB\n")).toBe(2048 * 1024);
    expect(parseMemAvailable("MemTotal: 100 kB\n")).toBeNull();
  });
});
