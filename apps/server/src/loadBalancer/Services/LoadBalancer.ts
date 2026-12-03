/**
 * LoadBalancer - Picks which account of a provider a new agent should run on.
 *
 * Spreads agents across the interchangeable accounts of one provider (a "pool" configured in
 * Settings) so one account's usage limit is not burned through while others sit idle. Every
 * method is total: any failure keeps the caller's original account.
 *
 * @module loadBalancer/Services/LoadBalancer
 */
import type { LoadBalancerPool, ModelSelection } from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect } from "effect";

export interface LoadBalancerContext {
  /** Thread the decision is for, used only in logs. */
  readonly threadId?: string | undefined;
  /** Where the request came from ("agent-gateway", "new-chat", "switch-on-limit"), for logs. */
  readonly source?: string | undefined;
}

export interface LoadBalancerShape {
  /**
   * The model selection a brand-new thread should start with. When the load balancer is on and
   * the selection's account belongs to a pool, returns the same model on the pool's chosen
   * account; otherwise returns the selection unchanged. Never fails and never force-refreshes
   * usage.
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

  /** The enabled load balancer pool the selection's account belongs to, or null. */
  readonly findPool: (selection: ModelSelection) => Effect.Effect<LoadBalancerPool | null>;
}

export class LoadBalancer extends ServiceMap.Service<LoadBalancer, LoadBalancerShape>()(
  "synara/loadBalancer/Services/LoadBalancer",
) {}
