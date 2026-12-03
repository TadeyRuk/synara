// FILE: loadBalancerPools.ts
// Purpose: Pure edits for the load balancer settings: which providers can form a pool,
//          which accounts a pool can still take, and reorder/add/remove/update of pools.
// Layer: Settings logic (no React)
// Exports: DEFAULT_LOAD_BALANCER_CAP_PERCENT, LOAD_BALANCER_CAP_RANGE, findPoolableProviders,
//          listPoolAccountChoices, createLoadBalancerPool, updateLoadBalancerPool,
//          removeLoadBalancerPool, moveLoadBalancerAccount, removeLoadBalancerAccount,
//          addLoadBalancerAccount

import type {
  LoadBalancerPool,
  LoadBalancerSettings,
  ProviderInstanceId,
  ProviderKind,
} from "@synara/contracts";

export const DEFAULT_LOAD_BALANCER_CAP_PERCENT = 85;
export const LOAD_BALANCER_CAP_RANGE = { min: 10, max: 100, step: 5 } as const;
// Mirrors the contract limits so the UI never builds a patch the server would reject.
export const MAX_LOAD_BALANCER_POOLS = 32;
export const MAX_LOAD_BALANCER_POOL_ACCOUNTS = 16;

/** The part of a resolved provider instance a pool cares about. */
export interface LoadBalancerCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderKind;
  readonly enabled: boolean;
}

function claimedInstanceIds(pools: ReadonlyArray<LoadBalancerPool>): Set<ProviderInstanceId> {
  return new Set(pools.flatMap((pool) => pool.instanceIds));
}

/**
 * Enabled accounts of one provider that no pool uses yet, in the order given. An account
 * sits in at most one pool, so a pool never competes with another for the same account.
 */
export function listPoolAccountChoices(
  candidates: ReadonlyArray<LoadBalancerCandidate>,
  pools: ReadonlyArray<LoadBalancerPool>,
  provider: ProviderKind,
): ReadonlyArray<LoadBalancerCandidate> {
  const claimed = claimedInstanceIds(pools);
  return candidates.filter(
    (candidate) =>
      candidate.enabled && candidate.driver === provider && !claimed.has(candidate.instanceId),
  );
}

/** Providers that still have two or more free enabled accounts, so a pool is worth making. */
export function findPoolableProviders(
  candidates: ReadonlyArray<LoadBalancerCandidate>,
  pools: ReadonlyArray<LoadBalancerPool>,
): ReadonlyArray<ProviderKind> {
  if (pools.length >= MAX_LOAD_BALANCER_POOLS) return [];
  const providers: ProviderKind[] = [];
  for (const candidate of candidates) {
    if (providers.includes(candidate.driver)) continue;
    if (listPoolAccountChoices(candidates, pools, candidate.driver).length >= 2) {
      providers.push(candidate.driver);
    }
  }
  return providers;
}

function nextPoolId(provider: ProviderKind, pools: ReadonlyArray<LoadBalancerPool>): string {
  const taken = new Set(pools.map((pool) => pool.id));
  for (let n = 1; ; n += 1) {
    const id = `${provider}-${n}`;
    if (!taken.has(id)) return id;
  }
}

/** A new pool of every free enabled account of the provider, in the order given. */
export function createLoadBalancerPool(
  candidates: ReadonlyArray<LoadBalancerCandidate>,
  pools: ReadonlyArray<LoadBalancerPool>,
  provider: ProviderKind,
): LoadBalancerPool {
  return {
    id: nextPoolId(provider, pools),
    provider,
    instanceIds: listPoolAccountChoices(candidates, pools, provider)
      .slice(0, MAX_LOAD_BALANCER_POOL_ACCOUNTS)
      .map((candidate) => candidate.instanceId),
    strategy: "fill",
    capPercent: DEFAULT_LOAD_BALANCER_CAP_PERCENT,
    onLimit: "wait",
  };
}

function mapPool(
  settings: LoadBalancerSettings,
  poolId: string,
  edit: (pool: LoadBalancerPool) => LoadBalancerPool,
): LoadBalancerSettings {
  return {
    ...settings,
    pools: settings.pools.map((pool) => (pool.id === poolId ? edit(pool) : pool)),
  };
}

export function updateLoadBalancerPool(
  settings: LoadBalancerSettings,
  poolId: string,
  patch: Partial<Pick<LoadBalancerPool, "strategy" | "capPercent" | "onLimit">>,
): LoadBalancerSettings {
  return mapPool(settings, poolId, (pool) => ({ ...pool, ...patch }));
}

export function removeLoadBalancerPool(
  settings: LoadBalancerSettings,
  poolId: string,
): LoadBalancerSettings {
  return { ...settings, pools: settings.pools.filter((pool) => pool.id !== poolId) };
}

/** Moves one account up (-1) or down (+1) in priority; out-of-range moves change nothing. */
export function moveLoadBalancerAccount(
  settings: LoadBalancerSettings,
  poolId: string,
  instanceId: ProviderInstanceId,
  direction: -1 | 1,
): LoadBalancerSettings {
  return mapPool(settings, poolId, (pool) => {
    const from = pool.instanceIds.indexOf(instanceId);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= pool.instanceIds.length) return pool;
    const instanceIds = [...pool.instanceIds];
    instanceIds[from] = pool.instanceIds[to]!;
    instanceIds[to] = instanceId;
    return { ...pool, instanceIds };
  });
}

export function removeLoadBalancerAccount(
  settings: LoadBalancerSettings,
  poolId: string,
  instanceId: ProviderInstanceId,
): LoadBalancerSettings {
  return mapPool(settings, poolId, (pool) => ({
    ...pool,
    instanceIds: pool.instanceIds.filter((entry) => entry !== instanceId),
  }));
}

/** Appends an account at the lowest priority; a duplicate or a full pool changes nothing. */
export function addLoadBalancerAccount(
  settings: LoadBalancerSettings,
  poolId: string,
  instanceId: ProviderInstanceId,
): LoadBalancerSettings {
  return mapPool(settings, poolId, (pool) =>
    pool.instanceIds.includes(instanceId) ||
    pool.instanceIds.length >= MAX_LOAD_BALANCER_POOL_ACCOUNTS
      ? pool
      : { ...pool, instanceIds: [...pool.instanceIds, instanceId] },
  );
}
