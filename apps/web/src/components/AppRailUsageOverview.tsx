// FILE: AppRailUsageOverview.tsx
// Purpose: The rail's usage overview card: one section per provider, Synara's own accounts and the
//          CLI proxy's accounts together, each row with two thin usage lines (5 hour on top,
//          week below) and its busiest window as a percentage. Long sections fold into "N more".
// Layer: App shell component
// Exports: AppRailUsageOverview (rail button + hover card), UsageOverviewCard

import type { CliProxyProviderGroup, ServerProviderUsageSnapshot } from "@synara/contracts";
import { resolveProviderUsageSummary } from "~/hooks/useProviderUsageSummary";
import { useMemo, useState } from "react";

import { useTranslation } from "~/i18n";
import {
  ArrowRightIcon,
  CalendarIcon,
  ChipIcon,
  ClockIcon,
  SettingsIcon,
  ZapIcon,
} from "~/lib/icons";
import { deriveProviderUsageDisplayRows } from "~/lib/providerUsageDisplay";
import { cn } from "~/lib/utils";

import { appRailButtonClassName } from "./AppRail";
import type { RailUsageAccount } from "./AppRailUsage.logic";
import { ProviderIcon } from "./ProviderIcon";
import {
  buildUsagePopoverSections,
  foldRows,
  USAGE_HIGH_PERCENT,
  limitsFromRateLimitRows,
  type UsagePopoverOwnAccount,
  type UsagePopoverRow,
  type UsagePopoverSection,
} from "./settings/cliProxy/cliProxyUsage.logic";
import {
  SIDEBAR_HOVER_CARD_POPUP_PROPS,
  SIDEBAR_HOVER_CARD_TRIGGER_PROPS,
} from "./sidebarHoverCardStyles";
import { APP_TOOLTIP_SURFACE_CLASS_NAME } from "./chat/composerPickerStyles";
import { DisclosureChevron } from "./ui/DisclosureChevron";
import { DisclosureRegion } from "./ui/DisclosureRegion";
import { IconButton } from "./ui/icon-button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "./ui/preview-card";
import { UsageLineGauge } from "./UsageProgressTrack";

function SectionGlyph({ section }: { section: UsagePopoverSection }) {
  return section.providerKind ? (
    <ProviderIcon provider={section.providerKind} className="size-3 shrink-0" />
  ) : (
    <ChipIcon className="size-3 shrink-0" aria-hidden />
  );
}

function UsageOverviewRow({ row }: { row: UsagePopoverRow }) {
  const { t } = useTranslation();
  const high = row.peak !== null && row.peak >= USAGE_HIGH_PERCENT;
  return (
    <div className="flex min-h-9 items-center gap-2.5 rounded-md px-2 py-1">
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="truncate text-ui-sm text-foreground" title={row.name}>
          {row.name}
        </span>
        {row.state === "serving" ? (
          <ZapIcon
            className="size-3 shrink-0 text-muted-foreground"
            aria-label={t("settings:cliProxy_stateServing")}
          />
        ) : null}
        {row.source === "proxy" ? (
          <span title={t("settings:cliProxy_throughProxy")} className="shrink-0">
            <ArrowRightIcon
              className="size-3 text-muted-foreground"
              aria-label={t("settings:cliProxy_throughProxy")}
            />
          </span>
        ) : null}
      </span>
      <span className="flex w-24 shrink-0 flex-col gap-[3px]">
        <UsageLineGauge
          label={t("settings:cliProxy_fiveHourUsed")}
          percent={row.gauges.fiveHour?.percent}
        />
        <UsageLineGauge
          label={t("settings:cliProxy_weekUsed")}
          percent={row.gauges.week?.percent}
        />
      </span>
      <span
        className={cn(
          "w-10 shrink-0 text-right text-ui-xs tabular-nums",
          high ? "font-semibold text-foreground" : "text-muted-foreground",
        )}
      >
        {row.peak === null ? "—" : `${Math.round(row.peak)}%`}
      </span>
    </div>
  );
}

function UsageOverviewSection({ section }: { section: UsagePopoverSection }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { shown, hiddenCount } = foldRows(section.rows);
  const hidden = section.rows.slice(shown.length);
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-1.5 px-2 py-1 text-ui-xs font-medium text-muted-foreground">
        <SectionGlyph section={section} />
        <span className="flex-1 truncate">{section.name}</span>
        <span className="font-normal tabular-nums">{section.rows.length}</span>
      </div>
      {shown.map((row) => (
        <UsageOverviewRow key={row.id} row={row} />
      ))}
      {hiddenCount > 0 ? (
        <>
          <DisclosureRegion open={open}>
            {hidden.map((row) => (
              <UsageOverviewRow key={row.id} row={row} />
            ))}
          </DisclosureRegion>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
            className="ml-2 flex h-7 items-center gap-1.5 self-start rounded-md px-2 text-ui-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <DisclosureChevron open={open} className="size-3" />
            {open
              ? t("settings:cliProxy_showLess")
              : t("settings:cliProxy_moreCount", { count: hiddenCount })}
          </button>
        </>
      ) : null}
    </div>
  );
}

