// FILE: useCliProxy.ts
// Purpose: Read the CLI proxy's settings and usage, and edit its settings.
// Layer: Server settings + usage hook behind Settings → Accounts → CLI Proxy and the usage popover

import {
  DEFAULT_SERVER_SETTINGS_VIEW,
  type CliProxySettings,
  type CliProxySettingsPatch,
  type ServerGetCliProxyUsageResult,
} from "@synara/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";

import { toastManager } from "~/components/ui/toast";
import { useTranslation } from "~/i18n";
import {
  cliProxyUsageQueryOptions,
  fetchCliProxyUsage,
  serverQueryKeys,
  serverSettingsQueryOptions,
} from "~/lib/serverReactQuery";
import { ensureNativeApi } from "~/nativeApi";

export interface CliProxyState {
  readonly settings: CliProxySettings;
  /** Server settings have loaded. */
  readonly ready: boolean;
  /** The proxy's answer; undefined while it is off or not yet fetched. */
  readonly usage: ServerGetCliProxyUsageResult | undefined;
  readonly loading: boolean;
  readonly refreshing: boolean;
  /** Reads the proxy again, bypassing the server's cache. */
  readonly refresh: () => Promise<void>;
  /** Saves part of the settings; keys are written to the server's secret store. */
  readonly update: (patch: CliProxySettingsPatch) => Promise<boolean>;
}

/** `enabled: false` reads the settings only, for surfaces that are closed. */
export function useCliProxy(input: { enabled?: boolean } = {}): CliProxyState {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery(serverSettingsQueryOptions());
  const settings = settingsQuery.data?.cliProxy ?? DEFAULT_SERVER_SETTINGS_VIEW.cliProxy;
  const usageQuery = useQuery(
    cliProxyUsageQueryOptions({ enabled: (input.enabled ?? true) && settings.enabled }),
  );
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const fresh = await fetchCliProxyUsage({ forceRefresh: true });
      queryClient.setQueryData(serverQueryKeys.cliProxyUsage(), fresh);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: t("settings:cliProxy_couldNotRefresh"),
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setRefreshing(false);
    }
  }, [queryClient, t]);

  const update = useCallback(
    async (patch: CliProxySettingsPatch) => {
      try {
        const saved = await ensureNativeApi().server.updateSettings({ cliProxy: patch });
        queryClient.setQueryData(serverQueryKeys.settings(), saved);
        // A new address, key or switch changes what the proxy answers.
        await queryClient.invalidateQueries({ queryKey: serverQueryKeys.cliProxyUsage() });
        return true;
      } catch (error) {
        toastManager.add({
          type: "error",
          title: t("settings:cliProxy_couldNotSave"),
          description: error instanceof Error ? error.message : undefined,
        });
        return false;
      }
    },
    [queryClient, t],
  );

  return {
    settings,
    ready: settingsQuery.data !== undefined,
    usage: settings.enabled ? usageQuery.data : undefined,
    loading: settings.enabled && usageQuery.isPending,
    refreshing,
    refresh,
    update,
  };
}
