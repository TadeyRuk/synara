// FILE: limitPrompt.logic.ts
// Purpose: What the usage-limit card offers when a chat's account hits its limit: wait for the
//          reset, continue on another account of the same provider with room, continue on the
//          pool's fallback provider, or pick any signed-in provider and account. Pure; the card
//          renders it and ChatView continues the chat in place (same-thread handoff + resume).
// Layer: Chat composer logic (no React)
// Exports: deriveLimitPromptModel, LimitPromptModel, LimitPromptOption, LimitPromptOptionKind,
//          LimitPromptPickTarget

import type {
  LoadBalancerPool,
  LoadBalancerSettings,
  ProviderInstanceId,
  ProviderKind,
  ServerProviderStatus,
} from "@synara/contracts";
import { LOAD_BALANCER_LIMITED_PERCENT, selectPoolInstance } from "@synara/shared/loadBalancer";

import type { ProviderInstanceOption } from "~/appSettings";
import { findProviderStatus, isProviderUsable } from "~/lib/providerAvailability";
import { resolveAvailableHandoffTargets, type ThreadHandoffTarget } from "~/lib/threadHandoff";
import type { Thread } from "~/types";

export type LimitPromptOption =
  | { readonly kind: "wait" }
  | {
      readonly kind: "account";
      readonly provider: ProviderKind;
      readonly instanceId: ProviderInstanceId;
      readonly usage: number | undefined;
    }
  | {
      readonly kind: "fallback";
      readonly provider: ProviderKind;
      readonly instanceId: ProviderInstanceId;
    }
  | { readonly kind: "pick" };

export type LimitPromptOptionKind = LimitPromptOption["kind"];

export interface LimitPromptPickTarget extends ThreadHandoffTarget {
  readonly usage: number | undefined;
  /** At its limit; listed but not choosable. */
  readonly limited: boolean;
}

export interface LimitPromptModel {
  readonly provider: ProviderKind;
  readonly instanceId: ProviderInstanceId;
  /** The enabled pool this chat's account belongs to (never for a remote chat). */
  readonly pool: LoadBalancerPool | null;
  /** Set when no other account of the pool has room: the card says every account is full. */
  readonly poolFull: {
    readonly provider: ProviderKind;
    /** Future resets of the pool's accounts, soonest first. */
    readonly resets: ReadonlyArray<{
      readonly instanceId: ProviderInstanceId;
      readonly resetAt: string;
    }>;
  } | null;
  /** In display order; "wait" is always first. */
  readonly options: ReadonlyArray<LimitPromptOption>;
  readonly preselected: LimitPromptOptionKind;
  readonly pickTargets: ReadonlyArray<LimitPromptPickTarget>;
}

export interface LimitPromptInput {
  readonly thread: Pick<Thread, "modelSelection" | "session">;
  readonly lbSettings: LoadBalancerSettings;
  /** Tightest-window used percent per account. */
  readonly usageByInstance: ReadonlyMap<string, number>;
  /** Tightest-window reset per account (ISO). */
  readonly resetAtByInstance: ReadonlyMap<string, string>;
  readonly statuses: readonly ServerProviderStatus[];
  readonly providerInstances: ReadonlyArray<ProviderInstanceOption>;
  readonly nowMs: number;
  /**
   * The chat runs on another computer (a tailnet or offload host). This computer's pools say
   * nothing about that host's accounts, so pool-specific options are hidden.
   */
  readonly remote: boolean;
}

const isLimited = (usage: number | undefined) =>
  usage !== undefined && usage >= LOAD_BALANCER_LIMITED_PERCENT;

/** The pool account that would take over: the server's switch-on-limit rule, current excluded. */
function pickSameProviderAccount(
  pool: Pick<LoadBalancerPool, "instanceIds" | "strategy" | "capPercent" | "accountOverrides">,
  input: LimitPromptInput,
  available: ReadonlySet<string>,
  currentInstanceId: string,
): ProviderInstanceId | null {
  const selection = selectPoolInstance({
    pool,
    usageByInstanceId: input.usageByInstance,
    availableInstanceIds: available,
    excludeInstanceIds: [currentInstanceId],
  });
  return (selection?.instanceId as ProviderInstanceId | undefined) ?? null;
}

/**
 * The account the pool's fallback would use, mirroring the server: the chosen account, else the
 * provider's default account; an account in an enabled pool is balanced by that pool, any
 * other one must be usable and under its limit.
 */
