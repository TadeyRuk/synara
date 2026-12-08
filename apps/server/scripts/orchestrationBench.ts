// FILE: apps/server/scripts/orchestrationBench.ts
// Purpose: Measures how fast and how reliably a parent chat learns that the chats it delegated
// have finished. It runs the real delivery code (the gateway's completion passes and the
// remote-wave pass) against an in-memory database with real timers and stubbed provider/worker
// answers, so it measures the orchestration layer itself, not model latency.
//
//   cd apps/server && bun scripts/orchestrationBench.ts --label before --no-remote-pass
//   cd apps/server && bun scripts/orchestrationBench.ts --label after --long-poll-ms 25000
//
// Writes benchmarks/orchestration/results/<label>.json. Nothing here touches ~/.synara.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Deferred, Effect, Fiber, Layer, Option, Queue, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../src/persistence/Layers/Sqlite.ts";
import {
  deliverGatewayCompletions,
  GATEWAY_DELIVERY_INTERVAL_MS,
} from "../src/agentGateway/completionDelivery.ts";
import { runGatewayDeliveryLoop } from "../src/agentGateway/deliveryLoop.ts";
import { AgentGatewayOperationRepositoryLive } from "../src/agentGateway/Layers/AgentGatewayOperationRepository.ts";
import { AgentGatewayOperationRepository } from "../src/agentGateway/Services/AgentGatewayOperationRepository.ts";
import {
  makeRemoteCompletionDelivery,
  REMOTE_DISCOVERY_INTERVAL_MS,
  REMOTE_LONG_POLL_MS,
} from "../src/agentGateway/remoteCompletionDelivery.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string, fallback: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1]! : fallback;
};
const label = value("label", "run");
const trials = Number(value("trials", "8"));
const timeoutMs = Number(value("timeout-s", "30")) * 1000;
const discoveryMs = Number(value("discovery-ms", String(REMOTE_DISCOVERY_INTERVAL_MS)));
const longPollMs = Number(value("long-poll-ms", String(REMOTE_LONG_POLL_MS)));
const remotePass = !flag("no-remote-pass");
/** Without turn-end events the loop keeps its old fixed pause: the "before" for local delivery. */
const kicks = !flag("no-kick");
/** Children ask to be heard in the creator\u0027s live turn (completionWake: always). */
const always = flag("always");

const ENV = "env-rukkan";
const CREATOR = "creator-thread";

interface TrialResult {
  /** Milliseconds from "the parent could be told" to the follow-up being dispatched; null = never. */
  readonly latencyMs: number | null;
  readonly wakes: number;
}

const waitResult = (children: ReadonlyArray<{ id: string; done: boolean }>) => ({
  content: [
    {
      type: "text" as const,
      text: JSON.stringify({
        allTerminal: children.every((child) => child.done),
        threads: children.map((child) => ({
          threadId: child.id,
          runId: child.done ? `run-${child.id}` : null,
          state: child.done ? "completed" : "running",
          terminal: child.done,
          summary: child.done ? "done" : null,
          summaryTruncated: false,
          error: null,
        })),
      }),
    },
  ],
});

