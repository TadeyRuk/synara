import { describe, expect, it } from "vitest";

import {
  classifyFetchError,
  countBusyChats,
  DEFAULT_MAX_RUNNING,
  describeSkipped,
  HostBreaker,
  type HostLoad,
  hostWeight,
  legacyMaxRunning,
  nextStep,
  rankHosts,
  requiredFreeBytes,
} from "./offloadBalancer.ts";

const GiB = 1024 ** 3;
const load = (id: string, busy: number, over: Partial<HostLoad> = {}): HostLoad => ({
  id,
  label: id,
  busy,
  maxRunning: 2,
  weight: 1,
  accepting: true,
  reason: null,
  ...over,
});
const need = { provider: "claudeAgent", bundleBytes: 1024 } as const;
const ids = (loads: readonly HostLoad[]) => rankHosts(loads, need).ranked.map((entry) => entry.id);

describe("rankHosts", () => {
  it("orders by share of the limit in use", () => {
    expect(ids([load("a", 1), load("b", 0)])).toEqual(["b", "a"]);
    expect(ids([load("a", 1, { maxRunning: 4 }), load("b", 1)])).toEqual(["a", "b"]);
  });

  it("keeps a weighted machine free until the others fill up", () => {
    expect(ids([load("nas", 0, { weight: 3 }), load("spare", 0)])).toEqual(["spare", "nas"]);
    expect(ids([load("nas", 1, { weight: 3 }), load("spare", 1)])).toEqual(["spare", "nas"]);
    expect(ids([load("nas", 0, { weight: 3 }), load("spare", 1)])).toEqual(["nas", "spare"]);
  });

  it("breaks ties by memory pressure, then weight, then listed order", () => {
    expect(
      ids([load("a", 0, { memoryPressure: 0.9 }), load("b", 0, { memoryPressure: 0.2 })]),
    ).toEqual(["b", "a"]);
    expect(ids([load("a", 0, { weight: 2 }), load("b", 0, { weight: 2 })])).toEqual(["a", "b"]);
  });

  it("explains every machine it leaves out", () => {
    const result = rankHosts(
      [
        load("full", 2),
        load("closed", 0, { accepting: false, reason: "draining" }),
        load("noclaude", 0, { providers: { claudeAgent: "missing", codex: "ready" } }),
        load("nodisk", 0, { freeBytes: 1 * GiB }),
        load("legacy", 0),
      ],
      need,
    );
    expect(result.ranked.map((entry) => entry.id)).toEqual(["legacy"]);
    expect(result.skipped).toEqual([
      { hostId: "full", why: "full (2/2)" },
      { hostId: "closed", why: "draining" },
      { hostId: "noclaude", why: "Claude not ready" },
      { hostId: "nodisk", why: "not enough free disk" },
    ]);
  });

  it("asks for the receiver's floor plus room to unpack", () => {
    expect(requiredFreeBytes(GiB)).toBe(7 * GiB);
  });
});

describe("nextStep", () => {
  it("retries an ambiguous send once on the same machine, moves on otherwise", () => {
    expect(nextStep("ambiguous", 1)).toBe("retry-same");
    expect(nextStep("ambiguous", 2)).toBe("next-host");
    expect(nextStep("unreachable", 1)).toBe("next-host");
    expect(nextStep("refused", 1)).toBe("next-host");
    expect(nextStep("rejected", 1)).toBe("stop");
  });
});

describe("classifyFetchError", () => {
  it("calls connection failures unreachable and everything else ambiguous", () => {
    const failed = (code: string) =>
      Object.assign(new TypeError("fetch failed"), { cause: { code } });
    expect(classifyFetchError(failed("ECONNREFUSED"))).toBe("unreachable");
    expect(classifyFetchError(failed("UND_ERR_CONNECT_TIMEOUT"))).toBe("unreachable");
    expect(classifyFetchError(failed("ECONNRESET"))).toBe("ambiguous");
    expect(classifyFetchError(new DOMException("timed out", "TimeoutError"))).toBe("ambiguous");
    expect(classifyFetchError(null)).toBe("ambiguous");
  });
});

describe("HostBreaker", () => {
  it("backs off 30 s, doubling to 5 min, and closes on success", () => {
    const breaker = new HostBreaker();
    expect(breaker.waitMs("a", 0)).toBe(0);
    breaker.fail("a", 0);
    expect(breaker.waitMs("a", 0)).toBe(30_000);
    breaker.fail("a", 0);
    expect(breaker.waitMs("a", 0)).toBe(60_000);
    for (let index = 0; index < 10; index += 1) breaker.fail("a", 0);
    expect(breaker.waitMs("a", 0)).toBe(300_000);
    expect(breaker.waitMs("a", 400_000)).toBe(0);
    breaker.succeed("a");
    breaker.fail("a", 0);
    expect(breaker.waitMs("a", 0)).toBe(30_000);
  });
});

describe("helpers", () => {
  it("counts busy chats for older machines", () => {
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

  it("falls back to defaults for missing or invalid config", () => {
    expect(hostWeight({})).toBe(1);
    expect(hostWeight({ weight: -2 })).toBe(1);
    expect(hostWeight({ weight: 2.5 })).toBe(2.5);
    expect(legacyMaxRunning({})).toBe(DEFAULT_MAX_RUNNING);
    expect(legacyMaxRunning({ maxRunning: 0 })).toBe(DEFAULT_MAX_RUNNING);
    expect(legacyMaxRunning({ maxRunning: 3 })).toBe(3);
  });

  it("describes skipped machines by label", () => {
    expect(
      describeSkipped(
        [
          { hostId: "claire", why: "full (2/2)" },
          { hostId: "x", why: "offline" },
        ],
        new Map([["claire", "Claire"]]),
      ),
    ).toBe("Claire full (2/2), x offline");
  });
});
