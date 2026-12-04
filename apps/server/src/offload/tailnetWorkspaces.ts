// FILE: tailnetWorkspaces.ts
// Purpose: Opens the operator's own machines (offload-hosts.json) as full remote workspaces,
//          straight over the tailnet, using an owner session each machine issued to this Mac.
// Layer: server host connections. The registry, bridge and renderer are Synara's own; only the
//        way the far-side socket is opened differs from account-paired hosts.
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  type HostConnection,
  OFFLOAD_TAILNET_AUTHORITY,
  WS_COMPATIBILITY_QUERY,
  WS_FEATURE_PATH,
  WS_NEGOTIATE_HTTP_PATH,
  WS_METHODS,
  WsBootstrapNegotiateResult,
  type RemoteExecutionScope,
  type WsBootstrapNegotiateInput,
} from "@synara/contracts";
import { Effect, Layer, Schema } from "effect";
import WebSocket from "ws";

import { ServerConfig } from "../config";
import type { DialedSession } from "../hostConnections/dialer";
import { controllerProtocol } from "../hostConnections/dialer";
import {
  HostConnectionRegistryService,
  type HostConnectionRegistry,
} from "../hostConnections/registry";
import { remoteUnaryRpc } from "../hostConnections/unaryRpc";
import { assertTailnetUrl } from "./offloadClient";

export interface TailnetWorkspaceHost {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly workspace?: {
    /** Owner bearer session the machine issued for this Mac; revocable on that machine. */
    readonly token: string;
    readonly expiresAt: string;
    readonly environmentId: string;
  };
}

/** Registry ids stay apart from account-paired hosts. */
export const tailnetHostId = (id: string) => `tailnet-${id}`;
export const isTailnetHostId = (hostId: string) => hostId.startsWith("tailnet-");

/** Frames open a tailnet machine through `hosts.connect`; it is never on the account directory. */
export async function connectTailnetHost(
  registry: HostConnectionRegistry,
  hostId: string,
): Promise<HostConnection> {
  if (!registry.hasConnector(hostId))
    throw new Error("This machine is not signed in on this Mac. Sign in to it again.");
  const existing = registry.get(hostId);
  if (existing && existing.state !== "revoked" && existing.state !== "incompatible")
    return existing;
  await registry.probe(hostId, controllerProtocol);
  const connection = registry.get(hostId);
  if (!connection) throw new Error("The machine did not answer. Check that it is awake.");
  return connection;
}

// Stream renewal re-runs this dial; keep it well inside a JS timer's range.
const MAX_STREAM_LIFETIME_S = 7 * 24 * 3600;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const decodeNegotiate = Schema.decodeUnknownSync(WsBootstrapNegotiateResult);

export function tailnetScope(environmentId: string): RemoteExecutionScope {
  return {
    environmentId,
    accountAuthority: OFFLOAD_TAILNET_AUTHORITY,
    userId: OFFLOAD_TAILNET_AUTHORITY,
    organizationId: OFFLOAD_TAILNET_AUTHORITY,
    channel: "stable",
  };
}

function negotiateUrl(base: URL, client: WsBootstrapNegotiateInput): URL {
  const url = new URL(WS_NEGOTIATE_HTTP_PATH, base);
  url.searchParams.set("x-synara-client-build", client.clientBuild);
  url.searchParams.set("x-synara-protocol-epoch", String(client.protocolEpoch));
  url.searchParams.set("x-synara-protocol-min-revision", String(client.minRevision));
  url.searchParams.set("x-synara-protocol-max-revision", String(client.maxRevision));
  for (const capability of client.requiredCapabilities)
    url.searchParams.append("x-synara-required-capability", capability);
  return url;
}

