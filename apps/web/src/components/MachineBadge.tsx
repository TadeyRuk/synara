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

/** Where this chat runs, then anything it sent elsewhere. */
export function ChatMachineBadges(props: {
  threadId: string;
  cwd: string | null;
  /** Opens the list of offloads, where finished work is brought back. */
  onManage: (() => void) | null;
}) {
  const [target, setTarget] = useState<OffloadChatTarget | null>(null);
  const hostsQuery = useQuery(offloadChatsQueryOptions());
  const hosts = hostsQuery.data?.hosts ?? [];
  const jobsQuery = useQuery({
    queryKey: ["offload", "jobs", props.cwd],
    queryFn: () => readNativeApi()!.offload.list({ cwd: props.cwd! }),
    enabled: hosts.length > 0 && props.cwd !== null,
    retry: false,
  });
  const machine = localMachineLabel(location.hostname, navigator.platform);
  const onTailnet = location.hostname.endsWith(".ts.net");
  if (hosts.length === 0 && !onTailnet) return null;
  const jobs = (jobsQuery.data?.jobs ?? [])
    .filter((job) => job.sourceThreadId === props.threadId)
    .flatMap((job) => {
      const threadId = new URL(job.url).pathname.slice(1);
      const host = hosts.find((entry) => entry.id === job.hostId);
      const chat = host?.chats.find((entry) => entry.threadId === threadId);
      return host && (chat || host.error) ? [{ job, host, chat, threadId }] : [];
    });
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
      {shown.map(({ job, host, chat, threadId }) => {
        const status = chat ? OFFLOAD_STATUS[chat.status] : null;
        const state = host.error ? "Offline" : (status?.label ?? "Done");
        return (
          <button
            key={job.id}
            type="button"
            className={BUTTON_CLASS_NAME}
            aria-label={`Offloaded to ${host.label}: ${state}. Open conversation`}
            onClick={() =>
              setTarget({
                hostId: host.id,
                hostLabel: host.label,
                hostUrl: host.url,
                threadId,
                title: job.title,
              })
            }
          >
            <MachineBadge
              label={`${host.label} · ${state}`}
              dot={host.error ? "bg-muted-foreground/40" : (status?.dot ?? "bg-emerald-500")}
              pulse={!host.error && chat?.status === "running"}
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
