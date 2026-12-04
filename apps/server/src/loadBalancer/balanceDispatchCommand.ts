// FILE: loadBalancer/balanceDispatchCommand.ts
// Purpose: Apply the load balancer to a chat a person starts. A new chat reaches the server as
// `thread.create` and, right after, its first `thread.turn.start`; both carry the account the
// composer had picked, and the first turn is what actually launches the session, so both are
// balanced. Running threads and threads made by agents or automations are never touched.
// Balancing may hand back another provider and model (a pool's fallback); the result passes
// through unchanged, and the first turn keeps the account the thread was already balanced onto.

import type {
  ModelSelection,
  OrchestrationCommand,
  OrchestrationThreadShell,
} from "@synara/contracts";
import { resolveModelSelectionInstanceId } from "@synara/shared/providerInstances";
import { estimateTurnWeight, type TurnWeight } from "@synara/shared/turnWeight";
import { Effect } from "effect";

import type { LoadBalancerShape } from "./Services/LoadBalancer.ts";

export interface BalanceDispatchCommandDependencies {
  readonly loadBalancer: LoadBalancerShape;
  readonly getThreadShell: (
    threadId: OrchestrationThreadShell["id"],
  ) => Effect.Effect<OrchestrationThreadShell | null>;
}

const SOURCE = "new-chat";

/** True for a thread no turn has been requested on yet. */
function hasNotStarted(shell: OrchestrationThreadShell): boolean {
  return shell.latestTurn === null && (shell.latestUserMessageAt ?? null) === null;
}

/** The reasoning effort a selection carries, under the names the providers use for it. */
function selectionEffort(selection: ModelSelection): string | undefined {
  const options: unknown = selection.options;
  if (options === null || typeof options !== "object") return undefined;
  const record = options as Record<string, unknown>;
  for (const key of ["effort", "reasoningEffort", "reasoning_effort"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/** How heavy the first request of a chat looks, from the prompt, attachments, model and effort. */
function firstTurnWeight(
  command: Extract<OrchestrationCommand, { type: "thread.turn.start" }>,
  selection: ModelSelection,
): TurnWeight {
  return estimateTurnWeight({
    model: selection.model,
    effort: selectionEffort(selection),
    promptChars: command.message.text.length,
    attachmentCount: command.message.attachments.length,
    prompt: command.message.text,
  }).weight;
}

function sameAccount(left: ModelSelection, right: ModelSelection): boolean {
  return (
    left.provider === right.provider &&
    resolveModelSelectionInstanceId(left) === resolveModelSelectionInstanceId(right)
  );
}

/**
 * The first turn's balanced selection. When `thread.create` already moved the thread off the
 * composer's account (the shell no longer matches the turn's selection) and balancing the turn
 * now lands somewhere else, the shell wins: usage can shift between the two commands, and the
 * thread must not start on a third account or flip back after being moved to a fallback.
 */
function preferBalancedShell(
  shell: OrchestrationThreadShell,
  requested: ModelSelection,
  resolved: ModelSelection,
): ModelSelection {
  const balancedShell = shell.modelSelection;
  if (
    balancedShell === undefined ||
    sameAccount(balancedShell, requested) ||
    sameAccount(balancedShell, resolved)
  ) {
    return resolved;
  }
  return balancedShell.provider === requested.provider
    ? ({
        ...requested,
        instanceId: resolveModelSelectionInstanceId(balancedShell),
      } as ModelSelection)
    : balancedShell;
}

export const balanceDispatchCommand = (
  dependencies: BalanceDispatchCommandDependencies,
  command: OrchestrationCommand,
): Effect.Effect<OrchestrationCommand> => {
  const { loadBalancer, getThreadShell } = dependencies;
  if (command.type === "thread.create" && (command.creationSource ?? null) === null) {
    const createSelection = command.modelSelection;
    // An adaptive pool sizes the first request, which does not exist yet: leave the account the
    // composer picked and let the first turn choose.
    return loadBalancer.findPool(createSelection).pipe(
      Effect.flatMap((pool) =>
        pool?.strategy === "adaptive"
          ? Effect.succeed(command)
          : loadBalancer
              .resolveInstanceForNewThread(createSelection, {
                threadId: command.threadId,
                source: SOURCE,
              })
              .pipe(
                Effect.map((modelSelection) =>
                  modelSelection === createSelection ? command : { ...command, modelSelection },
                ),
              ),
      ),
    );
  }
  if (command.type === "thread.turn.start" && command.modelSelection !== undefined) {
    const selection = command.modelSelection;
    return getThreadShell(command.threadId).pipe(
      Effect.flatMap((shell) =>
        shell === null || !hasNotStarted(shell) || shell.creationSource !== null
          ? Effect.succeed(command)
          : loadBalancer
              .resolveInstanceForNewThread(selection, {
                threadId: command.threadId,
                source: SOURCE,
                weight: firstTurnWeight(command, selection),
              })
              .pipe(
                Effect.map((resolved) => {
                  const modelSelection = preferBalancedShell(shell, selection, resolved);
                  return modelSelection === selection ? command : { ...command, modelSelection };
                }),
              ),
      ),
    );
  }
  return Effect.succeed(command);
};
