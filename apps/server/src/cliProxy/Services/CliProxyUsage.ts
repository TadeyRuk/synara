/**
 * CliProxyUsage - Reads per-account usage from the user's CLI proxy (CLIProxyAPI).
 *
 * The proxy holds its own provider logins. This service asks its management API for the list and
 * turns it into usage groups. `get` is total: every failure becomes a `status` on the result, and
 * no key or Authorization header is ever logged or returned.
 *
 * @module cliProxy/Services/CliProxyUsage
 */
import type { ServerGetCliProxyUsageInput, ServerGetCliProxyUsageResult } from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect } from "effect";

export interface CliProxyUsageShape {
  readonly get: (input: ServerGetCliProxyUsageInput) => Effect.Effect<ServerGetCliProxyUsageResult>;
}

export class CliProxyUsage extends ServiceMap.Service<CliProxyUsage, CliProxyUsageShape>()(
  "synara/cliProxy/Services/CliProxyUsage",
) {}
