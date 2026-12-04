// FILE: AppRailUsage.tsx
// Purpose: Provider usage rings at the bottom of the app rail, above Help: the provider glyph inside a
//          remaining-quota ring, a hover card with every limit, click opens Settings → Usage.
// Layer: App shell component
// Depends on: the shared provider-usage menu model and panel content, so the rail reads the
//             same numbers as the chat header chip, the Environment panel, and Settings.

import { DEFAULT_SERVER_SETTINGS_VIEW, type ServerProviderUsageSnapshot } from "@synara/contracts";
import { deriveProviderInstances } from "@synara/shared/providerInstances";
import { useQuery } from "@tanstack/react-query";

import { useAppSettings, type RailUsageWindow } from "~/appSettings";
import {
  serverAllProviderUsageQueryOptions,
  serverSettingsQueryOptions,
} from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";

import {
  getRailProxyAccounts,
  railProxySelection,
  resolveRailProxyAccounts,
} from "./AppRailProxyUsage.logic";
import { AppRailProxyUsageRing } from "./AppRailProxyUsageRing";
import {
  getRailUsageAccounts,
  railUsageSelection,
  resolveRailUsageAccounts,
  selectRailUsageRows,
  toggleRailUsageAccount,
  type RailUsageAccount,
} from "./AppRailUsage.logic";
import { AppRailUsageRingCard } from "./AppRailUsageRingCard";
import { resolveEnvironmentProviderUsageSummary } from "./chat/environment/EnvironmentUsageSection.logic";
import { ProviderAccountDot } from "./ProviderAccountMark";
import { AppRailUsageOverview } from "./AppRailUsageOverview";
import { ProviderIcon } from "./ProviderIcon";
import { useCliProxy } from "./settings/cliProxy/useCliProxy";
import { hasCliProxyAccounts } from "./settings/cliProxy/cliProxyUsage.logic";
import { useProviderUsageMenuModel } from "./ProviderUsageMenuControl";
import { ProviderUsagePanelContent } from "./ProviderUsagePanelContent";
import { ComposerPickerMenuPopup } from "./chat/ComposerPickerMenuPopup";
import { IconButton } from "./ui/icon-button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";
import { PlusIcon } from "~/lib/icons";
import { CliProxyProviderIcon } from "./settings/cliProxy/CliProxyProviderIcon";
import { useTranslation } from "~/i18n";

function AppRailUsageRing({
  account,
  snapshot,
  window,
  loaded,
  onOpenUsageSettings,
}: {
  account: RailUsageAccount;
  snapshot: ServerProviderUsageSnapshot | undefined;
  window: RailUsageWindow;
  loaded: boolean;
  onOpenUsageSettings: () => void;
}) {
  const { t } = useTranslation();

  const { instance, label } = account;
  const provider = instance.driver;
  const model = useProviderUsageMenuModel(provider, {
    instanceId: instance.instanceId,
    providerSnapshot: snapshot ?? null,
  });

  // A chosen account without usage (failed, signed out, or nothing reported) keeps a dimmed,
  // empty ring whose card says why, so it never silently vanishes.
  const empty = model.rows.length === 0 && model.usageLines.length === 0;
  const unavailable =
    snapshot?.status === "error" || snapshot?.status === "needs-auth" || (loaded && empty);
  if (!unavailable && empty) {
    return null;
  }

  const summary = resolveEnvironmentProviderUsageSummary(
    {
      providerName: label,
      rows: model.rows,
      snapshot,
      hasUsageLines: model.usageLines.length > 0,
    },
    t,
  );
  return (
    <AppRailUsageRingCard
      rows={selectRailUsageRows(model.rows, model.primaryRow, window)}
      ariaLabel={t("common:openUsageSettings", { value0: summary.ariaLabel })}
      onClick={onOpenUsageSettings}
      glyph={
        <>
          <ProviderIcon
            provider={provider}
            className={cn("size-full", unavailable && "opacity-50")}
          />
          <ProviderAccountDot
            accentColor={instance.raw.accentColor}
            always={account.dotted}
            className="absolute -top-0.5 -right-1 size-1.5 ring-0"
          />
        </>
      }
      header={
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-ui font-medium text-foreground">{label}</span>
          {snapshot?.planName ? (
            <span className="shrink-0 text-ui-sm text-muted-foreground">{snapshot.planName}</span>
          ) : null}
        </div>
      }
    >
      <ProviderUsagePanelContent
        provider={provider}
        rateLimits={model.rateLimits}
        usageLines={model.usageLines}
        notice={model.notice}
        emptyMessage={model.emptyMessage}
        isLoading={model.isLoading}
        resetCredits={model.resetCredits}
        resetCreditsSurface="popover"
        showTitle={false}
      />
    </AppRailUsageRingCard>
  );
}

