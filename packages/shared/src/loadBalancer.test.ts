import { describe, expect, it } from "vitest";

import {
  describePoolAccounts,
  resolvePoolFallbackActive,
  selectPoolInstance,
  tightestUsedPercent,
} from "./loadBalancer.ts";

const usage = (entries: Record<string, number>) => new Map(Object.entries(entries));

const fillPool = (instanceIds: string[], capPercent = 85) => ({
  instanceIds,
  strategy: "fill" as const,
  capPercent,
});
const spreadPool = (instanceIds: string[], capPercent = 85) => ({
  instanceIds,
  strategy: "spread" as const,
  capPercent,
});

describe("selectPoolInstance", () => {
  describe("fill", () => {
    it("uses the first account while it is under the cap", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a", "b"]),
        usageByInstanceId: usage({ a: 40, b: 0 }),
        availableInstanceIds: ["a", "b"],
      });
      expect(selection?.instanceId).toBe("a");
      expect(selection?.reason).toBe("under cap (40% of 85%)");
      expect(selection?.overCap).toBe(false);
    });

    it("moves to the next account once the first reaches the cap", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a", "b", "c"]),
        usageByInstanceId: usage({ a: 85, b: 30, c: 0 }),
        availableInstanceIds: ["a", "b", "c"],
      });
      expect(selection?.instanceId).toBe("b");
    });

    it("keeps the first account just below the cap", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a", "b"], 50),
        usageByInstanceId: usage({ a: 49.9, b: 0 }),
        availableInstanceIds: ["a", "b"],
      });
      expect(selection?.instanceId).toBe("a");
    });

    it("picks the least used account when every account is over the cap", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a", "b", "c"]),
        usageByInstanceId: usage({ a: 95, b: 88, c: 92 }),
        availableInstanceIds: ["a", "b", "c"],
      });
      expect(selection).toEqual({
        instanceId: "b",
        reason: "all over cap: least used (88%)",
        overCap: true,
      });
    });

    it("breaks all-over-cap ties by pool order", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a", "b"]),
        usageByInstanceId: usage({ a: 90, b: 90 }),
        availableInstanceIds: ["a", "b"],
      });
      expect(selection?.instanceId).toBe("a");
    });

    it("a 100% cap fills until the account is limited", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a", "b"], 100),
        usageByInstanceId: usage({ a: 99, b: 0 }),
        availableInstanceIds: ["a", "b"],
      });
      expect(selection?.instanceId).toBe("a");
    });
  });

  describe("spread", () => {
    it("picks the least used account", () => {
      const selection = selectPoolInstance({
        pool: spreadPool(["a", "b", "c"]),
        usageByInstanceId: usage({ a: 40, b: 10, c: 25 }),
        availableInstanceIds: ["a", "b", "c"],
      });
      expect(selection).toEqual({ instanceId: "b", reason: "least used (10%)", overCap: false });
    });

    it("breaks ties by pool order", () => {
      const selection = selectPoolInstance({
        pool: spreadPool(["a", "b", "c"]),
        usageByInstanceId: usage({ a: 20, b: 20, c: 20 }),
        availableInstanceIds: ["c", "b", "a"],
      });
      expect(selection?.instanceId).toBe("a");
    });

    it("ignores the cap", () => {
      const selection = selectPoolInstance({
        pool: spreadPool(["a", "b"], 10),
        usageByInstanceId: usage({ a: 60, b: 50 }),
        availableInstanceIds: ["a", "b"],
      });
      expect(selection?.instanceId).toBe("b");
    });
  });

  describe("candidates", () => {
    it("never picks a limited account", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a", "b"]),
        usageByInstanceId: usage({ a: 100, b: 97 }),
        availableInstanceIds: ["a", "b"],
      });
      expect(selection).toMatchObject({ instanceId: "b" });
      expect(
        selectPoolInstance({
          pool: spreadPool(["a", "b"]),
          usageByInstanceId: usage({ a: 100, b: 100 }),
          availableInstanceIds: ["a", "b"],
        }),
      ).toBeNull();
    });

    it("skips unavailable accounts", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a", "b", "c"]),
        usageByInstanceId: usage({ a: 0, b: 0, c: 0 }),
        availableInstanceIds: ["c"],
      });
      expect(selection?.instanceId).toBe("c");
    });

    it("skips excluded accounts", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a", "b", "c"]),
        usageByInstanceId: usage({ a: 0, b: 50, c: 10 }),
        availableInstanceIds: ["a", "b", "c"],
        excludeInstanceIds: ["a"],
      });
      expect(selection?.instanceId).toBe("b");
    });

    it("returns null for an empty pool, no available account, or every account excluded", () => {
      expect(
        selectPoolInstance({
          pool: fillPool([]),
          usageByInstanceId: usage({}),
          availableInstanceIds: ["a"],
        }),
      ).toBeNull();
      expect(
        selectPoolInstance({
          pool: fillPool(["a", "b"]),
          usageByInstanceId: usage({}),
          availableInstanceIds: [],
        }),
      ).toBeNull();
      expect(
        selectPoolInstance({
          pool: fillPool(["a", "b"]),
          usageByInstanceId: usage({}),
          availableInstanceIds: ["a", "b"],
          excludeInstanceIds: ["a", "b"],
        }),
      ).toBeNull();
    });

    it("never picks an available instance that is not in the pool", () => {
      const selection = selectPoolInstance({
        pool: fillPool(["a"]),
        usageByInstanceId: usage({ z: 0 }),
        availableInstanceIds: ["z"],
      });
      expect(selection).toBeNull();
    });

    it("treats unknown usage as 0", () => {
      const fill = selectPoolInstance({
        pool: fillPool(["a", "b"]),
        usageByInstanceId: usage({}),
        availableInstanceIds: ["a", "b"],
      });
      expect(fill).toEqual({
        instanceId: "a",
        reason: "under cap (usage unknown)",
        overCap: false,
      });
      const spread = selectPoolInstance({
        pool: spreadPool(["a", "b"]),
        usageByInstanceId: usage({ a: 30 }),
        availableInstanceIds: ["a", "b"],
      });
      expect(spread?.instanceId).toBe("b");
    });

    it("tolerates duplicate pool entries", () => {
      const selection = selectPoolInstance({
        pool: spreadPool(["a", "a", "b"]),
        usageByInstanceId: usage({ a: 5, b: 5 }),
        availableInstanceIds: ["a", "b"],
      });
      expect(selection?.instanceId).toBe("a");
    });
  });
});

