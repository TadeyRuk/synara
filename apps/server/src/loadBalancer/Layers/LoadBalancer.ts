import type {
  LoadBalancerPool,
  ModelSelection,
  ProviderKind,
  ServerProviderStatus,
  ServerProviderUsageSnapshot,
  ServerSettings,
} from "@synara/contracts";
import {
  resolveModelSelectionInstanceId,
  deriveProviderInstances,
} from "@synara/shared/providerInstances";
import {
  LOAD_BALANCER_LIMITED_PERCENT,
  resolvePoolFallbackActive,
  selectPoolInstance,
  tightestUsedPercent,
  type PoolInstanceSelection,
} from "@synara/shared/loadBalancer";
import { getDefaultModel } from "@synara/shared/model";
import type { TurnWeight } from "@synara/shared/turnWeight";
import { Cause, Effect, Layer } from "effect";

import { CliProxyUsage } from "../../cliProxy/Services/CliProxyUsage.ts";
import { cliProxyInstanceUsageSnapshots } from "../../cliProxy/instanceUsage.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { listProviderUsage } from "../../providerUsage/index.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  LoadBalancer,
  type LoadBalancerContext,
  type LoadBalancerShape,
} from "../Services/LoadBalancer.ts";

/** A new thread must not wait long on a cold usage read; past this the original account is kept. */
export const LOAD_BALANCER_USAGE_TIMEOUT = "3 seconds";

/** How long a reported limit counts when the provider did not say when it resets. */
export const LOAD_BALANCER_UNKNOWN_RESET_MS = 60 * 60 * 1000;

export interface LoadBalancerOptions {
  /**
   * Reads usage snapshots for one provider. Must serve cached data (never force a refresh); the
   * balancer bounds it with a timeout and treats any failure as "keep the original account".
   */
  readonly readUsage: (
    provider: ProviderKind,
  ) => Effect.Effect<ReadonlyArray<ServerProviderUsageSnapshot>, unknown>;
  /** Wall clock for reported limits; tests pin it. */
  readonly nowMs?: () => number;
}

/** The pool's pick, or "blind" when usage could not be read (the caller keeps its account). */
type PoolPick = PoolInstanceSelection | null | "blind";

interface FallbackTarget {
  readonly selection: ModelSelection;
  readonly reason: string;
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

    const nowMs = options.nowMs ?? Date.now;

    const withInstance = (selection: ModelSelection, instanceId: string): ModelSelection =>
      ({ ...selection, instanceId }) as ModelSelection;
    // Accounts that reported a usage limit, with the time the limit lapses. In memory on purpose:
    // it only bridges the gap until usage snapshots catch up (or forever for accounts whose usage
    // Synara cannot read), and a restart at worst allows one more attempt on a limited account.
    const limitedUntilByInstanceId = new Map<string, number>();

    const readUsageByInstanceId = (provider: ProviderKind, logContext: Record<string, unknown>) =>
      options.readUsage(provider).pipe(
        Effect.timeout(LOAD_BALANCER_USAGE_TIMEOUT),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.logWarning("load balancer: usage unavailable", {
                ...logContext,
                provider,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(null)),
        ),
        Effect.map((snapshots) => {
          // Blind to usage (timeout or error): do not guess, the caller keeps its account.
          if (snapshots === null) return null;
          const usage = new Map<string, number>();
          for (const snapshot of snapshots) {
            if (snapshot.provider !== provider || snapshot.instanceId === undefined) continue;
            if ((snapshot.status ?? "ok") !== "ok") continue;
            const percent = tightestUsedPercent(snapshot.limits);
            if (percent !== undefined) usage.set(snapshot.instanceId, percent);
          }
          // A reported limit wins over a snapshot that has not caught up yet.
          const now = nowMs();
          for (const [instanceId, untilMs] of limitedUntilByInstanceId) {
            if (untilMs <= now) limitedUntilByInstanceId.delete(instanceId);
            else usage.set(instanceId, LOAD_BALANCER_LIMITED_PERCENT);
          }
          return usage;
        }),
      );

    // Enabled, installed, signed-in accounts of one provider.
    const readAvailableInstanceIds = (provider: ProviderKind, settings: ServerSettings) =>
      providerHealth.getStatuses.pipe(
        Effect.map((statuses) => {
          const statusByInstanceId = new Map<string, ServerProviderStatus>();
          for (const status of statuses) {
            if (status.driver === provider) {
              statusByInstanceId.set(status.instanceId ?? status.provider, status);
            }
          }
          return deriveProviderInstances(settings)
            .filter(
              (instance) =>
                instance.driver === provider &&
                instance.enabled &&
                isUsableStatus(statusByInstanceId.get(instance.instanceId)),
            )
            .map((instance) => instance.instanceId as string);
        }),
      );

