import { cn } from "~/lib/utils";
import { SIDEBAR_CHILD_STEM_CLASS_NAME } from "../sidebarRowStyles";

/** Length of the arrowhead, from its tip back to where its two strokes open. */
const ARROWHEAD_PX = 4;

/**
 * The branch from a parent's stem into one child row: ├→ for a middle child, └→ for the
 * last. The stem drops at `fromPx`, turns at the row's first-line centre (`middle`), and
 * ends in an arrowhead whose tip sits at `toPx`, just before the child's glyph.
 */
export function SidebarChildBranch({
  fromPx,
  toPx,
  isLast,
  middle,
}: {
  fromPx: number;
  toPx: number;
  isLast: boolean;
  /** CSS length from the row's top to its first-line centre. */
  middle: string;
}) {
  // The line runs into the arrowhead's tip so the two read as one stroke.
  const lineWidthPx = Math.max(0, toPx - fromPx - 1);
  return (
    <>
      {isLast ? (
        <span
          aria-hidden="true"
          className={cn(SIDEBAR_CHILD_STEM_CLASS_NAME, "-top-px rounded-bl-md border-b border-l")}
          style={{ left: fromPx, width: lineWidthPx, height: `calc(${middle} + 1px)` }}
        />
      ) : (
        <>
          <span
            aria-hidden="true"
            className={cn(SIDEBAR_CHILD_STEM_CLASS_NAME, "-inset-y-px border-l")}
            style={{ left: fromPx }}
          />
          <span
            aria-hidden="true"
            className={cn(SIDEBAR_CHILD_STEM_CLASS_NAME, "h-0 border-b")}
            style={{ left: fromPx, width: lineWidthPx, top: `calc(${middle} - 1px)` }}
          />
        </>
      )}
      <svg
        aria-hidden="true"
        data-testid="sidebar-child-arrowhead"
        className="pointer-events-none absolute z-10 text-foreground/14"
        style={{ left: toPx - ARROWHEAD_PX, top: `calc(${middle} - 4.5px)` }}
        width={ARROWHEAD_PX + 1}
        height={8}
        viewBox={`0 0 ${ARROWHEAD_PX + 1} 8`}
      >
        <path
          d={`M0.5 0.5 L${ARROWHEAD_PX} 4 L0.5 7.5`}
          fill="none"
          stroke="currentColor"
          strokeWidth={1}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </>
  );
}
