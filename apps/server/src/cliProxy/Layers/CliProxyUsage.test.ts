import { OutboundHttpError } from "@synara/shared/outboundHttp";
import { OutboundPolicyError } from "@synara/shared/outboundHttpPolicy";
import type { DeepPartial } from "@synara/shared/Struct";
import type { ServerSettings } from "@synara/contracts";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import type { FetchJsonResult } from "../../providerUsage/http.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { CLI_PROXY_MANAGEMENT_KEY_SECRET } from "../settings.ts";
import { CliProxyUsage } from "../Services/CliProxyUsage.ts";
import {
  CLI_PROXY_BILLING_TIMEOUT_MS,
  makeCliProxyUsage,
  type CliProxyUsageOptions,
} from "./CliProxyUsage.ts";

const KEY = "secret-management-key-value";
const NOW = Date.now();

const payload = (accounts = 1) => ({
  files: Array.from({ length: accounts }, (_, index) => ({
    id: `claude-${index}.json`,
    provider: "claude",
    email: `a${index}@example.com`,
    quota: {
      observed_at: new Date(NOW - 3_600_000).toISOString(),
      signals: {
        "Anthropic-Ratelimit-Unified-5h-Utilization": "0.25",
        "Anthropic-Ratelimit-Unified-5h-Reset": String(Math.floor(NOW / 1000) + 3600),
      },
    },
  })),
});

const reply = (status: number, json: unknown = null): FetchJsonResult => ({
  status,
  ok: status >= 200 && status < 300,
  json,
  headers: new Headers(),
});

type Fetch = NonNullable<CliProxyUsageOptions["fetchJson"]>;
type FetchInput = Parameters<Fetch>[0];

interface Scenario {
  readonly settings?: DeepPartial<ServerSettings>;
  readonly key?: string | null;
  readonly responses: ReadonlyArray<FetchJsonResult | Error>;
  readonly options?: Omit<CliProxyUsageOptions, "fetchJson">;
}

const run = async <A>(
  scenario: Scenario,
  body: (service: CliProxyUsage["Service"], calls: FetchInput[]) => Effect.Effect<A>,
) => {
  const calls: FetchInput[] = [];
  let index = 0;
  const fetchJson: Fetch = async (input) => {
    calls.push(input);
    const next = scenario.responses[Math.min(index, scenario.responses.length - 1)];
    index += 1;
    if (next instanceof Error) throw next;
    return next as FetchJsonResult;
  };
  const key = scenario.key === undefined ? KEY : scenario.key;
  const secrets = Layer.succeed(ServerSecretStore, {
    get: (name: string) =>
      Effect.succeed(
        name === CLI_PROXY_MANAGEMENT_KEY_SECRET && key !== null
          ? new TextEncoder().encode(key)
          : null,
      ),
    set: () => Effect.void,
    getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
    remove: () => Effect.void,
  });
  const layer = Layer.mergeAll(
    ServerSettingsService.layerTest(scenario.settings ?? { cliProxy: { enabled: true } }),
    secrets,
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* makeCliProxyUsage({ ...scenario.options, fetchJson });
      return yield* body(service, calls);
    }).pipe(Effect.provide(layer)),
  );
};

