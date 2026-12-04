import {
  DEFAULT_MODEL_BY_PROVIDER,
  type LoadBalancerSettings,
  type ModelSelection,
  type ProviderKind,
  type ServerProviderStatus,
  type ServerProviderUsageSnapshot,
  type ServerSettings,
} from "@synara/contracts";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { LoadBalancerShape } from "../Services/LoadBalancer.ts";
import { LOAD_BALANCER_UNKNOWN_RESET_MS, makeLoadBalancer } from "./LoadBalancer.ts";

const status = (instanceId: string, overrides: Partial<ServerProviderStatus> = {}) =>
  ({
    provider: "claudeAgent",
    driver: "claudeAgent",
    instanceId,
    status: "ready",
    available: true,
    authStatus: "authenticated",
    checkedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }) as ServerProviderStatus;

const snapshot = (
  instanceId: string,
  percents: ReadonlyArray<number>,
  provider: ProviderKind = "claudeAgent",
) =>
  ({
    provider,
    instanceId,
    updatedAt: "2026-01-01T00:00:00.000Z",
    limits: percents.map((usedPercent, index) => ({ window: `w${index}`, usedPercent })),
    usageLines: [],
    source: "test",
  }) as ServerProviderUsageSnapshot;

const pool = (overrides: Partial<LoadBalancerSettings["pools"][number]> = {}) => ({
  id: "claude",
  provider: "claudeAgent" as const,
  instanceIds: ["claudeAgent", "claude_work"],
  strategy: "fill" as const,
  capPercent: 85,
  onLimit: "wait" as const,
  ...overrides,
});

const selection = (instanceId?: string): ModelSelection =>
  ({
    provider: "claudeAgent",
    ...(instanceId ? { instanceId } : {}),
    model: "claude-sonnet-4-5",
    options: { effort: "high" },
  }) as ModelSelection;

interface Scenario {
  readonly loadBalancer?: Partial<LoadBalancerSettings>;
  readonly statuses?: ReadonlyArray<ServerProviderStatus>;
  readonly usage?: ReadonlyArray<ServerProviderUsageSnapshot> | "fail";
  readonly settings?: Record<string, unknown>;
  readonly nowMs?: () => number;
}

const run = <A>(scenario: Scenario, use: (balancer: LoadBalancerShape) => Effect.Effect<A>) => {
  const usageReads: string[] = [];
  const layer = Layer.mergeAll(
    ServerSettingsService.layerTest({
      providerInstances: { claude_work: { driver: "claudeAgent", enabled: true, config: {} } },
      loadBalancer: { enabled: true, pools: [pool()], ...scenario.loadBalancer },
      ...scenario.settings,
    } as Partial<ServerSettings>),
    Layer.succeed(ProviderHealth, {
      getStatuses: Effect.succeed(
        scenario.statuses ?? [status("claudeAgent"), status("claude_work")],
      ),
      refresh: Effect.succeed([]),
      updateProvider: () => Effect.die("unused"),
      streamChanges: undefined as never,
    } as never),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const balancer = yield* makeLoadBalancer({
        ...(scenario.nowMs ? { nowMs: scenario.nowMs } : {}),
        readUsage: (provider) => {
          usageReads.push(provider);
          return scenario.usage === "fail"
            ? Effect.fail(new Error("usage down"))
            : Effect.succeed(scenario.usage ?? []);
        },
      });
      return yield* use(balancer);
    }).pipe(Effect.provide(layer)),
  ).then((result) => ({ result, usageReads }));
};

