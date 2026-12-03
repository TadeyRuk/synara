// FILE: CliProxySettingsView.tsx
// Purpose: Settings → Accounts → CLI Proxy. Turns the proxy on, holds its address and keys, and
//          shows every account the proxy reports, grouped by the provider the proxy names, with
//          each one's state and 5 hour / week usage lines. New providers and accounts added in
//          the proxy appear here on their own.
// Layer: Settings UI
// Exports: CliProxySettingsView, CliProxyStatusLine

import { useTranslation } from "~/i18n";
import {
  ChevronLeftIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  MinusSignIcon,
  RefreshCwIcon,
  TerminalIcon,
  type LucideIcon,
} from "~/lib/icons";
import { cn } from "~/lib/utils";

import { Button } from "../../ui/button";
import { Switch } from "../../ui/switch";
import {
  SettingsCard,
  SettingsEmptyState,
  SettingsRow,
  SettingsSectionShell,
} from "../SettingsPanelPrimitives";
import { CliProxyProviderGroupSection } from "./CliProxyAccountRows";
import { CliProxyTextField } from "./CliProxyTextField";
import {
  cliProxySummaryKind,
  countCliProxyAccounts,
  type CliProxySummaryKind,
} from "./cliProxyUsage.logic";
import { useCliProxy, type CliProxyState } from "./useCliProxy";

const SUMMARY_ICON: Record<CliProxySummaryKind, LucideIcon> = {
  off: MinusSignIcon,
  connected: CircleCheckIcon,
  "needs-key": CircleAlertIcon,
  unreachable: CircleAlertIcon,
  error: CircleAlertIcon,
};

/** "Connected · 3 providers · 5 accounts", "Needs usage key", "Can't reach proxy" or "Off". */
export function CliProxyStatusLine({
  proxy,
  className,
}: {
  proxy: Pick<CliProxyState, "settings" | "usage" | "loading">;
  className?: string;
}) {
  const { t } = useTranslation();
  const kind = cliProxySummaryKind(proxy.settings.enabled, proxy.usage?.status);
  const Icon = SUMMARY_ICON[kind];
  const providers = proxy.usage?.providers ?? [];
  let text: string;
  switch (kind) {
    case "connected":
      text = t("settings:cliProxy_statusConnected", {
        providers: t("settings:cliProxy_providerCount", { count: providers.length }),
        accounts: t("settings:cliProxy_accountCount", {
          count: countCliProxyAccounts(providers),
        }),
      });
      break;
    case "needs-key":
      text = t("settings:cliProxy_statusNeedsKey");
      break;
    case "unreachable":
      text = t("settings:cliProxy_statusUnreachable");
      break;
    case "error":
      text = t("settings:cliProxy_statusError");
      break;
    case "off":
      text =
        proxy.settings.enabled && proxy.loading
          ? t("settings:cliProxy_statusConnecting")
          : t("settings:cliProxy_statusOff");
      break;
  }
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1.5 text-ui-sm text-muted-foreground",
        className,
      )}
    >
      <Icon
        className={cn("size-3.5 shrink-0", kind === "connected" && "text-foreground")}
        aria-hidden
      />
      <span className="truncate">{text}</span>
    </span>
  );
}

export function CliProxySettingsView({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  const proxy = useCliProxy();
  const { settings, usage, update } = proxy;
  const providers = usage?.providers ?? [];
  const showAccounts = settings.enabled && usage?.status === "ok";
  const addressInvalid = !/^https?:\/\/\S+$/i.test(settings.baseUrl);

  return (
    <div className="space-y-6">
      <Button type="button" size="xs" variant="ghost" className="-ml-2" onClick={onBack}>
        <ChevronLeftIcon className="size-3.5" />
        {t("settings:accounts_back")}
      </Button>

      <header className="flex items-start justify-between gap-3 px-2">
        <div className="flex min-w-0 flex-col items-start gap-1">
          <h2 className="text-ui-lg font-semibold text-foreground">
            {t("settings:cliProxy_title")}
          </h2>
          <CliProxyStatusLine proxy={proxy} />
        </div>
        <Switch
          checked={settings.enabled}
          disabled={!proxy.ready}
          onCheckedChange={(checked) => void update({ enabled: Boolean(checked) })}
          aria-label={t("settings:cliProxy_enable")}
        />
      </header>

      <SettingsSectionShell title="settings:cliProxy_connection">
        <SettingsCard>
          <SettingsRow
            title="settings:cliProxy_address"
            description="settings:cliProxy_addressDescription"
            control={
              <CliProxyTextField
                id="cli-proxy-address"
                label={t("settings:cliProxy_address")}
                value={settings.baseUrl}
                placeholder="http://127.0.0.1:8317"
                invalid={addressInvalid}
                onCommit={(next) => update({ baseUrl: next })}
              />
            }
          />
          <SettingsRow
            title="settings:cliProxy_apiKey"
            description="settings:cliProxy_apiKeyDescription"
            control={
              <CliProxyTextField
                id="cli-proxy-api-key"
                label={t("settings:cliProxy_apiKey")}
                secret
                configured={settings.apiKeyConfigured}
                placeholder={t("settings:cliProxy_keyNotSet")}
                onCommit={(next) => update({ apiKey: next })}
              />
            }
          />
          <SettingsRow
            title="settings:cliProxy_usageKey"
            description="settings:cliProxy_usageKeyDescription"
            control={
              <CliProxyTextField
                id="cli-proxy-usage-key"
                label={t("settings:cliProxy_usageKey")}
                secret
                configured={settings.managementKeyConfigured}
                placeholder={t("settings:cliProxy_keyNotSet")}
                onCommit={(next) => update({ managementKey: next })}
              />
            }
          />
        </SettingsCard>
      </SettingsSectionShell>

      {settings.enabled ? (
        <div className="flex items-center justify-between gap-2 px-2">
          <span className="min-w-0 truncate text-ui-sm text-muted-foreground">
            {usage?.status && usage.status !== "ok" && usage.detail ? usage.detail : ""}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={proxy.refreshing}
            onClick={() => void proxy.refresh()}
          >
            <RefreshCwIcon className={cn("size-3.5", proxy.refreshing && "animate-spin")} />
            {t("settings:cliProxy_refresh")}
          </Button>
        </div>
      ) : null}

      {showAccounts && providers.length === 0 ? (
        <SettingsEmptyState>{t("settings:cliProxy_noAccounts")}</SettingsEmptyState>
      ) : null}
      {showAccounts
        ? providers.map((group) => (
            <CliProxyProviderGroupSection key={group.provider} group={group} />
          ))
        : null}

      {showAccounts ? (
        <p className="flex items-center gap-1.5 px-2 text-ui-sm text-muted-foreground">
          <TerminalIcon className="size-3 shrink-0" aria-hidden />
          {t("settings:cliProxy_footnote")}
        </p>
      ) : null}
    </div>
  );
}
