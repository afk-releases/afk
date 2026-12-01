import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CHUNK, MARGIN } from "./zot-copy";

/** A Python constant written `NAME = a << b`, as the scripts write their sizes. */
const shifted = (file: string, name: string): number => {
  const m = new RegExp(`^${name} = (\\d+) << (\\d+)\\b`, "m").exec(readFileSync(path.join(process.cwd(), file), "utf8"));
  if (!m) throw new Error(`${file} has no ${name} = a << b`);
  return Number(m[1]) * 2 ** Number(m[2]);
};

describe("the copies of a release's sizes the hub's Python keeps (AFK-8998)", () => {
  it("leaves publish-release.py's margin on the hub's Zot, and carries zot-copy.py's range", () => {
    expect(MARGIN).toBe(shifted("deploy/hub/publish-release.py", "MARGIN"));
    expect(CHUNK).toBe(shifted("deploy/cell/zot-copy.py", "CHUNK"));
  });
});
