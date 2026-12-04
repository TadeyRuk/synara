import "../../../index.css";

import {
  DEFAULT_SERVER_SETTINGS_VIEW,
  type LoadBalancerPool,
  type ProviderInstanceId,
  type ServerProviderStatus,
  type ServerProviderUsageSnapshot,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { serverQueryKeys } from "~/lib/serverReactQuery";

const harness = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock("~/nativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/nativeApi")>()),
  ensureNativeApi: () => ({ server: { updateSettings: harness.update } }),
}));

import { LoadBalancerSettingsView } from "./LoadBalancerSettingsView";

const ready = (provider: "claudeAgent" | "codex"): ServerProviderStatus =>
  ({
    provider,
    instanceId: provider,
    driver: provider,
    status: "ready",
    available: true,
    authStatus: "authenticated",
    checkedAt: new Date().toISOString(),
  }) as ServerProviderStatus;

const usage = (instanceId: "claudeAgent" | "codex", usedPercent: number) =>
  ({
    provider: instanceId,
    instanceId,
    updatedAt: new Date().toISOString(),
    limits: [{ window: "5-hour", usedPercent }],
    usageLines: [],
    source: "test",
  }) as ServerProviderUsageSnapshot;

const pool: LoadBalancerPool = {
  id: "claudeAgent-1",
  provider: "claudeAgent",
  instanceIds: ["claudeAgent" as ProviderInstanceId],
  strategy: "fill",
  capPercent: 85,
  onLimit: "switch",
  fallback: "provider",
  fallbackProvider: "codex",
};

const clients: QueryClient[] = [];
function mount(claudeUsage: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  client.setQueryData(serverQueryKeys.settings(), {
    ...DEFAULT_SERVER_SETTINGS_VIEW,
    loadBalancer: { enabled: true, pools: [pool] },
  });
  client.setQueryData(serverQueryKeys.allProviderUsage(), [
    usage("claudeAgent", claudeUsage),
    usage("codex", 10),
  ]);
  client.setQueryData(serverQueryKeys.config(), {
    providers: [ready("claudeAgent"), ready("codex")],
  });
  return render(
    <QueryClientProvider client={client}>
      <LoadBalancerSettingsView />
    </QueryClientProvider>,
  );
}

const map = () => page.getByTestId("load-balancer-routing-map");

beforeEach(() => {
  harness.update.mockReset();
  harness.update.mockImplementation(async (patch) => ({
    ...DEFAULT_SERVER_SETTINGS_VIEW,
    ...patch,
  }));
});
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  document.body.innerHTML = "";
});

describe("Settings › Load balancer", () => {
  it("draws the routing map with the pool, its account and the standby fallback", async () => {
    await mount(31);
    await expect.element(map()).toHaveTextContent("Where new work goes right now");
    await expect.element(map()).toHaveTextContent("Claude pool");
    await expect.element(map()).toHaveTextContent("Switch, else Codex");
    await expect.element(map()).toHaveTextContent("31% used");
    await expect.element(map()).toHaveTextContent("Standby");
    await expect.element(map()).toHaveTextContent("Model changes");
    await vi.waitFor(() =>
      expect(
        document.querySelectorAll('[data-testid="load-balancer-routing-map"] path').length,
      ).toBeGreaterThan(0),
    );
  });

  it("says when every account is full and new work goes to the fallback", async () => {
    await mount(100);
    await expect
      .element(map())
      .toHaveTextContent("Every Claude account is at its limit: new Claude work goes to Codex");
    await expect.element(map()).toHaveTextContent("Receiving Claude work");
  });

  it("writes `fallback` with every pool edit", async () => {
    await mount(31);
    await page.getByRole("radio", { name: "Spread evenly" }).click();
    await vi.waitFor(() => expect(harness.update).toHaveBeenCalledOnce());
    const written = harness.update.mock.calls[0]![0].loadBalancer.pools[0];
    expect(written).toMatchObject({ strategy: "spread", fallback: "provider" });
  });
});