describe("selectPoolInstance adaptive", () => {
  const adaptivePool = (instanceIds: string[], capPercent = 85) => ({
    instanceIds,
    strategy: "adaptive" as const,
    capPercent,
  });
  const pick = (weight: "light" | "medium" | "heavy" | undefined, used: Record<string, number>) =>
    selectPoolInstance({
      pool: adaptivePool(["a", "b", "c"]),
      usageByInstanceId: usage(used),
      availableInstanceIds: ["a", "b", "c"],
      weight,
    });

  it("sends heavy work to the account with the most room", () => {
    const selection = pick("heavy", { a: 50, b: 10, c: 30 });
    expect(selection?.instanceId).toBe("b");
    expect(selection?.reason).toBe("heavy request: 10% used, cap 85%");
  });

  it("sends light work to the busiest account that is still under its cap", () => {
    expect(pick("light", { a: 50, b: 10, c: 90 })?.instanceId).toBe("a");
  });

  it("fills in pool order for medium work or an unknown weight", () => {
    expect(pick("medium", { a: 50, b: 10, c: 30 })?.instanceId).toBe("a");
    expect(pick(undefined, { a: 50, b: 10, c: 30 })?.instanceId).toBe("a");
  });

  it("never picks a limited or paused account, even for light work", () => {
    expect(pick("light", { a: 100, b: 20, c: 10 })?.instanceId).toBe("b");
    const paused = selectPoolInstance({
      pool: { ...adaptivePool(["a", "b"]), accountOverrides: { a: { paused: true } } },
      usageByInstanceId: usage({ a: 60, b: 5 }),
      availableInstanceIds: ["a", "b"],
      weight: "light",
    });
    expect(paused?.instanceId).toBe("b");
  });

  it("falls back to the least used account, marked over cap, when all are over the cap", () => {
    const selection = pick("heavy", { a: 90, b: 86, c: 95 });
    expect(selection).toEqual({
      instanceId: "b",
      reason: "all over cap: least used (86%)",
      overCap: true,
    });
  });

  it("keeps a single candidate's plain reason", () => {
    const selection = selectPoolInstance({
      pool: adaptivePool(["a", "b"]),
      usageByInstanceId: usage({ a: 10, b: 100 }),
      availableInstanceIds: ["a", "b"],
      weight: "heavy",
    });
    expect(selection?.instanceId).toBe("a");
  });
});

