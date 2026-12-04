import type {
  LoadBalancerPool,
  LoadBalancerSettings,
  ProviderInstanceId,
  ProviderKind,
  ServerProviderStatus,
} from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { AppSettingsSchema, getProviderInstanceOptions } from "~/appSettings";

import { deriveLimitPromptModel, type LimitPromptInput } from "./limitPrompt.logic";

const id = (value: string) => value as ProviderInstanceId;
const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const inHours = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();

const providerInstances = getProviderInstanceOptions(
  AppSettingsSchema.makeUnsafe({
    providerInstances: {
      claude_work: { driver: "claudeAgent", displayName: "Work" },
      codex_work: { driver: "codex", displayName: "Codex work" },
    },
  }),
);

const ready = (provider: ProviderKind, instanceId: string = provider): ServerProviderStatus => ({
  provider,
  instanceId: id(instanceId),
  driver: provider,
  status: "ready",
  available: true,
  authStatus: "authenticated",
  checkedAt: "2026-12-04T11:00:00.000Z",
});

const statuses = [
  ready("claudeAgent"),
  ready("claudeAgent", "claude_work"),
  ready("codex"),
  ready("codex", "codex_work"),
];

function claudePool(overrides: Partial<LoadBalancerPool> = {}): LoadBalancerPool {
  return {
    id: "claude-1",
    provider: "claudeAgent",
    instanceIds: [id("claudeAgent"), id("claude_work")],
    strategy: "fill",
    capPercent: 85,
    onLimit: "wait",
    fallback: "provider",
    fallbackProvider: "codex",
    ...overrides,
  };
}

function input(overrides: Partial<LimitPromptInput> = {}): LimitPromptInput {
  const lbSettings: LoadBalancerSettings = { enabled: true, pools: [claudePool()] };
  return {
    thread: {
      modelSelection: {
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        instanceId: id("claudeAgent"),
      },
      session: null,
    },
    lbSettings,
    usageByInstance: new Map([["claudeAgent", 100]]),
    resetAtByInstance: new Map(),
    statuses,
    providerInstances,
    nowMs: NOW,
    remote: false,
    ...overrides,
  };
}

const kinds = (model: ReturnType<typeof deriveLimitPromptModel>) =>
  model.options.map((option) => option.kind);

