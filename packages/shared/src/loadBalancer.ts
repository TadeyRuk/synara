// FILE: loadBalancer.ts
// Purpose: Pure load balancer rules shared by the server (new threads, switch-on-limit) and the
// web (Settings routing map, in-chat limit prompt). Given one pool, live usage, and which accounts
// are usable, pick or describe accounts. Never reads settings, usage caches, or provider health
// itself so it stays trivially testable.
// Layer: Shared runtime utility

import type { LoadBalancerPool, ServerProviderUsageLimit } from "@synara/contracts";

import type { TurnWeight } from "./turnWeight.ts";

/** An account at or above this percent of any usage window is treated as limited. */
export const LOAD_BALANCER_LIMITED_PERCENT = 100;

export type LoadBalancerSelectionPool = Pick<
  LoadBalancerPool,
  "instanceIds" | "strategy" | "capPercent" | "accountOverrides"
>;

export interface SelectPoolInstanceInput {
  readonly pool: LoadBalancerSelectionPool;
  /** Tightest-window used percent per instance id; a missing entry means usage is unknown (0). */
  readonly usageByInstanceId: ReadonlyMap<string, number>;
  /** Instance ids that are enabled, installed, and signed in. */
  readonly availableInstanceIds: Iterable<string>;
  /** Instances never to pick, such as the account that just hit its limit. */
  readonly excludeInstanceIds?: Iterable<string> | undefined;
  /**
   * How heavy the request is. Only the "adaptive" strategy reads it; without one it treats the
   * request as medium, which is the same as "fill".
   */
  readonly weight?: TurnWeight | undefined;
}

export interface PoolInstanceSelection {
  readonly instanceId: string;
  /** Short, log-friendly explanation of why this account won. */
  readonly reason: string;
  /**
   * fill: true when no candidate was under its cap (the pick is the least used of the over-cap
   * accounts). spread ignores caps, so it is always false there.
   */
  readonly overCap: boolean;
}

export type PoolAccountState =
  /** The account selectPoolInstance picks right now. */
  | "receiving"
  /** Usable, under its cap, waiting its turn. */
  | "standby"
  /** fill and adaptive only: usable but at or above its cap. */
  | "over-cap"
  /** At or above LOAD_BALANCER_LIMITED_PERCENT. */
  | "limited"
  /** Paused by an account override; never receives new work. */
  | "paused"
  /** Not enabled, installed, or signed in. */
  | "unavailable";

export interface PoolAccountDescription {
  readonly instanceId: string;
  /** Tightest-window used percent; absent when unknown. */
  readonly usage?: number;
  /** The cap that applies to this account: its override, else the pool cap. */
  readonly cap: number;
  readonly state: PoolAccountState;
}

/** The tightest usage window of one account, or undefined when no window reports a percent. */
export function tightestUsedPercent(
  limits: ReadonlyArray<Pick<ServerProviderUsageLimit, "usedPercent">>,
): number | undefined {
  let tightest: number | undefined;
  for (const limit of limits) {
    if (typeof limit.usedPercent !== "number" || !Number.isFinite(limit.usedPercent)) continue;
    tightest = tightest === undefined ? limit.usedPercent : Math.max(tightest, limit.usedPercent);
  }
  return tightest;
}

/** The cap for one account of a pool: its override, else the pool cap. */
export function poolAccountCapPercent(pool: LoadBalancerSelectionPool, instanceId: string): number {
  return pool.accountOverrides?.[instanceId]?.capPercent ?? pool.capPercent;
}

/** Whether an account override pauses new work for this account. */
export function isPoolAccountPaused(pool: LoadBalancerSelectionPool, instanceId: string): boolean {
  return pool.accountOverrides?.[instanceId]?.paused === true;
}

/** Pool instance ids in pool order with duplicates removed. */
function uniquePoolInstanceIds(pool: LoadBalancerSelectionPool): string[] {
  return [...new Set(pool.instanceIds)];
}

// Unknown usage ranks as 0, so an account we cannot read is not starved of work.
const effective = (candidate: { readonly usage: number | undefined }) => candidate.usage ?? 0;

const formatPercent = (value: number | undefined) =>
  value === undefined ? "usage unknown" : `${Math.round(value)}%`;

/**
 * Choose the account a new agent should start on, or null when no account is usable (the caller
 * then keeps its original account).
 *
 * - Accounts that are excluded, unavailable, paused, or limited (>= 100%) are never chosen.
 * - fill: first account in pool order below its cap (override, else pool cap); when every
 *   account is over its cap, the least used one with overCap true.
 * - spread: the least used account; ties keep pool order. Caps are ignored.
 * - adaptive: among accounts below their cap, heavy work goes to the least used account (most
 *   room), light work to the most used one (so the quota that is already being spent is used
 *   up first), medium work to the first in pool order, like fill. When every account is over
 *   its cap it behaves like fill: the least used one, with overCap true.
 */