describe("selectPoolInstance account overrides", () => {
  it("never picks a paused account", () => {
    const selection = selectPoolInstance({
      pool: { ...fillPool(["a", "b"]), accountOverrides: { a: { paused: true } } },
      usageByInstanceId: usage({ a: 0, b: 50 }),
      availableInstanceIds: ["a", "b"],
    });
    expect(selection?.instanceId).toBe("b");
    expect(
      selectPoolInstance({
        pool: { ...spreadPool(["a"]), accountOverrides: { a: { paused: true } } },
        usageByInstanceId: usage({}),
        availableInstanceIds: ["a"],
      }),
    ).toBeNull();
  });

  it("an explicit paused: false behaves like no override", () => {
    const selection = selectPoolInstance({
      pool: { ...fillPool(["a", "b"]), accountOverrides: { a: { paused: false } } },
      usageByInstanceId: usage({ a: 10, b: 0 }),
      availableInstanceIds: ["a", "b"],
    });
    expect(selection?.instanceId).toBe("a");
  });

  it("uses a per-account cap instead of the pool cap in fill", () => {
    const pool = { ...fillPool(["a", "b"], 85), accountOverrides: { a: { capPercent: 50 } } };
    const selection = selectPoolInstance({
      pool,
      usageByInstanceId: usage({ a: 60, b: 70 }),
      availableInstanceIds: ["a", "b"],
    });
    expect(selection).toEqual({
      instanceId: "b",
      reason: "under cap (70% of 85%)",
      overCap: false,
    });
    const raised = selectPoolInstance({
      pool: { ...fillPool(["a", "b"], 50), accountOverrides: { a: { capPercent: 95 } } },
      usageByInstanceId: usage({ a: 90, b: 0 }),
      availableInstanceIds: ["a", "b"],
    });
    expect(raised).toEqual({ instanceId: "a", reason: "under cap (90% of 95%)", overCap: false });
  });

  it("reports overCap when every candidate is over its own cap", () => {
    const selection = selectPoolInstance({
      pool: { ...fillPool(["a", "b"], 85), accountOverrides: { b: { capPercent: 30 } } },
      usageByInstanceId: usage({ a: 90, b: 40 }),
      availableInstanceIds: ["a", "b"],
    });
    expect(selection).toEqual({
      instanceId: "b",
      reason: "all over cap: least used (40%)",
      overCap: true,
    });
  });

  it("spread ignores per-account caps and never reports overCap", () => {
    const selection = selectPoolInstance({
      pool: { ...spreadPool(["a", "b"]), accountOverrides: { a: { capPercent: 10 } } },
      usageByInstanceId: usage({ a: 20, b: 95 }),
      availableInstanceIds: ["a", "b"],
    });
    expect(selection).toEqual({ instanceId: "a", reason: "least used (20%)", overCap: false });
  });

  it("ignores overrides for accounts outside the pool", () => {
    const selection = selectPoolInstance({
      pool: { ...fillPool(["a"]), accountOverrides: { z: { paused: true, capPercent: 10 } } },
      usageByInstanceId: usage({ a: 20 }),
      availableInstanceIds: ["a", "z"],
    });
    expect(selection?.instanceId).toBe("a");
  });
});

