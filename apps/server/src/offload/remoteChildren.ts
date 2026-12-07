// FILE: remoteChildren.ts
// Purpose: Chats an agent on this Mac started on another machine, read back from the
// "created" recap the gateway appends to the parent chat, so the sidebar can file them
// under that chat instead of only under the other machine's folder.
import type { OffloadRemoteChild } from "@synara/contracts";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const record = (value: unknown) =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);

/** Pure: one recap row → the remote chats it names. Local recaps (no environmentId) yield none. */
export function remoteChildrenFromRecap(row: {
  readonly threadId: string;
  readonly payloadJson: string;
  readonly createdAt: string;
}): OffloadRemoteChild[] {
  let payload: Record<string, unknown>;
  try {
    payload = record(JSON.parse(row.payloadJson));
  } catch {
    return [];
  }
  const environmentId = text(payload.environmentId);
  if (!environmentId || !Array.isArray(payload.threads)) return [];
  const hostName = text(payload.hostName) ?? "Other machine";
  return payload.threads.flatMap((entry) => {
    const thread = record(entry);
    const threadId = text(thread.threadId);
    if (!threadId) return [];
    return [
      {
        parentThreadId: row.threadId,
        environmentId: text(thread.environmentId) ?? environmentId,
        hostName,
        threadId,
        title: text(thread.title) ?? "Untitled",
        createdAt: row.createdAt,
      },
    ];
  });
}

export const listRemoteChildren = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ threadId: string; payloadJson: string; createdAt: string }>`
    SELECT thread_id AS "threadId", payload_json AS "payloadJson", created_at AS "createdAt"
    FROM projection_thread_activities
    WHERE kind = 'synara.threads.created'
      AND json_extract(payload_json, '$.environmentId') IS NOT NULL
    ORDER BY created_at ASC
  `;
  const seen = new Set<string>();
  // A replayed recap names the same chat again; keep the first.
  const children = rows.flatMap(remoteChildrenFromRecap).filter((child) => {
    const key = `${child.environmentId}:${child.threadId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { children };
});
