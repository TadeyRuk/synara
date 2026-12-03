// FILE: loadBalancer/balanceDispatchCommand.ts
// Purpose: Apply the load balancer to a chat a person starts. A new chat reaches the server as
// `thread.create` and, right after, its first `thread.turn.start`; both carry the account the
// composer had picked, and the first turn is what actually launches the session, so both are
// balanced. Running threads and threads made by agents or automations are never touched.

import type { OrchestrationCommand, OrchestrationThreadShell } from "@synara/contracts";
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

export const balanceDispatchCommand = (
  dependencies: BalanceDispatchCommandDependencies,
  command: OrchestrationCommand,
): Effect.Effect<OrchestrationCommand> => {
  const { loadBalancer, getThreadShell } = dependencies;
  if (command.type === "thread.create" && (command.creationSource ?? null) === null) {
    return loadBalancer
      .resolveInstanceForNewThread(command.modelSelection, {
        threadId: command.threadId,
        source: SOURCE,
      })
      .pipe(
        Effect.map((modelSelection) =>
          modelSelection === command.modelSelection ? command : { ...command, modelSelection },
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
              })
              .pipe(
                Effect.map((modelSelection) =>
                  modelSelection === selection ? command : { ...command, modelSelection },
                ),
              ),
      ),
    );
  }
  return Effect.succeed(command);
};
