// FILE: offloadTask.ts
// Purpose: Shared helpers for starting an offload and opening its conversation.
import type { ModelSelection, OffloadHostLoad, OffloadJob } from "@synara/contracts";
import { getDefaultModel } from "@synara/shared/model";

import type { OffloadChatTarget } from "../OffloadChatDialog";

export const OFFLOAD_PROVIDERS = ["claudeAgent", "codex"] as const;
export type OffloadProvider = (typeof OFFLOAD_PROVIDERS)[number];

/** Other providers are not set up on the machines, so Claude takes those tasks. */
export const offloadProviderFor = (selection: ModelSelection): OffloadProvider =>
  OFFLOAD_PROVIDERS.find((provider) => provider === selection.provider) ?? "claudeAgent";

/** Accounts are per machine, so the other machine uses its own default one. */
export const offloadModelSelection = (
  selection: ModelSelection,
  provider: OffloadProvider,
): ModelSelection =>
  (selection.provider === provider
    ? {
        provider,
        instanceId: provider,
        model: selection.model,
        ...(selection.options ? { options: selection.options } : {}),
      }
    : { provider, instanceId: provider, model: getDefaultModel(provider) }) as ModelSelection;

export const offloadTarget = (job: OffloadJob): OffloadChatTarget => ({
  hostId: job.hostId,
  hostLabel: job.hostLabel,
  hostUrl: new URL(job.url).origin,
  threadId: new URL(job.url).pathname.slice(1),
  title: job.title,
});

/** "1/2 busy", "full", "offline": what the machine picker shows beside a machine. */
export function describeHostLoad(load: OffloadHostLoad | undefined): string | null {
  if (!load) return null;
  if (load.state === "offline") return "offline";
  if (load.state === "unreachable") return "not answering";
  const counts =
    load.busy !== undefined && load.maxRunning !== undefined
      ? `${load.busy}/${load.maxRunning} busy`
      : null;
  return load.state === "full" ? (counts ? `full, ${counts}` : "full") : counts;
}
