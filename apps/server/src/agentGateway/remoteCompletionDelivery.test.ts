import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { describe, expect } from "vitest";
import type { OrchestrationCommand } from "@synara/contracts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";
import { gatewayWakeMessageId } from "./gatewayWake.ts";
import type { McpToolCallResult } from "./protocol.ts";
import {
  childrenReadByCreator,
  isRemoteWaveSettled,
  makeRemoteCompletionDelivery,
  parseRemoteWaitResult,
  remoteWaveFromRow,
  renderRemoteWakeText,
  type RemoteWave,
} from "./remoteCompletionDelivery.ts";

const ENV = "env-rukkan";
const CREATOR = "creator-thread";
const CHILD = "child-thread";
const created = "2026-12-08T03:10:12.875Z";
const recapPayload = JSON.stringify({
  source: "synara_mcp",
  environmentId: ENV,
  hostName: "rukkan",
  threads: [{ environmentId: ENV, threadId: CHILD, title: "Fix the thing" }],
});

const waitResult = (thread: Record<string, unknown>): McpToolCallResult => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({ allTerminal: thread.terminal === true, threads: [thread] }),
    },
  ],
});
const finished = {
  threadId: CHILD,
  runId: "run-1",
  state: "completed",
  terminal: true,
  summary: "Fixed it; tests pass.",
  summaryTruncated: false,
  error: null,
};

const wave: RemoteWave = remoteWaveFromRow({
  activityId: "act-1",
  threadId: CREATOR,
  createdAt: created,
  payloadJson: recapPayload,
})!;

describe("remote wave helpers", () => {
  it("reads a remote recap and ignores a local one", () => {
    expect(wave.waveId).toBe("remote:act-1");
    expect(wave.hostName).toBe("rukkan");
    expect(wave.children).toEqual([{ threadId: CHILD, environmentId: ENV, title: "Fix the thing" }]);
    expect(
      remoteWaveFromRow({
        activityId: "a",
        threadId: CREATOR,
        createdAt: created,
        payloadJson: JSON.stringify({ threads: [{ threadId: CHILD }] }),
      }),
    ).toBeNull();
    expect(
      remoteWaveFromRow({ activityId: "a", threadId: CREATOR, createdAt: created, payloadJson: "{" }),
    ).toBeNull();
  });

  it("does not settle on a running child, or on one that has no run yet until the grace passes", () => {
    const at = (offsetMs: number) => Date.parse(created) + offsetMs;
    const running = parseRemoteWaitResult(
      waitResult({ ...finished, state: "running", terminal: false }),
    )!;
    expect(isRemoteWaveSettled(wave, running, at(60_000))).toBe(false);
    // The wait tool reports a child that has not started as idle, which it counts as terminal.
    const notStarted = parseRemoteWaitResult(
      waitResult({ ...finished, runId: null, state: "idle" }),
    )!;
    expect(isRemoteWaveSettled(wave, notStarted, at(60_000))).toBe(false);
    expect(isRemoteWaveSettled(wave, notStarted, at(6 * 60_000))).toBe(true);
    expect(isRemoteWaveSettled(wave, parseRemoteWaitResult(waitResult(finished))!, at(1_000))).toBe(
      true,
    );
    expect(isRemoteWaveSettled(wave, new Map(), at(60_000))).toBe(false);
  });

  it("rejects an error or malformed worker answer", () => {
    expect(parseRemoteWaitResult(null)).toBeNull();
    expect(parseRemoteWaitResult({ content: [{ type: "text", text: "x" }], isError: true })).toBeNull();
    expect(parseRemoteWaitResult({ content: [{ type: "text", text: "not json" }] })).toBeNull();
  });

  it("knows which children the creator already read from its own wait calls", () => {
    const payload = (terminal: boolean) =>
      JSON.stringify({
        data: {
          item: {
            tool: "synara_wait_for_threads",
            result: waitResult({ ...finished, terminal, state: terminal ? "completed" : "running" }),
          },
        },
      });
    expect([...childrenReadByCreator([payload(true)], [CHILD])]).toEqual([CHILD]);
    expect([...childrenReadByCreator([payload(false)], [CHILD])]).toEqual([]);
    expect([...childrenReadByCreator(["{", payload(true)], ["other"])]).toEqual([]);
  });

  it("renders the results as reference data with the environment to read them from", () => {
    const outcomes = parseRemoteWaitResult(waitResult(finished))!;
    const body = renderRemoteWakeText(wave, outcomes);
    expect(body).toContain("reference data");
    expect(body).toContain(`environmentId ${ENV}`);
    expect(body).toContain(`${CHILD}, completed`);
    expect(body).toContain("Fixed it; tests pass.");
  });
});

const parent = (overrides: Record<string, unknown> = {}) => ({
  id: CREATOR,
  archivedAt: null,
  snoozedUntil: null,
  latestTurn: { turnId: "turn-9", state: "completed" },
  session: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  claudeCacheReview: null,
  modelSelection: { provider: "claudeAgent", instanceId: "claude_proxy", model: "m" },
  runtimeMode: "approval-required",
  latestUserMessageAt: "2026-12-08T03:00:00.000Z",
  ...overrides,
});

