import { describe, expect, it } from "vitest";

import {
  applyXaiBillingLimits,
  grokBillingApiCallBody,
  limitsFromGrokApiCall,
  xaiBillingTargets,
} from "./xaiQuota.ts";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");

const groups = (
  accounts: Array<{ id: string; state?: "unused" | "disabled" | "ready"; limits?: [] }>,
) => [
  {
    provider: "xai",
    providerKind: "grok" as const,
    accounts: accounts.map((account) => ({
      id: account.id,
      label: account.id,
      state: account.state ?? "unused",
      limits: account.limits ?? [],
    })),
  },
];

describe("xaiBillingTargets", () => {
  it("asks for an xAI login that reported no window, using its auth index", () => {
    const targets = xaiBillingTargets(
      {
        files: [
          { id: "xai-1.json", provider: "xai", email: "a@x.ai", auth_index: "idx-1" },
          { provider: "xai", email: "b@x.ai", name: "named-login" },
          { id: "off.json", provider: "xai", auth_index: "off" },
        ],
      },
      [...groups([{ id: "xai-1.json" }, { id: "b@x.ai" }, { id: "off.json", state: "disabled" }])],
    );
    expect(targets).toEqual([
      { provider: "xai", accountId: "xai-1.json", authIndex: "idx-1" },
      { provider: "xai", accountId: "b@x.ai", authIndex: "named-login" },
    ]);
  });

  it("skips a login the credential list already measured", () => {
    const targets = xaiBillingTargets(
      { files: [{ id: "xai-1.json", provider: "xai", auth_index: "idx-1" }] },
      [
        {
          provider: "xai",
          providerKind: "grok",
          accounts: [
            {
              id: "xai-1.json",
              label: "a@x.ai",
              state: "ready",
              limits: [{ window: "Weekly", usedPercent: 10 }],
            },
          ],
        },
      ],
    );
    expect(targets).toEqual([]);
  });
});

describe("limitsFromGrokApiCall", () => {
  it("reads a weekly credit window out of the management api-call envelope", () => {
    const limits = limitsFromGrokApiCall(
      {
        status_code: 200,
        body: JSON.stringify({
          config: {
            creditUsagePercent: 33,
            currentPeriod: { type: "weekly", end: "2026-12-10T00:00:00Z" },
          },
        }),
      },
      NOW,
    );
    expect(limits).toEqual([
      {
        window: "Weekly",
        usedPercent: 33,
        resetsAt: "2026-12-10T00:00:00.000Z",
        windowDurationMins: 10_080,
      },
    ]);
  });

  it("reads a credits window when the period is not weekly", () => {
    const limits = limitsFromGrokApiCall(
      { config: { creditUsagePercent: 12, billingPeriodEnd: "2026-12-20T00:00:00Z" } },
      NOW,
    );
    expect(limits?.[0]).toMatchObject({ window: "Credits", usedPercent: 12 });
    expect(limits?.[0]?.windowDurationMins).toBeUndefined();
  });

  it("returns null when the upstream call failed", () => {
    expect(
      limitsFromGrokApiCall({ status_code: 403, body: '{"error":"Access denied"}' }, NOW),
    ).toBe(null);
    expect(limitsFromGrokApiCall({ status_code: 200, body: "not-json" }, NOW)).toBeNull();
  });
});

describe("applyXaiBillingLimits", () => {
  it("marks an unused login ready once a window arrives and leaves the others", () => {
    const next = applyXaiBillingLimits(groups([{ id: "xai-1.json" }, { id: "xai-2.json" }]), [
      {
        provider: "xai",
        accountId: "xai-1.json",
        limits: [{ window: "Credits", usedPercent: 12 }],
      },
    ]);
    expect(next[0]?.accounts[0]).toMatchObject({
      state: "ready",
      limits: [{ window: "Credits", usedPercent: 12 }],
    });
    expect(next[0]?.accounts[1]?.state).toBe("unused");
  });
});

describe("grokBillingApiCallBody", () => {
  it("asks the proxy to call billing with the selected login, not a copied token", () => {
    const body = grokBillingApiCallBody("idx-1");
    expect(body.auth_index).toBe("idx-1");
    expect(body.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
    expect(body.header.Authorization).toBe("Bearer $TOKEN$");
    expect(JSON.stringify(body)).not.toContain("secret");
  });
});