describe("LoadBalancer.resolveInstanceForNewThread", () => {
  it("keeps the account while it is under the cap", async () => {
    const input = selection("claudeAgent");
    const { result } = await run(
      { usage: [snapshot("claudeAgent", [20, 40]), snapshot("claude_work", [0])] },
      (balancer) => balancer.resolveInstanceForNewThread(input),
    );
    expect(result).toBe(input);
  });

  it("moves to the next account over the cap, keeping model and options", async () => {
    const { result } = await run(
      { usage: [snapshot("claudeAgent", [10, 90]), snapshot("claude_work", [5])] },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
    );
    expect(result).toEqual({ ...selection("claudeAgent"), instanceId: "claude_work" });
  });

  it("treats a selection without an instance id as the default account", async () => {
    const { result } = await run(
      { usage: [snapshot("claudeAgent", [95]), snapshot("claude_work", [5])] },
      (balancer) => balancer.resolveInstanceForNewThread(selection()),
    );
    expect(result).toMatchObject({ instanceId: "claude_work", model: "claude-sonnet-4-5" });
  });

  it("rebalances a selection on any pool member, not just the first", async () => {
    const { result } = await run(
      { usage: [snapshot("claudeAgent", [10]), snapshot("claude_work", [60])] },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claude_work")),
    );
    expect(result).toMatchObject({ instanceId: "claudeAgent" });
  });

  it("spreads to the least used account", async () => {
    const { result } = await run(
      {
        loadBalancer: { pools: [pool({ strategy: "spread" })] },
        usage: [snapshot("claudeAgent", [40]), snapshot("claude_work", [20])],
      },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
    );
    expect(result).toMatchObject({ instanceId: "claude_work" });
  });

  it("never picks a limited account", async () => {
    const input = selection("claude_work");
    const { result } = await run(
      { usage: [snapshot("claudeAgent", [100]), snapshot("claude_work", [90])] },
      (balancer) => balancer.resolveInstanceForNewThread(input),
    );
    expect(result).toBe(input);
  });

  it("skips accounts that are signed out, errored, or disabled", async () => {
    const input = selection("claude_work");
    const unavailable = [
      [status("claudeAgent", { authStatus: "unauthenticated" }), status("claude_work")],
      [status("claudeAgent", { status: "error" }), status("claude_work")],
      [status("claudeAgent", { available: false }), status("claude_work")],
      [status("claudeAgent", { enabled: false }), status("claude_work")],
      // No health snapshot yet means unproven, not usable.
      [status("claude_work")],
    ];
    for (const statuses of unavailable) {
      const { result } = await run({ statuses, usage: [] }, (balancer) =>
        balancer.resolveInstanceForNewThread(input),
      );
      expect(result).toBe(input);
    }
  });

  it("does nothing when the load balancer is off", async () => {
    const input = selection("claudeAgent");
    const { result, usageReads } = await run(
      {
        loadBalancer: { enabled: false },
        usage: [snapshot("claudeAgent", [99]), snapshot("claude_work", [0])],
      },
      (balancer) => balancer.resolveInstanceForNewThread(input),
    );
    expect(result).toBe(input);
    expect(usageReads).toEqual([]);
  });

  it("does nothing for an account outside every pool or another provider", async () => {
    const outside = selection("claude_other");
    const otherProvider = { provider: "codex", model: "gpt-5.5" } as ModelSelection;
    const { result, usageReads } = await run({ usage: [] }, (balancer) =>
      Effect.all([
        balancer.resolveInstanceForNewThread(outside),
        balancer.resolveInstanceForNewThread(otherProvider),
      ]),
    );
    expect(result[0]).toBe(outside);
    expect(result[1]).toBe(otherProvider);
    expect(usageReads).toEqual([]);
  });

  it("keeps the original account when usage cannot be read", async () => {
    const input = selection("claude_work");
    const { result } = await run({ usage: "fail" }, (balancer) =>
      balancer.resolveInstanceForNewThread(input),
    );
    expect(result).toBe(input);
  });

  it("keeps the original account when the usage read stalls past the timeout", async () => {
    const input = selection("claude_work");
    const layer = Layer.mergeAll(
      ServerSettingsService.layerTest({
        providerInstances: { claude_work: { driver: "claudeAgent", enabled: true, config: {} } },
        loadBalancer: { enabled: true, pools: [pool()] },
      }),
      Layer.succeed(ProviderHealth, {
        getStatuses: Effect.succeed([status("claudeAgent"), status("claude_work")]),
      } as never),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const balancer = yield* makeLoadBalancer({ readUsage: () => Effect.never });
        return yield* balancer.resolveInstanceForNewThread(input);
      }).pipe(Effect.provide(layer)),
    );
    expect(result).toBe(input);
  }, 15_000);

  it("ignores snapshots that are errored or for another instance", async () => {
    const { result } = await run(
      {
        usage: [
          { ...snapshot("claudeAgent", [99]), status: "error" } as ServerProviderUsageSnapshot,
          { ...snapshot("claude_work", [50]), provider: "codex" } as ServerProviderUsageSnapshot,
        ],
      },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
    );
    // Unknown usage ranks as 0, so the first account stays under its cap.
    expect(result).toMatchObject({ instanceId: "claudeAgent" });
  });
});

