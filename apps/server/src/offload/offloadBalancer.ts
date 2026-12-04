// FILE: offloadBalancer.ts
// Purpose: Chooses which of the operator's machines should take the next offloaded agent.
// Layer: pure decision logic. offloadClient.ts gathers the loads and acts on the answer.
import type { OffloadChatSummary } from "@synara/contracts";

/** Agents a machine may run at once when offload-hosts.json does not say. */
export const DEFAULT_MAX_RUNNING = 2;

export interface HostLoad {
  readonly id: string;
  /** Agents already working or waiting on the user there, plus ones being placed right now. */
  readonly busy: number;
  readonly maxRunning: number;
  /** Higher means less preferred; keeps shared machines (a NAS box) free until others fill up. */
  readonly weight: number;
}

/** A chat holds an agent session unless it is finished or failed. */
export function countBusyChats(chats: readonly Pick<OffloadChatSummary, "status">[]): number {
  return chats.filter((chat) => chat.status !== "idle" && chat.status !== "error").length;
}

export function hostLimits(host: { readonly maxRunning?: number; readonly weight?: number }) {
  const maxRunning =
    Number.isInteger(host.maxRunning) && host.maxRunning! > 0
      ? host.maxRunning!
      : DEFAULT_MAX_RUNNING;
  const weight = Number.isFinite(host.weight) && host.weight! > 0 ? host.weight! : 1;
  return { maxRunning, weight };
}

/**
 * The least loaded machine that still has room: lowest `busy / maxRunning * weight`, then the
 * lower weight, then the order the machines are listed in. Null when every machine is full.
 */
export function chooseHost(loads: readonly HostLoad[]): string | null {
  const open = loads
    .map((load, order) => ({ load, order, score: (load.busy / load.maxRunning) * load.weight }))
    .filter(({ load }) => load.busy < load.maxRunning);
  open.sort((a, b) => a.score - b.score || a.load.weight - b.load.weight || a.order - b.order);
  return open[0]?.load.id ?? null;
}
