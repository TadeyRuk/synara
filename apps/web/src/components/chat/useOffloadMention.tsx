// FILE: useOffloadMention.tsx
// Purpose: Sends "@machine task" messages to that machine instead of the local agent.
import { PROVIDER_DISPLAY_NAMES, type ModelSelection } from "@synara/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, useCallback, useRef, useState } from "react";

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
      const mention =
        parseOffloadMention(prompt, known.hosts) ??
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
        setConversation(offloadTarget(job));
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
