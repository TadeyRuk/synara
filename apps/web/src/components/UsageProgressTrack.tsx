// FILE: UsageProgressTrack.tsx
// Purpose: Shared remaining-quota progress track with an optional expected-pace marker.
// Used by Settings and compact picker usage views so marker placement stays consistent.

import { cn } from "~/lib/utils";

import { usageLevel, type UsageLevel } from "./settings/cliProxy/cliProxyUsage.logic";

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

export function UsageProgressTrack({
  label,
  remainingPercent,
  markerPercent,
  className,
  fillClassName,
  markerClassName,
  markerGapClassName: markerGapClassNameProp,
}: {
  label: string;
  remainingPercent: number;
  markerPercent?: number | null | undefined;
  className?: string | undefined;
  fillClassName: string;
  markerClassName: string;
  markerGapClassName?: string | undefined;
}) {
  const markerGapClassName = markerGapClassNameProp ?? "bg-background";
  const clamped = clampPercent(remainingPercent);
  const marker =
    markerPercent === null || markerPercent === undefined ? null : clampPercent(markerPercent);
  const showMarker = marker !== null && clamped > 0 && clamped < 100;

  return (
    <div
      className={cn("relative h-2 w-full overflow-hidden rounded-full bg-muted", className)}
      role="progressbar"
      aria-valuenow={Math.round(clamped)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
    >
      <div
        className={cn("h-full rounded-full transition-[width] duration-500", fillClassName)}
        style={{ width: `${clamped}%` }}
      />
      {showMarker ? (
        <div
          className={cn(
            "absolute inset-y-0 z-10 flex w-2 -translate-x-1/2 items-center justify-center",
            markerGapClassName,
          )}
          style={{ left: `${marker}%` }}
          aria-hidden
        >
          <span className={cn("h-full w-0.5 rounded-full shadow-sm", markerClassName)} />
        </div>
      ) : null}
    </div>
  );
}

// The only colour on the CLI proxy surfaces: how much of a window is used.
const USAGE_LEVEL_FILL_CLASS_NAME: Record<UsageLevel, string> = {
  ok: "bg-success",
  warn: "bg-warning",
  high: "bg-destructive",
};

/**
 * Thin "used" line for one usage window: green below 60%, yellow to 85%, red above. `percent`
 * is the share used (the track is drawn by {@link UsageProgressTrack}, whose width prop is
 * simply the filled share). Without a value it draws the empty track.
 */
export function UsageLineGauge({
  label,
  percent,
  className,
}: {
  label: string;
  percent: number | null | undefined;
  className?: string | undefined;
}) {
  const hasValue = percent !== null && percent !== undefined;
  return (
    <UsageProgressTrack
      label={label}
      remainingPercent={hasValue ? percent : 0}
      className={cn("h-1 bg-muted", className)}
      fillClassName={hasValue ? USAGE_LEVEL_FILL_CLASS_NAME[usageLevel(percent)] : "bg-transparent"}
      markerClassName=""
    />
  );
}
