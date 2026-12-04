/**
 * LoadBalancer - Picks which account of a provider a new agent should run on.
 *
 * Spreads agents across the interchangeable accounts of one provider (a "pool" configured in
 * Settings) so one account's usage limit is not burned through while others sit idle. A pool can
 * fall back to another provider once every account is at its cap. Every method is total: any
 * failure keeps the caller's original account.
 *
 * @module loadBalancer/Services/LoadBalancer
 */
import type { LoadBalancerPool, ModelSelection } from "@synara/contracts";
import type { TurnWeight } from "@synara/shared/turnWeight";
import { ServiceMap } from "effect";
import type { Effect } from "effect";

export interface LoadBalancerContext {
  /** Thread the decision is for, used only in logs. */
  readonly threadId?: string | undefined;
  /** Where the request came from ("agent-gateway", "new-chat", "switch-on-limit"), for logs. */
  readonly source?: string | undefined;
  /** How heavy the chat's first request looks; only the "adaptive" strategy reads it. */
  readonly weight?: TurnWeight | undefined;
}

export interface LoadBalancerShape {
  /**
   * The model selection a brand-new thread should start with. When the load balancer is on and
   * the selection's account belongs to a pool, returns the same model on the pool's chosen
   * account. When every account of the pool is at or over its cap and the pool falls back to a
   * provider ("provider" fallback, never "ask" or "none"), returns the fallback's selection
   * instead, which has another provider and model. Otherwise returns the selection unchanged.
   * Never fails and never force-refreshes usage.
   */
  readonly resolveInstanceForNewThread: (
    selection: ModelSelection,
    context?: LoadBalancerContext,
  ) => Effect.Effect<ModelSelection>;

  /**
   * Another account of the selection's pool, for moving a running thread off an account that hit
   * its limit. The selection's own account and every id in `excludeInstanceIds` are never
   * returned. Null when the load balancer is off, the account is in no pool, or no other account
   * is usable. Does not check the pool's `onLimit`; read it from `findPool`.
   */
  readonly pickReplacementInstance: (
    selection: ModelSelection,
    excludeInstanceIds: ReadonlyArray<string>,
    context?: LoadBalancerContext,
  ) => Effect.Effect<ModelSelection | null>;

  /**
   * The pool fallback's selection for moving a running thread off a limited account: another
   * provider's account (the pool's fallback account, else that provider's default account,
   * balanced by its own pool when it is in one) with that account's last new-chat model, else the
   * provider's default model. Null when the selection's pool does not fall back to a provider, the
   * fallback account is in `excludeInstanceIds`, unusable, or limited, or the provider has no
   * default model. Does not check the pool's `onLimit`.
   */
  readonly pickFallbackSelection: (
    selection: ModelSelection,
    excludeInstanceIds: ReadonlyArray<string>,
    context?: LoadBalancerContext,
  ) => Effect.Effect<ModelSelection | null>;

  /**
   * Records that an account hit its usage limit, so every pick treats it as limited until
   * `resetAt` (one hour when the reset is unknown). Covers accounts whose usage Synara cannot
   * read, such as a CLI proxy account. In memory only.
   */
  readonly reportLimited: (instanceId: string, resetAt: string | null) => Effect.Effect<void>;

  /** The enabled load balancer pool the selection's account belongs to, or null. */
  readonly findPool: (selection: ModelSelection) => Effect.Effect<LoadBalancerPool | null>;
}

export class LoadBalancer extends ServiceMap.Service<LoadBalancer, LoadBalancerShape>()(
  "synara/loadBalancer/Services/LoadBalancer",
) {}
