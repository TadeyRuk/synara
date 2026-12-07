import type { CliProxyAccount, CliProxyProviderGroup } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  accountGauges,
  buildUsagePopoverSections,
  cliProxyProviderPresentation,
  cliProxySummaryKind,
  countCliProxyAccounts,
  foldRows,
  formatCliProxyReset,
  hasCliProxyAccounts,
  limitsFromRateLimitRows,
  peakPercent,
  sortBusiestFirst,
  usageLevel,
} from "./cliProxyUsage.logic";

function account(
  id: string,
  limits: CliProxyAccount["limits"] = [],
  state: CliProxyAccount["state"] = "ready",
): CliProxyAccount {
  return { id, label: id, state, limits };
}

const FIVE = (usedPercent: number, resetsAt?: string) => ({
  window: "5h",
  usedPercent,
  windowDurationMins: 300,
  ...(resetsAt ? { resetsAt } : {}),
});
const WEEK = (usedPercent: number) => ({
  window: "7d",
  usedPercent,
  windowDurationMins: 10_080,
});

describe("usageLevel", () => {
  it("switches at 60 and 85", () => {
    expect(usageLevel(0)).toBe("ok");
    expect(usageLevel(59.9)).toBe("ok");
    expect(usageLevel(60)).toBe("warn");
    expect(usageLevel(84)).toBe("warn");
    expect(usageLevel(85)).toBe("high");
    expect(usageLevel(100)).toBe("high");
  });
});

describe("peakPercent and accountGauges", () => {
  it("takes the tightest window, and null for an account that reports nothing", () => {
    expect(peakPercent(account("a", [FIVE(8), WEEK(22)]))).toBe(22);
    expect(peakPercent(account("a", [{ window: "30m", usedPercent: 91 }, FIVE(8)]))).toBe(91);
    expect(peakPercent(account("a"))).toBeNull();
    expect(peakPercent(account("a", [{ window: "5h" }]))).toBeNull();
  });

  it("names the 5 hour and week lines by duration or name, in reported order", () => {
    const gauges = accountGauges(
      account("a", [
        { window: "Weekly", usedPercent: 40 },
        { window: "x", usedPercent: 10, windowDurationMins: 300 },
      ]),
    );
    expect(gauges.map((gauge) => [gauge.label, gauge.percent])).toEqual([
      ["Weekly", 40],
      ["5h", 10],
    ]);
  });

  it("draws only the windows an account reported", () => {
    const gauges = accountGauges(
      account("a", [{ window: "Credits", usedPercent: 130, resetsAt: "2026-12-10T00:00:00.000Z" }]),
    );
    expect(gauges).toEqual([
      {
        window: "Credits",
        label: "Credits",
        percent: 100,
        resetsAt: "2026-12-10T00:00:00.000Z",
      },
    ]);
    expect(accountGauges(account("a"))).toEqual([]);
  });
});

describe("limitsFromRateLimitRows", () => {
  it("turns remaining into used so own accounts draw like the proxy's", () => {
    const limits = limitsFromRateLimitRows([
      { label: "5h", remainingPercent: 13, resetsAt: "2026-12-03T15:00:00.000Z" },
      { label: "Weekly", remainingPercent: 59, windowDurationMins: 10_080 },
    ]);
    expect(limits).toEqual([
      { window: "5h", usedPercent: 87, resetsAt: "2026-12-03T15:00:00.000Z" },
      { window: "Weekly", usedPercent: 41, windowDurationMins: 10_080 },
    ]);
    const gauges = accountGauges({ limits });
    expect(gauges.map((gauge) => [gauge.label, gauge.percent])).toEqual([
      ["5h", 87],
      ["Weekly", 41],
    ]);
  });
});

const row = (id: string, peak: number | null) => ({ id, peak });

describe("sortBusiestFirst", () => {
  it("puts the busiest first, unused last, and keeps ties in order", () => {
    const sorted = sortBusiestFirst([
      row("idle-1", null),
      row("low", 5),
      row("high", 88),
      row("low-2", 5),
      row("idle-2", null),
    ]);
    expect(sorted.map((entry) => entry.id)).toEqual(["high", "low", "low-2", "idle-1", "idle-2"]);
  });

  it("does not mutate its input", () => {
    const input = [row("a", null), row("b", 1)];
    sortBusiestFirst(input);
    expect(input.map((entry) => entry.id)).toEqual(["a", "b"]);
  });
});

describe("foldRows", () => {
  it("shows the first three and counts the rest", () => {
    expect(foldRows([1, 2, 3, 4, 5])).toEqual({ shown: [1, 2, 3], hiddenCount: 2 });
    expect(foldRows([1, 2, 3])).toEqual({ shown: [1, 2, 3], hiddenCount: 0 });
    expect(foldRows([])).toEqual({ shown: [], hiddenCount: 0 });
  });
});

