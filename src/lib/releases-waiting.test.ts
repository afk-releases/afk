import { describe, expect, it } from "vitest";
import { readingUnread, SAYS_READING, stillReading } from "./domain/releases";
import { waitingAnswer } from "./releases-read";
import { FAILED_HEADER } from "./route-timings";

/**
 * How a route answers a look that met no reading (AFK-5438, AFK-8806): a
 * reading under way and a first reading that failed both go as a 200 to a
 * page that asks with `SAYS_READING`, and as a 503 to any other; only the
 * failure carries `FAILED_HEADER`, so route timings count it as one. The
 * failure goes as `ReadingUnread` only to a look that asks with `unread=say`:
 * the release before asks with `reading=say` alone, and reads anything but
 * `StillReading` as the page (AFK-8806's Verify, F1).
 */
const product = { id: "p", name: "Shop" };
const asks = new URLSearchParams(SAYS_READING);
const before = new URLSearchParams("reading=say");
const other = new URLSearchParams();
const unread = readingUnread(product, "2026-11-21T12:01:00.000Z");
const failed = { [FAILED_HEADER]: "unread" };

describe("waitingAnswer", () => {
  it("answers a reading under way as AFK-5438 did, counted as no failure", () => {
    expect(waitingAnswer(stillReading(product), asks)).toEqual({ body: stillReading(product), init: { status: 200 } });
    expect(waitingAnswer(stillReading(product), before)).toEqual({ body: stillReading(product), init: { status: 200 } });
    expect(waitingAnswer(stillReading(product), other)).toEqual({ body: stillReading(product), init: { status: 503 } });
  });

  it("answers a first reading that failed as unread to a look that asks with both keys, marked for route timings", () => {
    expect(SAYS_READING).toContain("unread=say");
    expect(waitingAnswer(unread, asks)).toEqual({ body: unread, init: { status: 200, headers: failed } });
  });

  it("never sends the unread shape to a look with only reading=say, as the release before sends, nor to any other", () => {
    expect(waitingAnswer(unread, before)).toEqual({ body: { reading: true, productId: "p", productName: "Shop" }, init: { status: 200, headers: failed } });
    expect(waitingAnswer(unread, other)).toEqual({ body: { reading: true, productId: "p", productName: "Shop" }, init: { status: 503, headers: failed } });
  });

  it("leaves a reading to answer as any 200 does", () => {
    const payload = { productId: "p", productName: "Shop", groups: [] };
    expect(waitingAnswer(payload, asks)).toEqual({ body: payload, init: undefined });
  });
});
