// FILE: SidebarRemoteChildRows.tsx
// Purpose: Chats an agent on this Mac started on another machine (rukkan, Claire, …), shown
// under the chat that started them with a machine tag. Clicking one opens it on that machine.
import type { OffloadRemoteChild } from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";

import {
  readAvailableWorkspaceNavigation,
  useWorkspaceSessions,
} from "../lib/hosts/workspaceSessions";
import { cn } from "../lib/utils";
import { readNativeApi } from "../nativeApi";
import { SIDEBAR_CHILD_INDENT_PX, SIDEBAR_THREAD_ROW_PADDING_PX } from "../sidebarRowStyles";
import { OFFLOAD_STATUS, offloadChatsQueryOptions } from "./offloadChats";
import { SidebarMenuSubButton, SidebarMenuSubItem } from "./ui/sidebar";

const EMPTY: readonly OffloadRemoteChild[] = [];

/** Remote chats grouped by the local chat that started them. */
export function useRemoteChildrenByParent(): ReadonlyMap<string, readonly OffloadRemoteChild[]> {
  const query = useQuery({
    queryKey: ["offload", "remoteChildren"],
    queryFn: () => readNativeApi()!.offload.remoteChildren(),
    enabled: readNativeApi() !== undefined,
    refetchInterval: 15_000,
    retry: false,
  });
  return useMemo(() => {
    const byParent = new Map<string, OffloadRemoteChild[]>();
    for (const child of query.data?.children ?? []) {
      const siblings = byParent.get(child.parentThreadId);
      if (siblings) siblings.push(child);
      else byParent.set(child.parentThreadId, [child]);
    }
    return byParent;
  }, [query.data]);
}

export interface RemoteChildNesting {
  readonly depth: number;
  readonly isLastChild: boolean;
  readonly guideContinues: readonly boolean[];
}

export function SidebarRemoteChildRows(props: {
  readonly remoteChildren: readonly OffloadRemoteChild[] | undefined;
  /** Depth of the parent row (0 = top level). */
  readonly parentDepth: number;
  readonly parentIsLastChild: boolean;
  readonly parentGuideContinues: readonly boolean[];
  /** The parent's local children render after these rows, so none of these is last. */
  readonly hasLocalChildren: boolean;
  readonly rowPaddingPx?: number;
  readonly renderStems: (nesting: RemoteChildNesting, rowPaddingPx: number) => ReactNode;
}) {
  const remoteChildren = props.remoteChildren ?? EMPTY;
  const sessions = useWorkspaceSessions();
  const chats = useQuery({ ...offloadChatsQueryOptions(), enabled: remoteChildren.length > 0 });
  if (remoteChildren.length === 0) return null;

  const rowPaddingPx = props.rowPaddingPx ?? SIDEBAR_THREAD_ROW_PADDING_PX;
  const depth = props.parentDepth + 1;
  const guideContinues = [
    ...props.parentGuideContinues,
    ...(props.parentDepth > 0 ? [!props.parentIsLastChild] : []),
  ];
  const statusOf = (child: OffloadRemoteChild) =>
    chats.data?.hosts
      .find((host) => host.environmentId === child.environmentId)
      ?.chats.find((chat) => chat.threadId === child.threadId)?.status ?? null;

  return (
    <>
      {remoteChildren.map((child, index) => {
        const session = sessions.find(
          (entry) =>
            entry.host.executionScope.environmentId === child.environmentId &&
            readAvailableWorkspaceNavigation(entry),
        );
        const status = statusOf(child);
        const badge = status ? OFFLOAD_STATUS[status] : null;
        const nesting: RemoteChildNesting = {
          depth,
          isLastChild: !props.hasLocalChildren && index === remoteChildren.length - 1,
          guideContinues,
        };
        return (
          <SidebarMenuSubItem
            key={`remote:${child.environmentId}:${child.threadId}`}
            className="group/thread-row w-full"
          >
            {props.renderStems(nesting, rowPaddingPx)}
            <SidebarMenuSubButton
              render={<button type="button" />}
              size="sm"
              aria-disabled={!session}
              title={
                session
                  ? `Open on ${child.hostName}`
                  : `${child.hostName} is not connected right now`
              }
              className={cn(
                "h-7 w-full translate-x-0 justify-start gap-2 rounded-lg pr-2 text-left text-ui",
                session ? "text-foreground" : "text-muted-foreground",
              )}
              style={{ paddingLeft: rowPaddingPx + depth * SIDEBAR_CHILD_INDENT_PX }}
              onClick={() => {
                if (!session) return;
                // Loaded on click: opening a workspace must not build app history at import.
                void import("../lib/hosts/workspaceCommands").then(({ openWorkspacePath }) =>
                  openWorkspacePath(session, `/${child.threadId}`),
                );
              }}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  badge ? badge.dot : "bg-muted-foreground/40",
                )}
              />
              <span className="min-w-0 flex-1 truncate">{child.title}</span>
              <span className="shrink-0 rounded-md bg-muted px-1.5 text-ui-xs text-muted-foreground">
                {child.hostName}
              </span>
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>
        );
      })}
    </>
  );
}