export function selectPoolInstance(input: SelectPoolInstanceInput): PoolInstanceSelection | null {
  const available = new Set(input.availableInstanceIds);
  const excluded = new Set(input.excludeInstanceIds ?? []);
  const candidates: Array<{
    readonly instanceId: string;
    readonly usage: number | undefined;
    readonly cap: number;
  }> = [];
  for (const instanceId of uniquePoolInstanceIds(input.pool)) {
    if (!available.has(instanceId) || excluded.has(instanceId)) continue;
    if (isPoolAccountPaused(input.pool, instanceId)) continue;
    const usage = input.usageByInstanceId.get(instanceId);
    if (usage !== undefined && usage >= LOAD_BALANCER_LIMITED_PERCENT) continue;
    candidates.push({ instanceId, usage, cap: poolAccountCapPercent(input.pool, instanceId) });
  }
  if (candidates.length === 0) return null;

  const leastUsed = candidates.reduce((best, candidate) =>
    effective(candidate) < effective(best) ? candidate : best,
  );

  if (input.pool.strategy === "spread") {
    return {
      instanceId: leastUsed.instanceId,
      reason: `least used (${formatPercent(leastUsed.usage)})`,
      overCap: false,
    };
  }

  const underCapAll = candidates.filter((candidate) => effective(candidate) < candidate.cap);
  const weight = input.pool.strategy === "adaptive" ? (input.weight ?? "medium") : "medium";
  let underCap = underCapAll[0];
  if (underCapAll.length > 1 && weight === "heavy") {
    underCap = underCapAll.reduce((best, candidate) =>
      effective(candidate) < effective(best) ? candidate : best,
    );
  } else if (underCapAll.length > 1 && weight === "light") {
    underCap = underCapAll.reduce((best, candidate) =>
      effective(candidate) > effective(best) ? candidate : best,
    );
  }
  if (underCap) {
    if (input.pool.strategy === "adaptive" && underCapAll.length > 1) {
      return {
        instanceId: underCap.instanceId,
        reason: `${weight} request: ${formatPercent(underCap.usage)} used, cap ${underCap.cap}%`,
        overCap: false,
      };
    }
    return {
      instanceId: underCap.instanceId,
      reason:
        underCap.usage === undefined
          ? "under cap (usage unknown)"
          : `under cap (${formatPercent(underCap.usage)} of ${underCap.cap}%)`,
      overCap: false,
    };
  }
  return {
    instanceId: leastUsed.instanceId,
    reason: `all over cap: least used (${formatPercent(leastUsed.usage)})`,
    overCap: true,
  };
}

/**
 * One entry per pool account (pool order, duplicates removed) with the state the routing map
 * shows. "receiving" is exactly the account selectPoolInstance picks for the same input.
 * Precedence: paused > unavailable > limited > receiving > over-cap (not spread) > standby.
 * Excluded accounts are described by their usage like any other; they just never receive.
 */
export function describePoolAccounts(
  input: SelectPoolInstanceInput,
): Array<PoolAccountDescription> {
  const available = new Set(input.availableInstanceIds);
  const selection = selectPoolInstance({ ...input, availableInstanceIds: available });
  return uniquePoolInstanceIds(input.pool).map((instanceId) => {
    const usage = input.usageByInstanceId.get(instanceId);
    const cap = poolAccountCapPercent(input.pool, instanceId);
    const state: PoolAccountState = isPoolAccountPaused(input.pool, instanceId)
      ? "paused"
      : !available.has(instanceId)
        ? "unavailable"
        : usage !== undefined && usage >= LOAD_BALANCER_LIMITED_PERCENT
          ? "limited"
          : selection?.instanceId === instanceId
            ? "receiving"
            : input.pool.strategy !== "spread" && (usage ?? 0) >= cap
              ? "over-cap"
              : "standby";
    return usage === undefined ? { instanceId, cap, state } : { instanceId, usage, cap, state };
  });
}

/**
 * Whether new work for this pool should go to its fallback provider: the pool falls back to a
 * provider and no account can take the work under its cap (no usable account, or fill picked an
 * over-cap one). "ask" and "none" never redirect on their own.
 */
export function resolvePoolFallbackActive(
  pool: Pick<LoadBalancerPool, "fallback">,
  selection: Pick<PoolInstanceSelection, "overCap"> | null,
): boolean {
  return pool.fallback === "provider" && (selection === null || selection.overCap);
}
