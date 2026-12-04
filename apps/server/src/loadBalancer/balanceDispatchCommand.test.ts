import type {
  LoadBalancerPool,
  ModelSelection,
  OrchestrationCommand,
  OrchestrationThreadShell,
} from "@synara/contracts";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

import { balanceDispatchCommand } from "./balanceDispatchCommand.ts";
import type { LoadBalancerShape } from "./Services/LoadBalancer.ts";

const original = {
  provider: "claudeAgent",
  instanceId: "claudeAgent",
  model: "m",
} as ModelSelection;
const moved = { provider: "claudeAgent", instanceId: "claude_work", model: "m" } as ModelSelection;
const fallback = { provider: "codex", instanceId: "codex", model: "gpt-5.5" } as ModelSelection;

const calls: Array<{ threadId?: string | undefined; source?: string | undefined }> = [];
const weights: Array<string | undefined> = [];
let poolStrategy: "fill" | "adaptive" | null = null;
let resolvesTo: ModelSelection = moved;
const loadBalancer: LoadBalancerShape = {
  resolveInstanceForNewThread: (_selection, context) => {
    calls.push({ threadId: context?.threadId, source: context?.source });
    weights.push(context?.weight);
    return Effect.succeed(resolvesTo);
  },
  pickReplacementInstance: () => Effect.succeed(null),
  pickFallbackSelection: () => Effect.succeed(null),
  reportLimited: () => Effect.void,
  findPool: () =>
    Effect.succeed(
      poolStrategy === null ? null : ({ strategy: poolStrategy } as unknown as LoadBalancerPool),
    ),
};

const shell = (overrides: Partial<OrchestrationThreadShell> = {}) =>
  ({
    latestTurn: null,
    latestUserMessageAt: null,
    creationSource: null,
    ...overrides,
  }) as OrchestrationThreadShell;

const balance = (command: unknown, threadShell: OrchestrationThreadShell | null) =>
  Effect.runPromise(
    balanceDispatchCommand(
      { loadBalancer, getThreadShell: () => Effect.succeed(threadShell) },
      command as OrchestrationCommand,
    ),
  );

describe("balanceDispatchCommand", () => {
  beforeEach(() => {
    calls.length = 0;
    weights.length = 0;
    poolStrategy = null;
    resolvesTo = moved;
  });

  it("balances a new chat's thread.create", async () => {
    calls.length = 0;
    const command = {
      type: "thread.create",
      threadId: "t1",
      modelSelection: original,
      creationSource: null,
    };
    expect(await balance(command, null)).toEqual({ ...command, modelSelection: moved });
    expect(calls).toEqual([{ threadId: "t1", source: "new-chat" }]);
  });

  it("leaves agent- and automation-created threads alone", async () => {
    for (const creationSource of [
      "synara_mcp",
      "external_mcp",
      "provider_native",
      "automation_run",
    ]) {
      const command = {
        type: "thread.create",
        threadId: "t1",
        modelSelection: original,
        creationSource,
      };
      expect(await balance(command, null)).toBe(command);
    }
  });

  it("balances the first turn of a chat that has not started", async () => {
    const command = {
      type: "thread.turn.start",
      message: { text: "hi", attachments: [] },
      threadId: "t1",
      modelSelection: original,
    };
    expect(await balance(command, shell())).toEqual({ ...command, modelSelection: moved });
  });

  it("never touches a running thread's later turns", async () => {
    const command = {
      type: "thread.turn.start",
      message: { text: "hi", attachments: [] },
      threadId: "t1",
      modelSelection: original,
    };
    const started = [
      shell({ latestTurn: { turnId: "turn" } as OrchestrationThreadShell["latestTurn"] }),
      shell({ latestUserMessageAt: "2026-01-01T00:00:00.000Z" as never }),
      shell({ creationSource: "synara_mcp" }),
      null,
    ];
    for (const threadShell of started) {
      expect(await balance(command, threadShell)).toBe(command);
    }
  });

  it("ignores a turn without a model selection and unrelated commands", async () => {
    const noSelection = {
      type: "thread.turn.start",
      message: { text: "hi", attachments: [] },
      threadId: "t1",
    };
    expect(await balance(noSelection, shell())).toBe(noSelection);
    const other = { type: "thread.archive", threadId: "t1" };
    expect(await balance(other, shell())).toBe(other);
  });

  it("passes a pool fallback on another provider through unchanged", async () => {
    resolvesTo = fallback;
    const create = {
      type: "thread.create",
      threadId: "t1",
      modelSelection: original,
      creationSource: null,
    };
    expect(await balance(create, null)).toEqual({ ...create, modelSelection: fallback });
    const turn = {
      type: "thread.turn.start",
      message: { text: "hi", attachments: [] },
      threadId: "t1",
      modelSelection: original,
    };
    expect(await balance(turn, shell({ modelSelection: fallback }))).toEqual({
      ...turn,
      modelSelection: fallback,
    });
  });

  it("keeps the account thread.create balanced onto when the first turn resolves elsewhere", async () => {
    const turn = {
      type: "thread.turn.start",
      message: { text: "hi", attachments: [] },
      threadId: "t1",
      modelSelection: original,
    };
    // thread.create went to the fallback; by the first turn an account has room again.
    resolvesTo = moved;
    expect(await balance(turn, shell({ modelSelection: fallback }))).toEqual({
      ...turn,
      modelSelection: fallback,
    });
    // thread.create went to claude_work; the turn now resolves to the fallback.
    resolvesTo = fallback;
    expect(await balance(turn, shell({ modelSelection: moved }))).toEqual({
      ...turn,
      modelSelection: { ...original, instanceId: "claude_work" },
    });
  });

  it("balances the first turn normally when thread.create kept the composer's account", async () => {
    const turn = {
      type: "thread.turn.start",
      message: { text: "hi", attachments: [] },
      threadId: "t1",
      modelSelection: original,
    };
    resolvesTo = fallback;
    expect(await balance(turn, shell({ modelSelection: original }))).toEqual({
      ...turn,
      modelSelection: fallback,
    });
  });
  describe("adaptive pool", () => {
    const turn = (text: string, modelSelection: ModelSelection = original) => ({
      type: "thread.turn.start",
      message: { text, attachments: [] },
      threadId: "t1",
      modelSelection,
    });

    it("leaves thread.create on the composer's account and balances the first turn", async () => {
      poolStrategy = "adaptive";
      const create = {
        type: "thread.create",
        threadId: "t1",
        modelSelection: original,
        creationSource: null,
      };
      expect(await balance(create, null)).toBe(create);
      expect(calls).toEqual([]);
      const first = turn("hi");
      expect(await balance(first, shell())).toEqual({ ...first, modelSelection: moved });
      expect(calls).toEqual([{ threadId: "t1", source: "new-chat" }]);
    });

    it("tells the balancer how heavy the first request is", async () => {
      poolStrategy = "adaptive";
      const opus = { ...original, model: "claude-opus-5-5", options: { effort: "high" } };
      await balance(
        turn("refactor the auth module and its tests", opus as ModelSelection),
        shell(),
      );
      const haiku = { ...original, model: "claude-haiku-5-5" };
      await balance(turn("what is a monad", haiku as ModelSelection), shell());
      expect(weights).toEqual(["heavy", "light"]);
    });

    it("still balances thread.create for other strategies", async () => {
      poolStrategy = "fill";
      const create = {
        type: "thread.create",
        threadId: "t1",
        modelSelection: original,
        creationSource: null,
      };
      expect(await balance(create, null)).toEqual({ ...create, modelSelection: moved });
    });
  });
});
