// FILE: loadBalancerRoutingMap.logic.ts
// Purpose: Pure model behind Settings › Load balancer › Routing: which nodes the map shows
//          (work sources, pools, accounts, fallbacks), which edges join them and in what state,
//          and the SVG path of each edge from measured node boxes.
// Layer: Settings logic (no React, no DOM)
// Exports: ROUTING_SOURCE_NODE_IDS, routingPoolNodeId, routingAccountNodeId,
//          routingFallbackNodeId, deriveRoutingMap, routingEdgePath, layoutRoutingEdges,
//          ROUTING_EDGE_STYLES, types

import type { LoadBalancerPool, ProviderInstanceId, ProviderKind } from "@synara/contracts";
import {
  describePoolAccounts,
  resolvePoolFallbackActive,
  selectPoolInstance,
  type PoolAccountDescription,
  type PoolInstanceSelection,
} from "@synara/shared/loadBalancer";

/** Sources that the load balancer routes. Automations keep their account and draw no edge. */
export const ROUTING_SOURCE_NODE_IDS = {
  newChats: "source:new-chats",
  agents: "source:agents",
  automations: "source:automations",
} as const;

const BALANCED_SOURCE_NODE_IDS = [
  ROUTING_SOURCE_NODE_IDS.newChats,
  ROUTING_SOURCE_NODE_IDS.agents,
] as const;

export const routingPoolNodeId = (poolId: string) => `pool:${poolId}`;
export const routingAccountNodeId = (poolId: string, instanceId: string) =>
  `account:${poolId}:${instanceId}`;
export const routingFallbackNodeId = (poolId: string) => `fallback:${poolId}`;

export type RoutingEdgeState =
  /** New work flows along this edge now. */
  | "receiving"
  /** Could carry work but does not right now (standby, over cap, paused, unavailable). */
  | "standby"
  /** The account is at its limit. */
  | "limited"
  /** The pool's fallback, waiting. */
  | "fallback"
  /** The pool's fallback is taking the pool's new work now. */
  | "fallback-active";

export interface RoutingEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly state: RoutingEdgeState;
}

export type RoutingFallback =
  | {
      readonly kind: "provider";
      readonly provider: ProviderKind;
      /** Absent: the provider's default account (balanced by its own pool). */
      readonly instanceId: ProviderInstanceId | undefined;
      readonly active: boolean;
    }
  | { readonly kind: "ask" };

export interface RoutingPool {
  readonly pool: LoadBalancerPool;
  readonly accounts: ReadonlyArray<PoolAccountDescription>;
  readonly selection: PoolInstanceSelection | null;
  /** New work for this pool goes to its fallback provider. */
  readonly fallbackActive: boolean;
  /** Some edge out of this pool carries new work. */
  readonly live: boolean;
  readonly fallback: RoutingFallback | null;
}

export interface RoutingMap {
  readonly pools: ReadonlyArray<RoutingPool>;
  readonly edges: ReadonlyArray<RoutingEdge>;
  /** The first pool whose new work goes to its fallback provider, for the map's subtitle. */
  readonly fallbackActivePool: RoutingPool | null;
}

export interface RoutingMapInput {
  readonly pools: ReadonlyArray<LoadBalancerPool>;
  readonly usageByInstanceId: ReadonlyMap<string, number>;
  readonly availableInstanceIds: Iterable<string>;
}

function poolFallback(pool: LoadBalancerPool, active: boolean): RoutingFallback | null {
  if (pool.fallback === "ask") return { kind: "ask" };
  if (pool.fallback === "provider" && pool.fallbackProvider !== undefined) {
    return {
      kind: "provider",
      provider: pool.fallbackProvider,
      instanceId: pool.fallbackInstanceId,
      active,
    };
  }
  return null;
}

function accountEdgeState(account: PoolAccountDescription): RoutingEdgeState {
  if (account.state === "receiving") return "receiving";
  if (account.state === "limited") return "limited";
  return "standby";
}

