// FILE: CliProxyAccountRows.tsx
// Purpose: One CLI proxy provider's group on the proxy detail page: a header with its glyph,
//          name and account count, and a row per account with its state and the windows it reported.
// Layer: Settings UI
// Exports: CliProxyProviderGroupSection, CliProxyAccountRow

import type { CliProxyAccount, CliProxyProviderGroup } from "@synara/contracts";

import { useAppSettings } from "~/appSettings";
import { useTranslation } from "~/i18n";
import {
  CalendarIcon,
  ClockIcon,
  Key01Icon,
  MinusSignIcon,
  PauseOutlineIcon,
  SparklesIcon,
  TriangleAlertIcon,
  UsersIcon,
  ZapIcon,
  type LucideIcon,
} from "~/lib/icons";
import { rateLimitWindowDisplayLabel } from "~/lib/rateLimits";
import { cn } from "~/lib/utils";
import {
  SETTINGS_PANEL_SECTION_CLASS_NAME,
  SETTINGS_SECTION_LABEL_CLASS_NAME,
} from "~/settingsPanelStyles";

import { UsageLineGauge } from "../../UsageProgressTrack";
import { SettingsCard } from "../SettingsPanelPrimitives";
import { CliProxyProviderIcon } from "./CliProxyProviderIcon";
import {
  accountGauges,
  CLI_PROXY_STATE_ICON,
  cliProxyProviderPresentation,
  formatCliProxyReset,
  type AccountGauge,
  type CliProxyStateIcon,
} from "./cliProxyUsage.logic";

const STATE_ICON_COMPONENT: Record<CliProxyStateIcon, LucideIcon> = {
  bolt: ZapIcon,
  pause: PauseOutlineIcon,
  sparkle: SparklesIcon,
  warning: TriangleAlertIcon,
  minus: MinusSignIcon,
  key: Key01Icon,
};

const STATE_LABEL_KEY = {
  serving: "settings:cliProxy_stateServing",
  ready: "settings:cliProxy_stateReady",
  unused: "settings:cliProxy_stateUnused",
  limited: "settings:cliProxy_stateLimited",
  disabled: "settings:cliProxy_stateDisabled",
  "needs-sign-in": "settings:cliProxy_stateNeedsSignIn",
} as const satisfies Record<CliProxyAccount["state"], string>;

function isPeriodWindow(gauge: AccountGauge): boolean {
  return gauge.label === "Weekly" || gauge.label === "Credits" || gauge.label === "Daily";
}

function CliProxyGauge({
  icon: Icon,
  name,
  gauge,
}: {
  icon: LucideIcon;
  name: string;
  gauge: AccountGauge | null;
}) {
  const { settings } = useAppSettings();
  const reset = gauge ? formatCliProxyReset(gauge.resetsAt, settings.timestampFormat) : "";
  const caption = gauge ? (reset ? `${name} · ${reset}` : name) : name;
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span className="flex items-center gap-1.5 text-ui-xs text-muted-foreground">
        <Icon className="size-3 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{caption}</span>
        <span className={cn("tabular-nums", gauge ? "font-medium text-foreground" : "")}>
          {gauge ? `${Math.round(gauge.percent)}%` : "—"}
        </span>
      </span>
      <UsageLineGauge label={name} percent={gauge?.percent} />
    </span>
  );
}

export function CliProxyAccountRow({ account }: { account: CliProxyAccount }) {
  const { t } = useTranslation();
  const gauges = accountGauges(account);
  const StateIcon = STATE_ICON_COMPONENT[CLI_PROXY_STATE_ICON[account.state]];
  const columns = gauges.length > 1 ? "grid-cols-2" : "grid-cols-1";
  return (
    <div className="flex min-h-13 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
      <span className="flex min-w-0 flex-1 basis-40 flex-col">
        <span className="truncate text-ui text-foreground" title={account.label}>
          {account.label}
        </span>
        <span className="flex items-center gap-1 text-ui-xs text-muted-foreground">
          <StateIcon className="size-3 shrink-0" aria-hidden />
          {t(STATE_LABEL_KEY[account.state])}
        </span>
      </span>
      <span className={cn("grid min-w-0 flex-1 basis-64 gap-3.5", columns)}>
        {gauges.length === 0 ? (
          <CliProxyGauge icon={ClockIcon} name={t("settings:cliProxy_notUsedYet")} gauge={null} />
        ) : (
          gauges.map((gauge) => (
            <CliProxyGauge
              key={`${gauge.window}:${gauge.label}`}
              icon={isPeriodWindow(gauge) ? CalendarIcon : ClockIcon}
              name={rateLimitWindowDisplayLabel(gauge.label, t)}
              gauge={gauge}
            />
          ))
        )}
      </span>
    </div>
  );
}

export function CliProxyProviderGroupSection({ group }: { group: CliProxyProviderGroup }) {
  const { t } = useTranslation();
  const { name } = cliProxyProviderPresentation(group);
  const { accounts } = group;
  return (
    <section aria-label={name} className={SETTINGS_PANEL_SECTION_CLASS_NAME}>
      <div className="flex items-center gap-2">
        <CliProxyProviderIcon group={group} className="size-3.5 shrink-0 text-muted-foreground" />
        <h3 className={cn(SETTINGS_SECTION_LABEL_CLASS_NAME, "flex-1 px-0")}>{name}</h3>
        <span
          className="flex items-center gap-1 text-ui-xs text-muted-foreground"
          title={t("settings:cliProxy_accountCount", { count: accounts.length })}
        >
          <UsersIcon className="size-3" aria-hidden />
          {accounts.length}
        </span>
      </div>
      <SettingsCard>
        {accounts.map((account) => (
          <CliProxyAccountRow key={account.id} account={account} />
        ))}
      </SettingsCard>
    </section>
  );
}