/** One remote wave: children settle at the given offsets; the parent is busy until `idleAtMs`. */
const remoteTrial = (input: {
  /** When the delegating call records the wave, relative to the start of the trial. */
  readonly createdAtMs: number;
  readonly settleAtMs: ReadonlyArray<number>;
  readonly parentIdleAtMs: number;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const startedAt = Date.now();
    const children = input.settleAtMs.map((_, index) => ({
      threadId: `child-${index}`,
      environmentId: ENV,
      title: `Child ${index}`,
    }));
    const wakes: number[] = [];
    const woke = yield* Deferred.make<void>();
    const turns: Array<{ pendingMessageId: string | null }> = [];
    const parent = () => ({
      id: CREATOR,
      archivedAt: null,
      snoozedUntil: null,
      latestTurn: {
        turnId: "turn-9",
        state: Date.now() - startedAt >= input.parentIdleAtMs ? "completed" : "running",
      },
      session: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      claudeCacheReview: null,
      modelSelection: { provider: "claudeAgent", instanceId: "claude_proxy", model: "m" },
      runtimeMode: "approval-required",
      latestUserMessageAt: null,
    });
    const make = () =>
      makeRemoteCompletionDelivery(
        {
          sql,
          snapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.some(parent())),
          } as never,
          projectionTurns: { listByThreadId: () => Effect.succeed(turns) } as never,
          orchestrationEngine: {
            dispatch: (command: { message: { messageId: string } }) =>
              Effect.gen(function* () {
                wakes.push(Date.now());
                turns.push({ pendingMessageId: command.message.messageId });
                yield* Deferred.succeed(woke, undefined);
                return { sequence: wakes.length };
              }),
          } as never,
          // The worker's wait tool re-reads its database on this backoff until the chats settle
          // or the request's timeout passes.
          waitForRemoteThreads: ({ timeoutMs: requestTimeoutMs }: { timeoutMs: number }) =>
            Effect.gen(function* () {
              const deadline = Date.now() + requestTimeoutMs;
              let delay = 200;
              for (;;) {
                const states = children.map((child, index) => ({
                  id: child.threadId,
                  done: Date.now() - startedAt >= input.settleAtMs[index]!,
                }));
                if (states.every((state) => state.done) || Date.now() >= deadline)
                  return waitResult(states);
                yield* Effect.sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
                delay = Math.min(1_000, Math.ceil(delay * 1.5));
              }
            }),
        },
        { discoveryIntervalMs: discoveryMs, longPollMs },
      );

    const pass = remotePass ? yield* make() : Effect.void;
    // The gateway runs its passes in one loop with this pause between them.
    const loop = yield* Effect.forkChild(
      Effect.forever(pass.pipe(Effect.andThen(Effect.sleep(GATEWAY_DELIVERY_INTERVAL_MS)))),
    );
    // The delegating call records the wave some time after the trial starts.
    yield* Effect.sleep(input.createdAtMs);
    yield* sql`INSERT INTO projection_thread_activities
      (activity_id, thread_id, tone, kind, summary, payload_json, turn_id, created_at, sequence)
      VALUES ('act-1', ${CREATOR}, 'info', 'synara.threads.created', 'created',
        ${JSON.stringify({ environmentId: ENV, hostName: "rukkan", threads: children })},
        'turn-1', ${new Date().toISOString()}, 1)`;
    yield* Deferred.await(woke).pipe(Effect.timeoutOption(timeoutMs));
    yield* Fiber.interrupt(loop);

    // A restart rebuilds the pass; the follow-up's message id must stop a second wake.
    let extraWakes = 0;
    if (wakes.length > 0 && remotePass) {
      const before = wakes.length;
      const restarted = yield* make();
      yield* restarted;
      yield* Effect.sleep(600);
      extraWakes = wakes.length - before;
    }
    const ready = Math.max(Math.max(...input.settleAtMs), input.parentIdleAtMs) + startedAt;
    const result: TrialResult = {
      latencyMs: wakes.length > 0 ? Math.max(0, wakes[0]! - ready) : null,
      wakes: wakes.length + extraWakes,
    };
    return result;
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));

const rand = (min: number, max: number) => min + Math.random() * (max - min);

/** One local wave: children finish at the given offsets and the loop must wake their creator. */
const localTrial = (input: {
  readonly settleAtMs: ReadonlyArray<number>;
  /** The creator's turn keeps running until then; absent means it is already idle. */
  readonly parentBusyUntilMs?: number;
}) =>
  Effect.gen(function* () {
    const operations = yield* AgentGatewayOperationRepository;
    const startedAt = Date.now();
    const now = new Date(startedAt).toISOString();
    const ids = input.settleAtMs.map((_, index) => `child-${index}`);
    yield* operations.reserve({
      operationId: "op-1",
      callerThreadId: CREATOR,
      callerTurnId: "turn-9",
      operationKind: "create_threads",
      requestId: "op-1",
      fingerprint: "op-1",
      requestedCount: ids.length,
      planJson: JSON.stringify(
        ids.map((id) => ({
          ...(always ? { completionWake: "always" } : {}),
          ids: { threadId: id, messageId: `${id}:initial` },
        })),
      ),
      resumeContextJson: JSON.stringify({
        provider: "claudeAgent",
        instanceId: "claude_proxy",
        runtimeMode: "approval-required",
        latestUserMessageAt: null,
      }),
      allowAdditionalPlans: true,
      now,
    });
    yield* operations.complete({ operationId: "op-1", resultJson: "{}", now });

    const parentBusy = () =>
      input.parentBusyUntilMs !== undefined && Date.now() - startedAt < input.parentBusyUntilMs;
    const shellNow = () => ({
      id: CREATOR,
      archivedAt: null,
      snoozedUntil: null,
      latestTurn: { turnId: "turn-9", state: parentBusy() ? "running" : "completed" },
      session: parentBusy()
        ? { status: "running", activeTurnId: "turn-9", providerName: "claudeAgent" }
        : null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      claudeCacheReview: null,
      modelSelection: { provider: "claudeAgent", instanceId: "claude_proxy", model: "m" },
      runtimeMode: "approval-required",
      latestUserMessageAt: null,
    });
    const wakes: number[] = [];
    const woke = yield* Deferred.make<void>();
    const turnEnds = yield* Queue.unbounded<number>();
    const pass = deliverGatewayCompletions({
      repository: operations.completions,
      snapshotQuery: {
        getThreadShellById: () => Effect.succeed(Option.some(shellNow())),
      } as never,
      projectionTurns: { listByThreadId: () => Effect.succeed([]) } as never,
      orchestrationEngine: {
        dispatch: (command: { readonly type: string }) =>
          Effect.gen(function* () {
            // Per-child context records are dispatched too; only the follow-up turn is a wake.
            if (command.type === "thread.turn.start") {
              wakes.push(Date.now());
              yield* Deferred.succeed(woke, undefined);
            }
            return { sequence: 1 };
          }),
      } as never,
    });
    yield* Effect.forkScoped(
      runGatewayDeliveryLoop({
        pass,
        events: kicks ? Stream.fromQueue(turnEnds) : Stream.empty,
        endsTurn: () => true,
      }),
    );
    // Each child finishes: its turn-end event arrives, and its output settles a moment later.
    for (const [index, id] of ids.entries()) {
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          yield* Effect.sleep(input.settleAtMs[index]!);
          yield* Queue.offer(turnEnds, index);
          yield* Effect.sleep(rand(0, 80));
          yield* operations.completions.saveResult(
            id,
            JSON.stringify({ completedAt: new Date().toISOString(), summary: `result of ${id}` }),
          );
        }),
      );
    }
    yield* Deferred.await(woke).pipe(Effect.timeoutOption(timeoutMs));
    const ready = startedAt + Math.max(...input.settleAtMs);
    const result: TrialResult = {
      latencyMs: wakes.length > 0 ? Math.max(0, wakes[0]! - ready) : null,
      wakes: wakes.length,
    };
    return result;
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentGatewayOperationRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
    ),
  );



