// FILE: offloadChats.ts
// Purpose: The reduced view of a chat that another of the operator's machines may see and act on.
import type {
  OffloadChat,
  OffloadChatAction,
  OffloadChatSummary,
  OrchestrationThread,
  OrchestrationThreadShell,
} from "@synara/contracts";

const MAX_MESSAGES = 60;
const MAX_MESSAGE_CHARS = 40_000;
const TRUNCATED_DETAIL_MIN_CHARS = 1_000;

type ThreadState = Pick<
  OrchestrationThreadShell,
  "id" | "title" | "modelSelection" | "updatedAt" | "latestTurn" | "session"
> & {
  readonly hasPendingApprovals?: boolean | undefined;
  readonly hasPendingUserInput?: boolean | undefined;
};

export function summarizeChat(thread: ThreadState, project: string): OffloadChatSummary {
  return {
    threadId: thread.id,
    title: thread.title,
    project,
    provider: thread.modelSelection.provider,
    status: thread.hasPendingApprovals
      ? "approval"
      : thread.hasPendingUserInput
        ? "input"
        : thread.latestTurn?.state === "running" || thread.session?.status === "running"
          ? "running"
          : thread.latestTurn?.state === "error" || thread.session?.status === "error"
            ? "error"
            : "idle",
    updatedAt: thread.updatedAt,
  };
}

const record = (value: unknown) =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};

export function pendingApprovals(thread: OrchestrationThread) {
  return (thread.pendingInteractions ?? [])
    .filter(
      (entry) =>
        entry.interactionKind === "approval" &&
        (entry.status === "pending" || entry.status === "retryable"),
    )
    .map((entry) => {
      const activity = thread.activities.findLast(
        (item) =>
          item.kind === "approval.requested" &&
          record(item.payload).requestId === entry.requestId &&
          (record(item.payload).lifecycleGeneration ?? null) === entry.lifecycleGeneration,
      );
      const payload = record(activity?.payload);
      const raw = typeof payload.detail === "string" ? payload.detail.trim() : "";
      // Approving must never cover text the operator could not read.
      const cut = raw.length >= TRUNCATED_DETAIL_MIN_CHARS && /(\.\.\.|…)$/.test(raw);
      // Permission grants carry structure this plain view does not show.
      const complex =
        payload.permissionProfile !== undefined || payload.approvalScope !== undefined;
      return {
        requestId: entry.requestId,
        lifecycleGeneration: entry.lifecycleGeneration,
        summary: activity?.summary ?? "Approval requested",
        detail: raw && !cut && !complex ? raw : null,
      };
    });
}

export const canAct = (thread: Pick<OrchestrationThread, "runtimeMode">) =>
  thread.runtimeMode === "approval-required";

export function describeChat(thread: OrchestrationThread, project: string): OffloadChat {
  const approvals = pendingApprovals(thread);
  const summary = summarizeChat(
    { ...thread, hasPendingApprovals: approvals.length > 0 } as ThreadState,
    project,
  );
  return {
    ...summary,
    runtimeMode: thread.runtimeMode,
    canAct: canAct(thread),
    error: thread.session?.lastError ?? null,
    messages: thread.messages
      .filter((message) => message.role === "user" || message.role === "assistant")
      .filter((message) => message.text.trim())
      .slice(-MAX_MESSAGES)
      .map((message) => ({
        id: message.id,
        role: message.role as "user" | "assistant",
        text:
          message.text.length > MAX_MESSAGE_CHARS
            ? `${message.text.slice(0, MAX_MESSAGE_CHARS)}\n[cut; open on that machine]`
            : message.text,
      })),
    approvals: approvals.map(({ requestId, summary: text, detail }) => ({
      requestId,
      summary: text,
      detail,
    })),
  };
}

/** Why an action is refused, or null. Stopping work is always allowed. */
export function refuseAction(
  thread: OrchestrationThread,
  action: OffloadChatAction,
): string | null {
  if (action.kind === "stop") return null;
  if (!canAct(thread)) return "This chat does not ask for approval. Open it on that machine.";
  if (action.kind === "reply") return null;
  const request = pendingApprovals(thread).find((entry) => entry.requestId === action.requestId);
  if (!request) return "That request is no longer waiting.";
  if (action.decision === "accept" && request.detail === null)
    return "The full request is not available here. Open it on that machine.";
  return null;
}
