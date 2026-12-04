// FILE: useLoadBalancerAccounts.ts
// Purpose: Everything the load balancer surfaces need to know about accounts on this computer:
//          each account's label and accent, its live status, its usage snapshot, its tightest
//          usage window and that window's reset, and which accounts are usable right now.
//          Shared by Settings › Load balancer and the in-chat limit prompt.
// Layer: Web hook
// Exports: useLoadBalancerAccounts, LoadBalancerAccount, LoadBalancerAccounts

import {
  DEFAULT_SERVER_SETTINGS_VIEW,
  type LoadBalancerSettings,
  type ProviderInstanceId,
  type ServerProviderStatus,
  type ServerProviderUsageSnapshot,
} from "@synara/contracts";
import { tightestUsedPercent } from "@synara/shared/loadBalancer";
import { deriveProviderInstances } from "@synara/shared/providerInstances";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useAppSettings } from "~/appSettings";
import { useProviderStatusesForLocalConfig } from "~/hooks/useProviderStatusesForLocalConfig";
import { useTranslation } from "~/i18n";
import { isProviderUsable, providerStatusesByInstance } from "~/lib/providerAvailability";
import {
  serverAllProviderUsageQueryOptions,
  serverSettingsQueryOptions,
} from "~/lib/serverReactQuery";

import type { LoadBalancerCandidate } from "./loadBalancerPools";

export interface LoadBalancerAccount extends LoadBalancerCandidate {
  readonly label: string;
  readonly accentColor: string | undefined;
  readonly isDefault: boolean;
}

export interface LoadBalancerAccounts {
  /** The stored load balancer settings (Settings draws its own optimistic copy). */
  readonly settings: LoadBalancerSettings;
  readonly accounts: ReadonlyMap<ProviderInstanceId, LoadBalancerAccount>;
  readonly candidates: ReadonlyArray<LoadBalancerAccount>;
  readonly statusByInstance: ReadonlyMap<string, ServerProviderStatus>;
  readonly usageByInstance: ReadonlyMap<string, ServerProviderUsageSnapshot>;
  /** Tightest-window used percent per account; absent when no window reports one. */
  readonly usagePercentByInstance: ReadonlyMap<string, number>;
  /** When the tightest window resets, per account (ISO); absent when unknown. */
  readonly resetAtByInstance: ReadonlyMap<string, string>;
  /** Enabled accounts whose provider is installed and signed in (the server's "usable"). */
  readonly availableInstanceIds: ReadonlySet<string>;
}

/** The reset of the account's tightest window: the one the load balancer measures. */
function tightestResetAt(snapshot: ServerProviderUsageSnapshot): string | undefined {
  let tightest: { usedPercent: number; resetsAt: string } | undefined;
  for (const limit of snapshot.limits) {
    if (typeof limit.usedPercent !== "number" || !limit.resetsAt) continue;
    if (!tightest || limit.usedPercent > tightest.usedPercent) {
      tightest = { usedPercent: limit.usedPercent, resetsAt: limit.resetsAt };
    }
  }
  return tightest?.resetsAt;
}

export function useLoadBalancerAccounts(): LoadBalancerAccounts {
  const { t } = useTranslation();
  const { settings: appSettings } = useAppSettings();
  const serverSettings = useQuery(serverSettingsQueryOptions());
  const statuses = useProviderStatusesForLocalConfig();
  const usageQuery = useQuery(serverAllProviderUsageQueryOptions());

  const statusByInstance = useMemo(() => providerStatusesByInstance(statuses), [statuses]);

  const accounts = useMemo(
    () =>
      new Map<ProviderInstanceId, LoadBalancerAccount>(
        deriveProviderInstances(serverSettings.data ?? DEFAULT_SERVER_SETTINGS_VIEW).map(
          (instance) => [
            instance.instanceId,
            {
              instanceId: instance.instanceId,
              driver: instance.driver,
              enabled: instance.enabled && !appSettings.disabledProviders.includes(instance.driver),
              accentColor: instance.raw.accentColor,
              isDefault: instance.isDefault,
              label:
                instance.isDefault && !instance.raw.displayName?.trim()
                  ? t("settings:defaultProviderAccount")
                  : instance.displayName,
            },
          ],
        ),
      ),
    [appSettings.disabledProviders, serverSettings.data, t],
  );
  const candidates = useMemo(() => [...accounts.values()], [accounts]);

  const usage = useMemo(() => {
    const usageByInstance = new Map<string, ServerProviderUsageSnapshot>();
    const usagePercentByInstance = new Map<string, number>();
    const resetAtByInstance = new Map<string, string>();
    for (const snapshot of usageQuery.data ?? []) {
      const instanceId = snapshot.instanceId ?? snapshot.provider;
      usageByInstance.set(instanceId, snapshot);
      const percent = tightestUsedPercent(snapshot.limits);
      if (percent !== undefined) usagePercentByInstance.set(instanceId, percent);
      const resetAt = tightestResetAt(snapshot);
      if (resetAt) resetAtByInstance.set(instanceId, resetAt);
    }
    return { usageByInstance, usagePercentByInstance, resetAtByInstance };
  }, [usageQuery.data]);

  const availableInstanceIds = useMemo(() => {
    const available = new Set<string>();
    for (const account of candidates) {
      const status = statusByInstance.get(account.instanceId);
      // Mirrors the server's isUsableStatus: an erroring provider takes no new work.
      if (account.enabled && isProviderUsable(status) && status?.status !== "error") {
        available.add(account.instanceId);
      }
    }
    return available;
  }, [candidates, statusByInstance]);

  return {
    settings: serverSettings.data?.loadBalancer ?? DEFAULT_SERVER_SETTINGS_VIEW.loadBalancer,
    accounts,
    candidates,
    statusByInstance,
    ...usage,
    availableInstanceIds,
  };
}
