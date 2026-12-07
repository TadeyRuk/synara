// FILE: remoteChildren.ts
// Purpose: Chats this Mac started on other machines, for the sidebar to file under the repo
// (and the chat) they came from. Two sources: the offload jobs this Mac stored, which know the
// repo, and the "created" recap the gateway appends to a parent chat for tool-made remote chats.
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
        projectCwd: null,
        hostId: null,
        environmentId: text(thread.environmentId) ?? environmentId,
        hostName,
        threadId,
        title: text(thread.title) ?? "Untitled",
        createdAt: row.createdAt,
      },
    ];
  });
}

/** Jobs know the repo; a recap only knows the parent chat. The job wins when both name a chat. */
export function mergeRemoteChildren(
  jobs: readonly OffloadRemoteChild[],
  recaps: readonly OffloadRemoteChild[],
): OffloadRemoteChild[] {
  const seen = new Set<string>();
  return [...jobs, ...recaps].filter((child) => {
    const key = `${child.environmentId}:${child.threadId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const listRemoteChildren = (jobs: () => Promise<readonly OffloadRemoteChild[]>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ threadId: string; payloadJson: string; createdAt: string }>`
      SELECT thread_id AS "threadId", payload_json AS "payloadJson", created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE kind = 'synara.threads.created'
        AND json_extract(payload_json, '$.environmentId') IS NOT NULL
      ORDER BY created_at ASC
    `;
    const fromJobs = yield* Effect.promise(() => jobs()).pipe(
      Effect.catch(() => Effect.succeed([] as readonly OffloadRemoteChild[])),
    );
    return { children: mergeRemoteChildren(fromJobs, rows.flatMap(remoteChildrenFromRecap)) };
  });
