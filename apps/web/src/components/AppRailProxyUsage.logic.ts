// FILE: AppRailProxyUsage.logic.ts
// Purpose: Pure rules for the CLI proxy's accounts as app rail usage rings: their stored ids,
//          which ones show before the user chooses, and the ring rows each account draws.
// Layer: App shell presentation logic (no React)

import type { CliProxyAccount, CliProxyProviderGroup, ProviderKind } from "@synara/contracts";

import type { RailUsageRingRow } from "./AppRailUsage.logic";
import {
  accountGauges,
  cliProxyProviderPresentation,
} from "./settings/cliProxy/cliProxyUsage.logic";

/** Proxy providers whose accounts get a ring before the user picks any. */
const DEFAULT_RAIL_PROXY_PROVIDERS: ReadonlySet<ProviderKind> = new Set(["claudeAgent"]);

export interface RailProxyAccount {
  /** Stored selection id: `cliproxy:<provider>:<account id>`. */
  readonly key: string;
  readonly group: Pick<CliProxyProviderGroup, "provider" | "providerKind">;
  readonly providerName: string;
  readonly account: CliProxyAccount;
}

export function railProxyAccountKey(provider: string, accountId: string): string {
  return `cliproxy:${provider}:${accountId}`;
}

/** Every proxy account, in the proxy's provider and account order. */
export function getRailProxyAccounts(
  providers: ReadonlyArray<CliProxyProviderGroup>,
): ReadonlyArray<RailProxyAccount> {
  return providers.flatMap((group) => {
    const { name } = cliProxyProviderPresentation(group);
    return group.accounts.map((account) => ({
      key: railProxyAccountKey(group.provider, account.id),
      group: { provider: group.provider, providerKind: group.providerKind },
      providerName: name,
      account,
    }));
  });
}

/**
 * Until proxy rings are chosen in the rail's menu: every Claude account the proxy holds.
 * Synara reaches them through one proxy-backed Claude account whose ring cannot tell them
 * apart, so these are the accounts the rail would otherwise never show. Other proxy
 * providers stay in the overview card and can be added from the menu.
 */
export function railProxySelection(
  selected: ReadonlyArray<string> | null | undefined,
  available: ReadonlyArray<RailProxyAccount>,
): ReadonlyArray<string> {
  return (
    selected ??
    available
      .filter(
        ({ group }) =>
          group.providerKind !== undefined && DEFAULT_RAIL_PROXY_PROVIDERS.has(group.providerKind),
      )
      .map(({ key }) => key)
  );
}

/** Stored selection → unique proxy accounts the proxy still reports, in selection order. */
export function resolveRailProxyAccounts(
  selected: ReadonlyArray<string>,
  available: ReadonlyArray<RailProxyAccount>,
): ReadonlyArray<RailProxyAccount> {
  const byKey = new Map(available.map((account) => [account.key, account]));
  return [...new Set(selected)].flatMap((key) => {
    const account = byKey.get(key);
    return account ? [account] : [];
  });
}

export interface RailProxyUsageRows {
  /** The account windows, named like Synara's own rows so the ring picks them the same way. */
  readonly rows: ReadonlyArray<RailUsageRingRow>;
  /** The tightest window, used when the account reports neither 5h nor week. */
  readonly primaryRow: RailUsageRingRow | null;
  /** Signed out, turned off, or nothing reported: the ring stays, dimmed and empty. */
  readonly unavailable: boolean;
}

/** A proxy account's used-percent limits → the remaining-quota rows a rail ring draws. */
export function railProxyUsageRows(account: CliProxyAccount): RailProxyUsageRows {
  const gauges = accountGauges(account);
  const rows: RailUsageRingRow[] = gauges.map((gauge) => ({
    id: gauge.label === "5h" ? "5h" : gauge.label === "Weekly" ? "weekly" : gauge.window,
    label: gauge.label,
    remainingPercent: 100 - gauge.percent,
  }));
  const tightest = gauges.reduce<(typeof gauges)[number] | null>(
    (best, gauge) => (best === null || gauge.percent > best.percent ? gauge : best),
    null,
  );
  const primaryRow =
    tightest === null
      ? null
      : { id: "peak", label: tightest.label, remainingPercent: 100 - tightest.percent };
  return {
    rows,
    primaryRow,
    unavailable:
      account.state === "disabled" || account.state === "needs-sign-in" || primaryRow === null,
  };
}
