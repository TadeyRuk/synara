// FILE: tailnetConnectionRows.logic.ts
// Purpose: Pick this Mac's own tailnet machines out of the outbound session
//          list so Connections can show them beside account pairings.
// Layer: Settings UI logic
// Exports: isTailnetWorkspaceConnection, visibleTailnetConnections, tailnetConnectionStatus

import { OFFLOAD_TAILNET_AUTHORITY, type HostConnection } from "@synara/contracts";

import { TRANSPORT_LABELS } from "~/lib/hosts/reachability";

/** A workspace this Mac signed into directly, not an account-paired computer. */
export function isTailnetWorkspaceConnection(connection: HostConnection): boolean {
  return (
    connection.hostId.startsWith("tailnet-") ||
    connection.executionScope?.accountAuthority === OFFLOAD_TAILNET_AUTHORITY
  );
}

/**
 * Tailnet machines to list under Computers you can control. A machine that is
 * also an account pairing stays on that row, so it is not drawn twice.
 */
export function visibleTailnetConnections(
  connections: readonly HostConnection[],
  pairedHostIds: ReadonlySet<string>,
): readonly HostConnection[] {
  return connections.filter(
    (connection) =>
      isTailnetWorkspaceConnection(connection) && !pairedHostIds.has(connection.hostId),
  );
}

/** The status line for one tailnet machine. A missing state is an open session. */
export function tailnetConnectionStatus(connection: HostConnection): string {
  const transport = TRANSPORT_LABELS[connection.transport];
  const state = connection.state ?? "connected";
  if (state === "connected" || state === "idle") return `Connected over ${transport}`;
  if (state === "connecting" || state === "reconnecting") return "Connecting…";
  if (state === "needs-sign-in") return "Sign-in needed";
  if (state === "revoked") return "Access revoked";
  if (state === "incompatible") return "Update required";
  return "Not connected";
}

/** Open is for a session the controller already holds. Anything else must dial. */
export function tailnetConnectionCanOpen(connection: HostConnection): boolean {
  const state = connection.state ?? "connected";
  return (state === "connected" || state === "idle") && connection.executionScope !== undefined;
}
