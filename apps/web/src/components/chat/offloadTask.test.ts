import { describe, expect, it } from "vitest";

import { describeHostLoad } from "./offloadTask";

describe("describeHostLoad", () => {
  it("shows counts, full, offline and not answering", () => {
    expect(describeHostLoad({ state: "ok", busy: 1, maxRunning: 2 })).toBe("1/2 busy");
    expect(describeHostLoad({ state: "full", busy: 2, maxRunning: 2 })).toBe("full, 2/2 busy");
    expect(describeHostLoad({ state: "full" })).toBe("full");
    expect(describeHostLoad({ state: "offline" })).toBe("offline");
    expect(describeHostLoad({ state: "unreachable" })).toBe("not answering");
  });

  it("shows nothing when the load is unknown", () => {
    expect(describeHostLoad(undefined)).toBeNull();
    expect(describeHostLoad({ state: "ok" })).toBeNull();
  });
});
