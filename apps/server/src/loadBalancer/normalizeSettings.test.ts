import type { LoadBalancerPool, LoadBalancerSettings, ProviderKind } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { normalizeLoadBalancerSettings } from "./normalizeSettings.ts";

const drivers: Record<string, ProviderKind> = {
  claudeAgent: "claudeAgent",
  claude_work: "claudeAgent",
  codex: "codex",
  codex_alt: "codex",
};
const providerOfInstance = (instanceId: string) => drivers[instanceId];

const pool = (overrides: Partial<LoadBalancerPool> = {}): LoadBalancerPool =>
  ({
    id: "claude",
    provider: "claudeAgent",
    instanceIds: ["claudeAgent", "claude_work"],
    strategy: "fill",
    capPercent: 85,
    onLimit: "switch",
    ...overrides,
  }) as LoadBalancerPool;

const settings = (...pools: LoadBalancerPool[]): LoadBalancerSettings => ({
  enabled: true,
  pools,
});

const normalize = (next: LoadBalancerSettings, previous?: LoadBalancerSettings) =>
  normalizeLoadBalancerSettings(next, previous, providerOfInstance);

describe("normalizeLoadBalancerSettings", () => {
  it("drops foreign-provider and repeated members but keeps unknown ones", () => {
    const result = normalize(
      settings(
        pool({ instanceIds: ["claudeAgent", "codex_alt", "claude_work", "claude_work", "ghost"] }),
      ),
    );
    expect(result.pools[0]?.instanceIds).toEqual(["claudeAgent", "claude_work", "ghost"]);
  });

  it("never adds keys a pool did not have", () => {
    expect(normalize(settings(pool()), settings(pool())).pools[0]).toEqual(pool());
  });

  it("keeps stored overrides and fallback when an older client rewrites the pool", () => {
    const stored = pool({
      accountOverrides: { claude_work: { capPercent: 70, paused: true } } as never,
      fallback: "provider",
      fallbackProvider: "codex",
      fallbackInstanceId: "codex_alt" as never,
    });
    const result = normalize(
      settings(pool({ capPercent: 60 }), pool({ id: "other" })),
      settings(stored),
    );
    expect(result.pools[0]).toEqual({ ...stored, capPercent: 60 });
    // A pool with no stored counterpart stays as written.
    expect(result.pools[1]).toEqual(pool({ id: "other" }));
  });

  it("takes a newer client's pool as written, so absent keys clear", () => {
    const stored = pool({
      fallback: "provider",
      fallbackProvider: "codex",
      fallbackInstanceId: "codex_alt" as never,
    });
    const result = normalize(
      settings(pool({ fallback: "provider", fallbackProvider: "codex" })),
      settings(stored),
    );
    expect(result.pools[0]).toEqual(pool({ fallback: "provider", fallbackProvider: "codex" }));
  });

  it("drops overrides for accounts that left the pool", () => {
    const result = normalize(
      settings(
        pool({
          instanceIds: ["claudeAgent"],
          accountOverrides: {
            claudeAgent: { capPercent: 50 },
            claude_work: { paused: true },
          } as never,
        }),
      ),
    );
    expect(result.pools[0]?.accountOverrides).toEqual({ claudeAgent: { capPercent: 50 } });
  });

  it("turns a provider fallback without a usable provider into none", () => {
    const missing = normalize(settings(pool({ fallback: "provider" })));
    expect(missing.pools[0]?.fallback).toBe("none");
    const own = normalize(
      settings(
        pool({
          fallback: "provider",
          fallbackProvider: "claudeAgent",
          fallbackInstanceId: "claude_work" as never,
        }),
      ),
    );
    expect(own.pools[0]).toEqual(pool({ fallback: "none" }));
  });

  it("drops a fallback account of another provider and keeps an unknown one", () => {
    const foreign = normalize(
      settings(
        pool({
          fallback: "provider",
          fallbackProvider: "codex",
          fallbackInstanceId: "claude_work" as never,
        }),
      ),
    );
    expect(foreign.pools[0]).toEqual(pool({ fallback: "provider", fallbackProvider: "codex" }));
    const unknown = normalize(
      settings(
        pool({
          fallback: "provider",
          fallbackProvider: "codex",
          fallbackInstanceId: "codex_new" as never,
        }),
      ),
    );
    expect(unknown.pools[0]?.fallbackInstanceId).toBe("codex_new");
  });

  it("leaves ask and none alone", () => {
    expect(normalize(settings(pool({ fallback: "ask" }))).pools[0]?.fallback).toBe("ask");
    expect(normalize(settings(pool({ fallback: "none" }))).pools[0]?.fallback).toBe("none");
  });
});
