// FILE: cliProxyUsage.logic.ts
// Purpose: Pure rules for showing the CLI proxy's accounts: usage level, busiest-first order,
//          folding long lists, provider names and glyph choice, reset labels, and merging the
//          proxy's accounts into the usage popover's per-provider sections.
// Layer: Settings / usage presentation logic (no React)

import {
  PROVIDER_DISPLAY_NAMES,
  type CliProxyAccount,
  type CliProxyAccountState,
  type CliProxyProviderGroup,
  type CliProxyStatus,
  type ProviderKind,
  type ServerGetCliProxyUsageResult,
  type ServerProviderUsageLimit,
} from "@synara/contracts";

import type { TimestampFormat } from "~/appSettings";
import { formatShortTimestamp } from "~/timestampFormat";

/** The Accounts page's `account` value that opens the proxy instead of a provider account. */
export const CLI_PROXY_ACCOUNT_ID = "cli-proxy";

/** Below this the line is green, from here yellow. */
export const USAGE_WARN_PERCENT = 60;
/** From here the line is red. */
export const USAGE_HIGH_PERCENT = 85;
/** Rows a popover section shows before the rest fold into "N more". */
export const USAGE_SECTION_FOLD_LIMIT = 3;

const FIVE_HOUR_MINS = 300;
const WEEK_MINS = 10_080;

export type UsageLevel = "ok" | "warn" | "high";

