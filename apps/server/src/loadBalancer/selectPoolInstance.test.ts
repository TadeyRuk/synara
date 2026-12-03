import { describe, expect, it } from "vitest";

import { selectPoolInstance, tightestUsedPercent } from "./selectPoolInstance.ts";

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
      expect(selection).toEqual({ instanceId: "b", reason: "least used (10%)" });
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
      expect(fill).toEqual({ instanceId: "a", reason: "under cap (usage unknown)" });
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
