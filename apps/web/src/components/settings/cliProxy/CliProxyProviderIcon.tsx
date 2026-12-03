// FILE: CliProxyProviderIcon.tsx
// Purpose: A CLI proxy provider's glyph: Synara's own when the provider maps to one, else a chip.
// Layer: Settings / usage UI

import type { CliProxyProviderGroup } from "@synara/contracts";

import { ChipIcon } from "~/lib/icons";

import { ProviderIcon } from "../../ProviderIcon";
import { cliProxyProviderPresentation } from "./cliProxyUsage.logic";

export function CliProxyProviderIcon({
  group,
  className,
}: {
  group: Pick<CliProxyProviderGroup, "provider" | "providerKind">;
  className?: string | undefined;
}) {
  const { providerKind } = cliProxyProviderPresentation(group);
  return providerKind ? (
    <ProviderIcon provider={providerKind} className={className} />
  ) : (
    <ChipIcon className={className} aria-hidden />
  );
}
