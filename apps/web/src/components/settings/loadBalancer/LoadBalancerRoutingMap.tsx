// FILE: LoadBalancerRoutingMap.tsx
// Purpose: Settings › Load balancer › Routing: a live map of where new work goes. Work sources
//          (new chats, agents; automations are not balanced) feed pools, pools feed accounts,
//          and accounts fall back to another provider or to a per-chat pick. Edges are drawn in
//          one aria-hidden SVG measured from the nodes; every state is also written as text.
// Layer: Settings UI
// Exports: LoadBalancerRoutingMap
// Built new: nothing in the app draws a node graph; nodes reuse ProviderAccountAvatar,
//            ProviderIcon, UsageProgressTrack, StatusDot and Badge.

import {
  PROVIDER_DISPLAY_NAMES,
  type LoadBalancerPool,
  type ProviderInstanceId,
} from "@synara/contracts";
import type { PoolAccountDescription } from "@synara/shared/loadBalancer";
import { type ReactNode, useLayoutEffect, useMemo, useState } from "react";

import { useAppSettings } from "~/appSettings";
import { type ContainerSize, useContainerSize } from "~/hooks/useContainerSize";
import { useNowMs } from "~/hooks/useNowMs";
import { useTranslation } from "~/i18n";
import {
  BotIcon,
  ChatBubbleIcon,
  ClockIcon,
  CursorClickIcon,
  HandoffIcon,
  TriangleAlertIcon,
} from "~/lib/icons";
import { formatRateLimitResetTime } from "~/lib/rateLimits";
import { cn } from "~/lib/utils";

import { ProviderAccountAvatar } from "../../ProviderAccountMark";
import { ProviderIcon } from "../../ProviderIcon";
import { Badge } from "../../ui/badge";
import { StatusDot } from "../../ui/status-chip";
import { UsageProgressTrack } from "../../UsageProgressTrack";
import {
  deriveRoutingMap,
  layoutRoutingEdges,
  ROUTING_EDGE_STYLES,
  ROUTING_SOURCE_NODE_IDS,
  routingAccountNodeId,
  routingFallbackNodeId,
  routingPoolNodeId,
  type RoutingEdgeLayout,
  type RoutingFallback,
  type RoutingNodeBox,
  type RoutingPool,
} from "./loadBalancerRoutingMap.logic";
import type { LoadBalancerAccounts } from "./useLoadBalancerAccounts";

const NODE_ATTRIBUTE = "data-routing-node";
const RESET_REFRESH_MS = 60_000;

const NODE_CLASS_NAME = "rounded-xl border border-border bg-background px-3 py-2.5 shadow-xs/5";
const TILE_CLASS_NAME =
  "flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground";

type AccountTone = "receiving" | "over" | "limited" | "idle";

function accountTone(state: PoolAccountDescription["state"]): AccountTone {
  if (state === "receiving") return "receiving";
  if (state === "limited") return "limited";
  if (state === "over-cap") return "over";
  return "idle";
}

const TONE_TEXT_CLASS_NAME: Record<AccountTone, string> = {
  receiving: "text-success",
  over: "text-warning",
  limited: "text-destructive",
  idle: "text-muted-foreground",
};
const TONE_FILL_CLASS_NAME: Record<AccountTone, string> = {
  receiving: "bg-success",
  over: "bg-warning",
  limited: "bg-destructive",
  idle: "bg-muted-foreground/50",
};

