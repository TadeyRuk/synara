// FILE: useOffloadMention.tsx
// Purpose: Sends "@machine task" messages to that machine instead of the local agent.
import { PROVIDER_DISPLAY_NAMES, type ModelSelection } from "@synara/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

import { readNativeApi } from "../../nativeApi";
import { offloadChatsQueryOptions } from "../offloadChats";
import { OffloadChatDialog, type OffloadChatTarget } from "../OffloadChatDialog";
import { toastManager } from "../ui/toast";
import { mayMentionMachine, parseOffloadMention } from "./offloadMention";
import { offloadModelSelection, offloadProviderFor, offloadTarget } from "./offloadTask";

export function useOffloadMention(input: {
  threadId: string;
  cwd: string | null;
  modelSelection: ModelSelection;
  hasAttachments: boolean;
  promptRef: RefObject<string>;
  clearPrompt: () => void;
  /** Picked in "Run on": every message of this chat goes to that machine, with the repo. */
  runOn?: { readonly hostId: string; readonly label: string } | null;
}) {
  const { threadId, cwd, modelSelection, hasAttachments, promptRef, clearPrompt, runOn } = input;
  const queryClient = useQueryClient();
  const [conversation, setConversation] = useState<OffloadChatTarget | null>(null);
  const busy = useRef(false);
  // The remote chat this draft's first "Run on" message started; later messages reply to it
  // so the agent keeps one live session instead of starting a new one each time.
  const bound = useRef<{ hostId: string; threadId: string; label: string } | null>(null);
  const boundTo = runOn?.hostId ?? null;
  useEffect(() => {
    bound.current = null;
  }, [boundTo, threadId]);

  /** Null when the message is not for another machine. */
  const sendToMachine = useCallback(
    async (prompt: string): Promise<boolean | null> => {
      const api = readNativeApi();
      const targeted = runOn && cwd ? runOn : null;
      if (!api || (!targeted && !mayMentionMachine(prompt))) return null;
      const known = await queryClient
        .ensureQueryData(offloadChatsQueryOptions())
        .catch(() => ({ hosts: [] }));
      // An explicit @machine in the text wins over the picked machine.
      const parsed = parseOffloadMention(prompt, known.hosts);
      const explicitMention = parsed !== null;
      const mention =
        parsed ??
        (targeted
          ? { machine: { id: targeted.hostId, label: targeted.label }, task: prompt.trim() }
          : null);
      if (!mention) return null;
      const { machine, task } = mention;
      const refuse = (description: string) => {
        toastManager.add({ type: "error", title: `Not sent to ${machine.label}`, description });
        return false;
      };
      if (busy.current) return refuse("Another task is still being sent.");
      if (!task) return refuse("Say what the agent should do.");
      if (!cwd) return refuse("This chat is not in a Git project.");
      // Attachments only exist on this computer, so sending without them would lose them.
      if (hasAttachments)
        return refuse("Remove the attachments first. Only text can be offloaded.");
      const existing =
        !explicitMention && bound.current?.hostId === machine.id ? bound.current : null;
      if (existing) {
        busy.current = true;
        try {
          await api.offload.act({
            hostId: existing.hostId,
            threadId: existing.threadId,
            action: { kind: "reply", text: task },
          });
          if (promptRef.current.trim() === prompt.trim()) clearPrompt();
          void queryClient.invalidateQueries({ queryKey: ["offload"] });
          busy.current = false;
          return true;
        } catch (cause) {
          busy.current = false;
          return refuse(
            cause instanceof Error
              ? `${cause.message} Open the chat in the sidebar to continue it.`
              : "Could not reach that chat. Open it in the sidebar to continue it.",
          );
        }
      }
      busy.current = true;
      const provider = offloadProviderFor(modelSelection);
      toastManager.add({
        type: "info",
        title: `Sending to ${machine.label}…`,
        description: `${PROVIDER_DISPLAY_NAMES[provider]} gets your current files there.`,
      });
      try {
        const job = await api.offload.start({
          cwd,
          hostId: machine.id,
          prompt: task,
          modelSelection: offloadModelSelection(modelSelection, provider),
          sourceThreadId: threadId,
        });
        // Keep anything typed while it was sending.
        if (promptRef.current.trim() === prompt.trim()) clearPrompt();
        toastManager.add({
          type: "success",
          title: `Started on ${job.hostLabel}`,
          ...(job.skipped.length
            ? { description: `Left on this computer: ${job.skipped.slice(0, 5).join(", ")}` }
            : {}),
        });
        void queryClient.invalidateQueries({ queryKey: ["offload"] });
        const target = offloadTarget(job);
        if (targeted && !explicitMention)
          bound.current = {
            hostId: target.hostId,
            threadId: target.threadId,
            label: machine.label,
          };
        setConversation(target);
        busy.current = false;
        return true;
      } catch (cause) {
        busy.current = false;
        return refuse(cause instanceof Error ? cause.message : "Something went wrong. Try again.");
      }
    },
    [clearPrompt, cwd, hasAttachments, modelSelection, promptRef, queryClient, runOn, threadId],
  );

  return {
    sendToMachine,
    offloadConversation: conversation ? (
      <OffloadChatDialog target={conversation} onClose={() => setConversation(null)} />
    ) : null,
  };
}
