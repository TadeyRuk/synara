import type { LoadBalancerPool, ProviderInstanceId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  deriveRoutingMap,
  layoutRoutingEdges,
  ROUTING_SOURCE_NODE_IDS,
  routingAccountNodeId,
  routingEdgePath,
  routingFallbackNodeId,
  routingPoolNodeId,
} from "./loadBalancerRoutingMap.logic";

const id = (value: string) => value as ProviderInstanceId;

function claudePool(overrides: Partial<LoadBalancerPool> = {}): LoadBalancerPool {
  return {
    id: "claude-1",
    provider: "claudeAgent",
    instanceIds: [id("pro"), id("work")],
    strategy: "fill",
    capPercent: 85,
    onLimit: "switch",
    fallback: "provider",
    fallbackProvider: "codex",
    ...overrides,
  };
}

/** A pool that falls back to nothing, or asks per chat. */
function claudePoolWithout(fallback: "none" | "ask", overrides: Partial<LoadBalancerPool> = {}) {
  const { fallbackProvider: _provider, ...pool } = claudePool(overrides);
  return { ...pool, fallback };
}

const edgeState = (map: ReturnType<typeof deriveRoutingMap>, from: string, to: string) =>
  map.edges.find((edge) => edge.from === from && edge.to === to)?.state;

describe("deriveRoutingMap", () => {
  it("routes new work to the first account under its cap and keeps the fallback on standby", () => {
    const map = deriveRoutingMap({
      pools: [claudePool()],
      usageByInstanceId: new Map([
        ["pro", 87],
        ["work", 31],
      ]),
      availableInstanceIds: ["pro", "work"],
    });
    const [pool] = map.pools;
    expect(pool!.accounts.map((account) => account.state)).toEqual(["over-cap", "receiving"]);
    expect(pool!.fallbackActive).toBe(false);
    expect(pool!.fallback).toEqual({
      kind: "provider",
      provider: "codex",
      instanceId: undefined,
      active: false,
    });
    expect(map.fallbackActivePool).toBeNull();
    const poolNode = routingPoolNodeId("claude-1");
    expect(edgeState(map, ROUTING_SOURCE_NODE_IDS.newChats, poolNode)).toBe("receiving");
    expect(edgeState(map, ROUTING_SOURCE_NODE_IDS.agents, poolNode)).toBe("receiving");
    expect(edgeState(map, poolNode, routingAccountNodeId("claude-1", "pro"))).toBe("standby");
    expect(edgeState(map, poolNode, routingAccountNodeId("claude-1", "work"))).toBe("receiving");
    expect(
      edgeState(map, routingAccountNodeId("claude-1", "work"), routingFallbackNodeId("claude-1")),
    ).toBe("fallback");
    expect(map.edges.some((edge) => edge.from === ROUTING_SOURCE_NODE_IDS.automations)).toBe(false);
  });

  it("activates the fallback when every account is at its limit", () => {
    const map = deriveRoutingMap({
      pools: [claudePool()],
      usageByInstanceId: new Map([
        ["pro", 100],
        ["work", 100],
      ]),
      availableInstanceIds: ["pro", "work"],
    });
    const [pool] = map.pools;
    expect(pool!.accounts.map((account) => account.state)).toEqual(["limited", "limited"]);
    expect(pool!.fallbackActive).toBe(true);
    expect(map.fallbackActivePool?.pool.id).toBe("claude-1");
    const poolNode = routingPoolNodeId("claude-1");
    expect(edgeState(map, poolNode, routingAccountNodeId("claude-1", "pro"))).toBe("limited");
    expect(
      edgeState(map, routingAccountNodeId("claude-1", "pro"), routingFallbackNodeId("claude-1")),
    ).toBe("fallback-active");
    expect(edgeState(map, ROUTING_SOURCE_NODE_IDS.newChats, poolNode)).toBe("receiving");
  });

  it("moves the over-cap pick off 'receiving' while the fallback takes new work", () => {
    const map = deriveRoutingMap({
      pools: [claudePool()],
      usageByInstanceId: new Map([
        ["pro", 90],
        ["work", 95],
      ]),
      availableInstanceIds: ["pro", "work"],
    });
    expect(map.pools[0]!.fallbackActive).toBe(true);
    expect(map.pools[0]!.accounts.map((account) => account.state)).toEqual([
      "over-cap",
      "over-cap",
    ]);
  });

  it("keeps an over-cap pick receiving when the pool has no provider fallback", () => {
    const map = deriveRoutingMap({
      pools: [claudePoolWithout("none")],
      usageByInstanceId: new Map([
        ["pro", 90],
        ["work", 95],
      ]),
      availableInstanceIds: ["pro", "work"],
    });
    expect(map.pools[0]!.fallback).toBeNull();
    expect(map.pools[0]!.accounts.map((account) => account.state)).toEqual([
      "receiving",
      "over-cap",
    ]);
    expect(map.edges.some((edge) => edge.to.startsWith("fallback:"))).toBe(false);
  });

  it("draws an ask fallback that never takes work by itself", () => {
    const map = deriveRoutingMap({
      pools: [claudePoolWithout("ask")],
      usageByInstanceId: new Map([
        ["pro", 100],
        ["work", 100],
      ]),
      availableInstanceIds: ["pro", "work"],
    });
    expect(map.pools[0]!.fallback).toEqual({ kind: "ask" });
    expect(map.pools[0]!.fallbackActive).toBe(false);
    expect(map.pools[0]!.live).toBe(false);
    expect(edgeState(map, ROUTING_SOURCE_NODE_IDS.newChats, routingPoolNodeId("claude-1"))).toBe(
      "standby",
    );
  });

  it("shows paused and unavailable accounts as standby", () => {
    const map = deriveRoutingMap({
      pools: [claudePool({ accountOverrides: { [id("pro")]: { paused: true } } })],
      usageByInstanceId: new Map(),
      availableInstanceIds: ["pro"],
    });
    expect(map.pools[0]!.accounts.map((account) => account.state)).toEqual([
      "paused",
      "unavailable",
    ]);
    expect(map.pools[0]!.fallbackActive).toBe(true);
  });

  it("joins an empty pool straight to its fallback", () => {
    const map = deriveRoutingMap({
      pools: [claudePool({ instanceIds: [] })],
      usageByInstanceId: new Map(),
      availableInstanceIds: [],
    });
    expect(edgeState(map, routingPoolNodeId("claude-1"), routingFallbackNodeId("claude-1"))).toBe(
      "fallback-active",
    );
  });
});

