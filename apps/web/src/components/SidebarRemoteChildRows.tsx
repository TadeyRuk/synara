// FILE: SidebarRemoteChildRows.tsx
// Purpose: Chats this Mac started on another machine (rukkan, Claire, …), shown as ordinary
// rows in the project they came from, or nested under the chat that started them. The
// machine's icon sits where a local row shows this Mac's icon. Clicking one opens it there.
import type { OffloadChatSummary, OffloadRemoteChild, ProviderKind } from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useCallback, useMemo, useState } from "react";

import { cn } from "../lib/utils";
import { readNativeApi } from "../nativeApi";
import {
  SIDEBAR_CHILD_INDENT_PX,
  SIDEBAR_ROW_HOVER_CLASS_NAME,
  SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
  SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME,
  SIDEBAR_THREAD_ROW_BASE_CLASS_NAME,
  SIDEBAR_THREAD_ROW_PADDING_PX,
} from "../sidebarRowStyles";
import { OffloadChatDialog, type OffloadChatTarget } from "./OffloadChatDialog";
import { OFFLOAD_STATUS, offloadChatsQueryOptions } from "./offloadChats";
import { type Machine, MachinePlatformIcon } from "./MachinePlatformIcon";
import { ProviderIcon } from "./ProviderIcon";
import { SidebarMenuSubButton, SidebarMenuSubItem } from "./ui/sidebar";
import { StatusDot } from "./ui/status-chip";

export interface RemoteSidebarRow {
  readonly key: string;
  readonly child: OffloadRemoteChild;
  readonly title: string;
  readonly provider: ProviderKind | null;
  readonly status: OffloadChatSummary["status"] | null;
  /** When the chat last changed, for ordering among the project's local chats. */
  readonly updatedAt: string;
  readonly machine: Machine | null;
  readonly target: OffloadChatTarget | null;
}

export interface RemoteSidebarChats {
  readonly byParent: ReadonlyMap<string, readonly RemoteSidebarRow[]>;
  /** Every remote chat, for filing under a project by repo. */
  readonly rows: readonly RemoteSidebarRow[];
  readonly open: (row: RemoteSidebarRow) => void;
  /** The chat window a click opens; render it once. */
  readonly dialog: ReactNode;
}

const NONE: readonly RemoteSidebarRow[] = [];

export function useRemoteSidebarChats(): RemoteSidebarChats {
  const [target, setTarget] = useState<OffloadChatTarget | null>(null);
  const children = useQuery({
    queryKey: ["offload", "remoteChildren"],
    queryFn: () => readNativeApi()!.offload.remoteChildren(),
    enabled: readNativeApi() !== undefined,
    refetchInterval: 15_000,
    retry: false,
  });
  const chats = useQuery({
    ...offloadChatsQueryOptions(),
    enabled: (children.data?.children.length ?? 0) > 0,
  });

  const rows = useMemo<readonly RemoteSidebarRow[]>(() => {
    const hosts = chats.data?.hosts ?? [];
    return (children.data?.children ?? []).map((child) => {
      const host = hosts.find((entry) => entry.environmentId === child.environmentId) ?? null;
      const chat = host?.chats.find((entry) => entry.threadId === child.threadId) ?? null;
      return {
        key: `remote:${child.environmentId}:${child.threadId}`,
        child,
        title: chat?.title ?? child.title,
        provider: (chat?.provider as ProviderKind | undefined) ?? null,
        status: chat?.status ?? null,
        updatedAt: chat?.updatedAt ?? child.createdAt,
        machine:
          host?.platform !== undefined ? { platform: host.platform, label: host.label } : null,
        target: host
          ? {
              hostId: host.id,
              hostLabel: host.label,
              hostUrl: host.url,
              threadId: child.threadId,
              title: chat?.title ?? child.title,
            }
          : null,
      };
    });
  }, [children.data, chats.data]);

  const byParent = useMemo(() => {
    const grouped = new Map<string, RemoteSidebarRow[]>();
    for (const row of rows) {
      const parent = row.child.parentThreadId;
      if (!parent) continue;
      const siblings = grouped.get(parent);
      if (siblings) siblings.push(row);
      else grouped.set(parent, [row]);
    }
    return grouped;
  }, [rows]);

  const open = useCallback((row: RemoteSidebarRow) => {
    if (row.target) setTarget(row.target);
  }, []);

  const dialog = target ? (
    <OffloadChatDialog
      key={`${target.hostId}:${target.threadId}`}
      target={target}
      onClose={() => setTarget(null)}
    />
  ) : null;

  return { byParent, rows, open, dialog };
}

