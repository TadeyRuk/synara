import type { CliProxyAccount, CliProxyProviderGroup } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  getRailProxyAccounts,
  railProxyAccountKey,
  railProxySelection,
  railProxyUsageRows,
  resolveRailProxyAccounts,
} from "./AppRailProxyUsage.logic";
import { selectRailUsageRows, toggleRailUsageAccount } from "./AppRailUsage.logic";

function account(id: string, overrides: Partial<CliProxyAccount> = {}): CliProxyAccount {
  return { id, label: `${id}@example.com`, state: "ready", limits: [], ...overrides };
}

const providers: ReadonlyArray<CliProxyProviderGroup> = [
  { provider: "codex", providerKind: "codex", accounts: [account("c1")] },
  {
    provider: "claude",
    providerKind: "claudeAgent",
    accounts: [account("a1"), account("a2")],
  },
  { provider: "xai", providerKind: "grok", accounts: [account("x1"), account("x2")] },
  { provider: "mystery", accounts: [account("m1")] },
];

describe("getRailProxyAccounts", () => {
  it("flattens every account in proxy order with a prefixed key and provider name", () => {
    const accounts = getRailProxyAccounts(providers);
    expect(accounts.map(({ key }) => key)).toEqual([
      "cliproxy:codex:c1",
      "cliproxy:claude:a1",
      "cliproxy:claude:a2",
      "cliproxy:xai:x1",
      "cliproxy:xai:x2",
      "cliproxy:mystery:m1",
    ]);
    expect(accounts[1]?.providerName).toBe("Claude");
    expect(accounts[5]?.providerName).toBe("Mystery");
    expect(accounts[5]?.group.providerKind).toBeUndefined();
  });
});

describe("railProxySelection", () => {
  const available = getRailProxyAccounts(providers);

  it("defaults to every Claude account the proxy holds", () => {
    expect(railProxySelection(null, available)).toEqual([
      "cliproxy:claude:a1",
      "cliproxy:claude:a2",
    ]);
    expect(railProxySelection(undefined, available)).toEqual([
      "cliproxy:claude:a1",
      "cliproxy:claude:a2",
    ]);
  });

  it("keeps an explicit choice, including none", () => {
    expect(railProxySelection(["cliproxy:xai:x2"], available)).toEqual(["cliproxy:xai:x2"]);
    expect(railProxySelection([], available)).toEqual([]);
  });

  it("defaults to nothing when the proxy has no Claude accounts", () => {
    expect(railProxySelection(null, getRailProxyAccounts([providers[0]!]))).toEqual([]);
  });
});

describe("resolveRailProxyAccounts", () => {
  it("keeps selection order, drops duplicates and accounts the proxy no longer reports", () => {
    const available = getRailProxyAccounts(providers);
    const resolved = resolveRailProxyAccounts(
      ["cliproxy:xai:x1", "cliproxy:gone:z", "cliproxy:claude:a2", "cliproxy:xai:x1"],
      available,
    );
    expect(resolved.map(({ key }) => key)).toEqual(["cliproxy:xai:x1", "cliproxy:claude:a2"]);
  });

  it("toggles proxy keys with the shared toggle", () => {
    const key = railProxyAccountKey("xai", "x1");
    expect(toggleRailUsageAccount(["cliproxy:claude:a1"], key, true)).toEqual([
      "cliproxy:claude:a1",
      key,
    ]);
    expect(toggleRailUsageAccount([key], key, false)).toEqual([]);
  });
});

describe("railProxyUsageRows", () => {
  it("maps used 5h and week limits to remaining rows the ring picks like its own", () => {
    const result = railProxyUsageRows(
      account("a1", {
        limits: [
          { window: "5h", usedPercent: 30 },
          { window: "7d", usedPercent: 80 },
        ],
      }),
    );
    expect(result.rows).toEqual([
      { id: "5h", label: "5h", remainingPercent: 70 },
      { id: "weekly", label: "Weekly", remainingPercent: 20 },
    ]);
    expect(result.primaryRow).toEqual({ id: "peak", label: "Weekly", remainingPercent: 20 });
    expect(result.unavailable).toBe(false);
    expect(selectRailUsageRows(result.rows, result.primaryRow, "both").map(({ id }) => id)).toEqual(
      ["weekly", "5h"],
    );
    expect(
      selectRailUsageRows(result.rows, result.primaryRow, "fiveHour").map(({ id }) => id),
    ).toEqual(["5h"]);
  });

  it("matches windows by duration and clamps out-of-range percents", () => {
    const result = railProxyUsageRows(
      account("a1", {
        limits: [
          { window: "session", windowDurationMins: 300, usedPercent: 120 },
          { window: "week", windowDurationMins: 10_080, usedPercent: -5 },
        ],
      }),
    );
    expect(result.rows).toEqual([
      { id: "5h", label: "5h", remainingPercent: 0 },
      { id: "weekly", label: "Weekly", remainingPercent: 100 },
    ]);
  });

  it("keeps a credits or other window and falls back to it when 5h and week are absent", () => {
    const result = railProxyUsageRows(
      account("x1", { limits: [{ window: "Credits", usedPercent: 40 }] }),
    );
    expect(result.rows).toEqual([{ id: "Credits", label: "Credits", remainingPercent: 60 }]);
    expect(selectRailUsageRows(result.rows, result.primaryRow, "weekly")).toEqual([
      { id: "peak", label: "Credits", remainingPercent: 60 },
    ]);
    expect(selectRailUsageRows(result.rows, result.primaryRow, "fiveHour")).toEqual([
      { id: "peak", label: "Credits", remainingPercent: 60 },
    ]);
  });

  it("marks accounts without usage, signed out, or turned off as unavailable", () => {
    expect(railProxyUsageRows(account("a1")).unavailable).toBe(true);
    const limits = [{ window: "5h", usedPercent: 10 }];
    expect(railProxyUsageRows(account("a1", { limits, state: "needs-sign-in" })).unavailable).toBe(
      true,
    );
    expect(railProxyUsageRows(account("a1", { limits, state: "disabled" })).unavailable).toBe(true);
    expect(railProxyUsageRows(account("a1", { limits, state: "limited" })).unavailable).toBe(false);
  });
});
