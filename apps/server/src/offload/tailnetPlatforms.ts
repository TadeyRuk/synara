// FILE: tailnetPlatforms.ts
// Purpose: Which OS each tailnet machine runs, as `tailscale status --json` reports it.
import type { AccountHostPlatform } from "@synara/contracts";

import { runProcess } from "../processRunner.ts";

const TAILSCALE_OS: Readonly<Record<string, AccountHostPlatform>> = {
  macOS: "darwin",
  linux: "linux",
  windows: "windows",
};

/** How long one `tailscale status` read is reused; a machine's OS does not change. */
const CACHE_MS = 5 * 60_000;

const normalizeDnsName = (name: string) => name.toLowerCase().replace(/\.$/, "");

/** Maps each node's MagicDNS name (no trailing dot) to its OS. Unknown OSes are left out. */
export function parseTailnetPlatforms(json: unknown): Map<string, AccountHostPlatform> {
  const platforms = new Map<string, AccountHostPlatform>();
  if (json === null || typeof json !== "object") return platforms;
  const status = json as { Self?: unknown; Peer?: unknown };
  const peers =
    status.Peer !== null && typeof status.Peer === "object" ? Object.values(status.Peer) : [];
  for (const node of [status.Self, ...peers]) {
    if (node === null || typeof node !== "object") continue;
    const { DNSName, OS } = node as { DNSName?: unknown; OS?: unknown };
    if (typeof DNSName !== "string" || typeof OS !== "string") continue;
    const platform = TAILSCALE_OS[OS];
    if (platform && DNSName) platforms.set(normalizeDnsName(DNSName), platform);
  }
  return platforms;
}

/** The OS of the machine behind a tailnet URL, if Tailscale knows it. */
export function platformForUrl(
  platforms: ReadonlyMap<string, AccountHostPlatform>,
  url: string,
): AccountHostPlatform | undefined {
  try {
    return platforms.get(normalizeDnsName(new URL(url).hostname));
  } catch {
    return undefined;
  }
}

let cached: { readonly at: number; readonly platforms: Map<string, AccountHostPlatform> } | null =
  null;

/** Best effort: an empty map when Tailscale is missing, stopped or slow. */
export async function readTailnetPlatforms(): Promise<ReadonlyMap<string, AccountHostPlatform>> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.platforms;
  let platforms = new Map<string, AccountHostPlatform>();
  try {
    const result = await runProcess("tailscale", ["status", "--json"], {
      timeoutMs: 3_000,
      outputMode: "truncate",
    });
    platforms = parseTailnetPlatforms(JSON.parse(result.stdout));
  } catch {
    // Leave the icons out rather than fail the host list.
  }
  // Cache misses too, so a machine without Tailscale is not probed on every poll.
  cached = { at: Date.now(), platforms };
  return platforms;
}