describe("LoadBalancer.pickReplacementInstance", () => {
  it("picks another account and never the one passed in or excluded", async () => {
    const usage = [
      snapshot("claudeAgent", [100]),
      snapshot("claude_work", [10]),
      snapshot("claude_third", [20]),
    ];
    const scenario: Scenario = {
      loadBalancer: {
        pools: [pool({ instanceIds: ["claudeAgent", "claude_work", "claude_third"] })],
      },
      statuses: [status("claudeAgent"), status("claude_work"), status("claude_third")],
      usage,
    };
    const first = await run(scenario, (balancer) =>
      balancer.pickReplacementInstance(selection("claudeAgent"), ["claudeAgent"]),
    );
    // claude_third is unconfigured as an instance, so only claude_work is selectable.
    expect(first.result).toEqual({ ...selection("claudeAgent"), instanceId: "claude_work" });
    const second = await run(scenario, (balancer) =>
      balancer.pickReplacementInstance(selection("claudeAgent"), ["claude_work"]),
    );
    expect(second.result).toBeNull();
  });

  it("is null when the pool has no other usable account, or the balancer is off", async () => {
    const none = await run({ statuses: [status("claudeAgent")], usage: [] }, (balancer) =>
      balancer.pickReplacementInstance(selection("claudeAgent"), []),
    );
    expect(none.result).toBeNull();
    const off = await run({ loadBalancer: { enabled: false }, usage: [] }, (balancer) =>
      balancer.pickReplacementInstance(selection("claudeAgent"), []),
    );
    expect(off.result).toBeNull();
  });

  it("is null when usage cannot be read", async () => {
    const { result } = await run({ usage: "fail" }, (balancer) =>
      balancer.pickReplacementInstance(selection("claudeAgent"), []),
    );
    expect(result).toBeNull();
  });
});

describe("LoadBalancer.findPool", () => {
  it("returns the enabled pool of an account, otherwise null", async () => {
    const { result } = await run({}, (balancer) =>
      Effect.all([
        balancer.findPool(selection("claude_work")),
        balancer.findPool(selection("claude_other")),
      ]),
    );
    expect(result[0]).toMatchObject({ id: "claude", onLimit: "wait" });
    expect(result[1]).toBeNull();
    const off = await run({ loadBalancer: { enabled: false } }, (balancer) =>
      balancer.findPool(selection("claude_work")),
    );
    expect(off.result).toBeNull();
  });
});

const codexStatus = (instanceId: string, overrides: Partial<ServerProviderStatus> = {}) =>
  status(instanceId, { provider: "codex", driver: "codex", ...overrides });
const claudeStatuses = [status("claudeAgent"), status("claude_work")];
const fallbackPool = (overrides: Partial<LoadBalancerSettings["pools"][number]> = {}) =>
  pool({ fallback: "provider", fallbackProvider: "codex", ...overrides });
const overCap = [snapshot("claudeAgent", [90]), snapshot("claude_work", [95])];
const codexDefault = {
  provider: "codex",
  instanceId: "codex",
  model: DEFAULT_MODEL_BY_PROVIDER.codex,
};

