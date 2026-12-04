import { describe, expect, it } from "vitest";

import { withCliProxyClientCredential } from "./clientCredential.ts";

const credential = { baseUrl: "http://127.0.0.1:8317", apiKey: "proxy-key" };

describe("withCliProxyClientCredential", () => {
  it("adds the proxy key for an account that points at the proxy without a key", () => {
    const env = withCliProxyClientCredential(
      { CLAUDE_CODE_OAUTH_TOKEN: "subscription", PATH: "/bin" },
      { ANTHROPIC_BASE_URL: "http://localhost:8317/" },
      credential,
    );
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("proxy-key");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/bin");
  });

  it("keeps a key the account supplies itself", () => {
    for (const own of [{ ANTHROPIC_AUTH_TOKEN: "own" }, { ANTHROPIC_API_KEY: "own" }]) {
      const env = withCliProxyClientCredential(
        { ...own },
        { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317", ...own },
        credential,
      );
      expect(env).toEqual(own);
    }
  });

  it("leaves other addresses, accounts without a base URL, and a missing credential alone", () => {
    const base = { PATH: "/bin" };
    expect(
      withCliProxyClientCredential(
        base,
        { ANTHROPIC_BASE_URL: "http://127.0.0.1:9999" },
        credential,
      ),
    ).toEqual(base);
    expect(
      withCliProxyClientCredential(
        base,
        { ANTHROPIC_BASE_URL: "https://api.example.com" },
        credential,
      ),
    ).toEqual(base);
    expect(withCliProxyClientCredential(base, {}, credential)).toEqual(base);
    expect(withCliProxyClientCredential(base, undefined, credential)).toEqual(base);
    expect(
      withCliProxyClientCredential(base, { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" }, null),
    ).toEqual(base);
  });
});
