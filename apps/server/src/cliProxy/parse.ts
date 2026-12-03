// FILE: cliProxy/parse.ts
// Purpose: Turns the CLI proxy management API's credential list into usage groups.
// Layer: Pure parsing (no IO)

import type {
  CliProxyAccount,
  CliProxyAccountState,
  CliProxyProviderGroup,
  ProviderKind,
  ServerProviderUsageLimit,
} from "@synara/contracts";

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
/** A quota reading this fresh means the account just answered a request. */
const RECENTLY_OBSERVED_MS = 10 * 60 * 1000;

// CLIProxyAPI ids to Synara providers. Anything not listed stays a raw proxy provider.
const PROVIDER_KIND_BY_PROXY_PROVIDER: Readonly<Record<string, ProviderKind>> = {
  claude: "claudeAgent",
  codex: "codex",
  xai: "grok",
  antigravity: "antigravity",
};

export function providerKindForCliProxyProvider(provider: string): ProviderKind | undefined {
  return PROVIDER_KIND_BY_PROXY_PROVIDER[provider.trim().toLowerCase()];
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

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Epoch milliseconds from an ISO string, unix seconds or unix milliseconds. */
function asEpochMs(value: unknown): number | undefined {
  const numeric = asNumber(value);
  if (numeric !== undefined) {
    if (numeric <= 0) return undefined;
    return numeric < 1e11 ? numeric * 1000 : numeric;
  }
  const text = asText(value);
  if (text === undefined) return undefined;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function toIso(epochMs: number | undefined): string | undefined {
  if (epochMs === undefined) return undefined;
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function labelForMinutes(minutes: number): string {
  if (minutes === 5 * MINUTES_PER_HOUR) return "5h";
  if (minutes === 7 * MINUTES_PER_DAY) return "7d";
  return `${minutes}m`;
}

interface WindowReading {
  readonly window: string;
  readonly usedPercent: number;
  readonly resetsAtMs?: number;
  readonly windowDurationMins?: number;
  readonly rejected: boolean;
}

function clampPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
}

function lowerCaseKeys(signals: unknown): ReadonlyMap<string, unknown> {
  const map = new Map<string, unknown>();
  const object = asObject(signals);
  if (!object) return map;
  for (const [key, value] of Object.entries(object)) {
    map.set(key.toLowerCase(), value);
  }
  return map;
}

function anthropicReadings(signals: ReadonlyMap<string, unknown>): WindowReading[] {
  const readings: WindowReading[] = [];
  for (const [key, value] of signals) {
    const match = /^anthropic-ratelimit-unified-(\d+)(h|d|m)-utilization$/u.exec(key);
    if (!match) continue;
    const utilization = asNumber(value);
    if (utilization === undefined) continue;
    const amount = Number(match[1]);
    const unit = match[2];
    const minutes =
      unit === "h" ? amount * MINUTES_PER_HOUR : unit === "d" ? amount * MINUTES_PER_DAY : amount;
    const prefix = `anthropic-ratelimit-unified-${amount}${unit}`;
    const status = asText(signals.get(`${prefix}-status`))?.toLowerCase();
    const resetsAtMs = asEpochMs(signals.get(`${prefix}-reset`));
    readings.push({
      window:
        Number.isInteger(minutes) && minutes > 0 ? labelForMinutes(minutes) : `${amount}${unit}`,
      // Anthropic reports a 0..1 fraction.
      usedPercent: clampPercent(utilization * 100),
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
      ...(Number.isInteger(minutes) && minutes > 0 ? { windowDurationMins: minutes } : {}),
      rejected: status === "rejected",
    });
  }
  return readings;
}

function codexReadings(
  signals: ReadonlyMap<string, unknown>,
  observedAtMs: number | undefined,
): WindowReading[] {
  const readings: WindowReading[] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const used = asNumber(signals.get(`x-codex-${slot}-used-percent`));
    if (used === undefined) continue;
    const minutes = asNumber(signals.get(`x-codex-${slot}-window-minutes`));
    const duration =
      minutes !== undefined && Number.isInteger(minutes) && minutes > 0 ? minutes : undefined;
    const resetAfter = asNumber(signals.get(`x-codex-${slot}-reset-after-seconds`));
    const resetAt = asEpochMs(signals.get(`x-codex-${slot}-reset-at`));
    const resetsAtMs =
      resetAt ??
      (resetAfter !== undefined && observedAtMs !== undefined
        ? observedAtMs + resetAfter * 1000
        : undefined);
    readings.push({
      window: duration !== undefined ? labelForMinutes(duration) : slot,
      usedPercent: clampPercent(used),
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
      ...(duration !== undefined ? { windowDurationMins: duration } : {}),
      rejected: false,
    });
  }
  return readings;
}

interface SignalSource {
  readonly observedAtMs: number | undefined;
  readonly readings: ReadonlyArray<WindowReading>;
}

function readSource(value: unknown): SignalSource | null {
  const object = asObject(value);
  if (!object) return null;
  const observedAtMs = asEpochMs(object.observed_at);
  const signals = lowerCaseKeys(object.signals);
  if (signals.size === 0) return { observedAtMs, readings: [] };
  return {
    observedAtMs,
    readings: [...anthropicReadings(signals), ...codexReadings(signals, observedAtMs)],
  };
}

function signalSources(file: JsonObject): SignalSource[] {
  const sources: SignalSource[] = [];
  const quota = readSource(file.quota);
  if (quota) sources.push(quota);
  const modelQuotas = asObject(file.model_quotas);
  if (modelQuotas) {
    for (const value of Object.values(modelQuotas)) {
      const source = readSource(value);
      if (source) sources.push(source);
    }
  }
  return sources;
}

/** Newest reading of each window across all sources; sources without a time count as oldest. */
function newestReadings(sources: ReadonlyArray<SignalSource>): WindowReading[] {
  const ordered = sources.toSorted(
    (a, b) => (a.observedAtMs ?? -Infinity) - (b.observedAtMs ?? -Infinity),
  );
  const byWindow = new Map<string, WindowReading>();
  for (const source of ordered) {
    for (const reading of source.readings) {
      byWindow.set(reading.window, reading);
    }
  }
  return [...byWindow.values()].toSorted(
    (a, b) =>
      (a.windowDurationMins ?? Number.MAX_SAFE_INTEGER) -
      (b.windowDurationMins ?? Number.MAX_SAFE_INTEGER),
  );
}

const COOLDOWN_END_KEYS = [
  "until",
  "expires_at",
  "expire_at",
  "expires",
  "reset_at",
  "resets_at",
  "ends_at",
  "end",
  "retry_at",
  "cooldown_until",
  "time",
] as const;

/** True while the cooldown has not ended. An entry that carries no end time counts as active. */
function cooldownActive(entry: unknown, nowMs: number): boolean {
  const object = asObject(entry);
  const candidates = object ? COOLDOWN_END_KEYS.map((key) => object[key]) : [entry];
  for (const candidate of candidates) {
    const endMs = asEpochMs(candidate);
    if (endMs !== undefined) return endMs > nowMs;
  }
  return true;
}

function newestRequestBucketServed(file: JsonObject): boolean {
  const buckets = file.recent_requests;
  if (!Array.isArray(buckets) || buckets.length === 0) return false;
  const newest = asObject(buckets[buckets.length - 1]);
  const success = newest ? asNumber(newest.success) : undefined;
  return success !== undefined && success > 0;
}

function accountState(input: {
  readonly file: JsonObject;
  readonly readings: ReadonlyArray<WindowReading>;
  readonly observedAtMs: number | undefined;
  readonly nowMs: number;
}): CliProxyAccountState {
  const { file, readings, observedAtMs, nowMs } = input;
  if (file.disabled === true) return "disabled";
  if (file.requires_sign_in === true) return "needs-sign-in";
  const cooldowns = Array.isArray(file.cooldowns) ? file.cooldowns : [];
  // A window whose reset time has passed is stale: the proxy has not re-read it yet.
  const exhausted = readings.some(
    (reading) =>
      reading.rejected ||
      (reading.usedPercent >= 100 &&
        (reading.resetsAtMs === undefined || reading.resetsAtMs > nowMs)),
  );
  if (
    file.quota_blocked === true ||
    cooldowns.some((entry) => cooldownActive(entry, nowMs)) ||
    exhausted
  ) {
    return "limited";
  }
  if (
    newestRequestBucketServed(file) ||
    (observedAtMs !== undefined && nowMs - observedAtMs <= RECENTLY_OBSERVED_MS)
  ) {
    return "serving";
  }
  return readings.length > 0 ? "ready" : "unused";
}

function toAccount(file: JsonObject, nowMs: number): CliProxyAccount | null {
  const id = asText(file.id) ?? asText(file.email) ?? asText(file.label) ?? asText(file.account);
  if (id === undefined) return null;
  const label = asText(file.email) ?? asText(file.label) ?? asText(file.account) ?? id;
  const sources = signalSources(file);
  const readings = newestReadings(sources);
  const observedTimes = sources.flatMap((source) =>
    source.observedAtMs === undefined ? [] : [source.observedAtMs],
  );
  const observedAtMs = observedTimes.length > 0 ? Math.max(...observedTimes) : undefined;
  const observedAt = toIso(observedAtMs);
  const limits: ServerProviderUsageLimit[] = readings.map((reading) => {
    const resetsAt = toIso(reading.resetsAtMs);
    return {
      window: reading.window,
      usedPercent: reading.usedPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(reading.windowDurationMins !== undefined
        ? { windowDurationMins: reading.windowDurationMins }
        : {}),
    };
  });
  return {
    id,
    label,
    state: accountState({ file, readings, observedAtMs, nowMs }),
    limits,
    ...(observedAt !== undefined ? { observedAt } : {}),
  };
}

/** True when the payload has the shape of the management credential list (`files` is an array). */
export function isCliProxyCredentialsPayload(json: unknown): boolean {
  return Array.isArray(asObject(json)?.files);
}

/**
 * Groups the proxy's credential files by provider, first seen first. Never throws: unknown
 * providers and unknown signals degrade to a group or account without usage, and anything that
 * is not a credential list yields no groups.
 */
export function parseCliProxyCredentials(
  json: unknown,
  now: Date | number,
): ReadonlyArray<CliProxyProviderGroup> {
  const files = asObject(json)?.files;
  if (!Array.isArray(files)) return [];
  const nowMs = typeof now === "number" ? now : now.getTime();
  const groups = new Map<string, CliProxyAccount[]>();
  for (const entry of files) {
    const file = asObject(entry);
    if (!file) continue;
    const account = toAccount(file, nowMs);
    if (!account) continue;
    const provider = asText(file.provider) ?? "unknown";
    const accounts = groups.get(provider);
    if (accounts) accounts.push(account);
    else groups.set(provider, [account]);
  }
  return [...groups].map(([provider, accounts]) => {
    const providerKind = providerKindForCliProxyProvider(provider);
    return {
      provider,
      ...(providerKind !== undefined ? { providerKind } : {}),
      accounts,
    };
  });
}
