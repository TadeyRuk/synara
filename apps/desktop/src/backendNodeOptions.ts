// FILE: backendNodeOptions.ts
// Purpose: Builds Node runtime arguments for the packaged desktop backend child.
// Layer: Desktop process startup helper
// Exports: backend heap limit and process-local Node argument helpers.

const MB = 1024 * 1024;
const DEFAULT_BACKEND_HEAP_FRACTION = 0.25;
const MIN_BACKEND_OLD_SPACE_MB = 3072;
const MAX_BACKEND_OLD_SPACE_MB = 8192;
// Explicit overrides get wider latitude than the computed default, but are still
// clamped: a typo like "64" must not give the backend a heap it cannot boot with.
const MIN_CONFIGURED_OLD_SPACE_MB = 1024;
const MAX_CONFIGURED_OLD_SPACE_MB = 32768;
// Small machines: V8 otherwise commits far more young-generation space than the idle server uses.
const SMALL_MEMORY_BYTES = 16 * 1024 * MB;
const SMALL_MACHINE_SEMI_SPACE_MB = 8;
const SEMI_SPACE_FLAG_PATTERN = /(?:^|\s)--max[-_]semi[-_]space[-_]size(?:=|\s|$)/;
const OLD_SPACE_FLAG_PATTERN = /(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s|$)/;

function parseConfiguredOldSpaceMb(value: string | null | undefined): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return Math.min(MAX_CONFIGURED_OLD_SPACE_MB, Math.max(MIN_CONFIGURED_OLD_SPACE_MB, parsed));
}

export function resolveBackendMaxOldSpaceMb(input: {
  readonly configuredMb?: string | null | undefined;
  readonly totalMemoryBytes: number;
}): number {
  const configuredMb = parseConfiguredOldSpaceMb(input.configuredMb);
  if (configuredMb !== null) {
    return configuredMb;
  }

  const totalMemoryMb = Math.max(0, Math.floor(input.totalMemoryBytes / MB));
  const targetMb = Math.floor(totalMemoryMb * DEFAULT_BACKEND_HEAP_FRACTION);
  return Math.min(MAX_BACKEND_OLD_SPACE_MB, Math.max(MIN_BACKEND_OLD_SPACE_MB, targetMb));
}

// Keeps desktop backend heap room proportional to the host without changing inherited env.
export function withBackendHeapLimitArg(
  nodeOptions: string | undefined,
  maxOldSpaceMb: number,
): string[] {
  const existingOptions = nodeOptions?.trim() ?? "";
  if (OLD_SPACE_FLAG_PATTERN.test(existingOptions)) {
    return [];
  }

  return [`--max-old-space-size=${maxOldSpaceMb}`];
}

export function resolveBackendNodeArgs(input: {
  readonly configuredMaxOldSpaceMb?: string | null | undefined;
  readonly existingNodeOptions?: string | undefined;
  readonly totalMemoryBytes: number;
}): string[] {
  const heapArgs = withBackendHeapLimitArg(
    input.existingNodeOptions,
    resolveBackendMaxOldSpaceMb({
      configuredMb: input.configuredMaxOldSpaceMb,
      totalMemoryBytes: input.totalMemoryBytes,
    }),
  );
  const keepsDefaultYoungGeneration =
    input.totalMemoryBytes > SMALL_MEMORY_BYTES ||
    SEMI_SPACE_FLAG_PATTERN.test(input.existingNodeOptions ?? "");
  return keepsDefaultYoungGeneration
    ? heapArgs
    : [...heapArgs, `--max-semi-space-size=${SMALL_MACHINE_SEMI_SPACE_MB}`];
}
