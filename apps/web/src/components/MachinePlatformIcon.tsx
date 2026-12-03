// FILE: MachinePlatformIcon.tsx
// Purpose: Marks a sidebar thread with the OS of the machine it runs on, once chats span machines.
import type { AccountHostPlatform } from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { hostPlatformLabel } from "~/lib/hosts/api";
import { DeviceComputerIcon, LinuxIcon, type LucideIcon, WindowsIcon } from "~/lib/icons";
import { serverConfigQueryOptions } from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";

import { localMachineLabel } from "./MachineBadge";
import { offloadChatsQueryOptions } from "./offloadChats";
import { sidebarGlyphClass } from "./sidebarGlyphs";

export interface Machine {
  readonly platform: AccountHostPlatform;
  readonly label: string;
}

export interface SidebarMachines {
  /** The machine this Synara server runs on: every local chat runs here. */
  readonly local: Machine | null;
  /** Other machines, keyed by the environment id their workspace connects with. */
  readonly byEnvironmentId: ReadonlyMap<string, Machine>;
}

const PLATFORM_ICONS: Record<AccountHostPlatform, LucideIcon> = {
  darwin: DeviceComputerIcon,
  linux: LinuxIcon,
  windows: WindowsIcon,
};

const EMPTY_MACHINES: ReadonlyMap<string, Machine> = new Map();

/**
 * Where sidebar threads run. Null until a second machine is set up for offload, so a
 * single-machine setup is not stamped with the same icon on every row.
 */
export function useSidebarMachines(): SidebarMachines | null {
  const localPlatform =
    useQuery({ ...serverConfigQueryOptions(), select: (config) => config.platform ?? null }).data ??
    null;
  const hosts = useQuery(offloadChatsQueryOptions()).data?.hosts;
  return useMemo(() => {
    const onTailnet = location.hostname.endsWith(".ts.net");
    if (!hosts?.length && !onTailnet) return null;
    const byEnvironmentId = new Map<string, Machine>();
    for (const host of hosts ?? []) {
      if (host.environmentId && host.platform) {
        byEnvironmentId.set(host.environmentId, { platform: host.platform, label: host.label });
      }
    }
    return {
      local: localPlatform
        ? {
            platform: localPlatform,
            label: localMachineLabel(location.hostname, navigator.platform),
          }
        : null,
      byEnvironmentId: byEnvironmentId.size > 0 ? byEnvironmentId : EMPTY_MACHINES,
    };
  }, [hosts, localPlatform]);
}

export function MachinePlatformIcon({
  machine,
  className,
}: {
  machine: Machine;
  className?: string | undefined;
}) {
  const Icon = PLATFORM_ICONS[machine.platform];
  return (
    <span
      role="img"
      aria-label={`Runs on ${machine.label} (${hostPlatformLabel(machine.platform)})`}
      data-slot="thread-machine-platform"
      className={cn("inline-flex shrink-0", className)}
    >
      <Icon className={sidebarGlyphClass("meta", "shrink-0 text-muted-foreground/55")} />
    </span>
  );
}
