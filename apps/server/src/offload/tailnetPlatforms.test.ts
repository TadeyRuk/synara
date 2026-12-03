import { describe, expect, it } from "vitest";

import { parseTailnetPlatforms, platformForUrl } from "./tailnetPlatforms.ts";

const STATUS = {
  Self: { DNSName: "macbook-air-m1.tail0000.ts.net.", OS: "macOS" },
  Peer: {
    a: { DNSName: "rukkan-tether.tail0000.ts.net.", OS: "linux" },
    b: { DNSName: "Rukkan.tail0000.ts.net.", OS: "windows" },
    c: { DNSName: "iphone-13.tail0000.ts.net.", OS: "iOS" },
    d: { DNSName: "", OS: "linux" },
    e: { OS: "linux" },
  },
};

describe("parseTailnetPlatforms", () => {
  it("maps each node's MagicDNS name to its OS and skips OSes with no icon", () => {
    expect(Object.fromEntries(parseTailnetPlatforms(STATUS))).toEqual({
      "macbook-air-m1.tail0000.ts.net": "darwin",
      "rukkan-tether.tail0000.ts.net": "linux",
      "rukkan.tail0000.ts.net": "windows",
    });
  });

  it("returns nothing for output that is not a status object", () => {
    expect(parseTailnetPlatforms(null).size).toBe(0);
    expect(parseTailnetPlatforms("linux").size).toBe(0);
    expect(parseTailnetPlatforms({ Peer: null }).size).toBe(0);
  });
});

describe("platformForUrl", () => {
  const platforms = parseTailnetPlatforms(STATUS);

  it("matches a host URL by hostname, ignoring port and case", () => {
    expect(platformForUrl(platforms, "https://Rukkan-Tether.tail0000.ts.net:8446")).toBe("linux");
    expect(platformForUrl(platforms, "https://rukkan.tail0000.ts.net/")).toBe("windows");
  });

  it("is undefined for unknown machines and malformed URLs", () => {
    expect(platformForUrl(platforms, "https://claire.tail0000.ts.net:8445")).toBeUndefined();
    expect(platformForUrl(platforms, "not a url")).toBeUndefined();
  });
});
