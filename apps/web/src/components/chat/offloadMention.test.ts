import { describe, expect, it } from "vitest";

import { mayMentionMachine, parseOffloadMention } from "./offloadMention";

const machines = [
  { id: "rukkan", label: "rukkan" },
  { id: "claire", label: "Claire" },
];
const parse = (text: string) => {
  const found = parseOffloadMention(text, machines);
  return found ? [found.machine.id, found.task] : null;
};

describe("parseOffloadMention", () => {
  it("takes a machine at the start or end of the message", () => {
    expect(parse("@claire fix the tests")).toEqual(["claire", "fix the tests"]);
    expect(parse("@Rukkan: fix\nboth")).toEqual(["rukkan", "fix\nboth"]);
    expect(parse("fix the tests @claire.")).toEqual(["claire", "fix the tests"]);
    expect(parse("@claire ")).toEqual(["claire", ""]);
  });
  it("leaves every other message alone", () => {
    for (const text of [
      "why is @claire offline today",
      "@clairedelune hi",
      "@claire/notes.md summarize",
      "@src/index.ts explain",
      "mail me@claire",
      "claire fix it",
    ])
      expect(parse(text)).toBeNull();
    expect(mayMentionMachine("fix the tests")).toBe(false);
    expect(mayMentionMachine("fix the tests @claire ")).toBe(true);
  });
});