/** Nodes and edges of the routing map, in pool order. */
export function deriveRoutingMap(input: RoutingMapInput): RoutingMap {
  const availableInstanceIds = new Set(input.availableInstanceIds);
  const edges: RoutingEdge[] = [];
  const pools = input.pools.map((pool): RoutingPool => {
    const selectionInput = {
      pool,
      usageByInstanceId: input.usageByInstanceId,
      availableInstanceIds,
    };
    const selection = selectPoolInstance(selectionInput);
    const fallbackActive =
      resolvePoolFallbackActive(pool, selection) && pool.fallbackProvider !== undefined;
    const accounts = describePoolAccounts(selectionInput);
    const fallback = poolFallback(pool, fallbackActive);
    // With the fallback taking new work, the over-cap pick no longer receives it.
    const describedAccounts = fallbackActive
      ? accounts.map((account) =>
          account.state === "receiving" ? { ...account, state: "over-cap" as const } : account,
        )
      : accounts;
    const live = fallbackActive || describedAccounts.some((a) => a.state === "receiving");

    const poolNodeId = routingPoolNodeId(pool.id);
    for (const source of BALANCED_SOURCE_NODE_IDS) {
      edges.push({
        id: `${source}->${poolNodeId}`,
        from: source,
        to: poolNodeId,
        state: live ? "receiving" : "standby",
      });
    }
    for (const account of describedAccounts) {
      const accountNodeId = routingAccountNodeId(pool.id, account.instanceId);
      edges.push({
        id: `${poolNodeId}->${accountNodeId}`,
        from: poolNodeId,
        to: accountNodeId,
        state: accountEdgeState(account),
      });
    }
    if (fallback !== null) {
      const fallbackNodeId = routingFallbackNodeId(pool.id);
      const state: RoutingEdgeState = fallbackActive ? "fallback-active" : "fallback";
      const origins =
        describedAccounts.length > 0
          ? describedAccounts.map((account) => routingAccountNodeId(pool.id, account.instanceId))
          : [poolNodeId];
      for (const origin of origins) {
        edges.push({ id: `${origin}->${fallbackNodeId}`, from: origin, to: fallbackNodeId, state });
      }
    }
    return { pool, accounts: describedAccounts, selection, fallbackActive, live, fallback };
  });
  return {
    pools,
    edges,
    fallbackActivePool: pools.find((entry) => entry.fallbackActive) ?? null,
  };
}

/** A node's box relative to the map's own top-left corner. */
export interface RoutingNodeBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

const round = (value: number) => Math.round(value * 10) / 10;

/** A horizontal S-curve from the right middle of `from` to the left middle of `to`. */
export function routingEdgePath(from: RoutingNodeBox, to: RoutingNodeBox): string {
  const x1 = round(from.left + from.width);
  const y1 = round(from.top + from.height / 2);
  const x2 = round(to.left);
  const y2 = round(to.top + to.height / 2);
  const mid = round((x1 + x2) / 2);
  return `M${x1} ${y1} C${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`;
}

export interface RoutingEdgeLayout {
  readonly id: string;
  readonly state: RoutingEdgeState;
  readonly d: string;
}

/** Paths for every edge whose two nodes were measured; others are skipped. */
export function layoutRoutingEdges(
  edges: ReadonlyArray<RoutingEdge>,
  boxes: ReadonlyMap<string, RoutingNodeBox>,
): ReadonlyArray<RoutingEdgeLayout> {
  const layouts: RoutingEdgeLayout[] = [];
  for (const edge of edges) {
    const from = boxes.get(edge.from);
    const to = boxes.get(edge.to);
    if (!from || !to) continue;
    layouts.push({ id: edge.id, state: edge.state, d: routingEdgePath(from, to) });
  }
  return layouts;
}

/**
 * Stroke per edge state, from the theme: success receives, muted dashed waits, destructive
 * dotted is at its limit, the accent marks a fallback (solid once it takes work).
 */
export const ROUTING_EDGE_STYLES: Record<
  RoutingEdgeState,
  { readonly className: string; readonly width: number; readonly dash: string | undefined }
> = {
  receiving: { className: "stroke-success", width: 2.5, dash: undefined },
  standby: { className: "stroke-muted-foreground/50", width: 1.5, dash: "6 6" },
  limited: { className: "stroke-destructive", width: 1.5, dash: "2 6" },
  fallback: { className: "stroke-[var(--color-text-accent)] opacity-70", width: 1.5, dash: "6 6" },
  "fallback-active": {
    className: "stroke-[var(--color-text-accent)]",
    width: 2.5,
    dash: undefined,
  },
};
