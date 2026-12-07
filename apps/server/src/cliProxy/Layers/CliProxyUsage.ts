// FILE: cliProxy/Layers/CliProxyUsage.ts
// Purpose: Fetches, caches and parses the CLI proxy's credential usage.
// Layer: Server service

import { createHash } from "node:crypto";

import type { CliProxyProviderGroup, ServerGetCliProxyUsageResult } from "@synara/contracts";
import { OutboundHttpError } from "@synara/shared/outboundHttp";
import { OutboundPolicyError } from "@synara/shared/outboundHttpPolicy";
import { Cause, Clock, Effect, Layer, Ref } from "effect";
import * as Semaphore from "effect/Semaphore";

import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { fetchJson, isAuthFailureStatus, type FetchJsonResult } from "../../providerUsage/http.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { isCliProxyCredentialsPayload, parseCliProxyCredentials } from "../parse.ts";
import { CLI_PROXY_MANAGEMENT_KEY_SECRET, normalizeCliProxyBaseUrl } from "../settings.ts";
import { CliProxyUsage, type CliProxyUsageShape } from "../Services/CliProxyUsage.ts";
import {
  applyXaiBillingLimits,
  CLI_PROXY_API_CALL_PATH,
  grokBillingApiCallBody,
  limitsFromGrokApiCall,
  xaiBillingTargets,
  type CliProxyApiGeneration,
} from "../xaiQuota.ts";

export const CLI_PROXY_CACHE_TTL_MS = 60_000;
/** A forced refresh right after a read reuses it, so refresh spam cannot hammer the proxy. */
export const CLI_PROXY_MIN_REFRESH_INTERVAL_MS = 2_000;
export const CLI_PROXY_REQUEST_TIMEOUT_MS = 3_000;
/** One Grok billing read per xAI login. Kept apart from the credential-list deadline. */
export const CLI_PROXY_BILLING_TIMEOUT_MS = 8_000;

const CURRENT_PATH = "/v8/management/credentials";
const LEGACY_PATH = "/v0/management/credentials";

type FetchJson = (input: Parameters<typeof fetchJson>[0]) => Promise<FetchJsonResult>;

export interface CliProxyUsageOptions {
  /** Defaults to the shared bounded JSON helper; tests pass a fake. */
  readonly fetchJson?: FetchJson;
  readonly cacheTtlMs?: number;
  readonly minRefreshIntervalMs?: number;
}

type FetchFailure =
  | { readonly status: "needs-key" }
  | { readonly status: "unreachable" | "error"; readonly detail: string };

type FetchOutcome =
  | { readonly ok: true; readonly providers: ReadonlyArray<CliProxyProviderGroup> }
  | ({ readonly ok: false } & FetchFailure);

interface CacheEntry {
  readonly baseUrl: string;
  readonly keyFingerprint: string;
  readonly fetchedAtMs: number;
  readonly providers: ReadonlyArray<CliProxyProviderGroup>;
}

const decoder = new TextDecoder("utf-8");

function fingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function classifyThrown(error: unknown): FetchFailure {
  if (error instanceof OutboundPolicyError) {
    return {
      status: "error",
      detail: "Use an https address, or http on this computer (localhost or 127.0.0.1).",
    };
  }
  if (error instanceof OutboundHttpError && error.code === "json") {
    return { status: "error", detail: "The proxy sent an answer that is too large or deep." };
  }
  return { status: "unreachable", detail: "The proxy did not answer." };
}

const toResult = (
  entry: CacheEntry,
  extra: Pick<ServerGetCliProxyUsageResult, "detail"> = {},
): ServerGetCliProxyUsageResult => ({
  status: "ok",
  updatedAt: new Date(entry.fetchedAtMs).toISOString(),
  ...extra,
  providers: entry.providers,
});

