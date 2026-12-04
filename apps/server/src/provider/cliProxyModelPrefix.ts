// FILE: cliProxyModelPrefix.ts
// Purpose: Routes a Claude provider instance to one CLIProxyAPI login by prefixing model ids.
// Layer: Provider utility shared by the Claude runtime adapter and Claude text generation.
// Exports: CLIPROXY_MODEL_PREFIX_ENV_KEY, CLIPROXY_ACCOUNT_ENV_KEY, readCliProxyAccount,
//   readCliProxyModelPrefix, applyCliProxyModelPrefix,
//   stripCliProxyModelPrefix, withCliProxySmallModelEnvironment

/**
 * Instance environment variable naming a CLIProxyAPI model prefix. With
 * `CLIPROXY_MODEL_PREFIX=main`, every model id sent for that instance becomes
 * `main/<id>`, which the proxy serves only from the login tagged `main`.
 */
export const CLIPROXY_MODEL_PREFIX_ENV_KEY = "CLIPROXY_MODEL_PREFIX";

/**
 * Instance environment variable naming the CLIProxyAPI login (its email or credential id) that
 * the instance's prefix routes to. The proxy does not report prefixes, so this is how the load
 * balancer reads that login's usage for the instance.
 */
export const CLIPROXY_ACCOUNT_ENV_KEY = "CLIPROXY_ACCOUNT";

/** Claude Code's background (small/fast) model overrides; the second is the legacy name. */
export const CLAUDE_SMALL_MODEL_ENV_KEYS = [
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
] as const;

const CLIPROXY_MODEL_PREFIX_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Reads a valid prefix from an instance environment; absent, empty, or invalid values are ignored. */
export function readCliProxyModelPrefix(
  environment: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  const prefix = environment?.[CLIPROXY_MODEL_PREFIX_ENV_KEY]?.trim();
  return prefix && CLIPROXY_MODEL_PREFIX_PATTERN.test(prefix) ? prefix : undefined;
}

/** The proxy login an instance is tied to, or undefined when none is named. */
export function readCliProxyAccount(
  environment: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  const account = environment?.[CLIPROXY_ACCOUNT_ENV_KEY]?.trim();
  return account && account.length > 0 ? account : undefined;
}

/** Returns `${prefix}/${modelId}`, leaving ids that already carry the prefix unchanged. */
export function applyCliProxyModelPrefix(modelId: string, prefix: string | undefined): string {
  if (!prefix || modelId.startsWith(`${prefix}/`)) {
    return modelId;
  }
  return `${prefix}/${modelId}`;
}

/** Removes the instance prefix so capability, context-window and cache lookups see the catalog id. */
export function stripCliProxyModelPrefix(modelId: string, prefix: string | undefined): string {
  return prefix && modelId.startsWith(`${prefix}/`) ? modelId.slice(prefix.length + 1) : modelId;
}

/**
 * Pins Claude Code's background model to the same proxy login. Values the
 * instance environment sets explicitly are kept as written; an inherited or
 * missing value is prefixed (falling back to `defaultSmallModelId`).
 */
export function withCliProxySmallModelEnvironment(
  env: NodeJS.ProcessEnv,
  instanceEnvironment: Readonly<Record<string, string | undefined>> | undefined,
  defaultSmallModelId: string,
): NodeJS.ProcessEnv {
  const prefix = readCliProxyModelPrefix(instanceEnvironment);
  if (!prefix) {
    return env;
  }
  const next = { ...env };
  for (const key of CLAUDE_SMALL_MODEL_ENV_KEYS) {
    if (instanceEnvironment?.[key]?.trim()) {
      continue;
    }
    next[key] = applyCliProxyModelPrefix(next[key]?.trim() || defaultSmallModelId, prefix);
  }
  return next;
}
