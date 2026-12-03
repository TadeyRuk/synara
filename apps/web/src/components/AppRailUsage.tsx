import { rateLimitWindowDisplayLabel } from "~/lib/rateLimits";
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

import { appRailButtonClassName } from "./AppRail";
import {
  railUsageRingTone,
  getRailUsageAccounts,
  railUsageSelection,
  resolveRailUsageAccounts,
  selectRailUsageRows,
  toggleRailUsageAccount,
  type RailUsageAccount,
  type RailUsageRingTone,
} from "./AppRailUsage.logic";
import { resolveEnvironmentProviderUsageSummary } from "./chat/environment/EnvironmentUsageSection.logic";
import { ProviderAccountDot } from "./ProviderAccountMark";
import { AppRailUsageOverview } from "./AppRailUsageOverview";
import { ProviderIcon } from "./ProviderIcon";
import { useCliProxy } from "./settings/cliProxy/useCliProxy";
import { hasCliProxyAccounts } from "./settings/cliProxy/cliProxyUsage.logic";
import { useProviderUsageMenuModel } from "./ProviderUsageMenuControl";
import { ProviderUsagePanelContent } from "./ProviderUsagePanelContent";
import {
  SIDEBAR_HOVER_CARD_POPUP_PROPS,
  SIDEBAR_HOVER_CARD_SURFACE_CLASS_NAME,
  SIDEBAR_HOVER_CARD_TRIGGER_PROPS,
} from "./sidebarHoverCardStyles";
import { ComposerPickerMenuPopup } from "./chat/ComposerPickerMenuPopup";
import { IconButton } from "./ui/icon-button";
import { Menu, MenuCheckboxItem, MenuTrigger } from "./ui/menu";
import { PlusIcon } from "~/lib/icons";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "./ui/preview-card";
import { StatusChip } from "./ui/status-chip";
import { useTranslation } from "~/i18n";

// Every ring uses the same scale, so its colour alone says how much is left.
const RING_TONE_CLASS_NAME: Record<RailUsageRingTone, { stroke: string; dot: string }> = {
  healthy: { stroke: "stroke-emerald-500", dot: "bg-emerald-500" },
  fair: { stroke: "stroke-yellow-500", dot: "bg-yellow-500" },
  low: { stroke: "stroke-orange-500", dot: "bg-orange-500" },
  critical: { stroke: "stroke-red-500", dot: "bg-red-500" },
};

// Geometry in px inside the rail's 36px button. Two tracks take a larger box, thinner
// strokes and a smaller glyph, so the tracks keep a 2.25px gap and the glyph clears the
// inner one.
const SINGLE_RING = { size: 28, stroke: 2.5, svgClassName: "size-7", iconClassName: "size-3.5" };
const DOUBLE_RING = { size: 34, stroke: 2.25, svgClassName: "size-8.5", iconClassName: "size-3" };
const RING_SPACING = 4.5;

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
  const rings = selectRailUsageRows(model.rows, model.primaryRow, window).map((row) => ({
    row,
    tone: RING_TONE_CLASS_NAME[railUsageRingTone(row.remainingPercent)],
  }));
  const ring = rings.length > 1 ? DOUBLE_RING : SINGLE_RING;
  const outerRadius = (ring.size - ring.stroke) / 2;

  return (
    <PreviewCard>
      <PreviewCardTrigger
        {...SIDEBAR_HOVER_CARD_TRIGGER_PROPS}
        render={
          <button
            type="button"
            aria-label={t("common:openUsageSettings", { value0: summary.ariaLabel })}
            className={cn(
              appRailButtonClassName(false),
              "relative flex shrink-0 items-center justify-center",
            )}
            onClick={onOpenUsageSettings}
          />
        }
      >
        <svg
          viewBox={`0 0 ${ring.size} ${ring.size}`}
          className={cn("-rotate-90", ring.svgClassName)}
          fill="none"
          aria-hidden
        >
          {rings.length === 0 ? (
            <circle
              cx={ring.size / 2}
              cy={ring.size / 2}
              r={outerRadius}
              strokeWidth={ring.stroke}
              className="stroke-current opacity-15"
            />
          ) : null}
          {rings.map(({ row, tone }, index) => (
            <g key={row.id}>
              <circle
                cx={ring.size / 2}
                cy={ring.size / 2}
                r={outerRadius - index * RING_SPACING}
                strokeWidth={ring.stroke}
                className="stroke-current opacity-15"
              />
              {row.remainingPercent > 0 ? (
                <circle
                  cx={ring.size / 2}
                  cy={ring.size / 2}
                  r={outerRadius - index * RING_SPACING}
                  strokeWidth={ring.stroke}
                  strokeLinecap="round"
                  pathLength={100}
                  strokeDasharray={`${row.remainingPercent} 100`}
                  className={cn(
                    "transition-[stroke-dasharray] duration-500 motion-reduce:transition-none",
                    tone.stroke,
                  )}
                />
              ) : null}
            </g>
          ))}
        </svg>
        <span className={cn("absolute flex", ring.iconClassName)}>
          <ProviderIcon
            provider={provider}
            className={cn("size-full", unavailable && "opacity-50")}
          />
          <ProviderAccountDot
            accentColor={instance.raw.accentColor}
            always={account.dotted}
            className="absolute -top-0.5 -right-1 size-1.5 ring-0"
          />
        </span>
      </PreviewCardTrigger>
      <PreviewCardPopup
        {...SIDEBAR_HOVER_CARD_POPUP_PROPS}
        // The rings sit at the rail's foot, so the card grows upward from them.
        align="end"
        sideOffset={6}
        className={SIDEBAR_HOVER_CARD_SURFACE_CLASS_NAME}
      >
        <div className="space-y-2 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-ui font-medium text-foreground">{label}</span>
            {snapshot?.planName ? (
              <span className="shrink-0 text-ui-sm text-muted-foreground">{snapshot.planName}</span>
            ) : null}
          </div>
          {rings.length > 1 ? (
            <div className="flex items-center gap-3 text-muted-foreground">
              {rings.map(({ row, tone }, index) => (
                <StatusChip key={row.id} dotClassName={tone.dot}>
                  {rateLimitWindowDisplayLabel(row.label, t)} ·{" "}
                  {index === 0 ? t("common:outer") : t("common:inner")}
                </StatusChip>
              ))}
            </div>
          ) : null}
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
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}

/** Sits above Help: a ring per selected account, with the windows chosen in Settings → Usage. */
export function AppRailUsage({
  onOpenUsageSettings,
  onOpenProxySettings,
}: {
  onOpenUsageSettings: () => void;
  /** Opens Settings → Accounts → CLI Proxy; without it the overview card has no gear. */
  onOpenProxySettings?: (() => void) | undefined;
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
      enabled: showOverview || accounts.some(({ instance }) => instance.driver !== "antigravity"),
      scope: "other",
    }),
  );
  const antigravityUsage = useQuery(
    serverAllProviderUsageQueryOptions({
      enabled: accounts.some(({ instance }) => instance.driver === "antigravity"),
      scope: "antigravity",
    }),
  );

  const selected = railUsageSelection(settings.railUsageInstanceIds, available);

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
        </ComposerPickerMenuPopup>
      </Menu>
    </div>
  );
}
