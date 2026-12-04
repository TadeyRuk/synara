import { describe, expect, it } from "vitest";

import {
  chooseHost,
  countBusyChats,
  DEFAULT_MAX_RUNNING,
  hostLimits,
  type HostLoad,
} from "./offloadBalancer.ts";

const load = (id: string, busy: number, over: Partial<HostLoad> = {}): HostLoad => ({
  id,
  busy,
  maxRunning: 2,
  weight: 1,
  ...over,
});

describe("chooseHost", () => {
  it("picks the machine with the lowest share of its limit in use", () => {
    expect(chooseHost([load("a", 1), load("b", 0)])).toBe("b");
    expect(chooseHost([load("a", 1, { maxRunning: 4 }), load("b", 1)])).toBe("a");
  });

  it("skips machines that are at their limit and returns null when all are full", () => {
    expect(chooseHost([load("a", 2), load("b", 1)])).toBe("b");
    expect(chooseHost([load("a", 2), load("b", 2)])).toBeNull();
    expect(chooseHost([])).toBeNull();
  });

  it("keeps a weighted machine free until the others fill up", () => {
    const loads = [load("nas", 0, { weight: 3 }), load("spare", 1)];
    expect(chooseHost(loads)).toBe("nas");
    expect(chooseHost([load("nas", 0, { weight: 3 }), load("spare", 0)])).toBe("spare");
    expect(chooseHost([load("nas", 1, { weight: 3 }), load("spare", 2)])).toBe("nas");
  });

  it("breaks ties by lower weight, then by listed order", () => {
    expect(chooseHost([load("a", 0, { weight: 2 }), load("b", 0, { weight: 1 })])).toBe("b");
    expect(chooseHost([load("a", 1), load("b", 1)])).toBe("a");
  });
});

describe("countBusyChats", () => {
  it("counts running, approval and input chats but not idle or failed ones", () => {
    expect(
      countBusyChats([
        { status: "running" },
        { status: "approval" },
        { status: "input" },
        { status: "idle" },
        { status: "error" },
      ]),
    ).toBe(3);
  });
});

describe("hostLimits", () => {
  it("falls back to defaults for missing or invalid values", () => {
    expect(hostLimits({})).toEqual({ maxRunning: DEFAULT_MAX_RUNNING, weight: 1 });
    expect(hostLimits({ maxRunning: 0, weight: -1 })).toEqual({
      maxRunning: DEFAULT_MAX_RUNNING,
      weight: 1,
    });
    expect(hostLimits({ maxRunning: 3, weight: 2.5 })).toEqual({ maxRunning: 3, weight: 2.5 });
  });
});
