// FILE: offloadCapacity.ts
// Purpose: How much more offloaded work this machine takes. The receiving machine is the
//          authority: senders read this to choose, and the receive route enforces it.
// Layer: pure rules plus small readers for the machine's CPU, memory and disk.
import { readFile, statfs } from "node:fs/promises";
import os from "node:os";

import type { OffloadCapacity, OffloadChatSummary, OffloadRefusalCode } from "@synara/contracts";

export const OFFLOAD_CAPACITY_PROTOCOL = 1;
/** The receive route's own disk floor, kept here so capacity and admission agree. */
export const OFFLOAD_MIN_FREE_BYTES = 3 * 1024 ** 3;
/** Memory left for the OS, the server and anything else the machine runs. */
const RESERVED_BYTES = 1.5 * 1024 ** 3;
/** Rough peak for one agent session with its tools; override per machine with the env var. */
const PER_AGENT_BYTES = 768 * 1024 ** 2;
/** A chat waiting on the user this long no longer counts as holding a slot. */
const STALE_WAIT_MS = 60 * 60_000;
/** How long a just-accepted offload counts before its turn shows up as running. */
const ACCEPT_GRACE_MS = 2 * 60_000;

export interface MachineStats {
  readonly cores: number;
  readonly load1: number;
  readonly totalBytes: number;
  readonly availableBytes: number;
}

/** `SYNARA_OFFLOAD_MAX_RUNNING` when valid, otherwise what cores and memory allow (at least 1). */
export function resolveMaxRunning(env: string | undefined, machine: MachineStats): number {
  const configured = Number(env);
  if (env !== undefined && Number.isInteger(configured) && configured > 0) return configured;
  const byCores = Math.floor(machine.cores / 2);
  const byMemory = Math.floor((machine.totalBytes - RESERVED_BYTES) / PER_AGENT_BYTES);
  return Math.max(1, Math.min(byCores, byMemory));
}

type ChatState = Pick<OffloadChatSummary, "threadId" | "status" | "updatedAt">;

/**
 * Threads holding an agent session: running ones, plus ones waiting on an approval or answer
 * for under an hour, plus offloads accepted in the last two minutes whose turn has not shown up
 * yet. Each thread counts once.
 */
export function countRunning(
  chats: readonly ChatState[],
  accepted: ReadonlyMap<string, number>,
  now: number,
): number {
  const busy = new Set<string>();
  for (const chat of chats) {
    if (chat.status === "running") busy.add(chat.threadId);
    else if (chat.status === "approval" || chat.status === "input") {
      const updated = Date.parse(chat.updatedAt);
      if (!Number.isFinite(updated) || now - updated < STALE_WAIT_MS) busy.add(chat.threadId);
    }
  }
  for (const [threadId, at] of accepted) if (now - at < ACCEPT_GRACE_MS) busy.add(threadId);
  return busy.size;
}

/** Drops accepted entries past the grace period so the map stays small. */
export function pruneAccepted(accepted: Map<string, number>, now: number): void {
  for (const [threadId, at] of accepted) if (now - at >= ACCEPT_GRACE_MS) accepted.delete(threadId);
}

export interface CapacityInputs {
  readonly running: number;
  readonly maxRunning: number;
  readonly machine: MachineStats;
  readonly offloadFreeBytes: number;
  readonly providers: OffloadCapacity["providers"];
}

/** The first reason this machine refuses new work, or null when it accepts. */
export function refusal(
  inputs: CapacityInputs,
  provider?: keyof OffloadCapacity["providers"],
): { code: OffloadRefusalCode; message: string } | null {
  if (inputs.running >= inputs.maxRunning)
    return {
      code: "offload_full",
      message: `This machine is running ${inputs.running} of ${inputs.maxRunning} agents.`,
    };
  if (inputs.offloadFreeBytes < OFFLOAD_MIN_FREE_BYTES)
    return { code: "offload_low_disk", message: "Not enough free disk space." };
  if (provider && inputs.providers[provider] !== "ready")
    return {
      code: "offload_provider_missing",
      message: `${provider === "codex" ? "Codex" : "Claude"} is not ready on this machine.`,
    };
  return null;
}

export function describeCapacity(inputs: CapacityInputs): OffloadCapacity {
  const refused = refusal(inputs);
  return {
    protocol: OFFLOAD_CAPACITY_PROTOCOL,
    accepting: refused === null,
    reason: refused?.message ?? null,
    running: inputs.running,
    maxRunning: inputs.maxRunning,
    cpu: { cores: inputs.machine.cores, load1: inputs.machine.load1 },
    memory: {
      availableBytes: inputs.machine.availableBytes,
      totalBytes: inputs.machine.totalBytes,
    },
    disk: { offloadFreeBytes: inputs.offloadFreeBytes },
    providers: inputs.providers,
  };
}

/** `MemAvailable` from /proc/meminfo, in bytes; it counts reclaimable cache, unlike freemem. */
export function parseMemAvailable(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
  return match ? Number(match[1]) * 1024 : null;
}

export async function readMachineStats(): Promise<MachineStats> {
  const meminfo =
    process.platform === "linux" ? await readFile("/proc/meminfo", "utf8").catch(() => "") : "";
  return {
    cores: os.availableParallelism(),
    load1: os.loadavg()[0] ?? 0,
    totalBytes: os.totalmem(),
    availableBytes: parseMemAvailable(meminfo) ?? os.freemem(),
  };
}

export async function readFreeBytes(dir: string): Promise<number> {
  const disk = await statfs(dir);
  return disk.bavail * disk.bsize;
}
