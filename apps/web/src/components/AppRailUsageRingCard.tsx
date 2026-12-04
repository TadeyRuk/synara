// FILE: AppRailUsageRingCard.tsx
// Purpose: The look of one app rail usage ring: remaining-quota tracks around a glyph, and the
//          hover card above it with a header, the outer/inner legend and the caller's details.
// Layer: App shell presentation
// Exports: AppRailUsageRingCard, shared by Synara's own accounts and the CLI proxy's accounts.

import type { ReactNode } from "react";

import { useTranslation } from "~/i18n";
import { rateLimitWindowDisplayLabel } from "~/lib/rateLimits";
import { cn } from "~/lib/utils";

import { appRailButtonClassName } from "./AppRail";
import {
  railUsageRingTone,
  type RailUsageRingRow,
  type RailUsageRingTone,
} from "./AppRailUsage.logic";
import {
  SIDEBAR_HOVER_CARD_POPUP_PROPS,
  SIDEBAR_HOVER_CARD_SURFACE_CLASS_NAME,
  SIDEBAR_HOVER_CARD_TRIGGER_PROPS,
} from "./sidebarHoverCardStyles";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "./ui/preview-card";
import { StatusChip } from "./ui/status-chip";

// Every ring uses the same scale, so its colour alone says how much is left.
const RING_TONE_CLASS_NAME: Record<RailUsageRingTone, { stroke: string; dot: string }> = {
  healthy: { stroke: "stroke-emerald-500", dot: "bg-emerald-500" },
  fair: { stroke: "stroke-yellow-500", dot: "bg-yellow-500" },
  low: { stroke: "stroke-orange-500", dot: "bg-orange-500" },
  critical: { stroke: "stroke-red-500", dot: "bg-red-500" },
};

// Geometry in px inside the rail's 36px button. Two tracks take a larger box, thinner
// strokes and a smaller glyph, so the tracks keep a 2.25px gap and the glyph clears the
// inner one.
const SINGLE_RING = { size: 28, stroke: 2.5, svgClassName: "size-7", iconClassName: "size-3.5" };
const DOUBLE_RING = { size: 34, stroke: 2.25, svgClassName: "size-8.5", iconClassName: "size-3" };
const RING_SPACING = 4.5;

export function AppRailUsageRingCard({
  rows,
  ariaLabel,
  onClick,
  glyph,
  header,
  children,
}: {
  /** The tracks to draw, outermost first; none draws one empty track. */
  rows: ReadonlyArray<RailUsageRingRow>;
  ariaLabel: string;
  onClick: () => void;
  /** The provider glyph and its marks, laid out inside a box sized for the ring. */
  glyph: ReactNode;
  /** The card's first line. */
  header: ReactNode;
  /** The card's details below the legend. */
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const rings = rows.map((row) => ({
    row,
    tone: RING_TONE_CLASS_NAME[railUsageRingTone(row.remainingPercent)],
  }));
  const ring = rings.length > 1 ? DOUBLE_RING : SINGLE_RING;
  const outerRadius = (ring.size - ring.stroke) / 2;

  return (
    <PreviewCard>
      <PreviewCardTrigger
        {...SIDEBAR_HOVER_CARD_TRIGGER_PROPS}
        render={
          <button
            type="button"
            aria-label={ariaLabel}
            className={cn(
              appRailButtonClassName(false),
              "relative flex shrink-0 items-center justify-center",
            )}
            onClick={onClick}
          />
        }
      >
        <svg
          viewBox={`0 0 ${ring.size} ${ring.size}`}
          className={cn("-rotate-90", ring.svgClassName)}
          fill="none"
          aria-hidden
        >
          {rings.length === 0 ? (
            <circle
              cx={ring.size / 2}
              cy={ring.size / 2}
              r={outerRadius}
              strokeWidth={ring.stroke}
              className="stroke-current opacity-15"
            />
          ) : null}
          {rings.map(({ row, tone }, index) => (
            <g key={row.id}>
              <circle
                cx={ring.size / 2}
                cy={ring.size / 2}
                r={outerRadius - index * RING_SPACING}
                strokeWidth={ring.stroke}
                className="stroke-current opacity-15"
              />
              {row.remainingPercent > 0 ? (
                <circle
                  cx={ring.size / 2}
                  cy={ring.size / 2}
                  r={outerRadius - index * RING_SPACING}
                  strokeWidth={ring.stroke}
                  strokeLinecap="round"
                  pathLength={100}
                  strokeDasharray={`${row.remainingPercent} 100`}
                  className={cn(
                    "transition-[stroke-dasharray] duration-500 motion-reduce:transition-none",
                    tone.stroke,
                  )}
                />
              ) : null}
            </g>
          ))}
        </svg>
        <span className={cn("absolute flex", ring.iconClassName)}>{glyph}</span>
      </PreviewCardTrigger>
      <PreviewCardPopup
        {...SIDEBAR_HOVER_CARD_POPUP_PROPS}
        // The rings sit at the rail's foot, so the card grows upward from them.
        align="end"
        sideOffset={6}
        className={SIDEBAR_HOVER_CARD_SURFACE_CLASS_NAME}
      >
        <div className="space-y-2 p-2.5">
          {header}
          {rings.length > 1 ? (
            <div className="flex items-center gap-3 text-muted-foreground">
              {rings.map(({ row, tone }, index) => (
                <StatusChip key={row.id} dotClassName={tone.dot}>
                  {rateLimitWindowDisplayLabel(row.label, t)} ·{" "}
                  {index === 0 ? t("common:outer") : t("common:inner")}
                </StatusChip>
              ))}
            </div>
          ) : null}
          {children}
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}