export interface RemoteChildNesting {
  readonly depth: number;
  readonly isLastChild: boolean;
  readonly guideContinues: readonly boolean[];
}

function RemoteChatRow(props: {
  readonly row: RemoteSidebarRow;
  readonly depth: number;
  readonly rowPaddingPx: number;
  readonly onOpen: (row: RemoteSidebarRow) => void;
  readonly stems?: ReactNode;
}) {
  const { row } = props;
  const status = row.status ? OFFLOAD_STATUS[row.status] : null;
  const reachable = row.target !== null;
  return (
    <SidebarMenuSubItem className="group/thread-row w-full" data-thread-item>
      {props.stems}
      <SidebarMenuSubButton
        render={<div role="button" tabIndex={0} />}
        size="sm"
        aria-disabled={!reachable}
        title={
          reachable
            ? status
              ? `${row.title} (${status.label})`
              : row.title
            : `${row.child.hostName} is not reachable right now`
        }
        className={cn(
          SIDEBAR_THREAD_ROW_BASE_CLASS_NAME,
          SIDEBAR_ROW_IDLE_TEXT_CLASS_NAME,
          SIDEBAR_ROW_HOVER_CLASS_NAME,
          "pr-2",
          reachable ? null : "opacity-60",
        )}
        style={
          props.depth > 0
            ? { paddingLeft: props.rowPaddingPx + props.depth * SIDEBAR_CHILD_INDENT_PX }
            : undefined
        }
        onClick={() => props.onOpen(row)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          props.onOpen(row);
        }}
      >
        <span className="relative inline-flex size-3 shrink-0 items-center justify-center">
          {row.provider ? <ProviderIcon provider={row.provider} className="size-3" /> : null}
        </span>
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
          <span
            className={cn(
              "min-w-0 flex-1 truncate-fade text-ui leading-5",
              SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME,
            )}
          >
            {row.title}
          </span>
        </div>
        {status ? (
          <StatusDot
            role="img"
            aria-label={status.label}
            pulse={row.status === "running"}
            className={status.dot}
          />
        ) : null}
        {row.machine ? <MachinePlatformIcon machine={row.machine} /> : null}
      </SidebarMenuSubButton>
    </SidebarMenuSubItem>
  );
}

/** Remote chats nested under the Mac chat that started them. */
export function SidebarRemoteChildRows(props: {
  readonly rows: readonly RemoteSidebarRow[] | undefined;
  readonly onOpen: (row: RemoteSidebarRow) => void;
  /** Depth of the parent row (0 = top level). */
  readonly parentDepth: number;
  readonly parentIsLastChild: boolean;
  readonly parentGuideContinues: readonly boolean[];
  /** The parent's local children render after these rows, so none of these is last. */
  readonly hasLocalChildren: boolean;
  readonly rowPaddingPx?: number;
  readonly renderStems: (nesting: RemoteChildNesting, rowPaddingPx: number) => ReactNode;
}) {
  const rows = props.rows ?? NONE;
  if (rows.length === 0) return null;
  const rowPaddingPx = props.rowPaddingPx ?? SIDEBAR_THREAD_ROW_PADDING_PX;
  const depth = props.parentDepth + 1;
  const guideContinues = [
    ...props.parentGuideContinues,
    ...(props.parentDepth > 0 ? [!props.parentIsLastChild] : []),
  ];
  return (
    <>
      {rows.map((row, index) => (
        <RemoteChatRow
          key={row.key}
          row={row}
          depth={depth}
          rowPaddingPx={rowPaddingPx}
          onOpen={props.onOpen}
          stems={props.renderStems(
            {
              depth,
              isLastChild: !props.hasLocalChildren && index === rows.length - 1,
              guideContinues,
            },
            rowPaddingPx,
          )}
        />
      ))}
    </>
  );
}

/** One remote chat as a top-level row of a project's thread list. */
export function SidebarRemoteProjectRow(props: {
  readonly row: RemoteSidebarRow;
  readonly onOpen: (row: RemoteSidebarRow) => void;
}) {
  return (
    <RemoteChatRow
      row={props.row}
      depth={0}
      rowPaddingPx={SIDEBAR_THREAD_ROW_PADDING_PX}
      onOpen={props.onOpen}
    />
  );
}