export function usageLevel(percent: number): UsageLevel {
  if (percent >= USAGE_HIGH_PERCENT) return "high";
  if (percent >= USAGE_WARN_PERCENT) return "warn";
  return "ok";
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

export interface UsageGaugeValue {
  readonly percent: number;
  /** ISO time the window resets, when the source reports it. */
  readonly resetsAt?: string | undefined;
}

/** One window the account actually reported. Rows draw these, not a fixed 5h-and-week pair. */
export interface AccountGauge {
  /** The limit's own window name. */
  readonly window: string;
  /** Canonical short name: "5h", "Weekly", "Credits", or the provider's own window. */
  readonly label: string;
  readonly percent: number;
  readonly resetsAt?: string | undefined;
}

function toGauge(limit: ServerProviderUsageLimit | undefined): UsageGaugeValue | null {
  if (!limit || limit.usedPercent === undefined) return null;
  return { percent: clampPercent(limit.usedPercent), resetsAt: limit.resetsAt };
}

function isFiveHourLimit(limit: ServerProviderUsageLimit): boolean {
  return limit.windowDurationMins === FIVE_HOUR_MINS || limit.window === "5h";
}

function isWeekLimit(limit: ServerProviderUsageLimit): boolean {
  return (
    limit.windowDurationMins === WEEK_MINS || limit.window === "7d" || limit.window === "Weekly"
  );
}

function gaugeLabel(limit: ServerProviderUsageLimit): string {
  if (isFiveHourLimit(limit)) return "5h";
  if (isWeekLimit(limit)) return "Weekly";
  if (limit.window.toLowerCase() === "credits") return "Credits";
  return limit.window;
}

/**
 * Every window the account reported, in the order it reported them. An account with only a
 * weekly or credits window gets that one line; an account that reported nothing gets none.
 */
export function accountGauges(
  account: Pick<CliProxyAccount, "limits">,
): ReadonlyArray<AccountGauge> {
  const gauges: AccountGauge[] = [];
  for (const limit of account.limits) {
    const gauge = toGauge(limit);
    if (!gauge) continue;
    gauges.push({
      window: limit.window,
      label: gaugeLabel(limit),
      percent: gauge.percent,
      ...(gauge.resetsAt !== undefined ? { resetsAt: gauge.resetsAt } : {}),
    });
  }
  return gauges;
}

/** Usage rows already derived for one of Synara's own accounts, as the limits the proxy uses. */
export function limitsFromRateLimitRows(
  rows: ReadonlyArray<{
    readonly label: string;
    readonly remainingPercent: number;
    readonly resetsAt?: string | undefined;
    readonly windowDurationMins?: number | undefined;
  }>,
): ReadonlyArray<ServerProviderUsageLimit> {
  return rows.map((row) => ({
    window: row.label,
    usedPercent: clampPercent(100 - row.remainingPercent),
    ...(row.resetsAt ? { resetsAt: row.resetsAt } : {}),
    ...(row.windowDurationMins !== undefined ? { windowDurationMins: row.windowDurationMins } : {}),
  }));
}

/** The tightest window across everything the account reports; null when it reports nothing. */
export function peakPercent(account: Pick<CliProxyAccount, "limits">): number | null {
  let peak: number | null = null;
  for (const limit of account.limits) {
    if (limit.usedPercent === undefined) continue;
    const percent = clampPercent(limit.usedPercent);
    if (peak === null || percent > peak) peak = percent;
  }
  return peak;
}

/** Busiest first so folding never hides the account about to run out; unused ones last. */
export function sortBusiestFirst<T extends { readonly peak: number | null }>(
  rows: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return rows
    .map((row, index) => ({ row, index }))
    .toSorted((a, b) => {
      const left = a.row.peak ?? -1;
      const right = b.row.peak ?? -1;
      return right - left || a.index - b.index;
    })
    .map(({ row }) => row);
}

export interface FoldedRows<T> {
  readonly shown: ReadonlyArray<T>;
  readonly hiddenCount: number;
}

/** First `limit` rows, and how many more are behind the disclosure. */
export function foldRows<T>(
  rows: ReadonlyArray<T>,
  limit: number = USAGE_SECTION_FOLD_LIMIT,
): FoldedRows<T> {
  return { shown: rows.slice(0, limit), hiddenCount: Math.max(0, rows.length - limit) };
}

// --- Provider presentation -----------------------------------------------------------------

function titleCase(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length === 0 ? raw : trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export interface CliProxyProviderPresentation {
  readonly name: string;
  /** Synara's own glyph when the proxy's provider maps to one; otherwise the generic chip. */
  readonly providerKind: ProviderKind | null;
}

/** Display name and glyph source; an unknown provider gets a title-cased name and a chip. */
export function cliProxyProviderPresentation(
  group: Pick<CliProxyProviderGroup, "provider" | "providerKind">,
): CliProxyProviderPresentation {
  if (group.providerKind) {
    return { name: PROVIDER_DISPLAY_NAMES[group.providerKind], providerKind: group.providerKind };
  }
  return { name: titleCase(group.provider), providerKind: null };
}

// --- Summary -------------------------------------------------------------------------------

export function countCliProxyAccounts(providers: ReadonlyArray<CliProxyProviderGroup>): number {
  return providers.reduce((total, group) => total + group.accounts.length, 0);
}

export type CliProxySummaryKind = "off" | "connected" | "needs-key" | "unreachable" | "error";

export function cliProxySummaryKind(
  enabled: boolean,
  status: CliProxyStatus | undefined,
): CliProxySummaryKind {
  if (!enabled || status === "disabled") return "off";
  switch (status) {
    case "ok":
      return "connected";
    case "needs-key":
      return "needs-key";
    case "unreachable":
      return "unreachable";
    case "error":
      return "error";
    default:
      // Not answered yet: nothing to claim either way.
      return "off";
  }
}

/** True once the proxy answered and holds at least one account. */
export function hasCliProxyAccounts(result: ServerGetCliProxyUsageResult | undefined): boolean {
  return result?.status === "ok" && countCliProxyAccounts(result.providers) > 0;
}

// --- Account state -------------------------------------------------------------------------

export type CliProxyStateIcon = "bolt" | "pause" | "sparkle" | "warning" | "minus" | "key";

export const CLI_PROXY_STATE_ICON: Readonly<Record<CliProxyAccountState, CliProxyStateIcon>> = {
  serving: "bolt",
  ready: "pause", // standing by
  unused: "sparkle",
  limited: "warning",
  disabled: "minus",
  "needs-sign-in": "key",
};

// --- Reset label ---------------------------------------------------------------------------

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** The reset time in the user's timestamp format: "3:30 PM" today, "Tue 3:30 PM" on another
 *  day; empty for a missing time. */
export function formatCliProxyReset(
  resetsAt: string | undefined,
  timestampFormat: TimestampFormat,
  now: Date = new Date(),
  locale?: string,
): string {
  if (!resetsAt) return "";
  const at = new Date(resetsAt);
  if (Number.isNaN(at.getTime())) return "";
  const time = formatShortTimestamp(resetsAt, timestampFormat, locale);
  if (isSameLocalDay(at, now)) return time;
  return `${at.toLocaleDateString(locale, { weekday: "short" })} ${time}`;
}

// --- Merging into the usage popover --------------------------------------------------------

/** What the popover needs from one of Synara's own accounts. */
export interface UsagePopoverOwnAccount {
  readonly id: string;
  readonly name: string;
  readonly providerKind: ProviderKind;
  readonly limits: ReadonlyArray<ServerProviderUsageLimit>;
}

export interface UsagePopoverRow {
  readonly id: string;
  readonly name: string;
  readonly source: "own" | "proxy";
  readonly state: CliProxyAccountState | null;
  readonly gauges: ReadonlyArray<AccountGauge>;
  readonly peak: number | null;
}

export interface UsagePopoverSection {
  readonly key: string;
  readonly name: string;
  readonly providerKind: ProviderKind | null;
  readonly rows: ReadonlyArray<UsagePopoverRow>;
}

/**
 * One section per provider. Proxy accounts join the section of their Synara provider; a proxy
 * provider with no Synara counterpart gets its own. Rows are busiest first.
 */
export function buildUsagePopoverSections(input: {
  readonly own: ReadonlyArray<UsagePopoverOwnAccount>;
  readonly proxy: ReadonlyArray<CliProxyProviderGroup>;
}): ReadonlyArray<UsagePopoverSection> {
  const order: string[] = [];
  const sections = new Map<
    string,
    { name: string; providerKind: ProviderKind | null; rows: UsagePopoverRow[] }
  >();
  const sectionFor = (key: string, name: string, providerKind: ProviderKind | null) => {
    let section = sections.get(key);
    if (!section) {
      section = { name, providerKind, rows: [] };
      sections.set(key, section);
      order.push(key);
    }
    return section;
  };

  for (const account of input.own) {
    sectionFor(
      account.providerKind,
      PROVIDER_DISPLAY_NAMES[account.providerKind],
      account.providerKind,
    ).rows.push({
      id: `own:${account.id}`,
      name: account.name,
      source: "own",
      state: null,
      gauges: accountGauges(account),
      peak: peakPercent(account),
    });
  }
  for (const group of input.proxy) {
    const presentation = cliProxyProviderPresentation(group);
    const section = sectionFor(
      presentation.providerKind ?? `proxy:${group.provider}`,
      presentation.name,
      presentation.providerKind,
    );
    for (const account of group.accounts) {
      section.rows.push({
        id: `proxy:${group.provider}:${account.id}`,
        name: account.label,
        source: "proxy",
        state: account.state,
        gauges: accountGauges(account),
        peak: peakPercent(account),
      });
    }
  }

  return order.flatMap((key) => {
    const section = sections.get(key);
    return section
      ? [
          {
            key,
            name: section.name,
            providerKind: section.providerKind,
            rows: sortBusiestFirst(section.rows),
          },
        ]
      : [];
  });
}