/** Opens one authenticated RPC stream to the machine and proves it is the one paired. */
export async function dialTailnetHost(
  host: TailnetWorkspaceHost,
  client: WsBootstrapNegotiateInput,
  signal: AbortSignal,
): Promise<DialedSession> {
  const workspace = host.workspace;
  if (!workspace) throw new Error(`${host.label} has not been signed in for workspaces.`);
  const expiresAtSeconds = Math.floor(Date.parse(workspace.expiresAt) / 1000);
  if (!(expiresAtSeconds > Date.now() / 1000 + 60))
    throw new Error(`${host.label}'s sign-in has expired. Sign this Mac in again.`);
  const base = assertTailnetUrl(host.url);
  const headers = { authorization: `Bearer ${workspace.token}` };
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS)]);

  const response = await fetch(negotiateUrl(base, client), {
    headers,
    redirect: "error",
    signal: timeout,
  });
  if (response.status === 401 || response.status === 403)
    throw Object.assign(new Error(`${host.label} no longer accepts this Mac's sign-in.`), {
      code: 4403,
    });
  if (!response.ok) throw new Error(`${host.label} refused the connection (${response.status}).`);
  const compatibility = decodeNegotiate(await response.json());

  const socketUrl = new URL(WS_FEATURE_PATH, base);
  socketUrl.protocol = "wss:";
  socketUrl.searchParams.set(WS_COMPATIBILITY_QUERY.clientBuild, client.clientBuild);
  socketUrl.searchParams.set(
    WS_COMPATIBILITY_QUERY.protocolEpoch,
    String(compatibility.protocolEpoch),
  );
  socketUrl.searchParams.set(
    WS_COMPATIBILITY_QUERY.protocolRevision,
    String(compatibility.negotiatedRevision),
  );
  socketUrl.searchParams.set(
    WS_COMPATIBILITY_QUERY.serverInstanceId,
    compatibility.serverInstanceId,
  );
  const socket = new WebSocket(socketUrl, { headers, followRedirects: false });
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (error: unknown) =>
        reject(error instanceof Error ? error : new Error(String(error)));
      socket.once("open", () => resolve());
      socket.once("error", fail);
      socket.once("unexpected-response", (_request, res) =>
        fail(new Error(`${host.label} refused the stream (${res.statusCode}).`)),
      );
      timeout.addEventListener("abort", () => fail(new Error(`${host.label} did not answer.`)), {
        once: true,
      });
    });
    const environment = (await remoteUnaryRpc(
      socket,
      WS_METHODS.serverGetEnvironment,
      {},
      timeout,
    )) as {
      environmentId?: unknown;
    };
    if (environment.environmentId !== workspace.environmentId)
      throw new Error(`${host.label} is not the machine this Mac signed in to. Sign in again.`);
  } catch (error) {
    socket.terminate();
    throw error;
  }
  return {
    compatibility,
    environmentId: workspace.environmentId,
    socket,
    transport: "tailscale",
    credential: workspace.token,
    credentialExpiresAtSeconds: Math.min(
      expiresAtSeconds,
      Math.floor(Date.now() / 1000) + MAX_STREAM_LIFETIME_S,
    ),
    race: {
      outcome: "reachable",
      candidate: { kind: "tailscale", url: base.origin, label: "tailnet" },
      attempts: [
        {
          candidate: { kind: "tailscale", url: base.origin, label: "tailnet" },
          status: "reachable",
        },
      ],
    },
  };
}

export async function readTailnetHosts(baseDir: string): Promise<TailnetWorkspaceHost[]> {
  try {
    const hosts = JSON.parse(await readFile(path.join(baseDir, "offload-hosts.json"), "utf8"));
    return Array.isArray(hosts) ? hosts : [];
  } catch {
    return [];
  }
}

/** Registers every signed-in machine; a machine that is asleep is retried until it answers. */
export function startTailnetWorkspaces(baseDir: string, registry: HostConnectionRegistry) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    for (const host of await readTailnetHosts(baseDir)) {
      if (stopped || !host.workspace) continue;
      const hostId = tailnetHostId(host.id);
      // A view exists once a stream has opened; after that the bridge redials on demand.
      if (registry.get(hostId)) continue;
      registry.setConnector(
        hostId,
        host.label,
        async (client, signal) => {
          // Re-read so a fresh sign-in takes effect without a restart.
          const current = (await readTailnetHosts(baseDir)).find((entry) => entry.id === host.id);
          if (!current) throw new Error(`${host.label} was removed from Offload.`);
          return dialTailnetHost(current, client, signal);
        },
        tailnetScope(host.workspace.environmentId),
      );
      await registry.probe(hostId, controllerProtocol).catch(() => undefined);
    }
    if (!stopped) {
      timer = setTimeout(() => void tick(), 60_000);
      timer.unref();
    }
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export const tailnetWorkspacesLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const registry = yield* HostConnectionRegistryService;
    const stop = startTailnetWorkspaces(config.baseDir, registry);
    yield* Effect.addFinalizer(() => Effect.sync(stop));
  }),
);
