import { Schema } from "effect";

import { AccountHostPlatform } from "./account";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas";
import { ModelSelection, RuntimeMode } from "./orchestration";

const OffloadId = Schema.String.check(Schema.isPattern(/^[a-z0-9]{12}$/));
const Cwd = TrimmedNonEmptyString.check(Schema.isMaxLength(4_096));

/** How busy a machine is right now, for the machine picker. */
export const OffloadHostLoad = Schema.Struct({
  state: Schema.Literals(["ok", "full", "offline", "unreachable"]),
  busy: Schema.optional(Schema.Number),
  maxRunning: Schema.optional(Schema.Number),
});
export type OffloadHostLoad = typeof OffloadHostLoad.Type;

export const OffloadHost = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  /** Present only when the list was asked for loads. */
  load: Schema.optional(OffloadHostLoad),
});
export type OffloadHost = typeof OffloadHost.Type;

/**
 * Account authority of machines reached directly over the tailnet, not through a Synara account.
 * Their workspaces never depend on which account (if any) is signed in.
 */
export const OFFLOAD_TAILNET_AUTHORITY = "synara-tailnet";

/** Sent as `hostId` to let the server pick the least loaded machine instead of a named one. */
export const OFFLOAD_AUTO_HOST_ID = "auto";

/** Refusal codes a receiving machine sends with HTTP 503; the sender then tries another machine. */
export const OffloadRefusalCode = Schema.Literals([
  "offload_full",
  "offload_low_disk",
  "offload_provider_missing",
]);
export type OffloadRefusalCode = typeof OffloadRefusalCode.Type;

/** `GET /api/offload/capacity`: how much more work a machine takes. No project or chat data. */
export const OffloadCapacity = Schema.Struct({
  protocol: Schema.Number,
  accepting: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  running: Schema.Number,
  maxRunning: Schema.Number,
  cpu: Schema.Struct({ cores: Schema.Number, load1: Schema.Number }),
  memory: Schema.Struct({ availableBytes: Schema.Number, totalBytes: Schema.Number }),
  disk: Schema.Struct({ offloadFreeBytes: Schema.Number }),
  providers: Schema.Struct({
    claudeAgent: Schema.Literals(["ready", "missing"]),
    codex: Schema.Literals(["ready", "missing"]),
  }),
});
export type OffloadCapacity = typeof OffloadCapacity.Type;

/** Why auto placement chose a machine, and why it passed over the others. */
export const OffloadPlacement = Schema.Struct({
  reason: Schema.String,
  skipped: Schema.Array(Schema.Struct({ hostId: Schema.String, why: Schema.String })),
});
export type OffloadPlacement = typeof OffloadPlacement.Type;

export const OffloadJob = Schema.Struct({
  id: OffloadId,
  hostId: TrimmedNonEmptyString,
  hostLabel: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  /** Files deliberately left on this computer because they look like credentials. */
  skipped: Schema.Array(Schema.String),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  /** The local chat this was sent from. */
  sourceThreadId: Schema.optional(Schema.String),
  /** Set when the machine was chosen automatically. */
  placement: Schema.optional(OffloadPlacement),
});
export type OffloadJob = typeof OffloadJob.Type;

export const OffloadListInput = Schema.Struct({
  cwd: Cwd,
  /** Ask every machine how busy it is; slower, so only the machine picker sets it. */
  includeLoad: Schema.optional(Schema.Boolean),
});
export const OffloadListResult = Schema.Struct({
  hosts: Schema.Array(OffloadHost),
  jobs: Schema.Array(OffloadJob),
});
export type OffloadListResult = typeof OffloadListResult.Type;

export const OffloadStartInput = Schema.Struct({
  cwd: Cwd,
  hostId: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(60_000)),
  modelSelection: ModelSelection,
  sourceThreadId: Schema.optional(Schema.String),
});
export type OffloadStartInput = typeof OffloadStartInput.Type;

export const OffloadBringBackInput = Schema.Struct({ cwd: Cwd, id: OffloadId });
export const OffloadBringBackResult = Schema.Struct({
  branch: TrimmedNonEmptyString,
  commits: Schema.Number,
  running: Schema.Boolean,
});
export type OffloadBringBackResult = typeof OffloadBringBackResult.Type;

