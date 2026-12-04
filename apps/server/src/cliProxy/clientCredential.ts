// FILE: cliProxy/clientCredential.ts
// Purpose: Lets provider processes that point at the user's CLI proxy reuse the proxy API key saved
//          in Settings → CLI Proxy, so an account only needs `ANTHROPIC_BASE_URL`.
// Layer: Server settings / CLI proxy
// Exports: setCliProxyClientCredential, withCliProxyClientCredential, cliProxyBaseUrlAliases

import { DEFAULT_CLI_PROXY_BASE_URL, normalizeCliProxyBaseUrl } from "./settings.ts";

interface CliProxyClientCredential {
  readonly baseUrl: string;
  readonly apiKey: string;
}

// Process-wide because the Claude env builders are synchronous and have many callers; the settings
// service refreshes it whenever settings load or change. Never logged.
let current: CliProxyClientCredential | null = null;
// The configured proxy address, kept even without a saved key (see cliProxyBaseUrlAliases).
let configuredBaseUrl: string | null = null;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function comparableAddress(value: string): string | null {
  const normalized = normalizeCliProxyBaseUrl(value);
  if (normalized === null || value.trim().length === 0) return null;
  const url = new URL(normalized);
  const host = LOOPBACK_HOSTS.has(url.hostname) ? "loopback" : url.hostname;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${host}:${port}${url.pathname.replace(/\/+$/u, "")}`;
}

/** The proxy address from Settings → CLI Proxy, or null when the proxy is off. */
export function setCliProxyBaseUrl(baseUrl: string | null): void {
  configuredBaseUrl = baseUrl;
}

/**
 * When `baseUrl` is the user's CLI proxy, every spelling an account may have used for that same
 * proxy: the configured address and the local default (`127.0.0.1` / `localhost`). Moving the
 * proxy (for example from this machine to another one on the tailnet) changes an account's
 * `ANTHROPIC_BASE_URL` without changing the logins behind it. Empty when it is not the proxy.
 */
export function cliProxyBaseUrlAliases(
  baseUrl: string,
  configured: string | null = configuredBaseUrl,
): ReadonlyArray<string> {
  if (configured === null) return [];
  const target = comparableAddress(baseUrl);
  if (target === null || target !== comparableAddress(configured)) return [];
  const port = new URL(DEFAULT_CLI_PROXY_BASE_URL).port;
  return [
    ...new Set([
      configured,
      DEFAULT_CLI_PROXY_BASE_URL,
      `http://localhost:${port}`,
      `${DEFAULT_CLI_PROXY_BASE_URL}/`,
      `http://localhost:${port}/`,
    ]),
  ].filter((alias) => alias !== baseUrl);
}

/** Pass null when the proxy is off or has no API key saved. */
export function setCliProxyClientCredential(credential: CliProxyClientCredential | null): void {
  const apiKey = credential?.apiKey.trim() ?? "";
  current = credential && apiKey ? { baseUrl: credential.baseUrl, apiKey } : null;
}

/**
 * When `selectedEnvironment` sends Claude to the CLI proxy but supplies no Anthropic key of its
 * own, sets `ANTHROPIC_AUTH_TOKEN` to the saved proxy key. Without it Claude Code falls back to its
 * own claude.ai login, which the proxy rejects with 401 "Invalid API key".
 */
export function withCliProxyClientCredential(
  env: NodeJS.ProcessEnv,
  selectedEnvironment: Readonly<Record<string, string | undefined>> | undefined,
  credential: CliProxyClientCredential | null = current,
): NodeJS.ProcessEnv {
  if (!credential || !selectedEnvironment) return env;
  const baseUrl = selectedEnvironment.ANTHROPIC_BASE_URL?.trim();
  if (!baseUrl) return env;
  if (
    selectedEnvironment.ANTHROPIC_AUTH_TOKEN?.trim() ||
    selectedEnvironment.ANTHROPIC_API_KEY?.trim()
  ) {
    return env;
  }
  const target = comparableAddress(baseUrl);
  if (target === null || target !== comparableAddress(credential.baseUrl)) return env;
  const next: NodeJS.ProcessEnv = { ...env, ANTHROPIC_AUTH_TOKEN: credential.apiKey };
  // A subscription token would win over the proxy key; this account talks to the proxy only.
  delete next.CLAUDE_CODE_OAUTH_TOKEN;
  delete next.ANTHROPIC_API_KEY;
  return next;
}
