import { ProjectId, ThreadId } from "@synara/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { collectLeaves, layoutSplitPanes, withoutCollapsedPanes } from "../splitView.logic";
import { useSplitViewStore } from "../splitViewStore";
import { mergeThreadsIntoSplit, runSplitMenuAction, splitMenuItems } from "./splitViewMenu";

const thread = (id: string) => ThreadId.makeUnsafe(id);
const project = ProjectId.makeUnsafe("project");
const views = () => useSplitViewStore.getState().splitViewsById;
const only = () => Object.values(views())[0] ?? null;
let route: { threadId: ThreadId; splitViewId?: string | undefined };
const navigate = async (threadId: ThreadId, splitViewId?: string) => {
  route = { threadId, splitViewId };
};
const context = (threadId: ThreadId) => ({
  threadId,
  routeThreadId: route.threadId,
  activeSplitView: route.splitViewId ? (views()[route.splitViewId] ?? null) : null,
  ownerProjectId: project,
});
const act = (action: string, id: string) =>
  runSplitMenuAction(`split:${action}`, context(thread(id)), navigate);
const open = () => {
  const view = only()!;
  return collectLeaves(withoutCollapsedPanes(view.root, view.collapsedPaneIds ?? [])).map(
    (leaf) => leaf.threadId,
  );
};

describe("split screen menu", () => {
  beforeAll(() => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    });
  });
  afterAll(() => vi.unstubAllGlobals());
  beforeEach(() => {
    useSplitViewStore.setState({ splitViewsById: {}, splitViewIdBySourceThreadId: {} });
    route = { threadId: thread("a") };
  });

  it.each([
    ["horizontal", "left"],
    ["vertical", "top"],
  ] as const)("merges a chat with the current one, %s", async (direction, edge) => {
    await act(direction, "b");
    expect(open()).toEqual(["a", "b"]);
    expect(layoutSplitPanes(only()!.root).leaves[1]!.rect[edge]).toBe(0.5);
    expect(route.threadId).toBe("b");
  });

  it("extends to four panes, then stops offering more", async () => {
    await act("horizontal", "b");
    await act("vertical", "c");
    await act("vertical", "d");
    expect(open()).toHaveLength(4);
    expect(splitMenuItems(context(thread("e")))).toEqual([]);
  });

  it("collapses, shows all and expands without losing panes", async () => {
    await act("horizontal", "b");
    await act("vertical", "c");
    await act("collapse", "c");
    expect(open()).not.toContain("c");
    expect(route.threadId).not.toBe("c");
    await act("restore", "a");
    expect(open()).toHaveLength(3);
    await act("expand", "b");
    expect(open()).toEqual(["b"]);
    expect(collectLeaves(only()!.root)).toHaveLength(3);
    const a = collectLeaves(only()!.root).find((leaf) => leaf.threadId === "a")!;
    useSplitViewStore.getState().setFocusedPane(only()!.id, a.id);
    expect(open()).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("adds an empty pane, removes panes and closes the split", async () => {
    await act("horizontal", "a");
    expect(open()).toEqual(["a", null]);
    await act("extend-vertical", "a");
    expect(open()).toHaveLength(3);
    await act("remove", "a");
    expect(route).toMatchObject({ threadId: "a", splitViewId: undefined });
    expect(only()).toBeNull();
    route = { threadId: thread("a") };
    await act("vertical", "b");
    await act("close", "b");
    expect(route).toEqual({ threadId: "b", splitViewId: undefined });
    expect(only()).toBeNull();
  });

  it("merges two to four selected chats", async () => {
    for (const count of [2, 3, 4]) {
      useSplitViewStore.setState({ splitViewsById: {}, splitViewIdBySourceThreadId: {} });
      const ids = ["a", "b", "c", "d"].slice(0, count).map(thread);
      await mergeThreadsIntoSplit(ids, project, "vertical", navigate);
      expect(open().toSorted()).toEqual(ids);
    }
  });
});
