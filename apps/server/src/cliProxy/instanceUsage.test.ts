import type { CliProxyProviderGroup } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { cliProxyInstanceUsageSnapshots } from "./instanceUsage.ts";

const groups: CliProxyProviderGroup[] = [
  {
    provider: "claude",
    providerKind: "claudeAgent",
    accounts: [
      {
        id: "claude-1.json",
        label: "main@example.com",
        state: "serving",
        limits: [
          { window: "5h", usedPercent: 40, resetsAt: "2026-12-04T10:00:00.000Z" },
          { window: "7d", usedPercent: 20 },
        ],
      },
      { id: "claude-2.json", label: "dev@example.com", state: "limited", limits: [] },
    ],
  },
];

const instance = (instanceId: string, environment: Record<string, string>) =>
  ({ instanceId, environment }) as never;

const read = (instances: ReadonlyArray<ReturnType<typeof instance>>) =>
  cliProxyInstanceUsageSnapshots({
    provider: "claudeAgent",
    instances,
    groups,
    nowIso: "2026-12-04T08:00:00.000Z",
  });

describe("cliProxyInstanceUsageSnapshots", () => {
  it("maps an instance to its proxy login by email or credential id", () => {
    const snapshots = read([
      instance("claude_main", { CLIPROXY_ACCOUNT: "MAIN@example.com" }),
      instance("claude_by_id", { CLIPROXY_ACCOUNT: "claude-1.json" }),
    ]);
    expect(snapshots.map((snapshot) => snapshot.instanceId)).toEqual([
      "claude_main",
      "claude_by_id",
    ]);
    expect(snapshots[0]?.limits).toEqual([
      { window: "5h", usedPercent: 40, resetsAt: "2026-12-04T10:00:00.000Z" },
      { window: "7d", usedPercent: 20 },
    ]);
    expect(snapshots[0]?.status).toBe("ok");
  });

  it("counts a limited login as full", () => {
    const [snapshot] = read([instance("claude_dev", { CLIPROXY_ACCOUNT: "dev@example.com" })]);
    expect(snapshot?.limits).toEqual([{ window: "proxy", usedPercent: 100 }]);
  });

  it("skips instances that name no login or a login the proxy does not report", () => {
    expect(
      read([instance("plain", {}), instance("ghost", { CLIPROXY_ACCOUNT: "nobody@example.com" })]),
    ).toEqual([]);
  });
});
