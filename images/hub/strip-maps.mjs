// The server chunks' source maps the hub image copies, rewritten with only
// what the stall profile reads (AFK-13722): `nameFrame` in
// src/lib/stall-profile.ts finds a frame's original source and line through
// node:module's SourceMap, which reads each map's `sources` and `mappings`,
// and an index map's `sections` by their `offset`. Each map's `names` and
// `sourcesContent` go, since the release-image scan's gitleaks read two
// neighbours in a map's `names` as a generic API key and refused the
// release. Without `names` a frame is named by V8's own function name. A map
// that won't parse fails the build, since leaving it as copied would keep
// its `names`.
//
//   node images/hub/strip-maps.mjs <a standalone tree's .next/server directory>
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** What a map keeps: the fields node:module's SourceMap reads to place a frame. */
const KEPT = ["version", "file", "sourceRoot", "sources", "mappings"];

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** `map` with only what `nameFrame` reads, an index map's sections each stripped with its offset kept. */
export function stripped(map) {
  if (!isObject(map)) throw new Error("not a source map");
  const out = Object.fromEntries(KEPT.filter((k) => k in map).map((k) => [k, map[k]]));
  if ("sections" in map) out.sections = strippedSections(map.sections);
  if (!("mappings" in out || "sections" in out)) throw new Error("neither mappings nor sections");
  return out;
}

function strippedSections(sections) {
  if (!Array.isArray(sections)) throw new Error("sections is not a list");
  return sections.map((s) => ({ offset: s.offset, map: stripped(s.map) }));
}

/** One map file rewritten in place; throws, naming it, where it can't be. */
function stripFile(at) {
  try {
    writeFileSync(at, JSON.stringify(stripped(JSON.parse(readFileSync(at, "utf8")))));
  } catch (e) {
    throw new Error(`strip-maps: ${at}: ${e instanceof Error ? e.message : e}`);
  }
}

/** Every `.js.map` under `dir` rewritten in place. Answers how many. */
export function stripMaps(dir) {
  const maps = readdirSync(dir, { recursive: true }).map(String).filter((rel) => rel.endsWith(".js.map"));
  for (const rel of maps) stripFile(path.join(dir, rel));
  console.log(`strip-maps: ${maps.length} server source maps stripped of names and sourcesContent`);
  return maps.length;
}

if (import.meta.url === `file://${process.argv[1]}`) stripMaps(process.argv[2]);
