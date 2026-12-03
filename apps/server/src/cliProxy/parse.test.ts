import { describe, expect, it } from "vitest";

import {
  isCliProxyCredentialsPayload,
  parseCliProxyCredentials,
  providerKindForCliProxyProvider,
} from "./parse.ts";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const secs = (ms: number) => String(Math.floor(ms / 1000));

const claudeSignals = (overrides: Record<string, string> = {}) => ({
  "Anthropic-Ratelimit-Unified-5h-Utilization": "0.08",
  "Anthropic-Ratelimit-Unified-5h-Reset": secs(NOW + 2 * 3_600_000),
  "Anthropic-Ratelimit-Unified-5h-Status": "allowed",
  "Anthropic-Ratelimit-Unified-7d-Utilization": "0.4",
  "Anthropic-Ratelimit-Unified-7d-Reset": secs(NOW + 3 * 86_400_000),
  "Anthropic-Ratelimit-Unified-7d-Status": "allowed",
  ...overrides,
});

const claudeFile = (overrides: Record<string, unknown> = {}) => ({
  id: "claude-a.json",
  provider: "claude",
  email: "a@example.com",
  label: "Claude A",
  disabled: false,
  unavailable: false,
  requires_sign_in: false,
  quota_blocked: false,
  cooldowns: [],
  recent_requests: [],
  quota: { observed_at: iso(NOW - 3_600_000), signals: claudeSignals() },
  model_quotas: {},
  ...overrides,
});

const parseOne = (file: Record<string, unknown>) => {
  const groups = parseCliProxyCredentials({ files: [file] }, NOW);
  return groups[0]?.accounts[0];
};

const buckets = (newest: { success: number; failed: number }) => [
  { time: "11:40-11:50", success: 9, failed: 0 },
  { time: "11:50-12:00", ...newest },
];