export const makeCliProxyUsage = (options: CliProxyUsageOptions = {}) =>
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettingsService;
    const secretStore = yield* ServerSecretStore;
    const request = options.fetchJson ?? fetchJson;
    const ttlMs = options.cacheTtlMs ?? CLI_PROXY_CACHE_TTL_MS;
    const minRefreshMs = options.minRefreshIntervalMs ?? CLI_PROXY_MIN_REFRESH_INTERVAL_MS;
    const cache = yield* Ref.make<CacheEntry | null>(null);
    const gate = yield* Semaphore.make(1);

    const enrichXaiBilling = (input: {
      readonly json: unknown;
      readonly providers: ReadonlyArray<CliProxyProviderGroup>;
      readonly baseUrl: string;
      readonly key: string;
      readonly generation: CliProxyApiGeneration;
      readonly nowMs: number;
    }): Effect.Effect<ReadonlyArray<CliProxyProviderGroup>> =>
      Effect.gen(function* () {
        const targets = xaiBillingTargets(input.json, input.providers);
        if (targets.length === 0) return input.providers;
        const origin = new URL(input.baseUrl).origin;
        let generation = input.generation;
        let pinned = false;
        const updates: Array<{
          provider: string;
          accountId: string;
          limits: NonNullable<ReturnType<typeof limitsFromGrokApiCall>>;
        }> = [];
        const post = (path: string, authIndex: string) =>
          Effect.tryPromise({
            try: () =>
              request({
                service: "cli-proxy",
                url: `${input.baseUrl}${path}`,
                allowedOrigins: [origin],
                method: "POST",
                headers: {
                  Authorization: `Bearer ${input.key}`,
                  Accept: "application/json",
                  "Content-Type": "application/json",
                },
                body: grokBillingApiCallBody(authIndex),
                timeoutMs: CLI_PROXY_BILLING_TIMEOUT_MS,
                allowLoopbackHttp: true,
                allowTailnetAddress: true,
              }),
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null)));

        for (const target of targets) {
          const order: ReadonlyArray<CliProxyApiGeneration> = pinned
            ? [generation]
            : generation === "v8"
              ? ["v8", "v0"]
              : ["v0", "v8"];
          let answer: FetchJsonResult | null = null;
          for (const candidate of order) {
            const response = yield* post(CLI_PROXY_API_CALL_PATH[candidate], target.authIndex);
            if (response === null) break;
            if (response.status === 404) continue;
            generation = candidate;
            pinned = true;
            answer = response;
            break;
          }
          if (answer === null || !answer.ok) continue;
          const limits = limitsFromGrokApiCall(answer.json, input.nowMs);
          if (limits === null) continue;
          updates.push({ provider: target.provider, accountId: target.accountId, limits });
        }
        return applyXaiBillingLimits(input.providers, updates);
      });

    const readManagementKey = secretStore.get(CLI_PROXY_MANAGEMENT_KEY_SECRET).pipe(
      Effect.map((bytes) => {
        const key = bytes ? decoder.decode(bytes).trim() : "";
        return key.length > 0 ? key : null;
      }),
    );

    const fetchCredentials = (baseUrl: string, key: string): Effect.Effect<FetchOutcome> =>
      Effect.gen(function* () {
        const origin = new URL(baseUrl).origin;
        const get = (path: string) =>
          Effect.tryPromise({
            try: () =>
              request({
                service: "cli-proxy",
                url: `${baseUrl}${path}`,
                allowedOrigins: [origin],
                headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
                timeoutMs: CLI_PROXY_REQUEST_TIMEOUT_MS,
                allowLoopbackHttp: true,
                // The proxy may live on another of the user's machines, reached over Tailscale.
                allowTailnetAddress: true,
              }),
            catch: classifyThrown,
          });

        let response = yield* get(CURRENT_PATH);
        let generation: CliProxyApiGeneration = "v8";
        // Older proxies serve the management API under /v0.
        if (response.status === 404) {
          generation = "v0";
          response = yield* get(LEGACY_PATH);
        }
        if (isAuthFailureStatus(response.status)) {
          return { ok: false, status: "needs-key" } satisfies FetchOutcome;
        }
        if (!response.ok) {
          return {
            ok: false,
            status: "error",
            detail: `The proxy answered HTTP ${response.status}.`,
          } satisfies FetchOutcome;
        }
        if (!isCliProxyCredentialsPayload(response.json)) {
          return {
            ok: false,
            status: "error",
            detail: "The proxy sent an answer this version cannot read.",
          } satisfies FetchOutcome;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const parsed = parseCliProxyCredentials(response.json, nowMs);
        const providers = yield* enrichXaiBilling({
          json: response.json,
          providers: parsed,
          baseUrl,
          key,
          generation,
          nowMs,
        }).pipe(Effect.catch(() => Effect.succeed(parsed)));
        return { ok: true, providers } satisfies FetchOutcome;
      }).pipe(
        Effect.catch((failure: FetchFailure) =>
          Effect.succeed<FetchOutcome>({ ok: false, ...failure }),
        ),
      );

    const load = (input: {
      readonly baseUrl: string;
      readonly key: string;
      readonly forceRefresh: boolean;
    }): Effect.Effect<ServerGetCliProxyUsageResult> =>
      Effect.gen(function* () {
        const keyFingerprint = fingerprint(input.key);
        const isCurrent = (entry: CacheEntry | null): entry is CacheEntry =>
          entry !== null &&
          entry.baseUrl === input.baseUrl &&
          entry.keyFingerprint === keyFingerprint;
        const fresh = (maxAgeMs: number) =>
          Effect.gen(function* () {
            const entry = yield* Ref.get(cache);
            const nowMs = yield* Clock.currentTimeMillis;
            return isCurrent(entry) && nowMs - entry.fetchedAtMs < maxAgeMs ? entry : null;
          });

        const maxAgeMs = input.forceRefresh ? minRefreshMs : ttlMs;
        const cached = yield* fresh(maxAgeMs);
        if (cached) return toResult(cached);

        // One request at a time; callers queued behind it reuse what it just fetched.
        return yield* gate.withPermits(1)(
          Effect.gen(function* () {
            const reused = yield* fresh(maxAgeMs);
            if (reused) return toResult(reused);

            const outcome = yield* fetchCredentials(input.baseUrl, input.key);
            const nowMs = yield* Clock.currentTimeMillis;
            if (outcome.ok) {
              const entry: CacheEntry = {
                baseUrl: input.baseUrl,
                keyFingerprint,
                fetchedAtMs: nowMs,
                providers: outcome.providers,
              };
              yield* Ref.set(cache, entry);
              return toResult(entry);
            }
            if (outcome.status === "needs-key") {
              yield* Ref.set(cache, null);
              return {
                status: "needs-key",
                detail: "The proxy did not accept the usage key.",
                providers: [],
              } satisfies ServerGetCliProxyUsageResult;
            }
            // Transient failure: keep showing the last reading rather than blanking the panel.
            const lastGood = yield* Ref.get(cache);
            if (isCurrent(lastGood)) {
              return toResult(lastGood, { detail: outcome.detail });
            }
            return {
              status: outcome.status,
              detail: outcome.detail,
              providers: [],
            } satisfies ServerGetCliProxyUsageResult;
          }),
        );
      });

    const get: CliProxyUsageShape["get"] = (input) =>
      Effect.gen(function* () {
        const settings = (yield* serverSettings.getSettings).cliProxy;
        if (!settings.enabled) {
          return { status: "disabled", providers: [] } satisfies ServerGetCliProxyUsageResult;
        }
        const key = yield* readManagementKey;
        if (key === null) {
          return {
            status: "needs-key",
            detail: "Add the proxy's usage key to read account usage.",
            providers: [],
          } satisfies ServerGetCliProxyUsageResult;
        }
        const baseUrl = normalizeCliProxyBaseUrl(settings.baseUrl);
        if (baseUrl === null) {
          return {
            status: "error",
            detail: "The proxy address is not a valid http(s) address.",
            providers: [],
          } satisfies ServerGetCliProxyUsageResult;
        }
        return yield* load({ baseUrl, key, forceRefresh: input.forceRefresh === true });
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.succeed({
                status: "error",
                detail: "Could not read the proxy settings.",
                providers: [],
              } satisfies ServerGetCliProxyUsageResult),
        ),
      );

    return { get } satisfies CliProxyUsageShape;
  });

export const CliProxyUsageLive = Layer.effect(CliProxyUsage, makeCliProxyUsage());