describe("deriveLimitPromptModel", () => {
  it("offers another pool account with room and preselects it", () => {
    const model = deriveLimitPromptModel(
      input({
        usageByInstance: new Map([
          ["claudeAgent", 100],
          ["claude_work", 31],
        ]),
      }),
    );
    expect(model.pool?.id).toBe("claude-1");
    expect(model.poolFull).toBeNull();
    expect(kinds(model)).toEqual(["wait", "account", "pick"]);
    expect(model.options[1]).toEqual({
      kind: "account",
      provider: "claudeAgent",
      instanceId: "claude_work",
      usage: 31,
    });
    expect(model.preselected).toBe("account");
  });

  it("says every account is full, lists resets soonest first, and preselects the fallback", () => {
    const model = deriveLimitPromptModel(
      input({
        usageByInstance: new Map([
          ["claudeAgent", 100],
          ["claude_work", 100],
          ["codex", 12],
        ]),
        resetAtByInstance: new Map([
          ["claudeAgent", inHours(6)],
          ["claude_work", inHours(2)],
          ["codex", inHours(1)],
        ]),
      }),
    );
    expect(model.poolFull).toEqual({
      provider: "claudeAgent",
      resets: [
        { instanceId: "claude_work", resetAt: inHours(2) },
        { instanceId: "claudeAgent", resetAt: inHours(6) },
      ],
    });
    expect(kinds(model)).toEqual(["wait", "fallback", "pick"]);
    expect(model.options[1]).toEqual({ kind: "fallback", provider: "codex", instanceId: "codex" });
    expect(model.preselected).toBe("fallback");
    expect(model.pickTargets.find((target) => target.instanceId === "claude_work")?.limited).toBe(
      true,
    );
  });

  it("uses the pool's chosen fallback account", () => {
    const model = deriveLimitPromptModel(
      input({
        lbSettings: {
          enabled: true,
          pools: [claudePool({ fallbackInstanceId: id("codex_work") })],
        },
        usageByInstance: new Map([
          ["claudeAgent", 100],
          ["claude_work", 100],
        ]),
      }),
    );
    expect(model.options.find((option) => option.kind === "fallback")).toEqual({
      kind: "fallback",
      provider: "codex",
      instanceId: "codex_work",
    });
  });

  it("balances a default fallback through the fallback provider's own pool", () => {
    const codexPool: LoadBalancerPool = {
      id: "codex-1",
      provider: "codex",
      instanceIds: [id("codex"), id("codex_work")],
      strategy: "fill",
      capPercent: 85,
      onLimit: "wait",
    };
    const model = deriveLimitPromptModel(
      input({
        lbSettings: { enabled: true, pools: [claudePool(), codexPool] },
        usageByInstance: new Map([
          ["claudeAgent", 100],
          ["claude_work", 100],
          ["codex", 90],
          ["codex_work", 10],
        ]),
      }),
    );
    expect(model.options.find((option) => option.kind === "fallback")).toMatchObject({
      instanceId: "codex_work",
    });
  });

  it("skips a fallback at its limit and waits by default", () => {
    const model = deriveLimitPromptModel(
      input({
        usageByInstance: new Map([
          ["claudeAgent", 100],
          ["claude_work", 100],
          ["codex", 100],
        ]),
      }),
    );
    expect(kinds(model)).toEqual(["wait", "pick"]);
    expect(model.preselected).toBe("wait");
  });

  it("preselects the picker for an ask pool once every account is full", () => {
    const { fallbackProvider: _provider, ...pool } = claudePool();
    const model = deriveLimitPromptModel(
      input({
        lbSettings: { enabled: true, pools: [{ ...pool, fallback: "ask" }] },
        usageByInstance: new Map([
          ["claudeAgent", 100],
          ["claude_work", 100],
        ]),
      }),
    );
    expect(model.poolFull).not.toBeNull();
    expect(kinds(model)).toEqual(["wait", "pick"]);
    expect(model.preselected).toBe("pick");
  });

  it("hides pool options for a chat on another computer but still offers accounts", () => {
    const model = deriveLimitPromptModel(
      input({
        remote: true,
        usageByInstance: new Map([
          ["claudeAgent", 100],
          ["claude_work", 100],
        ]),
      }),
    );
    expect(model.pool).toBeNull();
    expect(model.poolFull).toBeNull();
    expect(kinds(model)).toEqual(["wait", "pick"]);

    const withRoom = deriveLimitPromptModel(input({ remote: true }));
    expect(kinds(withRoom)).toEqual(["wait", "account", "pick"]);
  });

  it("offers another account without a load balancer", () => {
    const model = deriveLimitPromptModel(
      input({ lbSettings: { enabled: false, pools: [claudePool()] } }),
    );
    expect(model.pool).toBeNull();
    expect(model.options[1]).toMatchObject({ kind: "account", instanceId: "claude_work" });
  });

  it("offers only waiting when nothing else is usable", () => {
    const model = deriveLimitPromptModel(
      input({
        lbSettings: { enabled: false, pools: [] },
        statuses: [ready("claudeAgent")],
      }),
    );
    expect(kinds(model)).toEqual(["wait"]);
    expect(model.preselected).toBe("wait");
  });

  it("follows the running session's account over the thread's selection", () => {
    const model = deriveLimitPromptModel(
      input({
        thread: {
          modelSelection: { provider: "claudeAgent", model: "claude-opus-4-6" },
          session: {
            provider: "claudeAgent",
            providerInstanceId: id("claude_work"),
          } as LimitPromptInput["thread"]["session"],
        },
        usageByInstance: new Map([["claude_work", 100]]),
      }),
    );
    expect(model.instanceId).toBe("claude_work");
    expect(model.options[1]).toMatchObject({ kind: "account", instanceId: "claudeAgent" });
  });
});
