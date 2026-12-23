import { describe, expect, it } from "vitest";
import { blobCutter } from "./read";

/**
 * How the suite reach reading cuts `git cat-file --batch`'s output as it
 * streams (AFK-14849): each blob whole, whatever chunks git's pipe hands it
 * in, so the hub holds one blob at a time rather than the tree.
 */

/** cat-file's answer for each blob: its header, its text and a newline, or `missing`. */
const answer = (blobs: [string, string | null][]) => blobs.map(([id, text]) => (text === null ? `${id} missing\n` : `${id} blob ${Buffer.byteLength(text)}\n${text}\n`)).join("");

describe("cutting git cat-file's streamed output (AFK-14849)", () => {
  it("reads each blob whole however the chunks split its header or its text, a missing one as nothing", () => {
    const blobs: [string, string | null][] = [
      ["a1", 'import { x } from "./x";\n'],
      ["b2", null],
      ["c3", "export const é = 1;\n\nlines\n"],
      ["d4", ""],
    ];
    const out = Buffer.from(answer(blobs));
    for (const size of [1, 3, 7, out.length]) {
      const read: [string, string][] = [];
      const cut = blobCutter(
        blobs.map(([id]) => id),
        (blob, text) => read.push([blob, text]),
      );
      for (let at = 0; at < out.length; at += size) cut(out.subarray(at, at + size));
      expect(read, `chunks of ${size}`).toEqual([
        ["a1", 'import { x } from "./x";\n'],
        ["c3", "export const é = 1;\n\nlines\n"],
        ["d4", ""],
      ]);
    }
  });
});
