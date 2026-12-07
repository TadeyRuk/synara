// FILE: AppRailProxyUsageRing.tsx
// Purpose: One CLI proxy account as an app rail usage ring: the provider glyph with a proxy
//          mark inside the same remaining-quota ring Synara's own accounts use, and a hover
//          card with the account's state and the windows it reported.
// Layer: App shell component

import type { RailUsageWindow } from "~/appSettings";
import { useTranslation } from "~/i18n";
import { ChipIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";

import type { RailProxyAccount } from "./AppRailProxyUsage.logic";
import { railProxyUsageRows } from "./AppRailProxyUsage.logic";
import { selectRailUsageRows } from "./AppRailUsage.logic";
import { AppRailUsageRingCard } from "./AppRailUsageRingCard";
import { CliProxyAccountRow } from "./settings/cliProxy/CliProxyAccountRows";
import { CliProxyProviderIcon } from "./settings/cliProxy/CliProxyProviderIcon";

export function AppRailProxyUsageRing({
  entry,
  window,
  onOpen,
}: {
  entry: RailProxyAccount;
  window: RailUsageWindow;
  /** Opens CLI proxy settings, or Settings → Usage when the rail has no proxy route. */
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const { account, group, providerName } = entry;
  const { rows, primaryRow, unavailable } = railProxyUsageRows(account);
  const throughProxy = t("settings:cliProxy_throughProxy");

  return (
    <AppRailUsageRingCard
      rows={unavailable ? [] : selectRailUsageRows(rows, primaryRow, window)}
      ariaLabel={t("common:openProxyUsageRing", {
        account: account.label,
        provider: providerName,
      })}
      onClick={onOpen}
      glyph={
        <>
          <CliProxyProviderIcon
            group={group}
            className={cn("size-full", unavailable && "opacity-50")}
          />
          <span title={throughProxy} className="absolute -right-1.5 -bottom-1 flex">
            <ChipIcon className="size-2 text-muted-foreground" aria-hidden />
          </span>
        </>
      }
      header={
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-ui font-medium text-foreground">{providerName}</span>
          <span className="flex shrink-0 items-center gap-1 text-ui-sm text-muted-foreground">
            <ChipIcon className="size-3" aria-hidden />
            {throughProxy}
          </span>
        </div>
      }
    >
      <div className="-mx-3">
        <CliProxyAccountRow account={account} />
      </div>
    </AppRailUsageRingCard>
  );
}
