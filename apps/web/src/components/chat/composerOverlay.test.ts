import { describe, expect, it } from "vitest";

import { composerOverlayScrollClipVars, composerTranscriptBottomInsetPx } from "./composerOverlay";

describe("composer overlay scroll clip", () => {
  it("does not clip a transcript without a composer inset", () => {
    expect(composerOverlayScrollClipVars(0)).toBeNull();
  });

  it("clips the transcript at the composer's top edge", () => {
    const insetPx = composerTranscriptBottomInsetPx(140);
    expect(composerOverlayScrollClipVars(insetPx)).toEqual({ "--scroll-edge-clip-b": "140px" });
  });
});
