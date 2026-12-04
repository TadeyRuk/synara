// FILE: cliProxy/instanceUsage.ts
// Purpose: Gives the load balancer usage for provider accounts that run through the CLI proxy.
//          Synara cannot read those logins itself, so each account names its proxy login in
//          `CLIPROXY_ACCOUNT` and the proxy's own usage numbers stand in for it.
// Layer: Pure mapping (no IO)

import type {
  CliProxyAccount,
  CliProxyProviderGroup,
  ProviderKind,
  ServerProviderUsageSnapshot,
} from "@synara/contracts";
import type { ResolvedProviderInstance } from "@synara/shared/providerInstances";

import { readCliProxyAccount } from "../provider/cliProxyModelPrefix.ts";

const NOT_USABLE_STATES: ReadonlySet<CliProxyAccount["state"]> = new Set([
  "limited",
  "disabled",
  "needs-sign-in",
]);

function findAccount(
  groups: ReadonlyArray<CliProxyProviderGroup>,
  provider: ProviderKind,
  wanted: string,
): CliProxyAccount | undefined {
  const needle = wanted.toLowerCase();
  for (const group of groups) {
    if (group.providerKind !== provider) continue;
    const account = group.accounts.find(
      (candidate) =>
        candidate.id.toLowerCase() === needle || candidate.label.toLowerCase() === needle,
    );
    if (account) return account;
  }
  return undefined;
}

/**
 * One usage snapshot per instance that names a proxy login in `CLIPROXY_ACCOUNT` and whose login
 * the proxy reports. A login that is limited, turned off, or signed out counts as full (100%) so
 * the balancer never sends new work to it.
 */
export function cliProxyInstanceUsageSnapshots(input: {
  readonly provider: ProviderKind;
  readonly instances: ReadonlyArray<Pick<ResolvedProviderInstance, "instanceId" | "environment">>;
  readonly groups: ReadonlyArray<CliProxyProviderGroup>;
  readonly nowIso: string;
}): ReadonlyArray<ServerProviderUsageSnapshot> {
  const snapshots: ServerProviderUsageSnapshot[] = [];
  for (const instance of input.instances) {
    const wanted = readCliProxyAccount(instance.environment);
    if (wanted === undefined) continue;
    const account = findAccount(input.groups, input.provider, wanted);
    if (account === undefined) continue;
    const limits = NOT_USABLE_STATES.has(account.state)
      ? [{ window: "proxy", usedPercent: 100 }]
      : account.limits.map((limit) => ({
          window: limit.window,
          ...(limit.usedPercent !== undefined ? { usedPercent: limit.usedPercent } : {}),
          ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
          ...(limit.windowDurationMins !== undefined
            ? { windowDurationMins: limit.windowDurationMins }
            : {}),
        }));
    snapshots.push({
      provider: input.provider,
      instanceId: instance.instanceId,
      updatedAt: input.nowIso,
      limits,
      usageLines: [],
      source: "cli-proxy",
      status: "ok",
    });
  }
  return snapshots;
}
