import type {
  ModelSelection,
  OrchestrationCommand,
  OrchestrationThreadShell,
} from "@synara/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { balanceDispatchCommand } from "./balanceDispatchCommand.ts";
import type { LoadBalancerShape } from "./Services/LoadBalancer.ts";

const original = {
  provider: "claudeAgent",
  instanceId: "claudeAgent",
  model: "m",
} as ModelSelection;
const moved = { provider: "claudeAgent", instanceId: "claude_work", model: "m" } as ModelSelection;

const calls: Array<{ threadId?: string | undefined; source?: string | undefined }> = [];
const loadBalancer: LoadBalancerShape = {
  resolveInstanceForNewThread: (_selection, context) => {
    calls.push({ threadId: context?.threadId, source: context?.source });
    return Effect.succeed(moved);
  },
  pickReplacementInstance: () => Effect.succeed(null),
  findPool: () => Effect.succeed(null),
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
    const command = { type: "thread.turn.start", threadId: "t1", modelSelection: original };
    expect(await balance(command, shell())).toEqual({ ...command, modelSelection: moved });
  });

  it("never touches a running thread's later turns", async () => {
    const command = { type: "thread.turn.start", threadId: "t1", modelSelection: original };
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
    const noSelection = { type: "thread.turn.start", threadId: "t1" };
    expect(await balance(noSelection, shell())).toBe(noSelection);
    const other = { type: "thread.archive", threadId: "t1" };
    expect(await balance(other, shell())).toBe(other);
  });
});