function resolveFallbackInstance(
  pool: LoadBalancerPool,
  input: LimitPromptInput,
  available: ReadonlySet<string>,
): { provider: ProviderKind; instanceId: ProviderInstanceId } | null {
  const provider = pool.fallbackProvider;
  if (pool.fallback !== "provider" || provider === undefined || provider === pool.provider) {
    return null;
  }
  const target =
    pool.fallbackInstanceId ??
    input.providerInstances.find((instance) => instance.provider === provider && instance.isDefault)
      ?.instanceId ??
    (provider as string as ProviderInstanceId);
  const targetPool = input.lbSettings.pools.find(
    (candidate) => candidate.provider === provider && candidate.instanceIds.includes(target),
  );
  if (targetPool) {
    const selection = selectPoolInstance({
      pool: targetPool,
      usageByInstanceId: input.usageByInstance,
      availableInstanceIds: available,
    });
    return selection ? { provider, instanceId: selection.instanceId as ProviderInstanceId } : null;
  }
  if (!available.has(target) || isLimited(input.usageByInstance.get(target))) return null;
  return { provider, instanceId: target };
}

export function deriveLimitPromptModel(input: LimitPromptInput): LimitPromptModel {
  const provider = input.thread.session?.provider ?? input.thread.modelSelection.provider;
  const instanceId = (input.thread.session?.providerInstanceId ??
    input.thread.modelSelection.instanceId ??
    provider) as ProviderInstanceId;

  const available = new Set<string>(
    input.providerInstances
      .filter(
        (instance) =>
          instance.enabled &&
          isProviderUsable(
            findProviderStatus(input.statuses, instance.provider, instance.instanceId),
          ),
      )
      .map((instance) => instance.instanceId),
  );

  const pool =
    input.remote || !input.lbSettings.enabled
      ? null
      : (input.lbSettings.pools.find(
          (candidate) =>
            candidate.provider === provider && candidate.instanceIds.includes(instanceId),
        ) ?? null);

  // Without a pool every account of the provider counts, least used first.
  const accountPool = pool ?? {
    instanceIds: input.providerInstances
      .filter((instance) => instance.provider === provider)
      .map((instance) => instance.instanceId),
    strategy: "spread" as const,
    capPercent: 100,
  };
  const accountInstanceId = pickSameProviderAccount(accountPool, input, available, instanceId);

  const poolFull =
    pool !== null && accountInstanceId === null
      ? {
          provider,
          resets: pool.instanceIds
            .flatMap((member) => {
              const resetAt = input.resetAtByInstance.get(member);
              const resetMs = resetAt ? Date.parse(resetAt) : Number.NaN;
              return resetAt && Number.isFinite(resetMs) && resetMs > input.nowMs
                ? [{ instanceId: member, resetAt, resetMs }]
                : [];
            })
            .toSorted((left, right) => left.resetMs - right.resetMs)
            .map(({ instanceId: member, resetAt }) => ({ instanceId: member, resetAt })),
        }
      : null;

  const fallback =
    pool !== null && poolFull !== null ? resolveFallbackInstance(pool, input, available) : null;

  const pickTargets: LimitPromptPickTarget[] = resolveAvailableHandoffTargets({
    sourceProvider: provider,
    sourceProviderInstanceId: instanceId,
    providerInstances: input.providerInstances,
    providerStatuses: input.statuses,
  }).map((target) => {
    const usage = input.usageByInstance.get(target.instanceId);
    return {
      provider: target.provider,
      instanceId: target.instanceId,
      label: target.label,
      usage,
      limited: isLimited(usage),
    };
  });
  const canPick = pickTargets.some((target) => !target.limited);

  const options: LimitPromptOption[] = [{ kind: "wait" }];
  if (accountInstanceId !== null) {
    options.push({
      kind: "account",
      provider,
      instanceId: accountInstanceId,
      usage: input.usageByInstance.get(accountInstanceId),
    });
  }
  if (fallback !== null) options.push({ kind: "fallback", ...fallback });
  if (canPick) options.push({ kind: "pick" });

  const preselected: LimitPromptOptionKind =
    fallback !== null
      ? "fallback"
      : accountInstanceId !== null
        ? "account"
        : pool?.fallback === "ask" && canPick
          ? "pick"
          : "wait";

  return { provider, instanceId, pool, poolFull, options, preselected, pickTargets };
}
