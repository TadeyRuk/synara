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
  listFallbackProviders,
  listPoolAccountChoices,
  MAX_LOAD_BALANCER_POOL_ACCOUNTS,
  moveLoadBalancerAccount,
  poolNeedsAccountsOrFallback,
  removeLoadBalancerAccount,
  reorderLoadBalancerAccount,
  setLoadBalancerAccountOverride,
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
  it("lists providers with a free enabled account, in candidate order", () => {
    expect(findPoolableProviders(candidates, [])).toEqual(["claudeAgent", "codex", "grok"]);
  });

  it("offers a provider with a single account (a CLI proxy login)", () => {
    expect(findPoolableProviders([candidate("claude_proxy", "claudeAgent")], [])).toEqual([
      "claudeAgent",
    ]);
  });

  it("ignores disabled accounts", () => {
    expect(findPoolableProviders([candidate("grok_off", "grok", false)], [])).toEqual([]);
  });

  it("does not offer a provider whose free accounts are all pooled", () => {
    expect(
      findPoolableProviders(candidates, [
        pool("claudeAgent-1", "claudeAgent", ["claudeAgent", "claude_work"]),
      ]),
    ).toEqual(["codex", "grok"]);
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
  it("takes every free enabled account with fill defaults and no fallback", () => {
    expect(createLoadBalancerPool(candidates, [], "grok")).toEqual({
      id: "grok-1",
      provider: "grok",
      instanceIds: ["grok", "grok_2nd"],
      strategy: "fill",
      capPercent: DEFAULT_LOAD_BALANCER_CAP_PERCENT,
      onLimit: "wait",
      fallback: "none",
      accountOverrides: {},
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

  it("writes the fallback key on every pool it edits, so the server treats absent keys as cleared", () => {
    const next = updateLoadBalancerPool(settings, "p1", { capPercent: 70 });
    expect(next.pools[0]).toHaveProperty("fallback", "none");
    expect(next.pools[1]).not.toHaveProperty("fallback");
  });

  it("sets and clears a provider fallback and its account", () => {
    const withFallback = updateLoadBalancerPool(settings, "p1", {
      fallback: "provider",
      fallbackProvider: "codex",
      fallbackInstanceId: id("codex_work"),
    });
    expect(withFallback.pools[0]).toMatchObject({
      fallback: "provider",
      fallbackProvider: "codex",
      fallbackInstanceId: "codex_work",
    });
    const defaultAccount = updateLoadBalancerPool(withFallback, "p1", {
      fallbackInstanceId: undefined,
    });
    expect(defaultAccount.pools[0]).not.toHaveProperty("fallbackInstanceId");
    expect(defaultAccount.pools[0]).toHaveProperty("fallbackProvider", "codex");
    const ask = updateLoadBalancerPool(withFallback, "p1", { fallback: "ask" });
    expect(ask.pools[0]).toHaveProperty("fallback", "ask");
    expect(ask.pools[0]).not.toHaveProperty("fallbackProvider");
    expect(ask.pools[0]).not.toHaveProperty("fallbackInstanceId");
  });

  it("reorders an account onto another's position", () => {
    expect(
      reorderLoadBalancerAccount(settings, "p1", id("c"), id("a")).pools[0]!.instanceIds,
    ).toEqual(["c", "a", "b"]);
    expect(
      reorderLoadBalancerAccount(settings, "p1", id("a"), id("c")).pools[0]!.instanceIds,
    ).toEqual(["b", "c", "a"]);
    expect(reorderLoadBalancerAccount(settings, "p1", id("a"), id("zzz"))).toBe(settings);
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

  it("drops a removed account's override", () => {
    const withOverride = setLoadBalancerAccountOverride(settings, "p1", id("b"), {
      capPercent: 70,
    });
    const removed = removeLoadBalancerAccount(withOverride, "p1", id("b"));
    expect(removed.pools[0]!.accountOverrides).toEqual({});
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

describe("setLoadBalancerAccountOverride", () => {
  const settings: LoadBalancerSettings = {
    enabled: true,
    pools: [pool("p1", "claudeAgent", ["a", "b"])],
  };

  it("sets a cap, pauses, and merges both", () => {
    const capped = setLoadBalancerAccountOverride(settings, "p1", id("a"), { capPercent: 70 });
    expect(capped.pools[0]!.accountOverrides).toEqual({ a: { capPercent: 70 } });
    const paused = setLoadBalancerAccountOverride(capped, "p1", id("a"), { paused: true });
    expect(paused.pools[0]!.accountOverrides).toEqual({ a: { capPercent: 70, paused: true } });
  });

  it("removes an override that no longer changes anything", () => {
    const capped = setLoadBalancerAccountOverride(settings, "p1", id("a"), { capPercent: 70 });
    const poolCap = setLoadBalancerAccountOverride(capped, "p1", id("a"), { capPercent: null });
    expect(poolCap.pools[0]!.accountOverrides).toEqual({});
    const paused = setLoadBalancerAccountOverride(settings, "p1", id("b"), { paused: true });
    expect(
      setLoadBalancerAccountOverride(paused, "p1", id("b"), { paused: false }).pools[0]!
        .accountOverrides,
    ).toEqual({});
    expect(
      setLoadBalancerAccountOverride(paused, "p1", id("b"), null).pools[0]!.accountOverrides,
    ).toEqual({});
  });

  it("ignores accounts outside the pool", () => {
    expect(setLoadBalancerAccountOverride(settings, "p1", id("zzz"), { paused: true })).toBe(
      settings,
    );
  });
});

describe("poolNeedsAccountsOrFallback", () => {
  it("asks for a second account or a fallback", () => {
    expect(poolNeedsAccountsOrFallback({ instanceIds: [id("a")] })).toBe(true);
    expect(poolNeedsAccountsOrFallback({ instanceIds: [id("a")], fallback: "none" })).toBe(true);
    expect(poolNeedsAccountsOrFallback({ instanceIds: [id("a")], fallback: "ask" })).toBe(false);
    expect(poolNeedsAccountsOrFallback({ instanceIds: [id("a"), id("b")] })).toBe(false);
  });
});

describe("listFallbackProviders", () => {
  it("lists other providers with an enabled account, once each", () => {
    expect(listFallbackProviders(candidates, { provider: "claudeAgent" })).toEqual([
      "codex",
      "grok",
    ]);
  });

  it("keeps the chosen fallback even when its accounts are off", () => {
    expect(
      listFallbackProviders([candidate("grok_off", "grok", false)], {
        provider: "claudeAgent",
        fallbackProvider: "grok",
      }),
    ).toEqual(["grok"]);
    expect(
      listFallbackProviders([], { provider: "claudeAgent", fallbackProvider: "codex" }),
    ).toEqual(["codex"]);
  });
});

describe("server merge rule", () => {
  // The server copies all four later pool keys from the stored pool when a written pool has
  // none of them (an older client). Every pool this client writes therefore carries `fallback`,
  // so a key it leaves out (the fallback account on "Default account") reads as cleared.
  const legacy: LoadBalancerPool = pool("p1", "claudeAgent", ["a", "b"]);
  const settings: LoadBalancerSettings = { enabled: true, pools: [legacy] };

  const editors: ReadonlyArray<[string, (input: LoadBalancerSettings) => LoadBalancerSettings]> = [
    ["update strategy", (input) => updateLoadBalancerPool(input, "p1", { strategy: "spread" })],
    ["update cap", (input) => updateLoadBalancerPool(input, "p1", { capPercent: 60 })],
    ["update on-limit", (input) => updateLoadBalancerPool(input, "p1", { onLimit: "switch" })],
    [
      "default fallback account",
      (input) => updateLoadBalancerPool(input, "p1", { fallbackInstanceId: undefined }),
    ],
    ["move", (input) => moveLoadBalancerAccount(input, "p1", id("b"), -1)],
    ["reorder", (input) => reorderLoadBalancerAccount(input, "p1", id("b"), id("a"))],
    ["remove account", (input) => removeLoadBalancerAccount(input, "p1", id("b"))],
    ["add account", (input) => addLoadBalancerAccount(input, "p1", id("c"))],
    [
      "account cap",
      (input) => setLoadBalancerAccountOverride(input, "p1", id("a"), { capPercent: 70 }),
    ],
    [
      "account pause",
      (input) => setLoadBalancerAccountOverride(input, "p1", id("a"), { paused: true }),
    ],
  ];

  it.each(editors)("%s writes `fallback` on the edited pool", (_name, editor) => {
    const next = editor(settings);
    expect(next).not.toBe(settings);
    expect(next.pools[0]!.fallback).toBe("none");
  });

  it("creates pools with `fallback`", () => {
    expect(createLoadBalancerPool(candidates, [], "grok")).toHaveProperty("fallback", "none");
  });

  it("keeps the provider fallback while clearing only its account", () => {
    const withAccount: LoadBalancerSettings = {
      enabled: true,
      pools: [
        {
          ...legacy,
          fallback: "provider",
          fallbackProvider: "codex",
          fallbackInstanceId: id("codex_work"),
        },
      ],
    };
    const next = updateLoadBalancerPool(withAccount, "p1", { fallbackInstanceId: undefined });
    expect(next.pools[0]).toMatchObject({ fallback: "provider", fallbackProvider: "codex" });
    expect("fallbackInstanceId" in next.pools[0]!).toBe(false);
  });
});
