import type {
  LoadBalancerPool,
  LoadBalancerSettings,
  ProviderInstanceId,
  ProviderKind,
} from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  addLoadBalancerAccount,
  createLoadBalancerPool,
  DEFAULT_LOAD_BALANCER_CAP_PERCENT,
  findPoolableProviders,
  listPoolAccountChoices,
  MAX_LOAD_BALANCER_POOL_ACCOUNTS,
  moveLoadBalancerAccount,
  removeLoadBalancerAccount,
  removeLoadBalancerPool,
  updateLoadBalancerPool,
  type LoadBalancerCandidate,
} from "./loadBalancerPools";

const id = (value: string) => value as ProviderInstanceId;

function candidate(
  instanceId: string,
  driver: ProviderKind,
  enabled = true,
): LoadBalancerCandidate {
  return { instanceId: id(instanceId), driver, enabled };
}

function pool(poolId: string, provider: ProviderKind, instanceIds: string[]): LoadBalancerPool {
  return {
    id: poolId,
    provider,
    instanceIds: instanceIds.map(id),
    strategy: "fill",
    capPercent: 85,
    onLimit: "wait",
  };
}

const candidates = [
  candidate("claudeAgent", "claudeAgent"),
  candidate("claude_work", "claudeAgent"),
  candidate("codex", "codex"),
  candidate("grok", "grok"),
  candidate("grok_2nd", "grok"),
  candidate("grok_off", "grok", false),
];

describe("findPoolableProviders", () => {
  it("lists providers with two or more enabled accounts, in candidate order", () => {
    expect(findPoolableProviders(candidates, [])).toEqual(["claudeAgent", "grok"]);
  });

  it("ignores disabled accounts", () => {
    expect(
      findPoolableProviders([candidate("grok", "grok"), candidate("grok_off", "grok", false)], []),
    ).toEqual([]);
  });

  it("does not offer a provider whose free accounts are already pooled", () => {
    expect(
      findPoolableProviders(candidates, [pool("claudeAgent-1", "claudeAgent", ["claude_work"])]),
    ).toEqual(["grok"]);
  });
});

describe("listPoolAccountChoices", () => {
  it("returns free enabled accounts of the provider only", () => {
    const pools = [pool("grok-1", "grok", ["grok"])];
    expect(listPoolAccountChoices(candidates, pools, "grok").map((c) => c.instanceId)).toEqual([
      "grok_2nd",
    ]);
  });
});

describe("createLoadBalancerPool", () => {
  it("takes every free enabled account with fill defaults", () => {
    expect(createLoadBalancerPool(candidates, [], "grok")).toEqual({
      id: "grok-1",
      provider: "grok",
      instanceIds: ["grok", "grok_2nd"],
      strategy: "fill",
      capPercent: DEFAULT_LOAD_BALANCER_CAP_PERCENT,
      onLimit: "wait",
    });
  });

  it("picks an unused id", () => {
    const created = createLoadBalancerPool(
      [candidate("a", "grok"), candidate("b", "grok")],
      [pool("grok-1", "grok", [])],
      "grok",
    );
    expect(created.id).toBe("grok-2");
  });

  it("never exceeds the pool size limit", () => {
    const many = Array.from({ length: 20 }, (_, index) => candidate(`g${index}`, "grok"));
    expect(createLoadBalancerPool(many, [], "grok").instanceIds).toHaveLength(
      MAX_LOAD_BALANCER_POOL_ACCOUNTS,
    );
  });
});

describe("pool edits", () => {
  const settings: LoadBalancerSettings = {
    enabled: true,
    pools: [pool("p1", "grok", ["a", "b", "c"]), pool("p2", "codex", ["x"])],
  };

  it("updates only the named pool", () => {
    const next = updateLoadBalancerPool(settings, "p1", { strategy: "spread", capPercent: 60 });
    expect(next.pools[0]).toMatchObject({ strategy: "spread", capPercent: 60 });
    expect(next.pools[1]).toBe(settings.pools[1]);
    expect(next.enabled).toBe(true);
  });

  it("removes a pool", () => {
    expect(removeLoadBalancerPool(settings, "p1").pools.map((p) => p.id)).toEqual(["p2"]);
  });

  it("moves an account up and down", () => {
    expect(moveLoadBalancerAccount(settings, "p1", id("b"), -1).pools[0]!.instanceIds).toEqual([
      "b",
      "a",
      "c",
    ]);
    expect(moveLoadBalancerAccount(settings, "p1", id("b"), 1).pools[0]!.instanceIds).toEqual([
      "a",
      "c",
      "b",
    ]);
  });

  it("leaves the order alone at the ends or for an unknown account", () => {
    expect(moveLoadBalancerAccount(settings, "p1", id("a"), -1)).toEqual(settings);
    expect(moveLoadBalancerAccount(settings, "p1", id("c"), 1)).toEqual(settings);
    expect(moveLoadBalancerAccount(settings, "p1", id("zzz"), 1)).toEqual(settings);
  });

  it("removes and appends accounts, ignoring duplicates", () => {
    const removed = removeLoadBalancerAccount(settings, "p1", id("b"));
    expect(removed.pools[0]!.instanceIds).toEqual(["a", "c"]);
    const added = addLoadBalancerAccount(removed, "p1", id("d"));
    expect(added.pools[0]!.instanceIds).toEqual(["a", "c", "d"]);
    expect(addLoadBalancerAccount(added, "p1", id("a")).pools[0]!.instanceIds).toEqual([
      "a",
      "c",
      "d",
    ]);
  });

  it("does not append beyond the pool size limit", () => {
    const full: LoadBalancerSettings = {
      enabled: true,
      pools: [
        pool(
          "p1",
          "grok",
          Array.from({ length: MAX_LOAD_BALANCER_POOL_ACCOUNTS }, (_, index) => `g${index}`),
        ),
      ],
    };
    expect(addLoadBalancerAccount(full, "p1", id("extra"))).toEqual(full);
  });
});
