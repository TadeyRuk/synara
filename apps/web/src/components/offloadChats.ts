// FILE: offloadChats.ts
// Purpose: Shared query and status labels for chats on the operator's other machines.
import type { OffloadChatSummary } from "@synara/contracts";
import { queryOptions } from "@tanstack/react-query";

import { readNativeApi } from "../nativeApi";

export const OFFLOAD_STATUS: Record<
  OffloadChatSummary["status"],
  { label: string; dot: string } | null
> = {
  idle: null,
  running: { label: "Working", dot: "bg-sky-500" },
  approval: { label: "Needs approval", dot: "bg-amber-500" },
  input: { label: "Needs an answer", dot: "bg-amber-500" },
  error: { label: "Failed", dot: "bg-red-500" },
};

export const offloadChatsQueryOptions = () =>
  queryOptions({
    queryKey: ["offload", "chats"],
    queryFn: () => readNativeApi()!.offload.chats(),
    refetchInterval: (current) => (current.state.data?.hosts.length ? 10_000 : false),
    retry: false,
  });
