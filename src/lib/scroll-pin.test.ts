// The rule that decides whether a transcript is following its own bottom.
// It is invisible when it breaks — a session that opened in the middle looks
// like a session you had scrolled, and nobody files that — so each movement
// it distinguishes is asserted here rather than left to a reading of the
// handler. AFK-15 is the catch-up: a downward move that lands short of the
// end is the panel's own, reported a frame late against geometry that has
// grown since, and it must not turn the pin off. AFK-9618 is the turn's end
// in WebKit: a move up that layout made, read after the content grew again,
// must not turn it off either.

import { describe, expect, it } from "vitest";
import { atEnd, nextPinned, PIN_SLACK } from "@/lib/scroll-pin";

/** A scroller 700px tall over `height` of content, resting at `top`. */
function view(top: number, height: number, clientHeight = 700) {
  return { scrollTop: top, scrollHeight: height, clientHeight };
}

const nobody = { person: false, resized: false };
const person = { person: true, resized: false };

describe("nextPinned", () => {
  it("pins whatever it was, once the end is in reach", () => {
    expect(nextPinned(false, view(0, 10000), view(9300, 10000), nobody)).toBe(true);
    expect(nextPinned(true, view(0, 10000), view(9300, 10000), person)).toBe(true);
  });

  it("counts the last PIN_SLACK pixels as the end", () => {
    const bottom = 10000 - 700;
    expect(nextPinned(false, view(0, 10000), view(bottom - (PIN_SLACK - 1), 10000), nobody)).toBe(true);
    expect(nextPinned(false, view(0, 10000), view(bottom - PIN_SLACK, 10000), nobody)).toBe(false);
  });

  it("unpins when a person moves up, away from the end", () => {
    expect(nextPinned(true, view(9300, 10000), view(4000, 10000), person)).toBe(false);
  });

  it("unpins on a person's move up even while the content changes size", () => {
    expect(nextPinned(true, view(9300, 10000), view(4000, 10400), { person: true, resized: true })).toBe(false);
  });

  it("keeps the pin through a layout move up: the content shrank, then grew before the event", () => {
    // AFK-9618's trace: the shrink clamped 7332 to 6816, and the event was
    // read once the growth had laid out, 452px short of the end.
    expect(nextPinned(true, view(7332, 8032), view(6816, 7968), nobody)).toBe(true);
  });

  it("keeps the pin through a layout move up the observer saw, though the size came back", () => {
    expect(nextPinned(true, view(7332, 8032), view(6816, 8032), { person: false, resized: true })).toBe(true);
  });

  it("keeps the pin through a layout move up when the scroller itself was resized", () => {
    expect(nextPinned(true, view(7332, 8032), view(6816, 8032, 650), nobody)).toBe(true);
  });

  it("leaves an unpinned reader unpinned through a layout move up", () => {
    expect(nextPinned(false, view(4000, 10000), view(3800, 9800), nobody)).toBe(false);
  });

  it("unpins on a move up with neither input nor a change in size, as find-in-page makes", () => {
    expect(nextPinned(true, view(9300, 10000), view(8800, 10000), nobody)).toBe(false);
  });

  it("keeps the pin through a catch-up that lands short of a moved end", () => {
    // The panel wrote 6116 when the content was 6802 tall; by the time the
    // event arrives replay has grown it to 15311, so the gap reads 8509.
    // Downward, though — nobody walked away.
    expect(nextPinned(true, view(3000, 6802), view(6116, 15311), nobody)).toBe(true);
  });

  it("leaves an unpinned reader unpinned when content grows below them", () => {
    expect(nextPinned(false, view(4000, 10000), view(4000, 15311), nobody)).toBe(false);
  });

  it("leaves an unpinned reader unpinned on a person's move down that lands short", () => {
    expect(nextPinned(false, view(4000, 10000), view(6000, 10000), person)).toBe(false);
  });
});

describe("atEnd", () => {
  it("reads the last PIN_SLACK pixels as the end", () => {
    expect(atEnd(view(9300 - (PIN_SLACK - 1), 10000))).toBe(true);
    expect(atEnd(view(9300 - PIN_SLACK, 10000))).toBe(false);
  });
});