    const pickForPool = (
      pool: LoadBalancerPool,
      settings: ServerSettings,
      excludeInstanceIds: ReadonlyArray<string>,
      weight?: TurnWeight,
    ): Effect.Effect<PoolPick> =>
      Effect.gen(function* () {
        const [availableInstanceIds, usageByInstanceId] = yield* Effect.all([
          readAvailableInstanceIds(pool.provider, settings),
          readUsageByInstanceId(pool.provider, { pool: pool.id }),
        ]);
        if (usageByInstanceId === null) return "blind" as const;
        return selectPoolInstance({
          pool,
          usageByInstanceId,
          availableInstanceIds,
          excludeInstanceIds,
          weight,
        });
      });

    /**
     * The selection a pool's work goes to on its fallback provider, or null with no usable
     * fallback. The fallback account is the pool's chosen one, else the provider's default
     * account; when that account is in a pool of its own, that pool picks among its accounts.
     */
    const resolveFallbackTarget = (
      pool: LoadBalancerPool,
      settings: ServerSettings,
      excludeInstanceIds: ReadonlyArray<string>,
    ): Effect.Effect<FallbackTarget | null> =>
      Effect.gen(function* () {
        const provider = pool.fallbackProvider;
        if (pool.fallback !== "provider" || provider === undefined || provider === pool.provider) {
          return null;
        }
        const configured: string = pool.fallbackInstanceId ?? provider;
        const fallbackPool = settings.loadBalancer.pools.find(
          (candidate) =>
            candidate.provider === provider && candidate.instanceIds.includes(configured),
        );
        let instanceId: string;
        let reason: string;
        if (fallbackPool !== undefined) {
          const pick = yield* pickForPool(fallbackPool, settings, excludeInstanceIds);
          if (pick === "blind" || pick === null) return null;
          instanceId = pick.instanceId;
          reason = `fallback pool ${fallbackPool.id}: ${pick.reason}`;
        } else {
          if (excludeInstanceIds.includes(configured)) return null;
          const [availableInstanceIds, usageByInstanceId] = yield* Effect.all([
            readAvailableInstanceIds(provider, settings),
            readUsageByInstanceId(provider, { pool: pool.id, fallback: configured }),
          ]);
          if (usageByInstanceId === null || !availableInstanceIds.includes(configured)) return null;
          const usage = usageByInstanceId.get(configured);
          if (usage !== undefined && usage >= LOAD_BALANCER_LIMITED_PERCENT) return null;
          instanceId = configured;
          reason =
            usage === undefined
              ? "fallback account (usage unknown)"
              : `fallback account (${Math.round(usage)}%)`;
        }
        // The account's last new-chat model, else the provider's default model.
        const remembered = settings.newThreadDefaults.modelSelectionByProvider;
        const stored = remembered[instanceId] ?? remembered[configured];
        if (stored !== undefined && stored.provider === provider) {
          return { selection: withInstance(stored, instanceId), reason };
        }
        const model = getDefaultModel(provider);
        if (model === null) return null;
        return {
          selection: { provider, instanceId, model } as ModelSelection,
          reason,
        };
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

    const resolveInstanceForNewThread: LoadBalancerShape["resolveInstanceForNewThread"] = (
      selection,
      context,
    ) =>
      orKeepOriginal(
        Effect.gen(function* () {
          const { settings, pool } = yield* readEnabledPool(selection);
          if (!pool) return selection;
          const from = resolveModelSelectionInstanceId(selection);
          const pick = yield* pickForPool(pool, settings, [], context?.weight);
          const logContext = {
            threadId: context?.threadId,
            source: context?.source,
            pool: pool.id,
            from,
          };
          if (pick === "blind") return selection;
          if (resolvePoolFallbackActive(pool, pick)) {
            const fallback = yield* resolveFallbackTarget(pool, settings, []);
            if (fallback !== null) {
              yield* Effect.logInfo("load balancer: moved new thread to the pool's fallback", {
                ...logContext,
                to: resolveModelSelectionInstanceId(fallback.selection),
                provider: fallback.selection.provider,
                model: fallback.selection.model,
                reason: `${pick === null ? "no usable account" : "every account over its cap"}; ${fallback.reason}`,
              });
              return fallback.selection;
            }
            yield* Effect.logInfo("load balancer: fallback unavailable, staying on the pool", {
              ...logContext,
              fallbackProvider: pool.fallbackProvider,
            });
          }
          if (!pick) {
            yield* Effect.logInfo(
              "load balancer: no usable account, keeping the original",
              logContext,
            );
            return selection;
          }
          yield* Effect.logInfo(
            pick.instanceId === from
              ? "load balancer: kept account"
              : "load balancer: moved new thread to another account",
            {
              ...logContext,
              strategy: pool.strategy,
              ...(context?.weight !== undefined ? { weight: context.weight } : {}),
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
          const result = yield* pickForPool(pool, settings, [...excludeInstanceIds, from]);
          const pick = result === "blind" ? null : result;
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

    const pickFallbackSelection: LoadBalancerShape["pickFallbackSelection"] = (
      selection,
      excludeInstanceIds,
      context,
    ) =>
      orKeepOriginal(
        Effect.gen(function* () {
          const { settings, pool } = yield* readEnabledPool(selection);
          if (!pool || pool.fallback !== "provider") return null;
          const from = resolveModelSelectionInstanceId(selection);
          const fallback = yield* resolveFallbackTarget(pool, settings, [
            ...excludeInstanceIds,
            from,
          ]);
          yield* Effect.logInfo(
            fallback
              ? "load balancer: picked the pool's fallback"
              : "load balancer: the pool's fallback is unavailable",
            {
              threadId: context?.threadId,
              source: context?.source,
              pool: pool.id,
              from,
              fallbackProvider: pool.fallbackProvider,
              ...(fallback
                ? {
                    to: resolveModelSelectionInstanceId(fallback.selection),
                    model: fallback.selection.model,
                    reason: fallback.reason,
                  }
                : {}),
            },
          );
          return fallback?.selection ?? null;
        }),
        null,
        "choosing the pool's fallback",
        context,
      );

    const reportLimited: LoadBalancerShape["reportLimited"] = (instanceId, resetAt) =>
      Effect.gen(function* () {
        const now = nowMs();
        const resetMs = resetAt === null ? Number.NaN : Date.parse(resetAt);
        const untilMs =
          Number.isFinite(resetMs) && resetMs > now
            ? resetMs
            : Math.max(
                limitedUntilByInstanceId.get(instanceId) ?? 0,
                now + LOAD_BALANCER_UNKNOWN_RESET_MS,
              );
        limitedUntilByInstanceId.set(instanceId, untilMs);
        yield* Effect.logInfo("load balancer: account reported a usage limit", {
          instanceId,
          until: new Date(untilMs).toISOString(),
          resetKnown: Number.isFinite(resetMs) && resetMs > now,
        });
      });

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
      pickFallbackSelection,
      reportLimited,
      findPool,
    } satisfies LoadBalancerShape;
  });

export const LoadBalancerLive = Layer.effect(
  LoadBalancer,
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig;
    const serverSettings = yield* ServerSettingsService;
    const cliProxyUsage = yield* CliProxyUsage;
    // listProviderUsage reads the shared snapshot cache; it is never asked to refresh here. Accounts
    // that run through the CLI proxy are read from the proxy's own (cached) usage instead.
    return yield* makeLoadBalancer({
      readUsage: (provider) =>
        Effect.gen(function* () {
          const own = yield* listProviderUsage({ provider }).pipe(
            Effect.provideService(ServerConfig, serverConfig),
            Effect.provideService(ServerSettingsService, serverSettings),
          );
          const settings = yield* serverSettings.getSettings;
          const instances = deriveProviderInstances(settings).filter(
            (instance) => instance.driver === provider,
          );
          if (!settings.cliProxy.enabled || instances.length === 0) return own;
          const proxy = yield* cliProxyUsage.get({});
          if (proxy.status !== "ok") return own;
          const viaProxy = cliProxyInstanceUsageSnapshots({
            provider,
            instances,
            groups: proxy.providers,
            nowIso: new Date().toISOString(),
          });
          const proxied = new Set(viaProxy.map((snapshot) => snapshot.instanceId));
          return [...own.filter((snapshot) => !proxied.has(snapshot.instanceId)), ...viaProxy];
        }),
    });
  }),
);
