// FILE: deliveryLoop.ts
// Purpose: The loop that delivers finished delegated work to the chats that started it.
// It sleeps between passes, but a turn ending anywhere wakes it at once and starts a short burst
// of quick passes while work is pending, so a creator hears about a finished child within a
// fraction of a second instead of waiting out the idle pause. Production and the orchestration
// benchmark both run this function.
import { Effect, Queue, Stream } from "effect";
import { GATEWAY_DELIVERY_BURST_MS, gatewayDeliveryPause } from "./completionDelivery.ts";

export const runGatewayDeliveryLoop = <E>(input: {
  /** One delivery pass; `busy` says delegated work is still pending. */
  readonly pass: Effect.Effect<{ readonly busy: boolean }, unknown>;
  /** Domain events; each one for which `endsTurn` is true wakes the loop. */
  readonly events: Stream.Stream<E>;
  readonly endsTurn: (event: E) => boolean;
}) =>
  Effect.gen(function* () {
    const kick = yield* Queue.sliding<void>(1);
    yield* Effect.forkScoped(
      Stream.runForEach(input.events, (event) =>
        input.endsTurn(event) ? Queue.offer(kick, undefined) : Effect.void,
      ),
    );
    let burstUntilMs = 0;
    yield* Effect.forever(
      input.pass.pipe(
        Effect.map((result) => result.busy),
        Effect.catch((error) =>
          Effect.logWarning("gateway completion scan failed", { error }).pipe(Effect.as(false)),
        ),
        Effect.flatMap((busy) =>
          Effect.race(
            Effect.sleep(gatewayDeliveryPause({ busy, burstUntilMs, nowMs: Date.now() })),
            Queue.take(kick).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  burstUntilMs = Date.now() + GATEWAY_DELIVERY_BURST_MS;
                }),
              ),
            ),
          ),
        ),
      ),
    );
  });
