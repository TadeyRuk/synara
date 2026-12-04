// FILE: loadBalancerPools.ts
// Purpose: Pure edits for the load balancer settings: which providers can form a pool,
//          which accounts a pool can still take, reorder/add/remove/update of pools, per-account
//          overrides, and which providers a pool can fall back to.
// Layer: Settings logic (no React)
// Exports: DEFAULT_LOAD_BALANCER_CAP_PERCENT, LOAD_BALANCER_CAP_RANGE,
//          LOAD_BALANCER_ACCOUNT_CAP_CHOICES, findPoolableProviders, listPoolAccountChoices,
//          poolNeedsAccountsOrFallback, createLoadBalancerPool, updateLoadBalancerPool,
//          removeLoadBalancerPool, moveLoadBalancerAccount, reorderLoadBalancerAccount,
//          removeLoadBalancerAccount, addLoadBalancerAccount, setLoadBalancerAccountOverride,
//          listFallbackProviders

import type {
  LoadBalancerAccountOverride,
  LoadBalancerPool,
  LoadBalancerSettings,
  ProviderInstanceId,
  ProviderKind,
} from "@synara/contracts";

export const DEFAULT_LOAD_BALANCER_CAP_PERCENT = 85;
export const LOAD_BALANCER_CAP_RANGE = { min: 10, max: 100, step: 5 } as const;
/** Caps offered per account; "pool" (no override) is offered separately. */
export const LOAD_BALANCER_ACCOUNT_CAP_CHOICES = [70, 85, 95] as const;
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

/**
 * Providers that still have a free enabled account. One is enough: a pool of a single account
 * (a CLI proxy login) still routes to its fallback when that account is full.
 */
