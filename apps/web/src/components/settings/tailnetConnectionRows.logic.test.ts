// FILE: tailnetConnectionRows.logic.test.ts
// Purpose: Connections lists this Mac's tailnet machines without treating them
//          as account pairings or hiding a connected session.
// Layer: Unit tests

import type { HostConnection } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  tailnetConnectionCanOpen,
  tailnetConnectionStatus,
  visibleTailnetConnections,
} from "./tailnetConnectionRows.logic";

function connection(overrides: Partial<HostConnection> = {}): HostConnection {
  return {
    hostId: "tailnet-rukkan",
    hostName: "rukkan",
    transport: "tailscale",
    startedAt: "2026-12-04T15:33:34.651Z",
    credentialExpiresAt: "2026-12-11T15:33:34.000Z",
    wsPath: "/ws/remote/tailnet-rukkan",
    state: "connected",
    environmentId: "77571bd3-b59d-477d-8dd5-9b8981372325",
    executionScope: {
      environmentId: "77571bd3-b59d-477d-8dd5-9b8981372325",
      accountAuthority: "synara-tailnet",
      userId: "synara-tailnet",
      organizationId: "synara-tailnet",
      channel: "stable",
    },
    ...overrides,
  };
}

describe("visibleTailnetConnections", () => {
  it("keeps signed-in tailnet machines and drops account sessions", () => {
    const account = connection({
      hostId: "11111111-1111-4111-8111-111111111111",
      hostName: "Studio",
      transport: "cloudflare",
      executionScope: {
        environmentId: "env_studio",
        accountAuthority: "https://account.example",
        userId: "user_1",
        organizationId: "org_1",
        channel: "stable",
      },
    });
    const visible = visibleTailnetConnections(
      [connection(), connection({ hostId: "tailnet-claire", hostName: "Claire" }), account],
      new Set(),
    );
    expect(visible.map((entry) => entry.hostName)).toEqual(["rukkan", "Claire"]);
  });

  it("does not draw a machine twice when it is also an account pairing", () => {
    const visible = visibleTailnetConnections([connection()], new Set(["tailnet-rukkan"]));
    expect(visible).toEqual([]);
  });
});

describe("tailnetConnectionStatus", () => {
  it("says a live session is connected over its transport", () => {
    expect(tailnetConnectionStatus(connection())).toBe("Connected over Tailscale");
    expect(tailnetConnectionStatus(connection({ state: undefined }))).toBe(
      "Connected over Tailscale",
    );
  });

  it("names a sign-in failure instead of calling the machine connected", () => {
    expect(tailnetConnectionStatus(connection({ state: "needs-sign-in" }))).toBe("Sign-in needed");
    expect(tailnetConnectionCanOpen(connection({ state: "needs-sign-in" }))).toBe(false);
    expect(tailnetConnectionCanOpen(connection())).toBe(true);
  });
});
