import type {
  LoadBalancerPool,
  ModelSelection,
  ProviderKind,
  ServerProviderStatus,
  ServerProviderUsageSnapshot,
} from "@synara/contracts";
import {
  resolveModelSelectionInstanceId,
  deriveProviderInstances,
} from "@synara/shared/providerInstances";
import { Cause, Effect, Layer } from "effect";

import { ServerConfig } from "../../config.ts";
import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { listProviderUsage } from "../../providerUsage/index.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { selectPoolInstance, tightestUsedPercent } from "../selectPoolInstance.ts";
import {
  LoadBalancer,
  type LoadBalancerContext,
  type LoadBalancerShape,
} from "../Services/LoadBalancer.ts";

/** A new thread must not wait long on a cold usage read; past this the original account is kept. */
export const LOAD_BALANCER_USAGE_TIMEOUT = "3 seconds";

export interface LoadBalancerOptions {
  /**
   * Reads usage snapshots for one provider. Must serve cached data (never force a refresh); the
   * balancer bounds it with a timeout and treats any failure as "keep the original account".
   */
  readonly readUsage: (
    provider: ProviderKind,
  ) => Effect.Effect<ReadonlyArray<ServerProviderUsageSnapshot>, unknown>;
}

function isUsableStatus(status: ServerProviderStatus | undefined): boolean {
  return (
    status !== undefined &&
    status.enabled !== false &&
    status.available &&
    status.status !== "error" &&
    status.authStatus !== "unauthenticated"
  );
}

