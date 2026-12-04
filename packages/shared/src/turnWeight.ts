// FILE: turnWeight.ts
// Purpose: A rough estimate of how heavy (expensive in usage-limit terms) a chat's first request
// is, so the load balancer can send heavy work to the account with the most room and small work
// to an account that is already partly used. Pure: no IO, no settings, no provider calls.
// Layer: Shared runtime utility

export type TurnWeight = "light" | "medium" | "heavy";

export interface TurnWeightInput {
  /** The model id the chat will run on, with or without a proxy prefix ("main/claude-opus-5-5"). */
  readonly model: string;
  /** Reasoning effort when the selection carries one ("low", "high", "xhigh", "max", ...). */
  readonly effort?: string | undefined;
  /** The prompt text. */
  readonly promptChars: number;
  readonly attachmentCount?: number | undefined;
  /** Tokens already in the conversation; zero for a new chat. */
  readonly contextTokens?: number | undefined;
  /** The prompt itself, only to spot words that announce a large task. Never stored or logged. */
  readonly prompt?: string | undefined;
}

export interface TurnWeightEstimate {
  readonly weight: TurnWeight;
  /** Unitless: roughly "model price × effort × size". Compare with the thresholds below. */
  readonly score: number;
}

/** Below this score a request is light; at or above HEAVY_SCORE it is heavy. */
export const LIGHT_TURN_SCORE = 4;
export const HEAVY_TURN_SCORE = 10;

// Relative price of a model tier. Unknown ids sit in the middle so they are never ignored.
function modelFactor(model: string): number {
  const id = model.toLowerCase().replace(/^[a-z0-9._-]+\//u, "");
  if (/(haiku|mini|nano|flash|lite|small|fast)/u.test(id)) return 1;
  if (/(opus|ultra|\bpro\b|max|reasoner|-r1|\bo[13]\b)/u.test(id)) return 5;
  if (/sonnet/u.test(id)) return 3;
  return 3;
}

function effortFactor(effort: string | undefined): number {
  switch (effort?.toLowerCase()) {
    case "minimal":
    case "none":
    case "low":
      return 0.5;
    case "high":
      return 1.5;
    case "xhigh":
      return 2;
    case "max":
    case "ultrathink":
      return 2.5;
    default:
      return 1;
  }
}

function sizeFactor(input: TurnWeightInput): number {
  const chars = input.promptChars;
  let factor = chars < 200 ? 1 : chars < 1_500 ? 1.5 : chars < 6_000 ? 2 : 3;
  factor += Math.min(input.attachmentCount ?? 0, 4) * 0.5;
  const context = input.contextTokens ?? 0;
  if (context > 0) factor += Math.min(context / 50_000, 3);
  return factor;
}

// Words that announce work spanning many files or many tool calls, in English only on purpose:
// the estimate is a nudge, and a miss simply falls back to the size of the prompt.
const LARGE_TASK_WORDS =
  /\b(refactor|implement|migrate|rewrite|build|audit|review|investigate|debug|across the (code|repo)|end[- ]to[- ]end|whole (code|repo|project))\b/iu;
const SMALL_TASK_WORDS =
  /\b(typo|rename|what is|what's|explain|why does|how do i|quick question)\b/iu;

/** Estimates a request's weight. A rough sort into three sizes, not a price. */
export function estimateTurnWeight(input: TurnWeightInput): TurnWeightEstimate {
  let score = modelFactor(input.model) * effortFactor(input.effort) * sizeFactor(input);
  if (input.prompt !== undefined) {
    if (LARGE_TASK_WORDS.test(input.prompt)) score *= 1.5;
    else if (input.promptChars < 400 && SMALL_TASK_WORDS.test(input.prompt)) score *= 0.7;
  }
  const rounded = Math.round(score * 10) / 10;
  const weight: TurnWeight =
    rounded >= HEAVY_TURN_SCORE ? "heavy" : rounded < LIGHT_TURN_SCORE ? "light" : "medium";
  return { weight, score: rounded };
}