/** Sits above Help: a ring per selected account, with the windows chosen in Settings → Usage. */
export function AppRailUsage({
  onOpenUsageSettings,
  onOpenProxySettings,
  deferUsage = false,
}: {
  onOpenUsageSettings: () => void;
  /** Opens Settings → Accounts → CLI Proxy; without it the overview card has no gear. */
  onOpenProxySettings?: (() => void) | undefined;
  deferUsage?: boolean;
}) {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const settingsQuery = useQuery(serverSettingsQueryOptions());
  const available = getRailUsageAccounts(
    deriveProviderInstances(settingsQuery.data ?? DEFAULT_SERVER_SETTINGS_VIEW),
    settings.disabledProviders,
    t,
  );
  const accounts = resolveRailUsageAccounts(
    railUsageSelection(settings.railUsageInstanceIds, available),
    available,
  );
  // The overview card appears only once the CLI proxy answers with accounts.
  const cliProxy = useCliProxy();
  const showOverview = hasCliProxyAccounts(cliProxy.usage);
  const otherUsage = useQuery(
    serverAllProviderUsageQueryOptions({
      enabled:
        !deferUsage &&
        (showOverview || accounts.some(({ instance }) => instance.driver !== "antigravity")),
      scope: "other",
    }),
  );
  const antigravityUsage = useQuery(
    serverAllProviderUsageQueryOptions({
      enabled: !deferUsage && accounts.some(({ instance }) => instance.driver === "antigravity"),
      scope: "antigravity",
    }),
  );

  const selected = railUsageSelection(settings.railUsageInstanceIds, available);
  // The proxy's own accounts, so a login Synara reaches only through the proxy still gets a ring.
  const proxyAvailable =
    showOverview && cliProxy.usage ? getRailProxyAccounts(cliProxy.usage.providers) : [];
  const proxySelected = railProxySelection(settings.railProxyAccountIds, proxyAvailable);
  const proxyAccounts = resolveRailProxyAccounts(proxySelected, proxyAvailable);

  return (
    <div className="flex max-h-[45vh] shrink-0 flex-col items-center gap-1 overflow-x-hidden overflow-y-auto">
      {accounts.map((account) => (
        <AppRailUsageRing
          key={account.instance.instanceId}
          account={account}
          snapshot={(account.instance.driver === "antigravity"
            ? antigravityUsage.data
            : otherUsage.data
          )?.find(
            (entry) =>
              entry.provider === account.instance.driver &&
              (entry.instanceId ?? entry.provider) === account.instance.instanceId,
          )}
          window={settings.railUsageWindow}
          loaded={
            account.instance.driver === "antigravity"
              ? antigravityUsage.isFetched
              : otherUsage.isFetched
          }
          onOpenUsageSettings={onOpenUsageSettings}
        />
      ))}
      {proxyAccounts.map((entry) => (
        <AppRailProxyUsageRing
          key={entry.key}
          entry={entry}
          window={settings.railUsageWindow}
          onOpen={onOpenProxySettings ?? onOpenUsageSettings}
        />
      ))}
      {showOverview && cliProxy.usage ? (
        <AppRailUsageOverview
          accounts={available}
          snapshots={otherUsage.data}
          proxyProviders={cliProxy.usage.providers}
          onOpenUsageSettings={onOpenUsageSettings}
          onOpenProxySettings={onOpenProxySettings}
        />
      ) : null}
      <Menu modal={false}>
        <MenuTrigger
          render={
            <IconButton
              variant="ghost"
              size="icon-xs"
              label="Choose usage rings"
              tooltip="Choose usage rings"
              tooltipSide="right"
              className="shrink-0 text-muted-foreground"
            >
              <PlusIcon className="size-3.5" />
            </IconButton>
          }
        />
        <ComposerPickerMenuPopup align="end" side="right" className="w-56 min-w-56">
          {available.map(({ instance, label }) => (
            <MenuCheckboxItem
              key={instance.instanceId}
              checked={selected.includes(instance.instanceId)}
              closeOnClick={false}
              onCheckedChange={(checked) =>
                updateSettings({
                  railUsageInstanceIds: toggleRailUsageAccount(
                    selected,
                    instance.instanceId,
                    checked,
                  ),
                })
              }
            >
              <span className="flex items-center gap-2">
                <ProviderIcon provider={instance.driver} className="size-3.5 shrink-0" />
                <span className="truncate">{label}</span>
              </span>
            </MenuCheckboxItem>
          ))}
          {proxyAvailable.length > 0 ? (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>{t("settings:cliProxy_title")}</MenuGroupLabel>
                {proxyAvailable.map(({ key, group, account }) => (
                  <MenuCheckboxItem
                    key={key}
                    checked={proxySelected.includes(key)}
                    closeOnClick={false}
                    onCheckedChange={(checked) =>
                      updateSettings({
                        railProxyAccountIds: toggleRailUsageAccount(proxySelected, key, checked),
                      })
                    }
                  >
                    <span className="flex items-center gap-2">
                      <CliProxyProviderIcon group={group} className="size-3.5 shrink-0" />
                      <span className="truncate">{account.label}</span>
                    </span>
                  </MenuCheckboxItem>
                ))}
              </MenuGroup>
            </>
          ) : null}
        </ComposerPickerMenuPopup>
      </Menu>
    </div>
  );
}
