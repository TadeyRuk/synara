// FILE: OffloadSidebarSection.tsx
// Purpose: Lists chats running on the operator's other machines under the local ones.
import type { OffloadChatSummary, ProviderKind } from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { DISCLOSURE_INNER_CLASS, disclosureShellClassName } from "~/lib/disclosureMotion";
import { cn } from "~/lib/utils";
import { readNativeApi } from "../nativeApi";
import {
  SIDEBAR_HEADER_ROW_CLASS_NAME,
  SIDEBAR_ROW_HOVER_CLASS_NAME,
  SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
  SIDEBAR_THREAD_ROW_BASE_CLASS_NAME,
} from "../sidebarRowStyles";
import { OffloadChatDialog, type OffloadChatTarget } from "./OffloadChatDialog";
import { ProviderIcon } from "./ProviderIcon";
import { DisclosureChevron } from "./ui/DisclosureChevron";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "./ui/sidebar";
import { StatusDot } from "./ui/status-chip";

const VISIBLE_CHATS = 8;

const STATUS: Record<OffloadChatSummary["status"], { label: string; dot: string } | null> = {
  idle: null,
  running: { label: "Working", dot: "bg-sky-500" },
  approval: { label: "Needs approval", dot: "bg-amber-500" },
  input: { label: "Needs an answer", dot: "bg-amber-500" },
  error: { label: "Failed", dot: "bg-red-500" },
};

export function OffloadSidebarSection() {
  const [collapsed, setCollapsed] = useState<readonly string[]>([]);
  const [expanded, setExpanded] = useState<readonly string[]>([]);
  const [target, setTarget] = useState<OffloadChatTarget | null>(null);
  const query = useQuery({
    queryKey: ["offload", "chats"],
    queryFn: () => readNativeApi()!.offload.chats(),
    refetchInterval: (current) => (current.state.data?.hosts.length ? 10_000 : false),
    retry: false,
  });
  const hosts = query.data?.hosts ?? [];
  if (hosts.length === 0) return null;
  const toggle = (list: readonly string[], id: string) =>
    list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id];

  return (
    <>
      {hosts.map((host) => {
        const open = !collapsed.includes(host.id);
        const all = expanded.includes(host.id);
        const chats = all ? host.chats : host.chats.slice(0, VISIBLE_CHATS);
        return (
          <SidebarGroup key={host.id} className="px-1.5 pt-1.5 pb-1.5">
            <SidebarMenuButton
              size="sm"
              aria-expanded={open}
              className={cn(
                SIDEBAR_HEADER_ROW_CLASS_NAME,
                SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
                SIDEBAR_ROW_HOVER_CLASS_NAME,
              )}
              onClick={() => setCollapsed((current) => toggle(current, host.id))}
            >
              <span className="truncate text-ui text-muted-foreground">{host.label}</span>
              <StatusDot
                role="img"
                aria-label={host.error ? "Offline" : "Online"}
                className={host.error ? "bg-muted-foreground/40" : "bg-emerald-500"}
              />
              <DisclosureChevron open={open} className="text-muted-foreground/79" />
            </SidebarMenuButton>
            <div className={disclosureShellClassName(open)}>
              <div className={DISCLOSURE_INNER_CLASS}>
                <SidebarMenu className="gap-1">
                  {host.error ? (
                    <div className="px-2 py-1 text-ui-sm text-muted-foreground">{host.error}</div>
                  ) : null}
                  {!host.error && host.chats.length === 0 ? (
                    <div className="px-2 py-1 text-ui-sm text-muted-foreground">No chats yet</div>
                  ) : null}
                  {chats.map((chat) => {
                    const status = STATUS[chat.status];
                    return (
                      <SidebarMenuItem key={chat.threadId}>
                        <SidebarMenuButton
                          size="sm"
                          title={status ? `${chat.title} (${status.label})` : chat.title}
                          className={cn(
                            SIDEBAR_THREAD_ROW_BASE_CLASS_NAME,
                            SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
                            SIDEBAR_ROW_HOVER_CLASS_NAME,
                          )}
                          onClick={() =>
                            setTarget({
                              hostId: host.id,
                              hostLabel: host.label,
                              hostUrl: host.url,
                              threadId: chat.threadId,
                              title: chat.title,
                            })
                          }
                        >
                          <ProviderIcon
                            provider={chat.provider as ProviderKind}
                            className="size-3.5 shrink-0"
                          />
                          <span className="min-w-0 flex-1 truncate text-ui">{chat.title}</span>
                          {status ? (
                            <StatusDot
                              role="img"
                              aria-label={status.label}
                              pulse={chat.status === "running"}
                              className={status.dot}
                            />
                          ) : null}
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                  {host.chats.length > VISIBLE_CHATS ? (
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        size="sm"
                        className="text-ui text-muted-foreground"
                        onClick={() => setExpanded((current) => toggle(current, host.id))}
                      >
                        {all ? "Show less" : "Show more"}
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ) : null}
                </SidebarMenu>
              </div>
            </div>
          </SidebarGroup>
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
