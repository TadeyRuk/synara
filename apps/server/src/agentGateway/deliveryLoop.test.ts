import { it } from "@effect/vitest";
import { Effect, Queue, Stream } from "effect";
import { describe, expect } from "vitest";
import {
  GATEWAY_DELIVERY_BURST_INTERVAL_MS,
  GATEWAY_DELIVERY_BURST_MS,
  GATEWAY_DELIVERY_INTERVAL_MS,
  gatewayDeliveryPause,
} from "./completionDelivery.ts";
import { runGatewayDeliveryLoop } from "./deliveryLoop.ts";

describe("gatewayDeliveryPause", () => {
  it("is quick only while work is pending inside the burst after a turn ended", () => {
    const base = { burstUntilMs: 10_000 };
    expect(gatewayDeliveryPause({ ...base, busy: true, nowMs: 9_000 })).toBe(
      GATEWAY_DELIVERY_BURST_INTERVAL_MS,
    );
    expect(gatewayDeliveryPause({ ...base, busy: false, nowMs: 9_000 })).toBe(
      GATEWAY_DELIVERY_INTERVAL_MS,
    );
    expect(gatewayDeliveryPause({ ...base, busy: true, nowMs: 10_000 })).toBe(
      GATEWAY_DELIVERY_INTERVAL_MS,
    );
    expect(GATEWAY_DELIVERY_BURST_MS).toBeGreaterThan(GATEWAY_DELIVERY_BURST_INTERVAL_MS);
  });
});

describe("runGatewayDeliveryLoop", () => {
  it.live("runs a pass right after a turn ends instead of waiting out the idle pause", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<string>();
        const passes: number[] = [];
        yield* Effect.forkScoped(
          runGatewayDeliveryLoop({
            pass: Effect.sync(() => {
              passes.push(Date.now());
              return { busy: false };
            }),
            events: Stream.fromQueue(events),
            endsTurn: (event) => event === "end",
          }),
        );
        yield* Effect.sleep(100);
        const before = passes.length;
        yield* Queue.offer(events, "other");
        yield* Effect.sleep(100);
        expect(passes.length).toBe(before);
        yield* Queue.offer(events, "end");
        yield* Effect.sleep(100);
        expect(passes.length).toBe(before + 1);
      }),
    ),
  );

  it.live("keeps re-checking quickly while work is pending after a turn ended", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<string>();
        let passes = 0;
        yield* Effect.forkScoped(
          runGatewayDeliveryLoop({
            pass: Effect.sync(() => ({ busy: ++passes < 100 })),
            events: Stream.fromQueue(events),
            endsTurn: () => true,
          }),
        );
        yield* Effect.sleep(50);
        yield* Queue.offer(events, "end");
        yield* Effect.sleep(700);
        // Idle pause alone would give about one pass in this window.
        expect(passes).toBeGreaterThanOrEqual(4);
      }),
    ),
  );

  it.live("survives a failing pass", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<string>();
        let passes = 0;
        yield* Effect.forkScoped(
          runGatewayDeliveryLoop({
            pass: Effect.suspend(() => (++passes === 1 ? Effect.fail("boom") : Effect.succeed({ busy: false }))),
            events: Stream.fromQueue(events),
            endsTurn: () => true,
          }),
        );
        yield* Effect.sleep(50);
        yield* Queue.offer(events, "end");
        yield* Effect.sleep(150);
        expect(passes).toBeGreaterThanOrEqual(2);
      }),
    ),
  );
});
