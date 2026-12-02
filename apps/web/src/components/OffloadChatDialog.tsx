// FILE: OffloadChatDialog.tsx
// Purpose: Follow, approve, answer and stop a chat running on another of the operator's machines.
// Remote text is untrusted, so it renders as plain text and never as Markdown.
import type { OffloadChat, OffloadChatAction } from "@synara/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { openWorkspacePath } from "~/lib/hosts/workspaceCommands";
import { useWorkspaceSessions } from "~/lib/hosts/workspaceSessions";
import { openExternalLink } from "~/lib/linkChips";
import { readNativeApi } from "../nativeApi";
import { MachineBadge } from "./MachineBadge";
import { offloadChatsQueryOptions } from "./offloadChats";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Textarea } from "./ui/textarea";

export interface OffloadChatTarget {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly hostUrl: string;
  readonly threadId: string;
  readonly title: string;
}

/** Messages and steps in the order they happened. */
export function offloadTimeline(chat: Pick<OffloadChat, "messages" | "steps">) {
  return [...chat.messages, ...(chat.steps ?? [])].toSorted((a, b) =>
    (a.createdAt ?? "").localeCompare(b.createdAt ?? ""),
  );
}

/**
 * Opens a machine's chat. When this Mac is signed in to that machine, the chat opens as the real
 * Synara chat in its workspace; otherwise it falls back to this reduced view.
 */
export function OffloadChatDialog(props: { target: OffloadChatTarget; onClose: () => void }) {
  const { target, onClose } = props;
  const chats = useQuery(offloadChatsQueryOptions());
  const environmentId = chats.data?.hosts.find((host) => host.id === target.hostId)?.environmentId;
  const sessions = useWorkspaceSessions();
  const workspace = environmentId
    ? sessions.find((session) => session.host.executionScope.environmentId === environmentId)
    : undefined;
  const opened = useRef(false);
  useEffect(() => {
    if (!workspace || !environmentId || opened.current) return;
    opened.current = true;
    openWorkspacePath(environmentId, `/${target.threadId}`);
    onClose();
  }, [workspace, environmentId, target.threadId, onClose]);
  // Wait for the machine list before choosing, so the reduced view does not flash first.
  if (workspace || chats.isPending) return null;
  return <OffloadChatConversation {...props} />;
}

function OffloadChatConversation(props: { target: OffloadChatTarget; onClose: () => void }) {
  const { target } = props;
  const queryClient = useQueryClient();
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const chatQuery = useQuery({
    queryKey: ["offload", "chat", target.hostId, target.threadId],
    queryFn: () =>
      readNativeApi()!.offload.chat({ hostId: target.hostId, threadId: target.threadId }),
    refetchInterval: 3_000,
    retry: false,
  });
  const chat = chatQuery.data;
  // Never act on a view that may be out of date.
  const stale = chatQuery.isError;
  const error = actionError ?? (stale ? chatQuery.error.message : (chat?.error ?? null));

  // Follow new output, but leave the reader alone once they scroll up.
  const endRef = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const size = chat ? chat.messages.length + (chat.steps?.length ?? 0) : 0;
  useEffect(() => {
    const end = endRef.current;
    if (!end) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        atEnd.current = entry?.isIntersecting ?? true;
      },
      { rootMargin: "0px 0px 200px 0px" },
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (size > 0 && atEnd.current) endRef.current?.scrollIntoView({ block: "end" });
  }, [size]);

  const act = async (action: OffloadChatAction) => {
    setBusy(true);
    setActionError(null);
    try {
      await readNativeApi()!.offload.act({
        hostId: target.hostId,
        threadId: target.threadId,
        action,
      });
      if (action.kind === "reply") setReply("");
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Something went wrong.");
    }
    await queryClient.invalidateQueries({ queryKey: ["offload"] });
    setBusy(false);
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="truncate">{chat?.title ?? target.title}</DialogTitle>
          <DialogDescription className="flex items-center gap-2">
            <MachineBadge
              label={`Running on ${target.hostLabel}`}
              dot={stale ? "bg-muted-foreground/40" : "bg-emerald-500"}
            />
            <span className="truncate">{chat?.project}</span>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-3">
          {chat
            ? offloadTimeline(chat).map((item) =>
                "role" in item ? (
                  <div key={item.id} className="space-y-0.5">
                    <div className="text-ui-xs text-muted-foreground">
                      {item.role === "user" ? "You" : target.hostLabel}
                    </div>
                    <p className="text-ui break-words whitespace-pre-wrap">{item.text}</p>
                  </div>
                ) : (
                  <div
                    key={item.id}
                    data-testid="offload-step"
                    className="border-l border-border pl-3 text-ui-sm text-muted-foreground"
                  >
                    <span className={item.error ? "text-destructive" : undefined}>
                      {item.running ? `${item.summary}…` : item.summary}
                    </span>
                    {item.detail ? (
                      <pre className="break-all whitespace-pre-wrap">{item.detail}</pre>
                    ) : null}
                  </div>
                ),
              )
            : null}
          <div ref={endRef} />
          {chatQuery.isPending ? <p className="text-ui text-muted-foreground">Loading…</p> : null}
          {chat?.status === "running" ? (
            <p className="text-ui-sm text-muted-foreground">Working…</p>
          ) : null}
          {chat?.status === "input" ? (
            <p className="text-ui-sm text-muted-foreground">
              This chat is asking a question. Open it on that machine to answer.
            </p>
          ) : null}
          {chat?.approvals.map((approval) => (
            <div
              key={approval.requestId}
              className="space-y-2 rounded-xl border border-border p-3"
              data-testid="offload-approval"
            >
              <div className="text-ui font-medium">{approval.summary}</div>
              {approval.detail === null ? (
                <p className="text-ui-sm text-muted-foreground">
                  The full request is not available here. Open it on that machine to approve it.
                </p>
              ) : (
                <pre className="text-ui-sm break-all whitespace-pre-wrap">{approval.detail}</pre>
              )}
              <div className="flex gap-2">
                <Button
                  size="xs"
                  disabled={busy || stale || !chat.canAct || approval.detail === null}
                  onClick={() =>
                    void act({
                      kind: "approval",
                      requestId: approval.requestId,
                      decision: "accept",
                    })
                  }
                >
                  Approve once
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || stale || !chat.canAct}
                  onClick={() =>
                    void act({
                      kind: "approval",
                      requestId: approval.requestId,
                      decision: "decline",
                    })
                  }
                >
                  Decline
                </Button>
              </div>
            </div>
          ))}
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
          {chat && !chat.canAct ? (
            <p className="text-ui-sm text-muted-foreground">
              This chat does not ask for approval, so it is read-only here.
            </p>
          ) : null}
          {chat?.canAct ? (
            <Textarea
              value={reply}
              rows={2}
              aria-label="Reply"
              placeholder="Reply"
              onChange={(event) => setReply(event.target.value)}
            />
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => openExternalLink(new URL(`/${target.threadId}`, target.hostUrl).href)}
          >
            Open on {target.hostLabel}
          </Button>
          {chat?.status === "running" || chat?.status === "approval" ? (
            <Button
              variant="outline"
              disabled={busy || stale}
              onClick={() => void act({ kind: "stop" })}
            >
              Stop
            </Button>
          ) : null}
          {chat?.canAct ? (
            <Button
              disabled={busy || stale || !reply.trim()}
              onClick={() => void act({ kind: "reply", text: reply })}
            >
              Send
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
