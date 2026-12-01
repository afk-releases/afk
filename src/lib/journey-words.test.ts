// AFK-3732. A journey's first recording reads as the first, never as a
// change: the Inbox row, and the words the pane and the page take, read
// reasons stored before the change the same way.

import { describe, expect, it } from "vitest";
import { journeyItem } from "./inbox/looks";
import { reasonLine } from "./journey-changes";
import { NEVER_RECORDED, recordedLine, recordedTail, recordedWhy } from "./journey-words";

const product = { id: "p1", name: "fixture" };
const row = (reasons: string[]) =>
  journeyItem({ journeyId: "j1", ref: "FIX-12", title: "Pay by card", recording: "r1", durationMs: 1000, reasons }, product, "2026-11-17T08:00:00.000Z").snippet;

describe("a recording's reasons in words", () => {
  it("knows the recorder's never-recorded line", () => {
    expect(reasonLine({ kind: "never-recorded" })).toBe(NEVER_RECORDED);
    expect(recordedWhy(["it has never been recorded"])).toEqual({ first: true });
  });

  it("reads a first recording as the first in the Inbox row and a caption", () => {
    expect(row([NEVER_RECORDED])).toBe("Recorded for the first time");
    expect(recordedTail([NEVER_RECORDED])).toBe(", for the first time");
  });

  it("keeps a changed journey's reasons, the recorder's own included", () => {
    expect(row(["FIX-106 landed", reasonLine({ kind: "recorder" })])).toBe("Recorded after FIX-106 landed; afk's recorder changed");
    expect(recordedTail(["FIX-106 landed"])).toBe(", after FIX-106 landed");
    expect(recordedWhy(["FIX-106 landed"])).toEqual({ first: false, after: "FIX-106 landed" });
  });

  it("says nothing of why where no reason is stored", () => {
    expect(row([])).toBe("Recorded for you to accept");
    expect(recordedLine([])).toBeNull();
    expect(recordedTail([])).toBe("");
  });
});
