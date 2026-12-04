import { describe, expect, it } from "vitest";

import { estimateTurnWeight } from "./turnWeight.ts";

describe("estimateTurnWeight", () => {
  it("calls a short question on a small model light", () => {
    expect(
      estimateTurnWeight({ model: "claude-haiku-5-5", promptChars: 40, prompt: "what is a monad" }),
    ).toEqual({ weight: "light", score: 0.7 });
  });

  it("calls a large task on a top model at high effort heavy", () => {
    const estimate = estimateTurnWeight({
      model: "claude-opus-5-5",
      effort: "high",
      promptChars: 2_000,
      prompt: "refactor the auth module",
    });
    expect(estimate.weight).toBe("heavy");
  });

  it("puts an ordinary request in the middle", () => {
    expect(estimateTurnWeight({ model: "claude-sonnet-5-5", promptChars: 300 }).weight).toBe(
      "medium",
    );
  });

  it("ignores a proxy prefix on the model id", () => {
    expect(estimateTurnWeight({ model: "main/claude-opus-5-5", promptChars: 100 })).toEqual(
      estimateTurnWeight({ model: "claude-opus-5-5", promptChars: 100 }),
    );
  });

  it("grows with attachments and existing context, and shrinks with low effort", () => {
    const base = estimateTurnWeight({ model: "claude-sonnet-5-5", promptChars: 100 }).score;
    expect(
      estimateTurnWeight({ model: "claude-sonnet-5-5", promptChars: 100, attachmentCount: 2 })
        .score,
    ).toBeGreaterThan(base);
    expect(
      estimateTurnWeight({ model: "claude-sonnet-5-5", promptChars: 100, contextTokens: 100_000 })
        .score,
    ).toBeGreaterThan(base);
    expect(
      estimateTurnWeight({ model: "claude-sonnet-5-5", promptChars: 100, effort: "low" }).score,
    ).toBeLessThan(base);
  });

  it("treats an unknown model as mid-priced", () => {
    expect(estimateTurnWeight({ model: "something-new", promptChars: 100 }).score).toBe(3);
  });
});
