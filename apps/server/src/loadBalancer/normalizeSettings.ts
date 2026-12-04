// FILE: loadBalancer/normalizeSettings.ts
// Purpose: Normalize load balancer settings on write. A pool never mixes providers and never lists
// an account twice, so members whose provider is known to differ from the pool's are dropped.
// Pool fields an older client does not know (account overrides, fallback) are kept from the
// stored settings, and fallback fields that cannot work are cleared.

import type { LoadBalancerPool, LoadBalancerSettings, ProviderKind } from "@synara/contracts";

/** Pool keys added after the first load balancer release; older clients never send them. */
const LATER_POOL_KEYS = [
  "accountOverrides",
  "fallback",
  "fallbackProvider",
  "fallbackInstanceId",
] as const satisfies ReadonlyArray<keyof LoadBalancerPool>;

/**
 * A pool written by a client that predates account overrides and fallback carries none of their
 * keys. Copy them from the stored pool with the same id so that client cannot wipe them. A pool
 * that carries any of them comes from a client that knows them all, so its absent keys mean
 * "cleared" (for example, the fallback's default account).
 */
function withStoredLaterKeys(
  pool: LoadBalancerPool,
  stored: LoadBalancerPool | undefined,
): LoadBalancerPool {
  if (stored === undefined || LATER_POOL_KEYS.some((key) => key in pool)) return pool;
  const copied: {
    -readonly [K in (typeof LATER_POOL_KEYS)[number]]?: LoadBalancerPool[K];
  } = {};
  if (stored.accountOverrides !== undefined) copied.accountOverrides = stored.accountOverrides;
  if (stored.fallback !== undefined) copied.fallback = stored.fallback;
  if (stored.fallbackProvider !== undefined) copied.fallbackProvider = stored.fallbackProvider;
  if (stored.fallbackInstanceId !== undefined) {
    copied.fallbackInstanceId = stored.fallbackInstanceId;
  }
  return { ...pool, ...copied };
}

function normalizePool(
  pool: LoadBalancerPool,
  providerOfInstance: (instanceId: string) => ProviderKind | undefined,
): LoadBalancerPool {
  const seen = new Set<string>();
  const instanceIds = pool.instanceIds.filter((instanceId) => {
    if (seen.has(instanceId)) return false;
    seen.add(instanceId);
    const provider = providerOfInstance(instanceId);
    return provider === undefined || provider === pool.provider;
  });
  const {
    accountOverrides,
    fallback,
    fallbackProvider,
    fallbackInstanceId,
    ...rest
  }: LoadBalancerPool = pool;
  const next: LoadBalancerPool = { ...rest, instanceIds };
  const mutable = next as {
    -readonly [K in keyof LoadBalancerPool]: LoadBalancerPool[K];
  };

  // Overrides only describe accounts that are still pool members.
  if (accountOverrides !== undefined) {
    const members = new Set<string>(instanceIds);
    mutable.accountOverrides = Object.fromEntries(
      Object.entries(accountOverrides).filter(([instanceId]) => members.has(instanceId)),
    ) as NonNullable<LoadBalancerPool["accountOverrides"]>;
  }

  // A pool never falls back to its own provider.
  const target = fallbackProvider === pool.provider ? undefined : fallbackProvider;
  if (target !== undefined) mutable.fallbackProvider = target;
  if (fallback !== undefined) {
    mutable.fallback = fallback === "provider" && target === undefined ? "none" : fallback;
  }
  // The fallback account must be an account of the fallback provider. An account whose provider
  // cannot be determined yet is kept, like pool members.
  if (fallbackInstanceId !== undefined && target !== undefined) {
    const driver = providerOfInstance(fallbackInstanceId);
    if (driver === undefined || driver === target) {
      mutable.fallbackInstanceId = fallbackInstanceId;
    }
  }
  return next;
}

/**
 * Normalizes the load balancer settings about to be stored.
 *
 * - Drops pool members whose provider is known to differ from the pool's, and repeated members.
 *   `providerOfInstance` returns undefined when the provider cannot be determined; such a member
 *   (an instance that is not configured yet) is kept rather than guessed at.
 * - Keeps the stored overrides and fallback of a pool written by an older client (see
 *   `withStoredLaterKeys`).
 * - Drops overrides for accounts that left the pool, turns a "provider" fallback without a
 *   usable provider (none, or the pool's own) into "none", and drops a fallback account that
 *   belongs to another provider.
 */
export function normalizeLoadBalancerSettings(
  next: LoadBalancerSettings,
  previous: LoadBalancerSettings | undefined,
  providerOfInstance: (instanceId: string) => ProviderKind | undefined,
): LoadBalancerSettings {
  const storedById = new Map((previous?.pools ?? []).map((pool) => [pool.id, pool] as const));
  return {
    ...next,
    pools: next.pools.map((pool) =>
      normalizePool(withStoredLaterKeys(pool, storedById.get(pool.id)), providerOfInstance),
    ),
  };
}