export function findPoolableProviders(
  candidates: ReadonlyArray<LoadBalancerCandidate>,
  pools: ReadonlyArray<LoadBalancerPool>,
): ReadonlyArray<ProviderKind> {
  if (pools.length >= MAX_LOAD_BALANCER_POOLS) return [];
  const providers: ProviderKind[] = [];
  for (const candidate of candidates) {
    if (providers.includes(candidate.driver)) continue;
    if (listPoolAccountChoices(candidates, pools, candidate.driver).length > 0) {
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
    fallback: "none",
    accountOverrides: {},
  };
}

/** A lone account balances nothing unless the pool can fall back somewhere. */
export function poolNeedsAccountsOrFallback(
  pool: Pick<LoadBalancerPool, "instanceIds" | "fallback">,
): boolean {
  return pool.instanceIds.length < 2 && (pool.fallback ?? "none") === "none";
}

/**
 * The server keeps a pool's fallback and overrides when a write carries none of their keys
 * (an older client). A pool this client edits always carries `fallback`, so a key it leaves
 * out (such as the fallback account) reads as cleared.
 */
function withLaterPoolKeys(pool: LoadBalancerPool): LoadBalancerPool {
  return pool.fallback === undefined ? { ...pool, fallback: "none" } : pool;
}

function mapPool(
  settings: LoadBalancerSettings,
  poolId: string,
  edit: (pool: LoadBalancerPool) => LoadBalancerPool,
): LoadBalancerSettings {
  let changed = false;
  const pools = settings.pools.map((pool) => {
    if (pool.id !== poolId) return pool;
    const edited = edit(pool);
    if (edited === pool) return pool;
    changed = true;
    return withLaterPoolKeys(edited);
  });
  // An edit that changes nothing returns the same object, so nothing is sent to the server.
  return changed ? { ...settings, pools } : settings;
}

/** Pool fields Settings edits; undefined removes the key. */
export type LoadBalancerPoolPatch = {
  readonly [K in
    | "strategy"
    | "capPercent"
    | "onLimit"
    | "fallback"
    | "fallbackProvider"
    | "fallbackInstanceId"]?: LoadBalancerPool[K] | undefined;
};

/**
 * Applies a patch to one pool. A key set to undefined is removed, so the fallback account can
 * go back to "default". Leaving "provider" fallback drops the provider and account.
 */
export function updateLoadBalancerPool(
  settings: LoadBalancerSettings,
  poolId: string,
  patch: LoadBalancerPoolPatch,
): LoadBalancerSettings {
  return mapPool(settings, poolId, (pool) => {
    const next: Record<string, unknown> = { ...pool };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    if (next.fallback !== undefined && next.fallback !== "provider") {
      delete next.fallbackProvider;
      delete next.fallbackInstanceId;
    }
    return next as LoadBalancerPool;
  });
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

/** Moves one account to the position of another (drag and drop); unknown ids change nothing. */
export function reorderLoadBalancerAccount(
  settings: LoadBalancerSettings,
  poolId: string,
  instanceId: ProviderInstanceId,
  overInstanceId: ProviderInstanceId,
): LoadBalancerSettings {
  return mapPool(settings, poolId, (pool) => {
    const from = pool.instanceIds.indexOf(instanceId);
    const to = pool.instanceIds.indexOf(overInstanceId);
    if (from < 0 || to < 0 || from === to) return pool;
    const instanceIds = [...pool.instanceIds];
    instanceIds.splice(from, 1);
    instanceIds.splice(to, 0, instanceId);
    return { ...pool, instanceIds };
  });
}

export function removeLoadBalancerAccount(
  settings: LoadBalancerSettings,
  poolId: string,
  instanceId: ProviderInstanceId,
): LoadBalancerSettings {
  return mapPool(settings, poolId, (pool) => {
    const { [instanceId]: _removed, ...accountOverrides } = pool.accountOverrides ?? {};
    return {
      ...pool,
      instanceIds: pool.instanceIds.filter((entry) => entry !== instanceId),
      ...(pool.accountOverrides !== undefined ? { accountOverrides } : {}),
    };
  });
}

export type LoadBalancerAccountOverridePatch = {
  /** null goes back to the pool cap. */
  readonly capPercent?: number | null;
  readonly paused?: boolean;
};

/**
 * Sets or clears one account's override. `null` clears it; a patch merges into it, and an
 * override left with no effect (pool cap, not paused) is removed.
 */
export function setLoadBalancerAccountOverride(
  settings: LoadBalancerSettings,
  poolId: string,
  instanceId: ProviderInstanceId,
  patch: LoadBalancerAccountOverridePatch | null,
): LoadBalancerSettings {
  return mapPool(settings, poolId, (pool) => {
    if (!pool.instanceIds.includes(instanceId)) return pool;
    const { [instanceId]: current, ...others } = pool.accountOverrides ?? {};
    let capPercent = current?.capPercent;
    let paused = current?.paused;
    if (patch !== null) {
      if (patch.capPercent !== undefined) capPercent = patch.capPercent ?? undefined;
      if (patch.paused !== undefined) paused = patch.paused;
    }
    const next: LoadBalancerAccountOverride = {
      ...(patch !== null && capPercent !== undefined ? { capPercent } : {}),
      ...(patch !== null && paused === true ? { paused: true } : {}),
    };
    const accountOverrides: Record<string, LoadBalancerAccountOverride> = { ...others };
    if (Object.keys(next).length > 0) accountOverrides[instanceId] = next;
    return {
      ...pool,
      accountOverrides: accountOverrides as NonNullable<LoadBalancerPool["accountOverrides"]>,
    };
  });
}

/**
 * Providers a pool can fall back to: any other provider with at least one enabled account, in
 * candidate order. The pool's current fallback provider stays listed even when its accounts
 * were turned off, so the select can still show it.
 */
export function listFallbackProviders(
  candidates: ReadonlyArray<LoadBalancerCandidate>,
  pool: Pick<LoadBalancerPool, "provider" | "fallbackProvider">,
): ReadonlyArray<ProviderKind> {
  const providers: ProviderKind[] = [];
  for (const candidate of candidates) {
    if (candidate.driver === pool.provider || providers.includes(candidate.driver)) continue;
    if (candidate.enabled || candidate.driver === pool.fallbackProvider) {
      providers.push(candidate.driver);
    }
  }
  if (
    pool.fallbackProvider !== undefined &&
    pool.fallbackProvider !== pool.provider &&
    !providers.includes(pool.fallbackProvider)
  ) {
    providers.push(pool.fallbackProvider);
  }
  return providers;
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