describe("LoadBalancer pool fallback for new threads", () => {
  it("moves a new thread to the fallback provider when every account is over its cap", async () => {
    const { result, usageReads } = await run(
      {
        loadBalancer: { pools: [fallbackPool()] },
        statuses: [...claudeStatuses, codexStatus("codex")],
        usage: [...overCap, snapshot("codex", [30], "codex")],
      },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
    );
    expect(result).toEqual(codexDefault);
    expect(usageReads).toEqual(["claudeAgent", "codex"]);
  });

  it("moves to the fallback when no pool account is usable at all", async () => {
    const { result } = await run(
      {
        loadBalancer: { pools: [fallbackPool()] },
        statuses: [codexStatus("codex")],
        usage: [],
      },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
    );
    expect(result).toEqual(codexDefault);
  });

  it("stays on the pool while an account is under its cap", async () => {
    const input = selection("claudeAgent");
    const { result } = await run(
      {
        loadBalancer: { pools: [fallbackPool()] },
        statuses: [...claudeStatuses, codexStatus("codex")],
        usage: [snapshot("claudeAgent", [10])],
      },
      (balancer) => balancer.resolveInstanceForNewThread(input),
    );
    expect(result).toBe(input);
  });

  it("stays on the pool when the fallback is limited, unusable, or has no default model", async () => {
    const scenarios: ReadonlyArray<Scenario> = [
      {
        statuses: [...claudeStatuses, codexStatus("codex")],
        usage: [...overCap, snapshot("codex", [100], "codex")],
      },
      { statuses: [...claudeStatuses, codexStatus("codex", { authStatus: "unauthenticated" })] },
      { statuses: claudeStatuses },
      {
        settings: {
          providerInstances: {
            claude_work: { driver: "claudeAgent", enabled: true, config: {} },
            pi_work: { driver: "pi", enabled: true, config: {} },
          },
        },
        loadBalancer: {
          pools: [fallbackPool({ fallbackProvider: "pi", fallbackInstanceId: "pi_work" as never })],
        },
        statuses: [
          ...claudeStatuses,
          status("pi_work", { provider: "pi", driver: "pi" } as Partial<ServerProviderStatus>),
        ],
      },
    ];
    for (const scenario of scenarios) {
      const { result } = await run(
        { loadBalancer: { pools: [fallbackPool()] }, usage: overCap, ...scenario },
        (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
      );
      // Over cap everywhere: fill keeps the least used account of the pool.
      expect(result).toEqual(selection("claudeAgent"));
    }
  });

  it("lets the fallback's own pool choose its account", async () => {
    const { result } = await run(
      {
        settings: {
          providerInstances: {
            claude_work: { driver: "claudeAgent", enabled: true, config: {} },
            codex_alt: { driver: "codex", enabled: true, config: {} },
          },
        },
        loadBalancer: {
          pools: [
            fallbackPool(),
            pool({ id: "codex", provider: "codex", instanceIds: ["codex", "codex_alt"] }),
          ],
        },
        statuses: [...claudeStatuses, codexStatus("codex"), codexStatus("codex_alt")],
        usage: [...overCap, snapshot("codex", [95], "codex"), snapshot("codex_alt", [5], "codex")],
      },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
    );
    expect(result).toEqual({ ...codexDefault, instanceId: "codex_alt" });
  });

  it("uses the fallback account's last new-chat model", async () => {
    const remembered = {
      provider: "codex",
      instanceId: "codex",
      model: "gpt-5.4",
      options: { reasoningEffort: "low" },
    };
    const { result } = await run(
      {
        settings: { newThreadDefaults: { modelSelectionByProvider: { codex: remembered } } },
        loadBalancer: { pools: [fallbackPool()] },
        statuses: [...claudeStatuses, codexStatus("codex")],
        usage: overCap,
      },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
    );
    expect(result).toEqual(remembered);
  });

  it("never redirects new threads for ask or none", async () => {
    for (const fallback of ["ask", "none"] as const) {
      const { result, usageReads } = await run(
        {
          loadBalancer: { pools: [fallbackPool({ fallback })] },
          statuses: [...claudeStatuses, codexStatus("codex")],
          usage: overCap,
        },
        (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
      );
      expect(result).toEqual(selection("claudeAgent"));
      expect(usageReads).toEqual(["claudeAgent"]);
    }
  });

  it("keeps the original account when pool usage cannot be read", async () => {
    const input = selection("claudeAgent");
    const { result } = await run(
      {
        loadBalancer: { pools: [fallbackPool()] },
        statuses: [...claudeStatuses, codexStatus("codex")],
        usage: "fail",
      },
      (balancer) => balancer.resolveInstanceForNewThread(input),
    );
    expect(result).toBe(input);
  });
});

describe("LoadBalancer account overrides", () => {
  it("never picks a paused account and applies per-account caps", async () => {
    const paused = await run(
      {
        loadBalancer: {
          pools: [pool({ accountOverrides: { claudeAgent: { paused: true } } as never })],
        },
        usage: [snapshot("claudeAgent", [0]), snapshot("claude_work", [50])],
      },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
    );
    expect(paused.result).toMatchObject({ instanceId: "claude_work" });
    const capped = await run(
      {
        loadBalancer: {
          pools: [pool({ accountOverrides: { claudeAgent: { capPercent: 50 } } as never })],
        },
        usage: [snapshot("claudeAgent", [60]), snapshot("claude_work", [70])],
      },
      (balancer) => balancer.resolveInstanceForNewThread(selection("claudeAgent")),
    );
    expect(capped.result).toMatchObject({ instanceId: "claude_work" });
  });
});

describe("LoadBalancer.reportLimited", () => {
  it("treats a reported account as limited until its reset", async () => {
    let now = Date.parse("2026-06-01T10:00:00.000Z");
    const scenario: Scenario = {
      usage: [snapshot("claudeAgent", [10]), snapshot("claude_work", [20])],
      nowMs: () => now,
    };
    const { result } = await run(scenario, (balancer) =>
      Effect.gen(function* () {
        yield* balancer.reportLimited("claudeAgent", "2026-06-01T11:00:00.000Z");
        const during = yield* balancer.resolveInstanceForNewThread(selection("claudeAgent"));
        now = Date.parse("2026-06-01T11:00:01.000Z");
        const after = yield* balancer.resolveInstanceForNewThread(selection("claudeAgent"));
        return { during, after };
      }),
    );
    expect(result.during).toMatchObject({ instanceId: "claude_work" });
    expect(result.after).toEqual(selection("claudeAgent"));
  });

  it("assumes an hour when the reset is unknown", async () => {
    let now = Date.parse("2026-06-01T10:00:00.000Z");
    const scenario: Scenario = { usage: [], nowMs: () => now };
    const { result } = await run(scenario, (balancer) =>
      Effect.gen(function* () {
        yield* balancer.reportLimited("claudeAgent", null);
        now += LOAD_BALANCER_UNKNOWN_RESET_MS - 1;
        const during = yield* balancer.resolveInstanceForNewThread(selection("claudeAgent"));
        now += 2;
        const after = yield* balancer.resolveInstanceForNewThread(selection("claudeAgent"));
        return { during, after };
      }),
    );
    expect(result.during).toMatchObject({ instanceId: "claude_work" });
    expect(result.after).toEqual(selection("claudeAgent"));
  });
});

describe("LoadBalancer.pickFallbackSelection", () => {
  it("returns the fallback for a running thread unless excluded or not a provider fallback", async () => {
    const scenario: Scenario = {
      loadBalancer: { pools: [fallbackPool()] },
      statuses: [...claudeStatuses, codexStatus("codex")],
      usage: [],
    };
    const picked = await run(scenario, (balancer) =>
      balancer.pickFallbackSelection(selection("claudeAgent"), []),
    );
    expect(picked.result).toEqual(codexDefault);
    const excluded = await run(scenario, (balancer) =>
      balancer.pickFallbackSelection(selection("claudeAgent"), ["codex"]),
    );
    expect(excluded.result).toBeNull();
    const ask = await run(
      { ...scenario, loadBalancer: { pools: [fallbackPool({ fallback: "ask" })] } },
      (balancer) => balancer.pickFallbackSelection(selection("claudeAgent"), []),
    );
    expect(ask.result).toBeNull();
  });
});
