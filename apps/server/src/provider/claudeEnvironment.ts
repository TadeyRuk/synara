// FILE: claudeEnvironment.ts
// Purpose: Builds Claude CLI environments for account-isolated provider instances.
// Layer: Provider runtime utility
// Exports: claudeHomeEnvironment, buildClaudeInstanceProcessEnv

import * as NodePath from "node:path";
import { homedir } from "node:os";

import { defaultInstanceIdForDriver } from "@synara/contracts";

import { expandProviderAccountHomePath } from "../providerAccountHomePath.ts";
import { withCliProxyClientCredential } from "../cliProxy/clientCredential.ts";
import { withCliProxySmallModelEnvironment } from "./cliProxyModelPrefix.ts";
import { buildClaudeProcessEnv, isClaudeAccountIsolationEnvKey } from "./claudeProcessEnv.ts";

const DEFAULT_CLAUDE_INSTANCE_ID = defaultInstanceIdForDriver("claudeAgent");
// Background model for CLI-proxy-pinned accounts. The proxy only resolves full model ids
// under a prefix (`dev/claude-haiku-4-5` is unknown, `dev/claude-haiku-5-5` is served), so
// this must be a concrete current id rather than Synara's short `haiku` alias.
const CLAUDE_DEFAULT_SMALL_MODEL_ID = "claude-haiku-5-5";
const FALLBACK_CLAUDE_INSTANCE_SCOPE = "environment-only";
const WINDOWS_PROFILE_ENV_KEYS = [
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

function normalizeEnvironmentKeys(
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") {
    return { ...environment };
  }
  const normalized: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(environment)) {
    normalized[name.toUpperCase()] = value;
  }
  return normalized;
}

function claudeInstanceHomeScope(providerInstanceId: string | undefined): string {
  const normalizedInstanceId = providerInstanceId?.trim();
  return normalizedInstanceId
    ? `instance-${Buffer.from(normalizedInstanceId, "utf8").toString("hex")}`
    : FALLBACK_CLAUDE_INSTANCE_SCOPE;
}

export function claudeIsolatedHomePath(input: {
  readonly isolationRootDir?: string;
  readonly homeDir?: string;
  readonly providerInstanceId?: string;
}): string {
  const isolationRoot =
    input.isolationRootDir?.trim() ||
    NodePath.join(input.homeDir?.trim() || homedir(), ".synara", "userdata");
  return NodePath.resolve(
    isolationRoot,
    "provider-homes",
    "claude",
    claudeInstanceHomeScope(input.providerInstanceId),
  );
}

export function claudeHomeEnvironment(
  homePath: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const homeEnvironment: NodeJS.ProcessEnv = { HOME: homePath };
  if (platform !== "win32") {
    return homeEnvironment;
  }

  // Claude can read Windows profile directories outside HOME, so mirror the
  // selected provider-instance home across the profile environment variables.
  const appDataRoot = NodePath.win32.join(homePath, "AppData");
  const parsed = NodePath.win32.parse(homePath);
  return {
    ...homeEnvironment,
    USERPROFILE: homePath,
    APPDATA: NodePath.win32.join(appDataRoot, "Roaming"),
    LOCALAPPDATA: NodePath.win32.join(appDataRoot, "Local"),
    ...(parsed.root.match(/^[A-Za-z]:\\$/)
      ? {
          HOMEDRIVE: parsed.root.slice(0, 2),
          HOMEPATH: homePath.slice(2) || "\\",
        }
      : {}),
  };
}

