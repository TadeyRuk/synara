// FILE: offloadBalancer.ts
// Purpose: Chooses which of the operator's machines should take the next offloaded agent, and
//          what to do when one fails. The receiving machine has the final say (it refuses when
//          full); this ranking is the sender's best guess from each machine's capacity.
// Layer: pure decision logic. offloadClient.ts gathers the loads and acts on the answers.
import type { OffloadChatSummary } from "@synara/contracts";

/** Agents an older machine (no capacity endpoint) is assumed to take when the config is silent. */
export const DEFAULT_MAX_RUNNING = 2;

export type OffloadProviderKind = "claudeAgent" | "codex";

export interface HostLoad {
  readonly id: string;
  readonly label: string;
  /** Agents there now, plus ones this sender is placing there right now. */
  readonly busy: number;
  readonly maxRunning: number;
  /** Higher means less preferred; keeps a shared machine (a NAS box) free until others fill. */
  readonly weight: number;
  /** False when the machine itself said it takes no more work. */
  readonly accepting: boolean;
  readonly reason: string | null;
  /** Unknown (undefined) for older machines; they are tried and may refuse. */
  readonly providers?: Readonly<Record<OffloadProviderKind, "ready" | "missing">>;
  readonly freeBytes?: number;
  /** Share of memory in use, 0..1; breaks ties. */
  readonly memoryPressure?: number;
}

export interface Placement {
  readonly ranked: readonly HostLoad[];
  readonly skipped: readonly { readonly hostId: string; readonly why: string }[];
}

/** A chat holds an agent session unless it is finished or failed (used for older machines). */
export function countBusyChats(chats: readonly Pick<OffloadChatSummary, "status">[]): number {
  return chats.filter((chat) => chat.status !== "idle" && chat.status !== "error").length;
}

export function hostWeight(host: { readonly weight?: number }): number {
  return Number.isFinite(host.weight) && host.weight! > 0 ? host.weight! : 1;
}

export function legacyMaxRunning(host: { readonly maxRunning?: number }): number {
  return Number.isInteger(host.maxRunning) && host.maxRunning! > 0
    ? host.maxRunning!
    : DEFAULT_MAX_RUNNING;
}

const PROVIDER_NAMES: Record<OffloadProviderKind, string> = {
  claudeAgent: "Claude",
  codex: "Codex",
};

/** Space the receiving machine wants free for a bundle: its own floor plus room to unpack. */
export const requiredFreeBytes = (bundleBytes: number) => 3 * 1024 ** 3 + bundleBytes * 4;

/**
 * Machines that can take the work, best first: lowest `busy / maxRunning * weight`, then lower
 * memory pressure, then lower weight, then the order they are listed in. Every machine left out
 * comes back in `skipped` with a reason a person can read.
 */
export function rankHosts(
  loads: readonly HostLoad[],
  need: { readonly provider: OffloadProviderKind; readonly bundleBytes: number },
): Placement {
  const skipped: { hostId: string; why: string }[] = [];
  const open: { load: HostLoad; order: number; score: number }[] = [];
  loads.forEach((load, order) => {
    const full = load.busy >= load.maxRunning;
    if (full || !load.accepting) {
      skipped.push({
        hostId: load.id,
        why: full ? `full (${load.busy}/${load.maxRunning})` : (load.reason ?? "not accepting"),
      });
    } else if (load.providers && load.providers[need.provider] !== "ready") {
      skipped.push({ hostId: load.id, why: `${PROVIDER_NAMES[need.provider]} not ready` });
    } else if (
      load.freeBytes !== undefined &&
      load.freeBytes < requiredFreeBytes(need.bundleBytes)
    ) {
      skipped.push({ hostId: load.id, why: "not enough free disk" });
    } else {
      open.push({ load, order, score: (load.busy / load.maxRunning) * load.weight });
    }
  });
  open.sort(
    (a, b) =>
      a.score - b.score ||
      (a.load.memoryPressure ?? 0) - (b.load.memoryPressure ?? 0) ||
      a.load.weight - b.load.weight ||
      a.order - b.order,
  );
  return { ranked: open.map(({ load }) => load), skipped };
}

/**
 * How a failed send is handled:
 * - unreachable: never connected, so nothing started there; try the next machine.
 * - refused: the machine said no (full, disk, provider); try the next machine.
 * - ambiguous: the work may have arrived (timeout or reset mid-request); retry the same machine
 *   once, which is safe because receiving the same id again returns the first thread.
 * - rejected: auth, size or a malformed request; another machine would refuse too, so stop.
 */
export type SendFailure = "unreachable" | "refused" | "ambiguous" | "rejected";

export function nextStep(
  failure: SendFailure,
  attemptOnHost: number,
): "retry-same" | "next-host" | "stop" {
  if (failure === "rejected") return "stop";
  if (failure === "ambiguous" && attemptOnHost === 1) return "retry-same";
  return "next-host";
}

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Sorts a fetch failure into "never connected" or "may have been received". */
export function classifyFetchError(error: unknown): "unreachable" | "ambiguous" {
  const record = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  const code = record?.cause?.code ?? record?.code;
  return typeof code === "string" && UNREACHABLE_CODES.has(code) ? "unreachable" : "ambiguous";
}

const BREAKER_BASE_MS = 30_000;
const BREAKER_MAX_MS = 5 * 60_000;

/**
 * Skips a machine that keeps failing: 30 s after the first failure, doubling up to 5 min.
 * Any success closes it again. In memory only; a restart forgets.
 */
export class HostBreaker {
  readonly #state = new Map<string, { failures: number; until: number }>();

  /** Milliseconds until the machine may be tried again, or 0 when it may be tried now. */
  waitMs(hostId: string, now: number): number {
    const state = this.#state.get(hostId);
    return state ? Math.max(0, state.until - now) : 0;
  }

  fail(hostId: string, now: number): void {
    const failures = (this.#state.get(hostId)?.failures ?? 0) + 1;
    const delay = Math.min(BREAKER_BASE_MS * 2 ** (failures - 1), BREAKER_MAX_MS);
    this.#state.set(hostId, { failures, until: now + delay });
  }

  succeed(hostId: string): void {
    this.#state.delete(hostId);
  }
}

/** "claire full (2/2), rukkan offline in Tailscale" */
export function describeSkipped(
  skipped: Placement["skipped"],
  labels: ReadonlyMap<string, string>,
): string {
  return skipped.map(({ hostId, why }) => `${labels.get(hostId) ?? hostId} ${why}`).join(", ");
}
