// FILE: OffloadDialog.tsx
// Purpose: Sends the current checkout and a task to one of the operator's own machines,
//          and brings finished work back as a new branch.
// Layer: Chat header UI

import type {
  ModelSelection,
  OffloadJob,
  OffloadListResult,
  ProviderKind,
} from "@synara/contracts";
import { OFFLOAD_AUTO_HOST_ID, PROVIDER_DISPLAY_NAMES } from "@synara/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";

import { readNativeApi } from "../../nativeApi";
import {
  describeHostLoad,
  OFFLOAD_PROVIDERS,
  offloadModelSelection,
  type OffloadProvider,
  offloadTarget,
} from "./offloadTask";
import { OffloadChatDialog, type OffloadChatTarget } from "../OffloadChatDialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ComposerPickerSelectPopup } from "./ComposerPickerMenuPopup";

const CONTEXT_MAX_CHARS = 20_000;

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong. Try again.";

export interface OffloadContext {
  readonly threadId: string;
  readonly modelSelection: ModelSelection;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly text: string }>;
}

export function buildOffloadPrompt(task: string, messages: OffloadContext["messages"]): string {
  const history = messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.text.trim()}`)
    .filter((line) => !line.endsWith(": "))
    .join("\n\n")
    .slice(-CONTEXT_MAX_CHARS);
  return history
    ? `${task.trim()}\n\n---\nEarlier conversation, for context only:\n\n${history}`
    : task.trim();
}

export function OffloadDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cwd: string;
  context: OffloadContext;
}) {
  const { open, cwd, context } = props;
  const id = useId();
  const [data, setData] = useState<OffloadListResult | null>(null);
  const [hostId, setHostId] = useState("");
  const [provider, setProvider] = useState<OffloadProvider>("claudeAgent");
  const [task, setTask] = useState("");
  const [includeChat, setIncludeChat] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conversation, setConversation] = useState<OffloadChatTarget | null>(null);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void readNativeApi()
      ?.offload.list({ cwd, includeLoad: true })
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setError(null);
        // With more than one machine, let the server pick the one with the most room.
        setHostId(
          (current) =>
            current ||
            (result.hosts.length > 1 ? OFFLOAD_AUTO_HOST_ID : (result.hosts[0]?.id ?? "")),
        );
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [open, cwd]);

  const host = data?.hosts.find((entry) => entry.id === hostId);
  const auto = hostId === OFFLOAD_AUTO_HOST_ID && (data?.hosts.length ?? 0) > 1;
  const selection = () => offloadModelSelection(context.modelSelection, provider);

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(null);
  };

  const start = () =>
    run("start", async () => {
      const api = readNativeApi();
      if (!api || (!host && !auto)) return;
      const job = await api.offload.start({
        cwd,
        hostId: auto ? OFFLOAD_AUTO_HOST_ID : host!.id,
        prompt: buildOffloadPrompt(task, includeChat ? context.messages : []),
        modelSelection: selection(),
        sourceThreadId: context.threadId,
      });
      setTask("");
      props.onOpenChange(false);
      toastManager.add({
        type: "success",
        title: `Started on ${job.hostLabel}`,
        description: [
          job.placement ? `Picked automatically: ${job.placement.reason}.` : null,
          job.skipped.length
            ? `Left on this computer: ${job.skipped.slice(0, 5).join(", ")}`
            : "It asks for approval there. Click the machine name in the header to bring it back.",
        ]
          .filter(Boolean)
          .join(" "),
      });
      void queryClient.invalidateQueries({ queryKey: ["offload"] });
      // Go straight to the conversation on that machine.
      setConversation(offloadTarget(job));
    });

  if (conversation)
    return <OffloadChatDialog target={conversation} onClose={() => setConversation(null)} />;

  const bringBack = (job: OffloadJob) =>
    run(job.id, async () => {
      const api = readNativeApi();
      if (!api) return;
      const result = await api.offload.bringBack({ cwd, id: job.id });
      setData(await api.offload.list({ cwd, includeLoad: true }));
      toastManager.add({
        type: "success",
        title: `Saved to branch ${result.branch}`,
        description: result.running
          ? `${result.commits} commits so far. The agent is still working.`
          : `${result.commits} commits. Your current branch was not changed.`,
      });
    });

  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : props.onOpenChange(next))}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Offload</DialogTitle>
          <DialogDescription>
            Sends your current files, including uncommitted changes, and runs the task there.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          {data && data.hosts.length === 0 ? (
            <p className="text-ui text-muted-foreground">No machines are set up for Offload.</p>
          ) : (
            <>
              <div className="flex gap-2">
                <Select value={hostId} onValueChange={(next) => setHostId(String(next))}>
                  <SelectTrigger aria-label="Machine" className="min-w-0 flex-1">
                    <SelectValue>{auto ? "Auto" : (host?.label ?? "Machine")}</SelectValue>
                  </SelectTrigger>
                  <ComposerPickerSelectPopup align="start">
                    {(data?.hosts.length ?? 0) > 1 ? (
                      <SelectItem value={OFFLOAD_AUTO_HOST_ID}>
                        Auto
                        <span className="ms-2 text-ui-xs text-muted-foreground">most room</span>
                      </SelectItem>
                    ) : null}
                    {(data?.hosts ?? []).map((entry) => {
                      const load = describeHostLoad(entry.load);
                      return (
                        <SelectItem key={entry.id} value={entry.id}>
                          {entry.label}
                          {load ? (
                            <span className="ms-2 text-ui-xs text-muted-foreground">{load}</span>
                          ) : null}
                        </SelectItem>
                      );
                    })}
                  </ComposerPickerSelectPopup>
                </Select>
                <Select
                  value={provider}
                  onValueChange={(next) => setProvider(next as OffloadProvider)}
                >
                  <SelectTrigger aria-label="Agent" className="min-w-0 flex-1">
                    <SelectValue>{PROVIDER_DISPLAY_NAMES[provider as ProviderKind]}</SelectValue>
                  </SelectTrigger>
                  <ComposerPickerSelectPopup align="start">
                    {OFFLOAD_PROVIDERS.map((entry) => (
                      <SelectItem key={entry} value={entry}>
                        {PROVIDER_DISPLAY_NAMES[entry]}
                      </SelectItem>
                    ))}
                  </ComposerPickerSelectPopup>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor={`${id}-task`}>Task</Label>
                <Textarea
                  id={`${id}-task`}
                  value={task}
                  rows={4}
                  placeholder="What should the agent do?"
                  onChange={(event) => setTask(event.target.value)}
                />
              </div>
              {context.messages.length > 0 ? (
                <label className="flex items-center gap-2 text-ui-sm text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={includeChat}
                    onChange={(event) => setIncludeChat(event.target.checked)}
                  />
                  Include this chat as context
                </label>
              ) : null}
            </>
          )}
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
          {data && data.jobs.length > 0 ? (
            <div className="space-y-1 border-t border-border pt-3">
              {data.jobs.slice(0, 5).map((job) => (
                <div key={job.id} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-ui-sm" title={job.title}>
                    {job.hostLabel}: {job.title}
                    {job.branch ? ` (${job.branch})` : ""}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => setConversation(offloadTarget(job))}
                  >
                    Open
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void bringBack(job)}
                  >
                    {busy === job.id ? "Bringing back…" : "Bring back"}
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="ghost"
            disabled={busy !== null}
            onClick={() => props.onOpenChange(false)}
          >
            Close
          </Button>
          <Button
            disabled={(!host && !auto) || !task.trim() || busy !== null}
            onClick={() => void start()}
          >
            {busy === "start" ? "Sending…" : "Offload"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
