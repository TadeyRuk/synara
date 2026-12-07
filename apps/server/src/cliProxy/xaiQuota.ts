// FILE: cliProxy/xaiQuota.ts
// Purpose: Reads Grok usage for CLI proxy accounts whose credential list has no quota.
//          The proxy stores Claude and Codex watermarks only, so an xAI login is filled
//          from the Grok billing call the management API makes with that login's token.
// Layer: Pure parsing (no IO)

import type { CliProxyProviderGroup, ServerProviderUsageLimit } from "@synara/contracts";

import { parseGrokBilling } from "../providerUsage/providers/grok.ts";
import { providerKindForCliProxyProvider } from "./parse.ts";

/** Grok CLI billing. The management API substitutes `$TOKEN$` and sends this itself. */
export const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";

/**
 * Chat-proxy rejects an older `x-grok-client-version` with HTTP 426. This is the stable
 * fallback CLIProxyAPI uses when it has not yet read a newer Grok CLI version.
 */
export const GROK_CLI_CLIENT_VERSION = "1.0.46";

export const CLI_PROXY_API_CALL_PATH = {
  v8: "/v8/management/requests/api-call",
  v0: "/v0/management/api-call",
} as const;

export type CliProxyApiGeneration = keyof typeof CLI_PROXY_API_CALL_PATH;

export interface XaiBillingTarget {
  readonly provider: string;
  readonly accountId: string;
  readonly authIndex: string;
}

type JsonObject = Readonly<Record<string, unknown>>;

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function asText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asAuthIndex(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return String(value);
  return asText(value);
}

function accountIdOf(file: JsonObject): string | undefined {
  return asText(file.id) ?? asText(file.email) ?? asText(file.label) ?? asText(file.account);
}

/** xAI logins the credential list did not already give a used-percent for. */
export function xaiBillingTargets(
  json: unknown,
  groups: ReadonlyArray<CliProxyProviderGroup>,
): ReadonlyArray<XaiBillingTarget> {
  const needing = new Set<string>();
  for (const group of groups) {
    if (providerKindForCliProxyProvider(group.provider) !== "grok") continue;
    for (const account of group.accounts) {
      if (account.state === "disabled" || account.state === "needs-sign-in") continue;
      if (account.limits.some((limit) => limit.usedPercent !== undefined)) continue;
      needing.add(`${group.provider}\0${account.id}`);
    }
  }
  if (needing.size === 0) return [];

  const files = asObject(json)?.files;
  if (!Array.isArray(files)) return [];
  const targets: XaiBillingTarget[] = [];
  const seen = new Set<string>();
  for (const entry of files) {
    const file = asObject(entry);
    if (!file) continue;
    const provider = asText(file.provider) ?? "unknown";
    const accountId = accountIdOf(file);
    if (accountId === undefined) continue;
    const key = `${provider}\0${accountId}`;
    if (!needing.has(key) || seen.has(key)) continue;
    const authIndex =
      asAuthIndex(file.auth_index) ??
      asAuthIndex(file.authIndex) ??
      asText(file.id) ??
      asText(file.name);
    if (authIndex === undefined) continue;
    seen.add(key);
    targets.push({ provider, accountId, authIndex });
  }
  return targets;
}

/** Body for `POST .../api-call`. The proxy replaces `$TOKEN$` with the selected login. */
export function grokBillingApiCallBody(authIndex: string): {
  readonly auth_index: string;
  readonly method: "GET";
  readonly url: string;
  readonly header: Readonly<Record<string, string>>;
} {
  return {
    auth_index: authIndex,
    method: "GET",
    url: GROK_BILLING_URL,
    header: {
      Authorization: "Bearer $TOKEN$",
      Accept: "application/json",
      "x-xai-token-auth": "xai-grok-cli",
      "x-grok-client-version": GROK_CLI_CLIENT_VERSION,
      "x-grok-client-identifier": "grok-shell",
      "User-Agent": `xai-grok-workspace/${GROK_CLI_CLIENT_VERSION}`,
    },
  };
}

function unwrapApiCallBody(json: unknown): unknown | null {
  const object = asObject(json);
  if (!object) return null;
  if (!("status_code" in object) && !("body" in object)) return object;
  const status = object.status_code;
  if (typeof status === "number" && (!Number.isFinite(status) || status < 200 || status >= 300)) {
    return null;
  }
  const body = object.body;
  if (typeof body === "string") {
    try {
      return JSON.parse(body) as unknown;
    } catch {
      return null;
    }
  }
  return body ?? null;
}

/**
 * Limits from one management api-call answer. Null when the call failed or named no window,
 * so the account stays as the credential list described it.
 */
export function limitsFromGrokApiCall(
  json: unknown,
  nowMs: number,
): ReadonlyArray<ServerProviderUsageLimit> | null {
  const billing = unwrapApiCallBody(json);
  if (billing === null) return null;
  const limits = parseGrokBilling({ billing, nowMs }).limits.filter(
    (limit) => limit.usedPercent !== undefined,
  );
  return limits.length > 0 ? limits : null;
}

/** Puts billing limits on the matching accounts. An unused login that now has a window is ready. */
export function applyXaiBillingLimits(
  groups: ReadonlyArray<CliProxyProviderGroup>,
  updates: ReadonlyArray<{
    readonly provider: string;
    readonly accountId: string;
    readonly limits: ReadonlyArray<ServerProviderUsageLimit>;
  }>,
): ReadonlyArray<CliProxyProviderGroup> {
  const byKey = new Map(
    updates
      .filter((update) => update.limits.length > 0)
      .map((update) => [`${update.provider}\0${update.accountId}`, update.limits] as const),
  );
  if (byKey.size === 0) return groups;
  return groups.map((group) => {
    let changed = false;
    const accounts = group.accounts.map((account) => {
      const limits = byKey.get(`${group.provider}\0${account.id}`);
      if (!limits) return account;
      changed = true;
      return {
        ...account,
        limits,
        state: account.state === "unused" ? ("ready" as const) : account.state,
      };
    });
    return changed ? { ...group, accounts } : group;
  });
}