export function buildClaudeInstanceProcessEnv(
  homePath: string | null | undefined,
  environment?: Readonly<Record<string, string>> | undefined,
  options?: {
    readonly homeDir?: string;
    readonly isolationRootDir?: string;
    readonly providerInstanceId?: string;
    readonly platform?: NodeJS.Platform;
    /** Deterministic test seam; production callers inherit process.env. */
    readonly baseEnvironment?: NodeJS.ProcessEnv;
  },
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform;
  const selectedEnvironment =
    environment === undefined ? undefined : normalizeEnvironmentKeys(environment, platform);
  const env = normalizeEnvironmentKeys(options?.baseEnvironment ?? process.env, platform);
  const trimmedHomePath = homePath?.trim();
  const resolvedHomePath = trimmedHomePath
    ? expandProviderAccountHomePath(trimmedHomePath, options?.homeDir ?? homedir())
    : undefined;
  const explicitEnvironmentHome =
    selectedEnvironment?.HOME?.trim() ||
    (platform === "win32" ? selectedEnvironment?.USERPROFILE?.trim() : undefined);
  const resolvedEnvironmentHomePath = explicitEnvironmentHome
    ? expandProviderAccountHomePath(explicitEnvironmentHome, options?.homeDir ?? homedir())
    : undefined;
  const providerInstanceId = options?.providerInstanceId?.trim();
  const needsIsolatedInstanceHome =
    resolvedHomePath === undefined &&
    resolvedEnvironmentHomePath === undefined &&
    (selectedEnvironment !== undefined ||
      (providerInstanceId !== undefined && providerInstanceId !== DEFAULT_CLAUDE_INSTANCE_ID));
  const isolatedHomePath = needsIsolatedInstanceHome
    ? claudeIsolatedHomePath({
        ...(options?.isolationRootDir ? { isolationRootDir: options.isolationRootDir } : {}),
        ...(options?.homeDir ? { homeDir: options.homeDir } : {}),
        ...(providerInstanceId ? { providerInstanceId } : {}),
      })
    : undefined;
  const useMacOSConfigIsolation = platform === "darwin" && isolatedHomePath !== undefined;
  const effectiveHomePath =
    resolvedHomePath ??
    resolvedEnvironmentHomePath ??
    (useMacOSConfigIsolation ? undefined : isolatedHomePath);
  if (!effectiveHomePath && options?.homeDir) {
    env.HOME = options.homeDir;
  }
  // An explicit provider home or environment selects a distinct account
  // boundary. Remove account-scoped ambient values first, then overlay only
  // values deliberately supplied by the selected instance.
  if (effectiveHomePath || isolatedHomePath || selectedEnvironment !== undefined) {
    for (const key of Object.keys(env)) {
      if (
        isClaudeAccountIsolationEnvKey(key) ||
        key === "CLAUDE_CONFIG_DIR" ||
        key === "CLAUDE_SECURESTORAGE_CONFIG_DIR"
      ) {
        delete env[key];
      }
    }
  }
  if (selectedEnvironment) {
    Object.assign(env, selectedEnvironment);
  }
  if (useMacOSConfigIsolation) {
    // Keep the system Keychain reachable, retaining existing account files in place.
    env.HOME = options?.homeDir ?? env.HOME ?? homedir();
    env.CLAUDE_CONFIG_DIR =
      selectedEnvironment?.CLAUDE_CONFIG_DIR?.trim() || NodePath.join(isolatedHomePath, ".claude");
    env.CLAUDE_SECURESTORAGE_CONFIG_DIR =
      selectedEnvironment?.CLAUDE_SECURESTORAGE_CONFIG_DIR?.trim() || env.CLAUDE_CONFIG_DIR;
  }
  if (effectiveHomePath) {
    Object.assign(env, claudeHomeEnvironment(effectiveHomePath, platform));
    if (!resolvedHomePath && selectedEnvironment) {
      if (selectedEnvironment.HOME?.trim()) {
        env.HOME = resolvedEnvironmentHomePath;
      }
      if (platform === "win32") {
        for (const key of WINDOWS_PROFILE_ENV_KEYS) {
          if (!(key in selectedEnvironment)) continue;
          const profileValue = selectedEnvironment[key];
          if (key === "USERPROFILE" && profileValue?.trim()) {
            env[key] = expandProviderAccountHomePath(profileValue, options?.homeDir ?? homedir());
          } else {
            env[key] = profileValue;
          }
        }
      }
    }
  }
  if (effectiveHomePath) {
    if (!selectedEnvironment || !("CLAUDE_CONFIG_DIR" in selectedEnvironment)) {
      delete env.CLAUDE_CONFIG_DIR;
    }
  }
  // A CLIProxyAPI prefix routes the main model per request; keep Claude Code's
  // background (small/fast) calls on the same proxy login.
  // An account pointed at the CLI proxy without its own key reuses the proxy key from
  // Settings → CLI Proxy; applied last so credential scrubbing cannot drop it.
  const proxyEnv = withCliProxySmallModelEnvironment(
    buildClaudeProcessEnv({
      env,
      ...(effectiveHomePath
        ? { homeDir: effectiveHomePath }
        : options?.homeDir
          ? { homeDir: options.homeDir }
          : {}),
      preserveDirectCredentialKeys: new Set(Object.keys(selectedEnvironment ?? {})),
    }),
    selectedEnvironment,
    CLAUDE_DEFAULT_SMALL_MODEL_ID,
  );
  return withCliProxyClientCredential(proxyEnv, selectedEnvironment);
}
