// FILE: splitViewMenu.ts
// Purpose: Right-click actions that merge, extend, collapse and close split screens.
// Layer: Sidebar/tab context menu logic over splitViewStore
import type { ProjectId, ThreadId } from "@synara/contracts";

import { canSubdividePane, collectLeaves } from "../splitView.logic";
import {
  resolveSplitViewFocusedThreadId,
  resolveSplitViewPaneIdForThread,
  type PaneId,
  type SplitDirection,
  type SplitView,
  useSplitViewStore,
} from "../splitViewStore";

export const MAX_SPLIT_THREADS = 4;

/** The focused pane when it can be divided that way, otherwise any pane that can. */
export function splitTargetPane(
  splitView: Pick<SplitView, "root" | "focusedPaneId">,
  direction: SplitDirection,
): PaneId | null {
  const ids = [splitView.focusedPaneId, ...collectLeaves(splitView.root).map((leaf) => leaf.id)];
  return ids.find((id) => canSubdividePane(splitView.root, id, direction)) ?? null;
}

export interface SplitMenuContext {
  readonly threadId: ThreadId;
  /** The chat on screen, if any. */
  readonly routeThreadId: ThreadId | null;
  readonly activeSplitView: SplitView | null;
}

export function splitMenuItems({ threadId, routeThreadId, activeSplitView }: SplitMenuContext) {
  const paneId = activeSplitView
    ? resolveSplitViewPaneIdForThread(activeSplitView, threadId)
    : null;
  if (activeSplitView && paneId) {
    const leaves = collectLeaves(activeSplitView.root);
    const collapsed = activeSplitView.collapsedPaneIds ?? [];
    const visible = leaves.filter((leaf) => !collapsed.includes(leaf.id));
    const isVisible = visible.some((leaf) => leaf.id === paneId);
    return [
      ...(isVisible && visible.length > 1
        ? [
            { id: "split:expand", label: "Expand This Chat" },
            { id: "split:collapse", label: "Collapse This Chat" },
          ]
        : []),
      ...(visible.length < leaves.length ? [{ id: "split:restore", label: "Show All Panes" }] : []),
      ...(splitTargetPane(activeSplitView, "horizontal")
        ? [{ id: "split:extend-horizontal", label: "Add Pane to the Right" }]
        : []),
      ...(splitTargetPane(activeSplitView, "vertical")
        ? [{ id: "split:extend-vertical", label: "Add Pane Below" }]
        : []),
      { id: "split:remove", label: "Remove from Split Screen" },
      { id: "split:close", label: "Close Split Screen" },
    ];
  }
  const suffix =
    activeSplitView || (routeThreadId && routeThreadId !== threadId) ? " with Current Chat" : "";
  return (["horizontal", "vertical"] as const).flatMap((direction) =>
    activeSplitView && !splitTargetPane(activeSplitView, direction)
      ? []
      : [
          {
            id: `split:${direction}`,
            label: `${direction === "horizontal" ? "Side by Side" : "Top and Bottom"}${suffix}`,
          },
        ],
  );
}

export type SplitMenuNavigate = (threadId: ThreadId, splitViewId?: string) => Promise<void>;

