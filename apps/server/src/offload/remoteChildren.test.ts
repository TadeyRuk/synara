import { describe, expect, it } from "vitest";

import { remoteChildrenFromRecap } from "./remoteChildren";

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
        environmentId: "env-rukkan",
        hostName: "rukkan",
        threadId: "t1",
        title: "Write tests",
        createdAt: "2026-12-08T00:00:00.000Z",
      },
      {
        parentThreadId: "parent",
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
});
