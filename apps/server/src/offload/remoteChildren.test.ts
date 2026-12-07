import { describe, expect, it } from "vitest";

import { mergeRemoteChildren, remoteChildrenFromRecap } from "./remoteChildren";

const row = (payload: unknown) => ({
  threadId: "parent",
  payloadJson: JSON.stringify(payload),
  createdAt: "2026-12-08T00:00:00.000Z",
});

describe("remoteChildrenFromRecap", () => {
  it("files each remote chat under the chat that started it", () => {
    expect(
      remoteChildrenFromRecap(
        row({
          environmentId: "env-rukkan",
          hostName: "rukkan",
          threads: [
            { threadId: "t1", title: "Write tests" },
            { threadId: "t2", title: "", environmentId: "env-rukkan" },
          ],
        }),
      ),
    ).toEqual([
      {
        parentThreadId: "parent",
        projectCwd: null,
        hostId: null,
        environmentId: "env-rukkan",
        hostName: "rukkan",
        threadId: "t1",
        title: "Write tests",
        createdAt: "2026-12-08T00:00:00.000Z",
      },
      {
        parentThreadId: "parent",
        projectCwd: null,
        hostId: null,
        environmentId: "env-rukkan",
        hostName: "rukkan",
        threadId: "t2",
        title: "Untitled",
        createdAt: "2026-12-08T00:00:00.000Z",
      },
    ]);
  });

  it("ignores local recaps and broken payloads", () => {
    expect(remoteChildrenFromRecap(row({ threads: [{ threadId: "t1" }] }))).toEqual([]);
    expect(remoteChildrenFromRecap({ ...row({}), payloadJson: "{" })).toEqual([]);
    expect(remoteChildrenFromRecap(row({ environmentId: "e", threads: [{}] }))).toEqual([]);
  });

  it("keeps the job, which knows the repo, when a recap names the same chat", () => {
    const base = {
      environmentId: "env",
      hostName: "rukkan",
      threadId: "t1",
      title: "Task",
      createdAt: "2026-12-08T00:00:00.000Z",
    };
    const job = { ...base, hostId: "rukkan", projectCwd: "/repo", parentThreadId: "p" };
    const recap = { ...base, hostId: null, projectCwd: null, parentThreadId: "p" };
    expect(mergeRemoteChildren([job], [recap])).toEqual([job]);
    expect(mergeRemoteChildren([], [recap])).toEqual([recap]);
  });
});