const scenarios: ReadonlyArray<{
  readonly id: string;
  readonly title: string;
  readonly make: () => Parameters<typeof remoteTrial>[0];
  readonly local?: () => Parameters<typeof localTrial>[0];
}> = [
  {
    id: "local-1",
    title: "1 local child",
    make: () => ({ createdAtMs: 0, settleAtMs: [], parentIdleAtMs: 0 }),
    local: () => ({ settleAtMs: [rand(1_000, 6_000)] }),
  },
  {
    id: "local-8",
    title: "8 local children, staggered",
    make: () => ({ createdAtMs: 0, settleAtMs: [], parentIdleAtMs: 0 }),
    local: () => ({ settleAtMs: Array.from({ length: 8 }, () => rand(1_000, 6_000)) }),
  },
  {
    id: "local-live",
    title: "1 local child, parent still working",
    make: () => ({ createdAtMs: 0, settleAtMs: [], parentIdleAtMs: 0 }),
    local: () => ({ settleAtMs: [rand(1_000, 3_000)], parentBusyUntilMs: rand(8_000, 12_000) }),
  },
  {
    id: "remote-1",
    title: "1 remote child, parent idle",
    make: () => {
      const created = rand(0, 3_000);
      return { createdAtMs: created, settleAtMs: [created + rand(500, 8_000)], parentIdleAtMs: 0 };
    },
  },
  {
    id: "remote-busy",
    title: "1 remote child, parent busy then idle",
    make: () => {
      const created = rand(0, 3_000);
      const settle = created + rand(500, 3_000);
      return {
        createdAtMs: created,
        settleAtMs: [settle],
        parentIdleAtMs: settle + rand(1_000, 6_000),
      };
    },
  },
  {
    id: "remote-8",
    title: "8 remote children, staggered",
    make: () => {
      const created = rand(0, 3_000);
      return {
        createdAtMs: created,
        settleAtMs: Array.from({ length: 8 }, () => created + rand(500, 8_000)),
        parentIdleAtMs: 0,
      };
    },
  },
];

const percentile = (sorted: readonly number[], q: number) =>
  sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;

const main = Effect.gen(function* () {
  const out: Array<Record<string, unknown>> = [];
  for (const scenario of scenarios) {
    const results = yield* Effect.all(
      Array.from({ length: trials }, () =>
        scenario.local ? localTrial(scenario.local()) : remoteTrial(scenario.make()),
      ),
      { concurrency: "unbounded" },
    );
    const latencies = results
      .flatMap((result) => (result.latencyMs === null ? [] : [result.latencyMs]))
      .toSorted((a, b) => a - b);
    out.push({
      id: scenario.id,
      title: scenario.title,
      trials,
      notified: latencies.length,
      never: results.length - latencies.length,
      duplicateWakes: results.filter((result) => result.wakes > 1).length,
      medianMs: percentile(latencies, 0.5),
      p90Ms: percentile(latencies, 0.9),
      maxMs: latencies.at(-1) ?? null,
      samplesMs: latencies.map((ms) => Math.round(ms)),
    });
    console.log(
      `${scenario.title}: notified ${latencies.length}/${trials}, median ${
        percentile(latencies, 0.5)?.toFixed(0) ?? "never"
      } ms, p90 ${percentile(latencies, 0.9)?.toFixed(0) ?? "never"} ms, duplicates ${
        results.filter((result) => result.wakes > 1).length
      }`,
    );
  }
  const report = {
    label,
    createdAt: new Date().toISOString(),
    config: {
      remotePass,
      kicks,
      always,
      discoveryMs,
      longPollMs,
      gatewayIntervalMs: GATEWAY_DELIVERY_INTERVAL_MS,
      trials,
      timeoutMs,
    },
    scenarios: out,
  };
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../benchmarks/orchestration/results");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${label}.json`);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`wrote ${file}`);
});

await Effect.runPromise(main);