describe("CliProxyUsage", () => {
  it("is disabled without touching the network or the key", async () => {
    const result = await run(
      { settings: { cliProxy: { enabled: false } }, responses: [reply(200, payload())] },
      (service, calls) => Effect.map(service.get({}), (value) => ({ value, calls: calls.length })),
    );
    expect(result.value).toEqual({ status: "disabled", providers: [] });
    expect(result.calls).toBe(0);
  });

  it("needs a key when none is stored", async () => {
    const result = await run({ key: null, responses: [reply(200, payload())] }, (service, calls) =>
      Effect.map(service.get({}), (value) => ({ value, calls: calls.length })),
    );
    expect(result.value.status).toBe("needs-key");
    expect(result.value.providers).toEqual([]);
    expect(result.calls).toBe(0);
  });

  it("fetches the credential list with the bearer key and a 3 s timeout", async () => {
    const { result, calls } = await run({ responses: [reply(200, payload(2))] }, (service, calls) =>
      Effect.map(service.get({}), (value) => ({ result: value, calls })),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "http://127.0.0.1:8317/v8/management/credentials",
      allowedOrigins: ["http://127.0.0.1:8317"],
      headers: { Authorization: `Bearer ${KEY}` },
      timeoutMs: 3000,
      allowLoopbackHttp: true,
    });
    expect(result.status).toBe("ok");
    expect(result.updatedAt).toBeDefined();
    expect(result.providers).toHaveLength(1);
    expect(result.providers[0]).toMatchObject({ provider: "claude", providerKind: "claudeAgent" });
    expect(result.providers[0]?.accounts).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("uses the configured address without a trailing slash", async () => {
    const calls = await run(
      {
        settings: { cliProxy: { enabled: true, baseUrl: "https://proxy.example.com/base/" } },
        responses: [reply(200, payload())],
      },
      (service, calls) => Effect.as(service.get({}), calls),
    );
    expect(calls[0]).toMatchObject({
      url: "https://proxy.example.com/base/v8/management/credentials",
      allowedOrigins: ["https://proxy.example.com"],
    });
  });

  it.each([401, 403])("maps HTTP %i to needs-key", async (status) => {
    const result = await run({ responses: [reply(status)] }, (service) => service.get({}));
    expect(result).toMatchObject({ status: "needs-key", providers: [] });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("fills an xAI login from Grok billing when the credential list has no window", async () => {
    const billing = {
      status_code: 200,
      body: JSON.stringify({
        config: {
          creditUsagePercent: 33,
          currentPeriod: { type: "weekly", end: "2026-12-10T00:00:00Z" },
        },
      }),
    };
    const { result, calls } = await run(
      {
        responses: [
          reply(200, {
            files: [
              { id: "xai-1.json", provider: "xai", email: "a@x.ai", auth_index: "idx-1" },
              payload().files[0],
            ],
          }),
          reply(200, billing),
        ],
      },
      (service, calls) => Effect.map(service.get({}), (value) => ({ result: value, calls })),
    );
    expect(result.status).toBe("ok");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      method: "POST",
      url: "http://127.0.0.1:8317/v8/management/requests/api-call",
      headers: { Authorization: `Bearer ${KEY}` },
      timeoutMs: CLI_PROXY_BILLING_TIMEOUT_MS,
      body: {
        auth_index: "idx-1",
        method: "GET",
        url: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
        header: { Authorization: "Bearer $TOKEN$" },
      },
    });
    const grok = result.providers.find((group) => group.provider === "xai");
    expect(grok?.accounts[0]).toMatchObject({
      id: "xai-1.json",
      state: "ready",
      limits: [
        {
          window: "Weekly",
          usedPercent: 33,
          resetsAt: "2026-12-10T00:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(calls[1]?.body)).not.toContain(KEY);
  });

  it("tries the v0 api-call route when v8 does not have it, and keeps the login when billing fails", async () => {
    const files = {
      files: [{ id: "xai-1.json", provider: "xai", email: "a@x.ai", auth_index: 7 }],
    };
    const missed = await run(
      { responses: [reply(200, files), reply(404), reply(500, { error: "nope" })] },
      (service, calls) => Effect.map(service.get({}), (value) => ({ result: value, calls })),
    );
    expect(missed.calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:8317/v8/management/credentials",
      "http://127.0.0.1:8317/v8/management/requests/api-call",
      "http://127.0.0.1:8317/v0/management/api-call",
    ]);
    expect(missed.result.status).toBe("ok");
    expect(missed.result.providers[0]?.accounts[0]).toMatchObject({ state: "unused", limits: [] });
    expect(missed.calls[2]?.body).toMatchObject({ auth_index: "7" });
  });

  it("retries /v0 once when /v8 is missing", async () => {
    const { result, calls } = await run(
      { responses: [reply(404), reply(200, payload())] },
      (service, calls) => Effect.map(service.get({}), (value) => ({ result: value, calls })),
    );
    expect(result.status).toBe("ok");
    expect(calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:8317/v8/management/credentials",
      "http://127.0.0.1:8317/v0/management/credentials",
    ]);
  });

  it("reports an error when both paths are missing", async () => {
    const { result, calls } = await run({ responses: [reply(404)] }, (service, calls) =>
      Effect.map(service.get({}), (value) => ({ result: value, calls })),
    );
    expect(result.status).toBe("error");
    expect(calls).toHaveLength(2);
  });

  it("maps a network failure to unreachable", async () => {
    const result = await run(
      { responses: [new OutboundHttpError("request", "connect ECONNREFUSED 127.0.0.1:8317")] },
      (service) => service.get({}),
    );
    expect(result).toMatchObject({ status: "unreachable", providers: [] });
    expect(JSON.stringify(result)).not.toContain("ECONNREFUSED");
  });

  it("explains an address the outbound policy refuses", async () => {
    const result = await run(
      { responses: [new OutboundPolicyError("invalid-url", "not allowed")] },
      (service) => service.get({}),
    );
    expect(result.status).toBe("error");
    expect(result.detail).toContain("https");
  });

  it.each([
    ["an unreadable body", reply(200, null)],
    ["a body without files", reply(200, { nope: true })],
    ["a server error", reply(500, { error: "boom" })],
  ])("reports %s as an error with a short detail", async (_name, response) => {
    const result = await run({ responses: [response] }, (service) => service.get({}));
    expect(result.status).toBe("error");
    expect(result.detail?.length).toBeGreaterThan(0);
    expect(result.detail?.length).toBeLessThan(120);
    expect(result.providers).toEqual([]);
  });

  describe("cache", () => {
    it("serves a fresh cache without a second request", async () => {
      const { first, second, calls } = await run(
        { responses: [reply(200, payload(1)), reply(200, payload(3))] },
        (service, calls) =>
          Effect.gen(function* () {
            const first = yield* service.get({});
            const second = yield* service.get({});
            return { first, second, calls: calls.length };
          }),
      );
      expect(calls).toBe(1);
      expect(second).toEqual(first);
    });

    it("refetches after the cache expires", async () => {
      const { second, calls } = await run(
        { responses: [reply(200, payload(1)), reply(200, payload(3))], options: { cacheTtlMs: 0 } },
        (service, calls) =>
          Effect.gen(function* () {
            yield* service.get({});
            const second = yield* service.get({});
            return { second, calls: calls.length };
          }),
      );
      expect(calls).toBe(2);
      expect(second.providers[0]?.accounts).toHaveLength(3);
    });

    it("forceRefresh bypasses a fresh cache", async () => {
      const { second, calls } = await run(
        {
          responses: [reply(200, payload(1)), reply(200, payload(3))],
          options: { minRefreshIntervalMs: 0 },
        },
        (service, calls) =>
          Effect.gen(function* () {
            yield* service.get({});
            const second = yield* service.get({ forceRefresh: true });
            return { second, calls: calls.length };
          }),
      );
      expect(calls).toBe(2);
      expect(second.providers[0]?.accounts).toHaveLength(3);
    });

    it("lets a forced refresh reuse a reading taken moments ago", async () => {
      const calls = await run(
        { responses: [reply(200, payload(1)), reply(200, payload(3))] },
        (service, calls) =>
          Effect.gen(function* () {
            yield* service.get({});
            yield* service.get({ forceRefresh: true });
            return calls.length;
          }),
      );
      expect(calls).toBe(1);
    });

    it("serves the last good reading when a refresh fails transiently", async () => {
      const { second } = await run(
        {
          responses: [reply(200, payload(2)), new OutboundHttpError("timeout", "timed out")],
          options: { cacheTtlMs: 0 },
        },
        (service) =>
          Effect.gen(function* () {
            const first = yield* service.get({});
            const second = yield* service.get({});
            return { first, second };
          }),
      );
      expect(second.status).toBe("ok");
      expect(second.providers[0]?.accounts).toHaveLength(2);
      expect(second.detail).toBeDefined();
    });

    it("does not serve a stale reading after the key is rejected", async () => {
      const { second } = await run(
        { responses: [reply(200, payload(2)), reply(401)], options: { cacheTtlMs: 0 } },
        (service) =>
          Effect.gen(function* () {
            yield* service.get({});
            const second = yield* service.get({});
            return { second };
          }),
      );
      expect(second.status).toBe("needs-key");
      expect(second.providers).toEqual([]);
    });
  });
});