function sameBoxes(
  left: ReadonlyMap<string, RoutingNodeBox>,
  right: ReadonlyMap<string, RoutingNodeBox>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, box] of left) {
    const other = right.get(key);
    if (
      !other ||
      other.left !== box.left ||
      other.top !== box.top ||
      other.width !== box.width ||
      other.height !== box.height
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Measures every node inside `container` relative to it, whenever the container resizes (one
 * ResizeObserver, debounced) or what the nodes say changes.
 */
function useRoutingNodeBoxes(
  container: HTMLElement | null,
  layoutKey: string,
): { boxes: ReadonlyMap<string, RoutingNodeBox>; size: ContainerSize | null } {
  const size = useContainerSize(container, { debounceMs: 60 });
  const [boxes, setBoxes] = useState<ReadonlyMap<string, RoutingNodeBox>>(() => new Map());
  useLayoutEffect(() => {
    if (!container) return;
    const origin = container.getBoundingClientRect();
    const next = new Map<string, RoutingNodeBox>();
    for (const node of container.querySelectorAll<HTMLElement>(`[${NODE_ATTRIBUTE}]`)) {
      const id = node.getAttribute(NODE_ATTRIBUTE);
      if (!id) continue;
      const rect = node.getBoundingClientRect();
      next.set(id, {
        left: rect.left - origin.left,
        top: rect.top - origin.top,
        width: rect.width,
        height: rect.height,
      });
    }
    setBoxes((current) => (sameBoxes(current, next) ? current : next));
  }, [container, layoutKey, size]);
  return { boxes, size };
}

export function LoadBalancerRoutingMap({
  pools,
  data,
}: {
  pools: ReadonlyArray<LoadBalancerPool>;
  data: LoadBalancerAccounts;
}) {
  const { t } = useTranslation();
  const map = useMemo(
    () =>
      deriveRoutingMap({
        pools,
        usageByInstanceId: data.usagePercentByInstance,
        availableInstanceIds: data.availableInstanceIds,
      }),
    [data.availableInstanceIds, data.usagePercentByInstance, pools],
  );
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  // Node text changes height; re-measure whenever what the nodes say changes.
  const layoutKey = useMemo(() => JSON.stringify(map.pools), [map.pools]);
  const { boxes, size } = useRoutingNodeBoxes(container, layoutKey);
  const edges = useMemo(() => layoutRoutingEdges(map.edges, boxes), [boxes, map.edges]);

  const activePool = map.fallbackActivePool;
  const subtitle =
    activePool && activePool.fallback?.kind === "provider"
      ? t("settings:loadBalancer_routingFallbackActive", {
          provider: PROVIDER_DISPLAY_NAMES[activePool.pool.provider],
          fallback: PROVIDER_DISPLAY_NAMES[activePool.fallback.provider],
        })
      : t("settings:loadBalancer_routingNow");
  const hasFallbackColumn = map.pools.some((entry) => entry.fallback !== null);

  return (
    <section
      aria-labelledby="load-balancer-routing-title"
      className="overflow-hidden rounded-xl border border-border bg-muted/20"
      data-testid="load-balancer-routing-map"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-3 py-2.5">
        <h3 id="load-balancer-routing-title" className="text-ui font-medium text-foreground">
          {t("settings:loadBalancer_routing")}
        </h3>
        <span className="text-ui-sm text-muted-foreground" aria-live="polite">
          {subtitle}
        </span>
        <span className="flex-1" />
        <LegendItem state="receiving" label={t("settings:loadBalancer_legendReceiving")} />
        <LegendItem state="standby" label={t("settings:loadBalancer_legendStandby")} />
        {hasFallbackColumn ? (
          <LegendItem state="fallback" label={t("settings:loadBalancer_legendFallback")} />
        ) : null}
      </div>
      <div className="overflow-x-auto">
        <div
          ref={setContainer}
          className={cn(
            "relative grid min-w-[52rem] items-center gap-x-14 gap-y-4 p-4",
            hasFallbackColumn
              ? "grid-cols-[minmax(9rem,1fr)_minmax(11rem,1.2fr)_minmax(13rem,1.4fr)_minmax(11rem,1.2fr)]"
              : "grid-cols-[minmax(9rem,1fr)_minmax(11rem,1.2fr)_minmax(13rem,1.4fr)]",
          )}
        >
          <svg
            aria-hidden
            className="pointer-events-none absolute inset-0"
            width={size?.width ?? 0}
            height={size?.height ?? 0}
          >
            {edges.map((edge) => (
              <RoutingEdgePath key={edge.id} edge={edge} />
            ))}
          </svg>
          <ColumnHeading>{t("settings:loadBalancer_columnSources")}</ColumnHeading>
          <ColumnHeading>{t("settings:loadBalancer_columnPools")}</ColumnHeading>
          <ColumnHeading>{t("settings:loadBalancer_columnAccounts")}</ColumnHeading>
          {hasFallbackColumn ? (
            <ColumnHeading>{t("settings:loadBalancer_columnFallback")}</ColumnHeading>
          ) : null}
          <div
            className="flex flex-col justify-center gap-3 self-stretch"
            style={{ gridColumn: 1, gridRow: `2 / span ${Math.max(1, map.pools.length)}` }}
          >
            <SourceNode
              nodeId={ROUTING_SOURCE_NODE_IDS.newChats}
              icon={<ChatBubbleIcon className="size-4" />}
              label={t("settings:loadBalancer_sourceNewChats")}
              description={t("settings:loadBalancer_sourceNewChatsDescription")}
            />
            <SourceNode
              nodeId={ROUTING_SOURCE_NODE_IDS.agents}
              icon={<BotIcon className="size-4" />}
              label={t("settings:loadBalancer_sourceAgents")}
              description={t("settings:loadBalancer_sourceAgentsDescription")}
            />
            <SourceNode
              nodeId={ROUTING_SOURCE_NODE_IDS.automations}
              icon={<ClockIcon className="size-4" />}
              label={t("settings:loadBalancer_sourceAutomations")}
              description={t("settings:loadBalancer_sourceNotBalanced")}
              muted
            />
          </div>
          {map.pools.map((entry, index) => (
            <PoolBand key={entry.pool.id} entry={entry} row={index + 2} data={data} />
          ))}
        </div>
      </div>
    </section>
  );
}

function ColumnHeading({ children }: { children: ReactNode }) {
  return <span className="row-start-1 text-ui-sm text-muted-foreground">{children}</span>;
}

function LegendItem({
  state,
  label,
}: {
  state: "receiving" | "standby" | "fallback";
  label: string;
}) {
  const style = ROUTING_EDGE_STYLES[state];
  return (
    <span className="inline-flex items-center gap-1.5 text-ui-xs text-muted-foreground">
      <svg aria-hidden width="18" height="4" className="shrink-0">
        <line
          x1="1"
          y1="2"
          x2="17"
          y2="2"
          className={style.className}
          strokeWidth={2}
          strokeDasharray={style.dash === undefined ? undefined : "4 3"}
          strokeLinecap="round"
        />
      </svg>
      {label}
    </span>
  );
}

function RoutingEdgePath({ edge }: { edge: RoutingEdgeLayout }) {
  const style = ROUTING_EDGE_STYLES[edge.state];
  return (
    <path
      d={edge.d}
      fill="none"
      className={cn(style.className, "transition-[stroke,opacity] duration-300")}
      strokeWidth={style.width}
      strokeDasharray={style.dash}
      strokeLinecap="round"
    />
  );
}

function SourceNode({
  nodeId,
  icon,
  label,
  description,
  muted,
}: {
  nodeId: string;
  icon: ReactNode;
  label: string;
  description: string;
  muted?: boolean;
}) {
  return (
    <div
      {...{ [NODE_ATTRIBUTE]: nodeId }}
      className={cn(
        "relative flex items-center gap-2.5 rounded-full border bg-background py-1.5 ps-1.5 pe-3",
        muted ? "border-dashed border-border text-muted-foreground" : "border-border",
      )}
    >
      <span
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-full",
          muted ? "bg-muted/40" : "bg-success/12 text-success",
        )}
      >
        {icon}
      </span>
      <span className="flex min-w-0 flex-col leading-tight">
        <span className="truncate text-ui font-medium">{label}</span>
        <span className="truncate text-ui-xs text-muted-foreground">{description}</span>
      </span>
    </div>
  );
}

