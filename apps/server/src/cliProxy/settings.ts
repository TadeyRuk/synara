// FILE: cliProxy/settings.ts
// Purpose: Secret names and address rules shared by the settings store and the usage service.
// Layer: Server settings / CLI proxy

/** Secret-store names for the two CLI proxy keys. The settings file never contains either key. */
export const CLI_PROXY_API_KEY_SECRET = "cli-proxy-api-key";
export const CLI_PROXY_MANAGEMENT_KEY_SECRET = "cli-proxy-management-key";

export const DEFAULT_CLI_PROXY_BASE_URL = "http://127.0.0.1:8317";

/**
 * A proxy address as stored: trimmed, http(s) only, no credentials, query and fragment dropped, no
 * trailing slash. Returns null when the value is not such an address. A blank value means "use the
 * default address".
 */
export function normalizeCliProxyBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return DEFAULT_CLI_PROXY_BASE_URL;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname.length === 0 || url.username || url.password) return null;
  const path = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${path}`;
}
