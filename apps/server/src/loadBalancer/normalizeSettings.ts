// FILE: loadBalancer/normalizeSettings.ts
// Purpose: Normalize load balancer settings on write. A pool never mixes providers and never lists
// an account twice, so members whose provider is known to differ from the pool's are dropped.

import type { LoadBalancerSettings, ProviderKind } from "@synara/contracts";

/**
 * Drops pool members whose provider is known to differ from the pool's, and repeated members.
 * `providerOfInstance` returns undefined when the provider cannot be determined; such a member
 * (an instance that is not configured yet) is kept rather than guessed at.
 */
export function normalizeLoadBalancerSettings(
  settings: LoadBalancerSettings,
  providerOfInstance: (instanceId: string) => ProviderKind | undefined,
): LoadBalancerSettings {
  return {
    ...settings,
    pools: settings.pools.map((pool) => {
      const seen = new Set<string>();
      const instanceIds = pool.instanceIds.filter((instanceId) => {
        if (seen.has(instanceId)) return false;
        seen.add(instanceId);
        const provider = providerOfInstance(instanceId);
        return provider === undefined || provider === pool.provider;
      });
      return { ...pool, instanceIds };
    }),
  };
}
