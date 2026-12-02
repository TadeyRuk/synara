// FILE: MachineBadge.tsx
// Purpose: Names the machine an agent runs on, in chat headers and the offload dialog.
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { readNativeApi } from "../nativeApi";
import { OffloadChatDialog, type OffloadChatTarget } from "./OffloadChatDialog";
import { OFFLOAD_STATUS, offloadChatsQueryOptions } from "./offloadChats";
import { StatusDot } from "./ui/status-chip";

const CLASS_NAME =
  "inline-flex max-w-48 shrink-0 items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-ui-xs text-muted-foreground";

const BUTTON_CLASS_NAME =
  "shrink-0 cursor-pointer rounded-full hover:bg-[var(--sidebar-accent)] [-webkit-app-region:no-drag]";

export function MachineBadge(props: { label: string; dot: string; pulse?: boolean }) {
  return (
    <span className={CLASS_NAME} title={props.label}>
      <StatusDot className={props.dot} pulse={props.pulse ?? false} />
      <span className="truncate">{props.label}</span>
    </span>
  );
}

/** A page served over the tailnet runs its agents on that host, not on this computer. */
export function localMachineLabel(hostname: string, platform: string): string {
  if (hostname.endsWith(".ts.net")) return hostname.split(".")[0] ?? hostname;
  return /mac/i.test(platform) ? "This Mac" : "This computer";
}

/** Agents this chat sent to other machines, newest first, with their live state. */
export function useThreadOffloads(threadId: string | null, cwd: string | null) {
  const hostsQuery = useQuery(offloadChatsQueryOptions());
  const hosts = hostsQuery.data?.hosts ?? [];
  const jobsQuery = useQuery({
    queryKey: ["offload", "jobs", cwd],
    queryFn: () => readNativeApi()!.offload.list({ cwd: cwd! }),
    enabled: hosts.length > 0 && cwd !== null && threadId !== null,
    retry: false,
  });
  const offloads = (jobsQuery.data?.jobs ?? [])
    .filter((job) => job.sourceThreadId === threadId)
    .flatMap((job) => {
      const remoteThreadId = new URL(job.url).pathname.slice(1);
      const host = hosts.find((entry) => entry.id === job.hostId);
      const chat = host?.chats.find((entry) => entry.threadId === remoteThreadId);
      if (!host || !(chat || host.error)) return [];
      const status = chat ? OFFLOAD_STATUS[chat.status] : null;
      const target: OffloadChatTarget = {
        hostId: host.id,
        hostLabel: host.label,
        hostUrl: host.url,
        threadId: remoteThreadId,
        title: chat?.title || job.title,
      };
      return [
        {
          job,
          host,
          chat,
          target,
          state: host.error ? "Offline" : (status?.label ?? "Done"),
          dot: host.error ? "bg-muted-foreground/40" : (status?.dot ?? "bg-emerald-500"),
          running: !host.error && chat?.status === "running",
        },
      ];
    });
  return { hosts, offloads };
}

/** Where this chat runs, then anything it sent elsewhere. */
export function ChatMachineBadges(props: {
  threadId: string;
  cwd: string | null;
  /** Opens the list of offloads, where finished work is brought back. */
  onManage: (() => void) | null;
}) {
  const [target, setTarget] = useState<OffloadChatTarget | null>(null);
  const { hosts, offloads: jobs } = useThreadOffloads(props.threadId, props.cwd);
  const machine = localMachineLabel(location.hostname, navigator.platform);
  const onTailnet = location.hostname.endsWith(".ts.net");
  if (hosts.length === 0 && !onTailnet) return null;
  // Everything live, or the most recent one when nothing is.
  const live = jobs.filter(({ chat }) => chat && chat.status !== "idle" && chat.status !== "error");
  const shown = (live.length > 0 ? live : jobs).slice(0, live.length > 0 ? 3 : 1);

  return (
    <>
      {props.onManage ? (
        <button
          type="button"
          className={BUTTON_CLASS_NAME}
          aria-label={`Running on ${machine}. Offload and bring back work`}
          onClick={props.onManage}
        >
          <MachineBadge label={machine} dot="bg-emerald-500" />
        </button>
      ) : (
        <MachineBadge label={machine} dot="bg-emerald-500" />
      )}
      {shown.map(({ job, host, target: chatTarget, state, dot, running }) => {
        return (
          <button
            key={job.id}
            type="button"
            className={BUTTON_CLASS_NAME}
            aria-label={`Offloaded to ${host.label}: ${state}. Open conversation`}
            onClick={() => setTarget(chatTarget)}
          >
            <MachineBadge
              label={`${host.label} · ${state}`}
              dot={dot}
              pulse={running}
            />
          </button>
        );
      })}
      {target ? (
        <OffloadChatDialog
          key={`${target.hostId}:${target.threadId}`}
          target={target}
          onClose={() => setTarget(null)}
        />
      ) : null}
    </>
  );
}