export const makeLoadBalancer = (options: LoadBalancerOptions) =>
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettingsService;
    const providerHealth = yield* ProviderHealth;

    const findPoolIn = (
      pools: ReadonlyArray<LoadBalancerPool>,
      selection: ModelSelection,
    ): LoadBalancerPool | null => {
      const instanceId = resolveModelSelectionInstanceId(selection);
      return (
        pools.find(
          (pool) => pool.provider === selection.provider && pool.instanceIds.includes(instanceId),
        ) ?? null
      );
    };

    const readEnabledPool = (selection: ModelSelection) =>
      serverSettings.getSettings.pipe(
        Effect.map((settings) =>
          settings.loadBalancer.enabled
            ? { settings, pool: findPoolIn(settings.loadBalancer.pools, selection) }
            : { settings, pool: null },
        ),
      );

    const readUsageByInstanceId = (pool: LoadBalancerPool) =>
      options.readUsage(pool.provider).pipe(
        Effect.timeout(LOAD_BALANCER_USAGE_TIMEOUT),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.logWarning("load balancer: usage unavailable", {
                pool: pool.id,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(null)),
        ),
        Effect.map((snapshots) => {
          // Blind to usage (timeout or error): do not guess, the caller keeps its account.
          if (snapshots === null) return null;
          const usage = new Map<string, number>();
          for (const snapshot of snapshots) {
            if (snapshot.provider !== pool.provider || snapshot.instanceId === undefined) continue;
            if ((snapshot.status ?? "ok") !== "ok") continue;
            const percent = tightestUsedPercent(snapshot.limits);
            if (percent !== undefined) usage.set(snapshot.instanceId, percent);
          }
          return usage;
        }),
      );

    const pickForPool = (
      pool: LoadBalancerPool,
      settings: Parameters<typeof deriveProviderInstances>[0],
      excludeInstanceIds: ReadonlyArray<string>,
    ) =>
      Effect.gen(function* () {
        const [statuses, usageByInstanceId] = yield* Effect.all([
          providerHealth.getStatuses,
          readUsageByInstanceId(pool),
        ]);
        const statusByInstanceId = new Map<string, ServerProviderStatus>();
        for (const status of statuses) {
          if (status.driver === pool.provider) {
            statusByInstanceId.set(status.instanceId ?? status.provider, status);
          }
        }
        const availableInstanceIds = deriveProviderInstances(settings)
          .filter(
            (instance) =>
              instance.driver === pool.provider &&
              instance.enabled &&
              isUsableStatus(statusByInstanceId.get(instance.instanceId)),
          )
          .map((instance) => instance.instanceId as string);
        if (usageByInstanceId === null) return null;
        return selectPoolInstance({
          pool,
          usageByInstanceId,
          availableInstanceIds,
          excludeInstanceIds,
        });
      });

    // The balancer must never fail or stall a thread: on any error keep the original selection.
    const orKeepOriginal = <A>(
      effect: Effect.Effect<A, unknown>,
      fallback: A,
      what: string,
      context: LoadBalancerContext | undefined,
    ) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.logWarning(`load balancer: ${what} failed, keeping the original account`, {
                threadId: context?.threadId,
                source: context?.source,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(fallback)),
        ),
      );

    const withInstance = (selection: ModelSelection, instanceId: string): ModelSelection =>
      ({ ...selection, instanceId }) as ModelSelection;

    const resolveInstanceForNewThread: LoadBalancerShape["resolveInstanceForNewThread"] = (
      selection,
      context,
    ) =>
      orKeepOriginal(
        Effect.gen(function* () {
          const { settings, pool } = yield* readEnabledPool(selection);
          if (!pool) return selection;
          const from = resolveModelSelectionInstanceId(selection);
          const pick = yield* pickForPool(pool, settings, []);
          if (!pick) {
            yield* Effect.logInfo("load balancer: no usable account, keeping the original", {
              threadId: context?.threadId,
              source: context?.source,
              pool: pool.id,
              from,
            });
            return selection;
          }
          yield* Effect.logInfo(
            pick.instanceId === from
              ? "load balancer: kept account"
              : "load balancer: moved new thread to another account",
            {
              threadId: context?.threadId,
              source: context?.source,
              pool: pool.id,
              strategy: pool.strategy,
              from,
              to: pick.instanceId,
              reason: pick.reason,
            },
          );
          return pick.instanceId === from ? selection : withInstance(selection, pick.instanceId);
        }),
        selection,
        "choosing an account",
        context,
      );

    const pickReplacementInstance: LoadBalancerShape["pickReplacementInstance"] = (
      selection,
      excludeInstanceIds,
      context,
    ) =>
      orKeepOriginal(
        Effect.gen(function* () {
          const { settings, pool } = yield* readEnabledPool(selection);
          if (!pool) return null;
          const from = resolveModelSelectionInstanceId(selection);
          const pick = yield* pickForPool(pool, settings, [...excludeInstanceIds, from]);
          yield* Effect.logInfo(
            pick
              ? "load balancer: picked a replacement account"
              : "load balancer: no replacement account available",
            {
              threadId: context?.threadId,
              source: context?.source,
              pool: pool.id,
              strategy: pool.strategy,
              from,
              ...(pick ? { to: pick.instanceId, reason: pick.reason } : {}),
            },
          );
          return pick ? withInstance(selection, pick.instanceId) : null;
        }),
        null,
        "choosing a replacement account",
        context,
      );

    const findPool: LoadBalancerShape["findPool"] = (selection) =>
      readEnabledPool(selection).pipe(
        Effect.map(({ pool }) => pool),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.succeed(null),
        ),
      );

    return {
      resolveInstanceForNewThread,
      pickReplacementInstance,
      findPool,
    } satisfies LoadBalancerShape;
  });

export const LoadBalancerLive = Layer.effect(
  LoadBalancer,
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig;
    const serverSettings = yield* ServerSettingsService;
    // listProviderUsage reads the shared snapshot cache; it is never asked to refresh here.
    return yield* makeLoadBalancer({
      readUsage: (provider) =>
        listProviderUsage({ provider }).pipe(
          Effect.provideService(ServerConfig, serverConfig),
          Effect.provideService(ServerSettingsService, serverSettings),
        ),
    });
  }),
);