describe("cliProxyProviderPresentation", () => {
  it("uses Synara's name and glyph for a known provider", () => {
    expect(
      cliProxyProviderPresentation({ provider: "claude", providerKind: "claudeAgent" }),
    ).toEqual({
      name: "Claude",
      providerKind: "claudeAgent",
    });
    expect(cliProxyProviderPresentation({ provider: "xai", providerKind: "grok" }).name).toBe(
      "Grok",
    );
  });

  it("falls back to a title-cased name and the chip for an unknown provider", () => {
    expect(cliProxyProviderPresentation({ provider: "kimi" })).toEqual({
      name: "Kimi",
      providerKind: null,
    });
  });
});

describe("summary helpers", () => {
  const providers: CliProxyProviderGroup[] = [
    { provider: "claude", providerKind: "claudeAgent", accounts: [account("a"), account("b")] },
    { provider: "kimi", accounts: [account("c")] },
  ];

  it("counts accounts across providers", () => {
    expect(countCliProxyAccounts(providers)).toBe(3);
    expect(countCliProxyAccounts([])).toBe(0);
  });

  it("maps status and the enabled switch to one summary", () => {
    expect(cliProxySummaryKind(false, "ok")).toBe("off");
    expect(cliProxySummaryKind(true, "disabled")).toBe("off");
    expect(cliProxySummaryKind(true, "ok")).toBe("connected");
    expect(cliProxySummaryKind(true, "needs-key")).toBe("needs-key");
    expect(cliProxySummaryKind(true, "unreachable")).toBe("unreachable");
    expect(cliProxySummaryKind(true, "error")).toBe("error");
    expect(cliProxySummaryKind(true, undefined)).toBe("off");
  });

  it("only counts a proxy that answered with accounts", () => {
    expect(hasCliProxyAccounts({ status: "ok", providers })).toBe(true);
    expect(hasCliProxyAccounts({ status: "ok", providers: [] })).toBe(false);
    expect(hasCliProxyAccounts({ status: "unreachable", providers })).toBe(false);
    expect(hasCliProxyAccounts(undefined)).toBe(false);
  });
});

describe("formatCliProxyReset", () => {
  const now = new Date(2026, 11, 3, 12, 0, 0);

  const evening = new Date(2026, 11, 3, 23, 20).toISOString();

  it("shows the time today in the user's timestamp format with the weekday on another day", () => {
    expect(formatCliProxyReset(evening, "12-hour", now, "en-US")).toBe("11:20 PM");
    expect(formatCliProxyReset(evening, "24-hour", now, "en-US")).toBe("23:20");
    expect(formatCliProxyReset(evening, "locale", now, "en-GB")).toBe("23:20");
    expect(
      formatCliProxyReset(new Date(2026, 11, 8, 9, 0).toISOString(), "12-hour", now, "en-US"),
    ).toBe("Tue 9:00 AM");
  });

  it("is empty without a usable time", () => {
    expect(formatCliProxyReset(undefined, "locale", now)).toBe("");
    expect(formatCliProxyReset("not a date", "locale", now)).toBe("");
  });
});

describe("buildUsagePopoverSections", () => {
  const proxy: CliProxyProviderGroup[] = [
    {
      provider: "claude",
      providerKind: "claudeAgent",
      accounts: [account("proxy-claude", [FIVE(8), WEEK(22)], "serving"), account("proxy-idle")],
    },
    { provider: "kimi", accounts: [account("kimi-login")] },
    { provider: "xai", providerKind: "grok", accounts: [account("proxy-grok", [FIVE(12)])] },
  ];

  it("merges proxy accounts into their provider's section, busiest first", () => {
    const sections = buildUsagePopoverSections({
      own: [
        { id: "claude", name: "Pro", providerKind: "claudeAgent", limits: [FIVE(87), WEEK(41)] },
        { id: "claude_2", name: "Work", providerKind: "claudeAgent", limits: [FIVE(31), WEEK(18)] },
      ],
      proxy,
    });
    expect(sections.map((section) => section.key)).toEqual(["claudeAgent", "proxy:kimi", "grok"]);
    const claude = sections[0]!;
    expect(claude.name).toBe("Claude");
    expect(claude.rows.map((row) => [row.name, row.source])).toEqual([
      ["Pro", "own"],
      ["Work", "own"],
      ["proxy-claude", "proxy"],
      ["proxy-idle", "proxy"],
    ]);
    expect(claude.rows[2]?.state).toBe("serving");
  });

  it("gives a provider without a Synara kind its own section and works with no own accounts", () => {
    const sections = buildUsagePopoverSections({ own: [], proxy });
    const kimi = sections.find((section) => section.key === "proxy:kimi")!;
    expect(kimi.name).toBe("Kimi");
    expect(kimi.providerKind).toBeNull();
    expect(kimi.rows).toHaveLength(1);
  });

  it("returns nothing when there is nothing to show", () => {
    expect(buildUsagePopoverSections({ own: [], proxy: [] })).toEqual([]);
  });
});