const harness = (input: {
  readonly parent?: ReturnType<typeof parent> | null;
  readonly turns?: ReadonlyArray<{ pendingMessageId: string | null }>;
  readonly answer: McpToolCallResult | null;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_thread_activities
      (activity_id, thread_id, tone, kind, summary, payload_json, turn_id, created_at, sequence)
      VALUES ('act-1', ${CREATOR}, 'info', 'synara.threads.created', 'created', ${recapPayload}, 'turn-1', ${new Date().toISOString()}, 1)`;
    const commands: OrchestrationCommand[] = [];
    const polls: Array<{ environmentId: string; timeoutMs: number }> = [];
    const pass = yield* makeRemoteCompletionDelivery({
      sql,
      snapshotQuery: {
        getThreadShellById: () =>
          Effect.succeed(input.parent === null ? Option.none() : Option.some(input.parent ?? parent())),
      } as unknown as ProjectionSnapshotQueryShape,
      projectionTurns: {
        listByThreadId: () => Effect.succeed(input.turns ?? []),
      } as unknown as ProjectionTurnRepositoryShape,
      orchestrationEngine: {
        dispatch: (command: OrchestrationCommand) =>
          Effect.sync(() => {
            commands.push(command);
            return { sequence: commands.length };
          }),
      } as unknown as OrchestrationEngineShape,
      waitForRemoteThreads: ({ environmentId, timeoutMs }) =>
        Effect.sync(() => {
          polls.push({ environmentId, timeoutMs });
          return input.answer;
        }),
    });
    return { sql, pass, commands, polls };
  });

/** Lets the watcher fibers run: they start on the first pass and settle within a few turns. */
const settle = (ms = 400) => Effect.sleep(ms);

describe("remote completion delivery", () => {
  it.live("wakes an idle creator once, with the results and a deterministic message id", () =>
    Effect.gen(function* () {
      const { pass, commands, polls } = yield* harness({ answer: waitResult(finished) });
      yield* pass;
      yield* settle();
      expect(polls).toEqual([{ environmentId: ENV, timeoutMs: 25_000 }]);
      expect(commands).toHaveLength(1);
      const command = commands[0] as Extract<OrchestrationCommand, { type: "thread.turn.start" }>;
      expect(command.threadId).toBe(CREATOR);
      expect(command.message.messageId).toBe(gatewayWakeMessageId("remote:act-1"));
      expect(command.message.text).toContain("Fixed it; tests pass.");
      expect(command.gatewayCompletionPrecondition).toMatchObject({
        sourceTurnId: "turn-9",
        provider: "claudeAgent",
        instanceId: "claude_proxy",
        runtimeMode: "approval-required",
        latestUserMessageAt: "2026-12-08T03:00:00.000Z",
      });
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.live("does not wake while the child is still working", () =>
    Effect.gen(function* () {
      const { pass, commands } = yield* harness({
        answer: waitResult({ ...finished, state: "running", terminal: false }),
      });
      yield* pass;
      yield* settle();
      expect(commands).toHaveLength(0);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.live("does not ask the worker while the creator is busy", () =>
    Effect.gen(function* () {
      const { pass, commands, polls } = yield* harness({
        parent: parent({ latestTurn: { turnId: "turn-9", state: "running" } }),
        answer: waitResult(finished),
      });
      yield* pass;
      yield* settle();
      expect(polls).toEqual([]);
      expect(commands).toHaveLength(0);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.live("does not wake a creator the user stopped", () =>
    Effect.gen(function* () {
      const { pass, commands } = yield* harness({
        parent: parent({ latestTurn: { turnId: "turn-9", state: "interrupted" } }),
        answer: waitResult(finished),
      });
      yield* pass;
      yield* settle();
      expect(commands).toHaveLength(0);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.live("does not wake twice after a restart: the follow-up's message id is the record", () =>
    Effect.gen(function* () {
      const { pass, commands, polls } = yield* harness({
        turns: [{ pendingMessageId: gatewayWakeMessageId("remote:act-1") }],
        answer: waitResult(finished),
      });
      yield* pass;
      yield* settle();
      expect(polls).toEqual([]);
      expect(commands).toHaveLength(0);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.live("does not wake for results the creator already read in its own wait call", () =>
    Effect.gen(function* () {
      const { sql, pass, commands, polls } = yield* harness({ answer: waitResult(finished) });
      yield* sql`INSERT INTO projection_thread_activities
        (activity_id, thread_id, tone, kind, summary, payload_json, turn_id, created_at, sequence)
        VALUES ('act-2', ${CREATOR}, 'tool', 'tool.completed', 'wait',
          ${JSON.stringify({ data: { item: { tool: "synara_wait_for_threads", result: waitResult(finished) } } })},
          'turn-1', ${new Date(Date.now() + 1_000).toISOString()}, 2)`;
      yield* pass;
      yield* settle();
      expect(polls).toEqual([]);
      expect(commands).toHaveLength(0);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.live("keeps watching when the worker cannot be reached", () =>
    Effect.gen(function* () {
      const { pass, commands, polls } = yield* harness({ answer: null });
      yield* pass;
      yield* settle();
      expect(polls).toHaveLength(1);
      expect(commands).toHaveLength(0);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.live("starts one watcher per wave however often the pass runs", () =>
    Effect.gen(function* () {
      const { pass, polls } = yield* harness({
        answer: waitResult({ ...finished, state: "running", terminal: false }),
      });
      yield* pass;
      yield* pass;
      yield* settle();
      expect(polls).toHaveLength(1);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );
});