describe("describePoolAccounts", () => {
  it("marks the selected account receiving and the rest by state", () => {
    expect(
      describePoolAccounts({
        pool: {
          ...fillPool(["a", "b", "c", "d", "e", "f"], 80),
          accountOverrides: { d: { paused: true }, b: { capPercent: 95 } },
        },
        usageByInstanceId: usage({ a: 85, b: 90, c: 100, d: 0, f: 10 }),
        availableInstanceIds: ["a", "b", "c", "d", "f"],
      }),
    ).toEqual([
      { instanceId: "a", usage: 85, cap: 80, state: "over-cap" },
      { instanceId: "b", usage: 90, cap: 95, state: "receiving" },
      { instanceId: "c", usage: 100, cap: 80, state: "limited" },
      { instanceId: "d", usage: 0, cap: 80, state: "paused" },
      { instanceId: "e", cap: 80, state: "unavailable" },
      { instanceId: "f", usage: 10, cap: 80, state: "standby" },
    ]);
  });

  it("agrees with selectPoolInstance in spread and never reports over-cap there", () => {
    const input = {
      pool: spreadPool(["a", "b", "a"], 50),
      usageByInstanceId: usage({ a: 70, b: 60 }),
      availableInstanceIds: ["a", "b"],
    };
    expect(describePoolAccounts(input)).toEqual([
      { instanceId: "a", usage: 70, cap: 50, state: "standby" },
      { instanceId: "b", usage: 60, cap: 50, state: "receiving" },
    ]);
    expect(selectPoolInstance(input)?.instanceId).toBe("b");
  });

  it("marks the least used over-cap account receiving when all are over the cap", () => {
    expect(
      describePoolAccounts({
        pool: fillPool(["a", "b"]),
        usageByInstanceId: usage({ a: 95, b: 90 }),
        availableInstanceIds: ["a", "b"],
      }).map((account) => account.state),
    ).toEqual(["over-cap", "receiving"]);
  });

  it("never marks an excluded account receiving", () => {
    expect(
      describePoolAccounts({
        pool: fillPool(["a", "b"]),
        usageByInstanceId: usage({ a: 10, b: 20 }),
        availableInstanceIds: ["a", "b"],
        excludeInstanceIds: ["a"],
      }).map((account) => account.state),
    ).toEqual(["standby", "receiving"]);
  });

  it("returns an empty list for an empty pool", () => {
    expect(
      describePoolAccounts({
        pool: fillPool([]),
        usageByInstanceId: usage({}),
        availableInstanceIds: [],
      }),
    ).toEqual([]);
  });
});

describe("resolvePoolFallbackActive", () => {
  const overCap = { overCap: true };
  const underCap = { overCap: false };

  it("is active only for a provider fallback with no account under its cap", () => {
    expect(resolvePoolFallbackActive({ fallback: "provider" }, null)).toBe(true);
    expect(resolvePoolFallbackActive({ fallback: "provider" }, overCap)).toBe(true);
    expect(resolvePoolFallbackActive({ fallback: "provider" }, underCap)).toBe(false);
  });

  it("is never active for none, ask, or an absent fallback", () => {
    for (const pool of [{ fallback: "none" as const }, { fallback: "ask" as const }, {}]) {
      expect(resolvePoolFallbackActive(pool, null)).toBe(false);
      expect(resolvePoolFallbackActive(pool, overCap)).toBe(false);
    }
  });
});

describe("tightestUsedPercent", () => {
  it("returns the highest window and ignores windows without a percent", () => {
    expect(
      tightestUsedPercent([
        { usedPercent: 12 },
        { usedPercent: 71.5 },
        {},
        { usedPercent: Number.NaN },
      ]),
    ).toBe(71.5);
  });

  it("is undefined when no window reports a percent", () => {
    expect(tightestUsedPercent([])).toBeUndefined();
    expect(tightestUsedPercent([{}])).toBeUndefined();
  });
});
