import { Schema } from "effect";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas";
import { ModelSelection, RuntimeMode } from "./orchestration";

const OffloadId = Schema.String.check(Schema.isPattern(/^[a-z0-9]{12}$/));
const Cwd = TrimmedNonEmptyString.check(Schema.isMaxLength(4_096));

export const OffloadHost = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
});
export type OffloadHost = typeof OffloadHost.Type;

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
});
export type OffloadJob = typeof OffloadJob.Type;

export const OffloadListInput = Schema.Struct({ cwd: Cwd });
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
