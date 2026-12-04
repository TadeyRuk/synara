import { describe, expect, it } from "vitest";

import {
  applyCliProxyModelPrefix,
  readCliProxyModelPrefix,
  stripCliProxyModelPrefix,
  withCliProxySmallModelEnvironment,
} from "./cliProxyModelPrefix.ts";

describe("readCliProxyModelPrefix", () => {
  it("reads a trimmed valid prefix", () => {
    expect(readCliProxyModelPrefix({ CLIPROXY_MODEL_PREFIX: "  main " })).toBe("main");
    expect(readCliProxyModelPrefix({ CLIPROXY_MODEL_PREFIX: "Dev.2_a-b" })).toBe("Dev.2_a-b");
  });

  it("ignores missing, empty and invalid prefixes", () => {
    expect(readCliProxyModelPrefix(undefined)).toBeUndefined();
    expect(readCliProxyModelPrefix({})).toBeUndefined();
    expect(readCliProxyModelPrefix({ CLIPROXY_MODEL_PREFIX: "   " })).toBeUndefined();
    expect(readCliProxyModelPrefix({ CLIPROXY_MODEL_PREFIX: "main/dev" })).toBeUndefined();
    expect(readCliProxyModelPrefix({ CLIPROXY_MODEL_PREFIX: "ma in" })).toBeUndefined();
  });
});

describe("applyCliProxyModelPrefix", () => {
  it("prefixes the model id", () => {
    expect(applyCliProxyModelPrefix("claude-opus-5-5", "main")).toBe("main/claude-opus-5-5");
  });

  it("does not double-prefix", () => {
    expect(applyCliProxyModelPrefix("main/claude-opus-5-5", "main")).toBe("main/claude-opus-5-5");
  });

  it("leaves the id unchanged without a prefix", () => {
    expect(applyCliProxyModelPrefix("claude-opus-5-5", undefined)).toBe("claude-opus-5-5");
    expect(applyCliProxyModelPrefix("claude-opus-5-5", "")).toBe("claude-opus-5-5");
  });
});

describe("stripCliProxyModelPrefix", () => {
  it("removes only the instance prefix", () => {
    expect(stripCliProxyModelPrefix("main/claude-opus-5-5", "main")).toBe("claude-opus-5-5");
    expect(stripCliProxyModelPrefix("dev/claude-opus-5-5", "main")).toBe("dev/claude-opus-5-5");
    expect(stripCliProxyModelPrefix("claude-opus-5-5", undefined)).toBe("claude-opus-5-5");
  });
});

describe("withCliProxySmallModelEnvironment", () => {
  it("returns the environment unchanged without a valid prefix", () => {
    const env = { ANTHROPIC_DEFAULT_HAIKU_MODEL: "x" };
    expect(withCliProxySmallModelEnvironment(env, {}, "claude-haiku-4-5")).toBe(env);
  });

  it("pins background models to the prefix unless the instance sets them", () => {
    expect(
      withCliProxySmallModelEnvironment(
        {
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "own-haiku",
          ANTHROPIC_SMALL_FAST_MODEL: "inherited-small",
        },
        { CLIPROXY_MODEL_PREFIX: "main", ANTHROPIC_DEFAULT_HAIKU_MODEL: "own-haiku" },
        "claude-haiku-4-5",
      ),
    ).toEqual({
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "own-haiku",
      ANTHROPIC_SMALL_FAST_MODEL: "main/inherited-small",
    });
    expect(
      withCliProxySmallModelEnvironment({}, { CLIPROXY_MODEL_PREFIX: "main" }, "claude-haiku-4-5"),
    ).toEqual({
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "main/claude-haiku-4-5",
      ANTHROPIC_SMALL_FAST_MODEL: "main/claude-haiku-4-5",
    });
  });
});