function PoolBand({
  entry,
  row,
  data,
}: {
  entry: RoutingPool;
  row: number;
  data: LoadBalancerAccounts;
}) {
  const { t } = useTranslation();
  const { pool } = entry;
  const providerName = PROVIDER_DISPLAY_NAMES[pool.provider];
  const poolName = t("settings:loadBalancer_poolName", { provider: providerName });
  const rule =
    pool.strategy === "spread"
      ? t("settings:loadBalancer_poolRuleSpread")
      : pool.strategy === "adaptive"
        ? t("settings:loadBalancer_poolRuleAdaptive", { percent: pool.capPercent })
        : t("settings:loadBalancer_poolRuleFill", { percent: pool.capPercent });
  const onLimit =
    pool.onLimit === "wait"
      ? t("settings:loadBalancer_onLimitSummaryWait")
      : entry.fallback?.kind === "provider"
        ? t("settings:loadBalancer_onLimitSummarySwitchElse", {
            provider: PROVIDER_DISPLAY_NAMES[entry.fallback.provider],
          })
        : t("settings:loadBalancer_onLimitSummarySwitch");

  return (
    <>
      <div
        {...{ [NODE_ATTRIBUTE]: routingPoolNodeId(pool.id) }}
        className={cn(NODE_CLASS_NAME, "relative flex flex-col gap-2")}
        style={{ gridColumn: 2, gridRow: row }}
      >
        <span className="flex items-center gap-2.5">
          <span className={TILE_CLASS_NAME}>
            <ProviderIcon provider={pool.provider} className="size-4" />
          </span>
          <span className="flex min-w-0 flex-col leading-tight">
            <span className="truncate text-ui font-medium text-foreground">{poolName}</span>
            <span className="truncate text-ui-xs text-muted-foreground">{rule}</span>
          </span>
        </span>
        <span className="flex items-center gap-1.5 text-ui-xs text-muted-foreground">
          <HandoffIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{onLimit}</span>
        </span>
      </div>
      <div className="flex flex-col gap-2" style={{ gridColumn: 3, gridRow: row }}>
        {entry.accounts.map((account) => (
          <AccountNode
            key={account.instanceId}
            poolId={pool.id}
            pool={pool}
            account={account}
            data={data}
          />
        ))}
      </div>
      {entry.fallback ? (
        <div style={{ gridColumn: 4, gridRow: row }}>
          <FallbackNode
            poolId={pool.id}
            poolName={poolName}
            poolProviderName={providerName}
            fallback={entry.fallback}
            data={data}
          />
        </div>
      ) : null}
    </>
  );
}

