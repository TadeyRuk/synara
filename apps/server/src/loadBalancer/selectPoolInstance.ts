// FILE: loadBalancer/selectPoolInstance.ts
// Purpose: Pure account-selection rule shared by every load balancer caller (new threads,
// switch-on-limit). Given one pool, live usage, and which accounts are usable, pick one account.
// Never reads settings, usage caches, or provider health itself so it stays trivially testable.

import type { LoadBalancerPool, ServerProviderUsageLimit } from "@synara/contracts";

/** An account at or above this percent of any usage window is treated as limited. */
export const LOAD_BALANCER_LIMITED_PERCENT = 100;

export interface SelectPoolInstanceInput {
  readonly pool: Pick<LoadBalancerPool, "instanceIds" | "strategy" | "capPercent">;
  /** Tightest-window used percent per instance id; a missing entry means usage is unknown (0). */
  readonly usageByInstanceId: ReadonlyMap<string, number>;
  /** Instance ids that are enabled, installed, and signed in. */
  readonly availableInstanceIds: Iterable<string>;
  /** Instances never to pick, such as the account that just hit its limit. */
  readonly excludeInstanceIds?: Iterable<string> | undefined;
}

export interface PoolInstanceSelection {
  readonly instanceId: string;
  /** Short, log-friendly explanation of why this account won. */
  readonly reason: string;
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

// Unknown usage ranks as 0, so an account we cannot read is not starved of work.
const effective = (candidate: { readonly usage: number | undefined }) => candidate.usage ?? 0;

const formatPercent = (value: number | undefined) =>
  value === undefined ? "usage unknown" : `${Math.round(value)}%`;

/**
 * Choose the account a new agent should start on, or null when no account is usable (the caller
 * then keeps its original account).
 *
 * - Accounts that are excluded, unavailable, or limited (>= 100%) are never chosen.
 * - fill: first account in pool order below the cap; when every account is over the cap, the
 *   least used one.
 * - spread: the least used account; ties keep pool order.
 */
export function selectPoolInstance(input: SelectPoolInstanceInput): PoolInstanceSelection | null {
  const available = new Set(input.availableInstanceIds);
  const excluded = new Set(input.excludeInstanceIds ?? []);
  const seen = new Set<string>();
  const candidates: Array<{ readonly instanceId: string; readonly usage: number | undefined }> = [];
  for (const instanceId of input.pool.instanceIds) {
    if (seen.has(instanceId)) continue;
    seen.add(instanceId);
    if (!available.has(instanceId) || excluded.has(instanceId)) continue;
    const usage = input.usageByInstanceId.get(instanceId);
    if (usage !== undefined && usage >= LOAD_BALANCER_LIMITED_PERCENT) continue;
    candidates.push({ instanceId, usage });
  }
  if (candidates.length === 0) return null;

  const leastUsed = candidates.reduce((best, candidate) =>
    effective(candidate) < effective(best) ? candidate : best,
  );

  if (input.pool.strategy === "spread") {
    return {
      instanceId: leastUsed.instanceId,
      reason: `least used (${formatPercent(leastUsed.usage)})`,
    };
  }

  const underCap = candidates.find((candidate) => effective(candidate) < input.pool.capPercent);
  if (underCap) {
    return {
      instanceId: underCap.instanceId,
      reason:
        underCap.usage === undefined
          ? "under cap (usage unknown)"
          : `under cap (${formatPercent(underCap.usage)} of ${input.pool.capPercent}%)`,
    };
  }
  return {
    instanceId: leastUsed.instanceId,
    reason: `all over cap: least used (${formatPercent(leastUsed.usage)})`,
  };
}