describe("parseCliProxyCredentials", () => {
  it("reads Claude 5h and 7d windows from the newest signals", () => {
    const account = parseOne(claudeFile());
    expect(account).toMatchObject({
      id: "claude-a.json",
      label: "a@example.com",
      state: "ready",
      observedAt: iso(NOW - 3_600_000),
    });
    expect(account?.limits).toEqual([
      {
        window: "5h",
        usedPercent: 8,
        resetsAt: iso(Math.floor((NOW + 2 * 3_600_000) / 1000) * 1000),
        windowDurationMins: 300,
      },
      {
        window: "7d",
        usedPercent: 40,
        resetsAt: iso(Math.floor((NOW + 3 * 86_400_000) / 1000) * 1000),
        windowDurationMins: 10080,
      },
    ]);
  });

  it("groups by provider in first-seen order and maps Synara provider kinds", () => {
    const groups = parseCliProxyCredentials(
      {
        files: [
          { id: "g1", provider: "xai", email: "x@example.com" },
          claudeFile(),
          { id: "g2", provider: "xai", label: "Second" },
          { id: "n1", provider: "mystery-ai", account: "acct" },
          { id: "c1", provider: "codex" },
        ],
      },
      NOW,
    );
    expect(groups.map((group) => [group.provider, group.providerKind])).toEqual([
      ["xai", "grok"],
      ["claude", "claudeAgent"],
      ["mystery-ai", undefined],
      ["codex", "codex"],
    ]);
    expect(groups[0]?.accounts.map((account) => account.label)).toEqual([
      "x@example.com",
      "Second",
    ]);
    expect(groups[2]?.accounts[0]).toMatchObject({ label: "acct", state: "unused", limits: [] });
    expect("providerKind" in (groups[2] ?? {})).toBe(false);
  });

  it("labels by email, then label, then account, then id", () => {
    const labelOf = (file: Record<string, unknown>) => parseOne({ provider: "x", ...file })?.label;
    expect(labelOf({ id: "i", email: "e", label: "l", account: "a" })).toBe("e");
    expect(labelOf({ id: "i", label: "l", account: "a" })).toBe("l");
    expect(labelOf({ id: "i", account: "a" })).toBe("a");
    expect(labelOf({ id: "i", email: "  " })).toBe("i");
  });

  it("takes each window from the newest of quota and per-model quotas", () => {
    const account = parseOne(
      claudeFile({
        quota: { observed_at: iso(NOW - 3_600_000), signals: claudeSignals() },
        model_quotas: {
          "claude-opus": {
            observed_at: iso(NOW - 60_000),
            signals: {
              "anthropic-ratelimit-unified-5h-utilization": "0.5",
              "anthropic-ratelimit-unified-5h-reset": secs(NOW + 3_600_000),
            },
          },
          "claude-old": {
            observed_at: iso(NOW - 7_200_000),
            signals: { "anthropic-ratelimit-unified-5h-utilization": "0.99" },
          },
        },
      }),
    );
    expect(account?.limits.map((limit) => [limit.window, limit.usedPercent])).toEqual([
      ["5h", 50],
      ["7d", 40],
    ]);
    expect(account?.observedAt).toBe(iso(NOW - 60_000));
  });

  it("clamps percent to 0..100 and ignores unreadable values", () => {
    const account = parseOne(
      claudeFile({
        quota: {
          observed_at: iso(NOW - 3_600_000),
          signals: {
            "Anthropic-Ratelimit-Unified-5h-Utilization": "1.7",
            "Anthropic-Ratelimit-Unified-7d-Utilization": "not-a-number",
            "Anthropic-Ratelimit-Unified-5h-Reset": "garbage",
          },
        },
      }),
    );
    expect(account?.limits).toEqual([{ window: "5h", usedPercent: 100, windowDurationMins: 300 }]);
  });

  it("reads Codex primary and secondary windows, resolving relative resets", () => {
    const observedAt = NOW - 120_000;
    const account = parseOne({
      id: "codex-1",
      provider: "codex",
      quota: {
        observed_at: iso(observedAt),
        signals: {
          "X-Codex-Primary-Used-Percent": "12.5",
          "X-Codex-Primary-Window-Minutes": "300",
          "X-Codex-Primary-Reset-After-Seconds": "600",
          "X-Codex-Secondary-Used-Percent": "70",
          "X-Codex-Secondary-Window-Minutes": "10080",
          "X-Codex-Secondary-Reset-After-Seconds": "86400",
        },
      },
    });
    expect(account?.limits).toEqual([
      {
        window: "5h",
        usedPercent: 12.5,
        resetsAt: iso(observedAt + 600_000),
        windowDurationMins: 300,
      },
      {
        window: "7d",
        usedPercent: 70,
        resetsAt: iso(observedAt + 86_400_000),
        windowDurationMins: 10080,
      },
    ]);
  });

  it("names a Codex window by its minutes when it is not 5h or 7d", () => {
    const account = parseOne({
      id: "codex-2",
      provider: "codex",
      quota: {
        observed_at: iso(NOW),
        signals: {
          "x-codex-primary-used-percent": "3",
          "x-codex-primary-window-minutes": "60",
        },
      },
    });
    expect(account?.limits).toEqual([{ window: "60m", usedPercent: 3, windowDurationMins: 60 }]);
  });

  describe("state", () => {
    it("disabled and needs-sign-in win over everything", () => {
      expect(parseOne(claudeFile({ disabled: true, quota_blocked: true }))?.state).toBe("disabled");
      expect(parseOne(claudeFile({ requires_sign_in: true, quota_blocked: true }))?.state).toBe(
        "needs-sign-in",
      );
    });

    it("is limited when quota-blocked, cooling down, rejected or at 100%", () => {
      expect(parseOne(claudeFile({ quota_blocked: true }))?.state).toBe("limited");
      expect(parseOne(claudeFile({ cooldowns: [{ until: iso(NOW + 60_000) }] }))?.state).toBe(
        "limited",
      );
      expect(parseOne(claudeFile({ cooldowns: [{ reason: "429" }] }))?.state).toBe("limited");
      expect(
        parseOne(
          claudeFile({
            quota: {
              observed_at: iso(NOW - 3_600_000),
              signals: claudeSignals({ "Anthropic-Ratelimit-Unified-5h-Status": "rejected" }),
            },
          }),
        )?.state,
      ).toBe("limited");
      expect(
        parseOne(
          claudeFile({
            quota: {
              observed_at: iso(NOW - 3_600_000),
              signals: claudeSignals({ "Anthropic-Ratelimit-Unified-7d-Utilization": "1" }),
            },
          }),
        )?.state,
      ).toBe("limited");
    });

    it("ignores expired cooldowns and windows that already reset", () => {
      expect(parseOne(claudeFile({ cooldowns: [{ until: iso(NOW - 1000) }] }))?.state).toBe(
        "ready",
      );
      expect(
        parseOne(
          claudeFile({
            quota: {
              observed_at: iso(NOW - 3_600_000),
              signals: claudeSignals({
                "Anthropic-Ratelimit-Unified-5h-Utilization": "1",
                "Anthropic-Ratelimit-Unified-5h-Reset": secs(NOW - 60_000),
              }),
            },
          }),
        )?.state,
      ).toBe("ready");
    });

    it("is serving after a success in the newest bucket, or a quota read within 10 minutes", () => {
      expect(
        parseOne(claudeFile({ recent_requests: buckets({ success: 2, failed: 0 }) }))?.state,
      ).toBe("serving");
      expect(
        parseOne(claudeFile({ recent_requests: buckets({ success: 0, failed: 1 }) }))?.state,
      ).toBe("ready");
      expect(
        parseOne(
          claudeFile({ quota: { observed_at: iso(NOW - 5 * 60_000), signals: claudeSignals() } }),
        )?.state,
      ).toBe("serving");
    });

    it("limited beats serving", () => {
      expect(
        parseOne(
          claudeFile({
            quota_blocked: true,
            recent_requests: [{ time: "11:50-12:00", success: 4, failed: 0 }],
          }),
        )?.state,
      ).toBe("limited");
    });

    it("is unused without limits and ready with them", () => {
      expect(parseOne({ id: "x", provider: "xai" })?.state).toBe("unused");
      expect(parseOne(claudeFile())?.state).toBe("ready");
    });
  });

  describe("bad input", () => {
    it.each([null, undefined, "garbage", 42, [], {}, { files: "nope" }, { files: null }])(
      "returns no groups for %j",
      (json) => {
        expect(parseCliProxyCredentials(json, NOW)).toEqual([]);
      },
    );

    it("skips entries it cannot identify and tolerates missing fields", () => {
      const groups = parseCliProxyCredentials(
        {
          files: [
            null,
            "text",
            [],
            {},
            { provider: "claude" },
            { id: "only-id" },
            {
              id: "weird",
              provider: "claude",
              quota: "no",
              model_quotas: [],
              recent_requests: "x",
            },
            { id: "bad-cooldown", provider: "claude", cooldowns: "yes" },
          ],
        },
        NOW,
      );
      expect(groups).toHaveLength(2);
      expect(groups.find((group) => group.provider === "unknown")?.accounts[0]).toMatchObject({
        id: "only-id",
        state: "unused",
      });
      expect(groups.find((group) => group.provider === "claude")?.accounts).toHaveLength(2);
    });

    it("accepts a Date for now", () => {
      const groups = parseCliProxyCredentials({ files: [claudeFile()] }, new Date(NOW));
      expect(groups[0]?.accounts[0]?.state).toBe("ready");
    });
  });
});

describe("isCliProxyCredentialsPayload", () => {
  it("only accepts an object with a files array", () => {
    expect(isCliProxyCredentialsPayload({ files: [] })).toBe(true);
    expect(isCliProxyCredentialsPayload({ files: {} })).toBe(false);
    expect(isCliProxyCredentialsPayload([])).toBe(false);
    expect(isCliProxyCredentialsPayload(null)).toBe(false);
  });
});

describe("providerKindForCliProxyProvider", () => {
  it("maps known proxy providers case-insensitively", () => {
    expect(providerKindForCliProxyProvider("Claude")).toBe("claudeAgent");
    expect(providerKindForCliProxyProvider("codex")).toBe("codex");
    expect(providerKindForCliProxyProvider("xai")).toBe("grok");
    expect(providerKindForCliProxyProvider("kimi")).toBeUndefined();
  });
});
