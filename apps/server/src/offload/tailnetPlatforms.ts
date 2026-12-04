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

/** Which tailnet machines Tailscale currently reports online, by MagicDNS name. */
export function parseTailnetOnline(json: unknown): Map<string, boolean> {
  const online = new Map<string, boolean>();
  if (json === null || typeof json !== "object") return online;
  const status = json as { Self?: unknown; Peer?: unknown };
  const peers =
    status.Peer !== null && typeof status.Peer === "object" ? Object.values(status.Peer) : [];
  for (const node of [status.Self, ...peers]) {
    if (node === null || typeof node !== "object") continue;
    const { DNSName, Online } = node as { DNSName?: unknown; Online?: unknown };
    if (typeof DNSName !== "string" || !DNSName || typeof Online !== "boolean") continue;
    online.set(normalizeDnsName(DNSName), Online);
  }
  // This machine is online whenever it can ask.
  const self = status.Self as { DNSName?: unknown } | undefined;
  if (typeof self?.DNSName === "string" && self.DNSName)
    online.set(normalizeDnsName(self.DNSName), true);
  return online;
}

/** False only when Tailscale says the machine behind the URL is offline; unknown counts as online. */
export function onlineForUrl(online: ReadonlyMap<string, boolean>, url: string): boolean {
  try {
    return online.get(normalizeDnsName(new URL(url).hostname)) !== false;
  } catch {
    return true;
  }
}

/** Online status changes, so it is reused for seconds, not minutes. */
const ONLINE_CACHE_MS = 15_000;
let cached: { readonly at: number; readonly status: unknown } | null = null;

/** Best effort: null when Tailscale is missing, stopped or slow. Misses are cached too. */
async function readTailnetStatus(maxAgeMs: number): Promise<unknown> {
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.status;
  let status: unknown = null;
  try {
    const result = await runProcess("tailscale", ["status", "--json"], {
      timeoutMs: 3_000,
      outputMode: "truncate",
    });
    status = JSON.parse(result.stdout);
  } catch {
    // Callers treat a missing status as "nothing known".
  }
  cached = { at: Date.now(), status };
  return status;
}

export async function readTailnetPlatforms(): Promise<ReadonlyMap<string, AccountHostPlatform>> {
  return parseTailnetPlatforms(await readTailnetStatus(CACHE_MS));
}

export async function readTailnetOnline(): Promise<ReadonlyMap<string, boolean>> {
  return parseTailnetOnline(await readTailnetStatus(ONLINE_CACHE_MS));
}