function AccountNode({
  poolId,
  pool,
  account,
  data,
}: {
  poolId: string;
  pool: LoadBalancerPool;
  account: PoolAccountDescription;
  data: LoadBalancerAccounts;
}) {
  const { t, formatLocale } = useTranslation();
  const { settings } = useAppSettings();
  const resetAt = data.resetAtByInstance.get(account.instanceId);
  const nowMs = useNowMs(resetAt !== undefined, RESET_REFRESH_MS);
  const info = data.accounts.get(account.instanceId as ProviderInstanceId);
  const label = info?.label ?? t("settings:missingAccount");
  const tone = accountTone(account.state);
  const resetMs = resetAt ? Date.parse(resetAt) : Number.NaN;
  const resetTime =
    Number.isFinite(resetMs) && resetMs > nowMs
      ? formatRateLimitResetTime(resetMs, nowMs, formatLocale, settings.timestampFormat)
      : null;
  const usageText =
    account.usage === undefined
      ? null
      : t("settings:loadBalancer_accountUsed", { percent: Math.round(account.usage) });
  const stateText = (() => {
    switch (account.state) {
      case "receiving":
        return t("settings:loadBalancer_accountStateReceiving");
      case "standby":
        return t("settings:loadBalancer_accountStateStandby");
      case "over-cap":
        return t("settings:loadBalancer_accountStateOverCap");
      case "limited":
        return t("settings:loadBalancer_accountStateLimited");
      case "paused":
        return t("settings:loadBalancer_accountStatePaused");
      case "unavailable":
        return t("settings:loadBalancer_accountStateUnavailable");
    }
  })();
  const parts =
    account.state === "limited"
      ? [
          stateText,
          resetTime ? t("settings:loadBalancer_accountResets", { time: resetTime }) : null,
        ]
      : [
          usageText,
          stateText,
          account.state === "over-cap" && resetTime
            ? t("settings:loadBalancer_accountResets", { time: resetTime })
            : null,
        ];

  return (
    <div
      {...{ [NODE_ATTRIBUTE]: routingAccountNodeId(poolId, account.instanceId) }}
      className={cn(
        NODE_CLASS_NAME,
        "relative flex items-center gap-2.5",
        tone === "receiving" && "border-success/45",
        tone === "limited" && "border-destructive/45",
      )}
    >
      <span className="relative shrink-0">
        <ProviderAccountAvatar provider={pool.provider} accentColor={info?.accentColor} />
        <StatusDot
          className={cn(
            "absolute -right-0.5 -bottom-0.5 size-2.5 ring-2 ring-background",
            TONE_FILL_CLASS_NAME[tone],
          )}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-ui font-medium text-foreground">{label}</span>
        <span className={cn("truncate text-ui-xs", TONE_TEXT_CLASS_NAME[tone])}>
          {parts.filter(Boolean).join(" · ")}
        </span>
        <UsageProgressTrack
          label={t("settings:loadBalancer_accountUsageLabel", {
            account: label,
            percent: Math.round(account.usage ?? 0),
            cap: account.cap,
          })}
          remainingPercent={account.usage ?? 0}
          markerPercent={pool.strategy !== "spread" ? account.cap : null}
          className="h-1"
          fillClassName={TONE_FILL_CLASS_NAME[tone]}
          markerClassName="bg-foreground/70"
        />
      </span>
    </div>
  );
}