describe("routingEdgePath", () => {
  it("curves from the right middle of one box to the left middle of the next", () => {
    expect(
      routingEdgePath(
        { left: 0, top: 100, width: 176, height: 56 },
        { left: 266, top: 120, width: 210, height: 96 },
      ),
    ).toBe("M176 128 C221 128, 221 168, 266 168");
  });

  it("rounds to a tenth of a pixel", () => {
    expect(
      routingEdgePath(
        { left: 0.333, top: 0, width: 10, height: 1 },
        { left: 20.111, top: 0, width: 1, height: 1 },
      ),
    ).toBe("M10.3 0.5 C15.2 0.5, 15.2 0.5, 20.1 0.5");
  });
});

describe("layoutRoutingEdges", () => {
  it("skips edges whose nodes were not measured", () => {
    const box = { left: 0, top: 0, width: 10, height: 10 };
    const layouts = layoutRoutingEdges(
      [
        { id: "a->b", from: "a", to: "b", state: "receiving" },
        { id: "a->c", from: "a", to: "c", state: "standby" },
      ],
      new Map([
        ["a", box],
        ["b", { ...box, left: 40 }],
      ]),
    );
    expect(layouts).toEqual([{ id: "a->b", state: "receiving", d: "M10 5 C25 5, 25 5, 40 5" }]);
  });
});
