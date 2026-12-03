// FILE: useLoadBalancerSettings.ts
// Purpose: Read and edit this computer's load balancer (pools of interchangeable accounts).
// Layer: Server settings hook behind Settings → Usage → Load balancer

import type { LoadBalancerSettings } from "@synara/contracts";
import { DEFAULT_SERVER_SETTINGS_VIEW } from "@synara/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { toastManager } from "~/components/ui/toast";
import { useTranslation } from "~/i18n";
import { serverQueryKeys, serverSettingsQueryOptions } from "~/lib/serverReactQuery";
import { ensureNativeApi } from "~/nativeApi";

export interface LoadBalancerSettingsState {
  /** The settings to draw: edits not yet confirmed by the server show immediately. */
  readonly value: LoadBalancerSettings;
  /** Server settings have loaded. */
  readonly ready: boolean;
  /**
   * Applies an edit to the latest value. The patch replaces the whole object, so edits
   * are sent one at a time and rapid ones (a slider drag) collapse to the newest.
   */
  readonly edit: (change: (current: LoadBalancerSettings) => LoadBalancerSettings) => void;
}

export function useLoadBalancerSettings(): LoadBalancerSettingsState {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const settings = useQuery(serverSettingsQueryOptions());
  const [optimistic, setOptimistic] = useState<LoadBalancerSettings | null>(null);
  // Mirrors `optimistic` synchronously so two edits in one tick both build on the latest.
  const latestRef = useRef<LoadBalancerSettings | null>(null);
  const queuedRef = useRef<LoadBalancerSettings | null>(null);
  const inFlightRef = useRef(false);

  const serverValue = settings.data?.loadBalancer ?? DEFAULT_SERVER_SETTINGS_VIEW.loadBalancer;

  const flush = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      while (queuedRef.current !== null) {
        const next = queuedRef.current;
        queuedRef.current = null;
        const saved = await ensureNativeApi().server.updateSettings({ loadBalancer: next });
        queryClient.setQueryData(serverQueryKeys.settings(), saved);
      }
      latestRef.current = null;
      setOptimistic(null);
    } catch (error) {
      queuedRef.current = null;
      latestRef.current = null;
      setOptimistic(null);
      toastManager.add({
        type: "error",
        title: t("settings:couldNotUpdateLoadBalancer"),
        description: error instanceof Error ? error.message : undefined,
      });
      await queryClient
        .invalidateQueries({ queryKey: serverQueryKeys.settings() })
        .catch(() => undefined);
    } finally {
      inFlightRef.current = false;
    }
  }, [queryClient, t]);

  const edit = useCallback(
    (change: (current: LoadBalancerSettings) => LoadBalancerSettings) => {
      const current = latestRef.current ?? serverValue;
      const next = change(current);
      if (next === current) return;
      latestRef.current = next;
      queuedRef.current = next;
      setOptimistic(next);
      void flush();
    },
    [flush, serverValue],
  );

  return {
    value: optimistic ?? serverValue,
    ready: settings.data !== undefined,
    edit,
  };
}
