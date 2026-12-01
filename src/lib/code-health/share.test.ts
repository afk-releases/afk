import { describe, expect, it } from "vitest";
import { READING_NAMES } from "./record";
import { cleanShare } from "./share";

/** The share Q15 targets, worked out from landings' summed readings (AFK-11276). */

const summed = (newOrChanged: number, smelly: number, explained = 0) => ({ [READING_NAMES.newOrChanged]: newOrChanged, [READING_NAMES.smelly]: smelly, [READING_NAMES.explained]: explained, [READING_NAMES.read]: 5_000 });

describe("cleanShare", () => {
  it("gives nothing where no new or changed function landed, or the count wasn't recorded", () => {
    expect(cleanShare(summed(0, 0))).toBeNull();
    expect(cleanShare({ [READING_NAMES.read]: 900, [READING_NAMES.smelly]: 2 })).toBeNull();
  });

  it("is the new or changed functions less those with a smell, over the new or changed", () => {
    expect(cleanShare(summed(200, 4))).toBe(0.98);
    expect(cleanShare(summed(10, 0))).toBe(1);
  });

  it("is nought where every function missed", () => {
    expect(cleanShare(summed(7, 7))).toBe(0);
  });

  it("counts a smell a commit body explains as a miss", () => {
    expect(cleanShare(summed(50, 5, 5))).toBe(cleanShare(summed(50, 5, 0)));
    expect(cleanShare(summed(50, 5, 5))).toBe(0.9);
  });
});