function FallbackNode({
  poolId,
  poolName,
  poolProviderName,
  fallback,
  data,
}: {
  poolId: string;
  poolName: string;
  poolProviderName: string;
  fallback: RoutingFallback;
  data: LoadBalancerAccounts;
}) {
  const { t } = useTranslation();
  const nodeAttribute = { [NODE_ATTRIBUTE]: routingFallbackNodeId(poolId) };
  if (fallback.kind === "ask") {
    return (
      <div
        {...nodeAttribute}
        className={cn(
          NODE_CLASS_NAME,
          "relative flex flex-col gap-1.5 border-dashed border-[color-mix(in_srgb,var(--color-text-accent)_45%,var(--color-border))]",
        )}
      >
        <span className="flex items-center gap-2.5">
          <span className={cn(TILE_CLASS_NAME, "text-[var(--color-text-accent)]")}>
            <CursorClickIcon className="size-4" />
          </span>
          <span className="flex min-w-0 flex-col leading-tight">
            <span className="truncate text-ui font-medium text-foreground">
              {t("settings:loadBalancer_fallbackAskName")}
            </span>
            <span className="truncate text-ui-xs text-muted-foreground">
              {t("settings:loadBalancer_fallbackAskDescription")}
            </span>
          </span>
        </span>
        <span className="text-ui-xs text-muted-foreground">
          {t("settings:loadBalancer_fallbackAskDetail")}
        </span>
      </div>
    );
  }
  const providerName = PROVIDER_DISPLAY_NAMES[fallback.provider];
  const accountLabel =
    fallback.instanceId !== undefined ? data.accounts.get(fallback.instanceId)?.label : undefined;
  return (
    <div
      {...nodeAttribute}
      className={cn(
        NODE_CLASS_NAME,
        "relative flex flex-col gap-1.5",
        fallback.active
          ? "border-[var(--color-text-accent)]"
          : "border-[color-mix(in_srgb,var(--color-text-accent)_35%,var(--color-border))]",
      )}
    >
      <span className="flex items-center gap-2.5">
        <span className="relative shrink-0">
          <span className={cn(TILE_CLASS_NAME, "text-foreground")}>
            <ProviderIcon provider={fallback.provider} className="size-4" />
          </span>
          <StatusDot
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2.5 ring-2 ring-background",
              fallback.active ? "bg-[var(--color-text-accent)]" : "bg-muted-foreground/50",
            )}
          />
        </span>
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate text-ui font-medium text-foreground">
            {accountLabel ? `${providerName} · ${accountLabel}` : providerName}
          </span>
          <span className="truncate text-ui-xs text-muted-foreground">
            {t("settings:loadBalancer_fallbackFor", { pool: poolName })}
          </span>
        </span>
      </span>
      <span
        className={cn(
          "text-ui-xs",
          fallback.active ? "text-[var(--color-text-accent)]" : "text-muted-foreground",
        )}
      >
        {fallback.active
          ? t("settings:loadBalancer_fallbackReceiving", { provider: poolProviderName })
          : t("settings:loadBalancer_fallbackStandby")}
      </span>
      <Badge variant="warning" size="sm" className="self-start">
        <TriangleAlertIcon aria-hidden />
        {t("settings:loadBalancer_fallbackModelChanges")}
      </Badge>
    </div>
  );
}