export function UsageOverviewCard({
  sections,
  onOpenProxySettings,
}: {
  sections: ReadonlyArray<UsagePopoverSection>;
  onOpenProxySettings?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex max-h-[70vh] flex-col">
      <div className="flex items-center gap-3 px-3 pt-2.5 pb-1.5">
        <h2 className="flex-1 text-ui font-medium text-foreground">{t("chat:general_usage")}</h2>
        <span
          className="flex items-center gap-1 text-ui-xs text-muted-foreground"
          title={t("settings:cliProxy_topLine")}
        >
          <ClockIcon className="size-3" aria-hidden />
          {t("settings:cliProxy_fiveHourShort")}
        </span>
        <span
          className="flex items-center gap-1 text-ui-xs text-muted-foreground"
          title={t("settings:cliProxy_bottomLine")}
        >
          <CalendarIcon className="size-3" aria-hidden />
          {t("settings:cliProxy_weekShort")}
        </span>
        {onOpenProxySettings ? (
          <IconButton
            variant="ghost"
            size="icon-xs"
            label={t("settings:cliProxy_open")}
            onClick={onOpenProxySettings}
          >
            <SettingsIcon className="size-3.5" />
          </IconButton>
        ) : null}
      </div>
      <div className="flex flex-col gap-2 overflow-y-auto px-1 pb-2">
        {sections.map((section) => (
          <UsageOverviewSection key={section.key} section={section} />
        ))}
      </div>
    </div>
  );
}

/**
 * A rail button whose hover card lists every account with usage: Synara's own, and the CLI
 * proxy's merged into each provider's section.
 */
export function AppRailUsageOverview({
  accounts,
  snapshots,
  proxyProviders,
  onOpenUsageSettings,
  onOpenProxySettings,
}: {
  accounts: ReadonlyArray<RailUsageAccount>;
  snapshots: ReadonlyArray<ServerProviderUsageSnapshot> | undefined;
  proxyProviders: ReadonlyArray<CliProxyProviderGroup>;
  onOpenUsageSettings: () => void;
  onOpenProxySettings?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const sections = useMemo(() => {
    const own: UsagePopoverOwnAccount[] = [];
    for (const { instance } of accounts) {
      const snapshot = snapshots?.find(
        (entry) =>
          entry.provider === instance.driver &&
          (entry.instanceId ?? entry.provider) === instance.instanceId,
      );
      if (!snapshot) continue;
      const summary = resolveProviderUsageSummary({
        provider: instance.driver,
        accountRateLimits: [],
        authoritativeLiveSnapshot: snapshot,
      });
      const limits = limitsFromRateLimitRows(deriveProviderUsageDisplayRows(summary.rateLimits, t));
      own.push({
        id: instance.instanceId,
        name:
          instance.isDefault && !instance.raw.displayName?.trim()
            ? t("settings:defaultProviderAccount")
            : instance.displayName,
        providerKind: instance.driver,
        limits,
      });
    }
    return buildUsagePopoverSections({ own, proxy: proxyProviders });
  }, [accounts, proxyProviders, snapshots, t]);

  return (
    <PreviewCard>
      <PreviewCardTrigger
        {...SIDEBAR_HOVER_CARD_TRIGGER_PROPS}
        render={
          <button
            type="button"
            aria-label={t("settings:cliProxy_overviewLabel")}
            className={cn(
              appRailButtonClassName(false),
              "relative flex shrink-0 items-center justify-center",
            )}
            onClick={onOpenUsageSettings}
          />
        }
      >
        <ChipIcon className="size-4" aria-hidden />
      </PreviewCardTrigger>
      <PreviewCardPopup
        {...SIDEBAR_HOVER_CARD_POPUP_PROPS}
        align="end"
        sideOffset={6}
        className={cn(APP_TOOLTIP_SURFACE_CLASS_NAME, "w-80")}
      >
        <UsageOverviewCard sections={sections} onOpenProxySettings={onOpenProxySettings} />
      </PreviewCardPopup>
    </PreviewCard>
  );
}