/** Wire format between our own servers; offloaded work never starts in full access. */
export const OffloadReceiveMeta = Schema.Struct({
  id: OffloadId,
  name: Schema.String.check(Schema.isPattern(/^(?!\.)[A-Za-z0-9._-]{1,80}$/)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(60_000)),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
});
export type OffloadReceiveMeta = typeof OffloadReceiveMeta.Type;

const RemoteThreadId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9:_-]{1,128}$/));

export const OffloadChatSummary = Schema.Struct({
  threadId: RemoteThreadId,
  title: Schema.String,
  project: Schema.String,
  provider: Schema.String,
  status: Schema.Literals(["idle", "running", "approval", "input", "error"]),
  updatedAt: Schema.String,
});
export type OffloadChatSummary = typeof OffloadChatSummary.Type;
export const OffloadChatsResponse = Schema.Struct({ chats: Schema.Array(OffloadChatSummary) });

export const OffloadChatsResult = Schema.Struct({
  hosts: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      label: TrimmedNonEmptyString,
      /** Null while the machine answers; otherwise why its chats are missing. */
      error: Schema.NullOr(Schema.String),
      url: Schema.String,
      /** Set once this Mac is signed in to the machine: its chats open as a full workspace. */
      environmentId: Schema.optional(Schema.String),
      /** The machine's OS as Tailscale reports it; absent when Tailscale cannot say. */
      platform: Schema.optional(AccountHostPlatform),
      chats: Schema.Array(OffloadChatSummary),
    }),
  ),
});
export type OffloadChatsResult = typeof OffloadChatsResult.Type;

/** A chat an agent on this Mac started on another machine, filed under the chat that started it. */
export const OffloadRemoteChild = Schema.Struct({
  /** The Mac chat that started it; null when it was started from the project, not a chat. */
  parentThreadId: Schema.NullOr(Schema.String),
  /** The Mac repo it was sent from; null when only the creation recap is known. */
  projectCwd: Schema.NullOr(Schema.String),
  hostId: Schema.NullOr(Schema.String),
  environmentId: Schema.String,
  hostName: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  createdAt: Schema.String,
});
export type OffloadRemoteChild = typeof OffloadRemoteChild.Type;

export const OffloadRemoteChildrenResult = Schema.Struct({
  children: Schema.Array(OffloadRemoteChild),
});
export type OffloadRemoteChildrenResult = typeof OffloadRemoteChildrenResult.Type;

export const OffloadChatInput = Schema.Struct({
  hostId: TrimmedNonEmptyString,
  threadId: RemoteThreadId,
});

export const OffloadChat = Schema.Struct({
  ...OffloadChatSummary.fields,
  runtimeMode: RuntimeMode,
  /** Replies and approvals are limited to chats that ask before acting. */
  canAct: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      role: Schema.Literals(["user", "assistant"]),
      text: Schema.String,
      createdAt: Schema.optional(Schema.String),
    }),
  ),
  /** Commands, edits and failures between the messages. Optional for older servers. */
  steps: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        createdAt: Schema.String,
        summary: Schema.String,
        detail: Schema.NullOr(Schema.String),
        running: Schema.Boolean,
        error: Schema.Boolean,
      }),
    ),
  ),
  approvals: Schema.Array(
    Schema.Struct({
      requestId: Schema.String,
      summary: Schema.String,
      /** Null when the complete request is unavailable, which also disables approving it. */
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});
export type OffloadChat = typeof OffloadChat.Type;

export const OffloadChatAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("reply"),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(60_000)),
  }),
  Schema.Struct({
    kind: Schema.Literal("approval"),
    requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    decision: Schema.Literals(["accept", "decline"]),
  }),
  Schema.Struct({ kind: Schema.Literal("stop") }),
]);
export type OffloadChatAction = typeof OffloadChatAction.Type;

export const OffloadActInput = Schema.Struct({
  ...OffloadChatInput.fields,
  action: OffloadChatAction,
});
export type OffloadActInput = typeof OffloadActInput.Type;
export const OffloadActResult = Schema.Struct({ ok: Schema.Literal(true) });