export async function runSplitMenuAction(
  action: string,
  context: SplitMenuContext & { readonly ownerProjectId: ProjectId },
  navigate: SplitMenuNavigate,
): Promise<void> {
  const { threadId, routeThreadId, activeSplitView, ownerProjectId } = context;
  const store = useSplitViewStore.getState();

  if (action === "split:horizontal" || action === "split:vertical") {
    const direction = action === "split:horizontal" ? "horizontal" : "vertical";
    if (activeSplitView) {
      const targetPaneId = splitTargetPane(activeSplitView, direction);
      if (
        targetPaneId &&
        store.dropThreadOnPane({
          splitViewId: activeSplitView.id,
          targetPaneId,
          direction,
          side: "second",
          threadId,
        })
      )
        await navigate(threadId, activeSplitView.id);
    } else if (routeThreadId && routeThreadId !== threadId) {
      const id = store.createFromDrop({
        sourceThreadId: routeThreadId,
        ownerProjectId,
        droppedThreadId: threadId,
        direction,
        side: "second",
      });
      await navigate(threadId, id);
    } else {
      const id = store.createFromThread({ sourceThreadId: threadId, ownerProjectId, direction });
      await navigate(threadId, id);
    }
    return;
  }

  const paneId = activeSplitView
    ? resolveSplitViewPaneIdForThread(activeSplitView, threadId)
    : null;
  if (!activeSplitView || !paneId) return;
  const leaves = collectLeaves(activeSplitView.root);
  const collapsed = activeSplitView.collapsedPaneIds ?? [];
  switch (action) {
    case "split:extend-horizontal":
    case "split:extend-vertical": {
      const direction = action === "split:extend-horizontal" ? "horizontal" : "vertical";
      const targetPaneId = canSubdividePane(activeSplitView.root, paneId, direction)
        ? paneId
        : splitTargetPane(activeSplitView, direction);
      if (targetPaneId) store.addEmptyPane(activeSplitView.id, targetPaneId, direction);
      return;
    }
    case "split:expand":
      await navigate(threadId, activeSplitView.id);
      store.setFocusedPane(activeSplitView.id, paneId);
      store.setCollapsedPanes(
        activeSplitView.id,
        leaves.filter((leaf) => leaf.id !== paneId).map((leaf) => leaf.id),
      );
      return;
    case "split:collapse": {
      const next = leaves.find(
        (leaf) => leaf.id !== paneId && leaf.threadId && !collapsed.includes(leaf.id),
      );
      if (!next?.threadId) return;
      // Leave the pane before hiding it: the surface reopens whichever pane the route names.
      if (activeSplitView.focusedPaneId === paneId || routeThreadId === threadId) {
        store.setFocusedPane(activeSplitView.id, next.id);
        await navigate(next.threadId, activeSplitView.id);
      }
      store.setCollapsedPanes(activeSplitView.id, [...collapsed, paneId]);
      return;
    }
    case "split:restore":
      store.setCollapsedPanes(activeSplitView.id, []);
      return;
    case "split:remove": {
      const rest = leaves.filter((leaf) => leaf.id !== paneId);
      const survivor = rest.length === 1 ? rest[0] : null;
      if (survivor) {
        await navigate(survivor.threadId ?? threadId);
        store.removeSplitView(activeSplitView.id);
        return;
      }
      store.removePaneFromSplitView({ splitViewId: activeSplitView.id, paneId });
      const next = useSplitViewStore.getState().splitViewsById[activeSplitView.id];
      const nextThreadId = next ? resolveSplitViewFocusedThreadId(next) : null;
      await navigate(nextThreadId ?? threadId, nextThreadId ? activeSplitView.id : undefined);
      return;
    }
    case "split:close":
      await navigate(threadId);
      store.removeSplitView(activeSplitView.id);
  }
}

/** Merges two to four selected chats into one split screen. */
export async function mergeThreadsIntoSplit(
  threadIds: readonly ThreadId[],
  ownerProjectId: ProjectId,
  direction: SplitDirection,
  navigate: SplitMenuNavigate,
): Promise<void> {
  const [first, second, ...rest] = threadIds.slice(0, MAX_SPLIT_THREADS);
  if (!first || !second) return;
  const store = useSplitViewStore.getState();
  const id = store.createFromDrop({
    sourceThreadId: first,
    ownerProjectId,
    droppedThreadId: second,
    direction,
    side: "second",
  });
  const across = direction === "horizontal" ? "vertical" : "horizontal";
  for (const threadId of rest) {
    const view = useSplitViewStore.getState().splitViewsById[id];
    const target = view
      ? collectLeaves(view.root).find((leaf) => canSubdividePane(view.root, leaf.id, across))
      : null;
    if (target)
      store.dropThreadOnPane({
        splitViewId: id,
        targetPaneId: target.id,
        direction: across,
        side: "second",
        threadId,
      });
  }
  await navigate(first, id);
}
