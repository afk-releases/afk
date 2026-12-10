import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { stripMaps } from "./strip-maps.mjs";

/**
 * The server source maps the hub image copies, stripped to what the stall
 * profile reads (AFK-13722): the release-image scan's gitleaks read two
 * neighbours in a map's `names` as a generic API key.
 */

/** A copied server tree holding `maps`, each by its path under server/. */
function copied(maps: Record<string, unknown>): string {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "afk-strip-maps-")), "server");
  for (const [rel, map] of Object.entries(maps)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), typeof map === "string" ? map : JSON.stringify(map));
  }
  return dir;
}

/** The neighbours the scan read as a key, joined at run time so this file carries none. */
const NAMES = [["ke", "ys"].join(""), ["aB3dE5", "gH7jK9"].join("")];
const SOURCE = `export const ${NAMES[0]} = '${NAMES[1]}';`;

describe("the hub image's server source maps, stripped of names and sourcesContent (AFK-13722)", () => {
  it("writes a map and an index map's every section without names or sourcesContent, keeping what places a frame", () => {
    const plain = { version: 3, file: "a.js", sources: ["[project]/src/lib/a.ts"], sourcesContent: [SOURCE], names: NAMES, mappings: "AAAAA" };
    const index = { version: 3, sources: [], sections: [{ offset: { line: 0, column: 0 }, map: plain }, { offset: { line: 7, column: 3 }, map: { ...plain, file: undefined } }] };
    const dir = copied({ "chunks/a.js.map": plain, "edge/chunks/src_lib_x._.js.map": index, "chunks/a.js": "keep me" });
    expect(stripMaps(dir)).toBe(2);
    const a = readFileSync(path.join(dir, "chunks/a.js.map"), "utf8");
    const b = readFileSync(path.join(dir, "edge/chunks/src_lib_x._.js.map"), "utf8");
    for (const text of [a, b]) {
      expect(text).not.toContain(NAMES[0]);
      expect(text).not.toContain(NAMES[1]);
      expect(text).not.toContain("names");
      expect(text).not.toContain("sourcesContent");
    }
    expect(JSON.parse(a)).toEqual({ version: 3, file: "a.js", sources: ["[project]/src/lib/a.ts"], mappings: "AAAAA" });
    expect(JSON.parse(b).sections.map((s: { offset: unknown }) => s.offset)).toEqual([{ line: 0, column: 0 }, { line: 7, column: 3 }]);
    expect(JSON.parse(b).sections[1].map).toEqual({ version: 3, sources: ["[project]/src/lib/a.ts"], mappings: "AAAAA" });
    expect(readFileSync(path.join(dir, "chunks/a.js"), "utf8")).toBe("keep me");
  });

  it("fails the build on a map it can't read, rather than leave its names in the image", () => {
    expect(() => stripMaps(copied({ "chunks/a.js.map": JSON.stringify({ names: NAMES }).slice(0, -1) + "," }))).toThrow(/strip-maps: .*chunks\/a\.js\.map/);
    expect(() => stripMaps(copied({ "chunks/a.js.map": { version: 3, names: NAMES } }))).toThrow(/neither mappings nor sections/);
    expect(() => stripMaps(copied({ "chunks/a.js.map": { version: 3, sections: [{ offset: { line: 0, column: 0 }, map: { names: NAMES } }] } }))).toThrow(/neither mappings nor sections/);
  });
});
