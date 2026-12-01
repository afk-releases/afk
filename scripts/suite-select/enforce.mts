/**
 * The read map held true in every run (AFK-11886, criterion 6 of AFK-11815's
 * plan, part P2): `src/test-setup.ts` records each `app` test file's reads
 * and children with the read recorder, and once its tests end fails the file
 * on anything the map doesn't hold for it, since a landing's selection reads
 * the map to choose which test files a change reaches:
 * - a read, stat, check or listing of a repo path, in its own process or a
 *   node child, the map doesn't list for it;
 * - an untraced child (a shell, git, python) the map records none of for it;
 * - one whose command line names a repo path, whose scripts name a
 *   directory, or whose working directory is in the repo, outside the roots
 *   the map records for its untraced children.
 * A path on the fall-back list runs the whole project whoever reads it, so
 * the map leaves it out and any file may read it; a file's own path, its
 * snapshots' and what edges.json says it loads select it whatever the map
 * says.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Recorded } from "../../src/lib/read-recorder.mts";
import type { UntracedChild } from "../../src/lib/read-recorder-children.mts";
import { globMatch, keyHolds, snapshotOwner, underRoot, type Edges, type Fallback, type ReadMap } from "./select.mts";

/** The command that records a test file again and adds what it reads to the map. */
export const MERGE_COMMAND = "d=$(mktemp -d); AFK_READ_RECORD=$d pnpm exec vitest run --project app <test file>; node --import tsx scripts/suite-select/build-map.mts --merge $d";

/** A key's own path: a listing's or a tree's directory, or the path read. */
const pathOfKey = (key: string) => key.replace(/\/?\*\*?$/, "");

/** Whether a map key holds a recorded listing: `dir/*` by the same listing or a tree above, `dir/**` by a tree at or above it. */
export function listingHeld(key: string, listing: string): boolean {
  const dir = pathOfKey(listing);
  if (key === "**") return true;
  if (key.endsWith("/**")) return underRoot(pathOfKey(key), dir);
  return !listing.endsWith("**") && key === listing;
}

/** What the map holds for one test file: the keys naming it, and its untraced children's roots, or null where it records none. */
export function heldFor(map: ReadMap, file: string): { keys: string[]; roots: string[] | null } {
  const keys = Object.entries(map.reads).filter(([, files]) => files.includes(file)).map(([key]) => key);
  return { keys, roots: map.untraced[file] ?? null };
}

/** Each way one untraced child falls outside the roots held for it. */
function childBreaches(child: UntracedChild, roots: string[]): string[] {
  const out = (p: string) => !roots.some((r) => underRoot(r, p));
  const where = `\`${child.command}\``;
  return [
    ...child.paths.filter(out).map((p) => `starts ${where} naming ${p || "the repo's root"}, outside its untraced children's recorded roots`),
    ...child.scriptDirs.filter(out).map((d) => `starts ${where} on a script naming ${d || "the repo's root"}, outside its untraced children's recorded roots`),
    ...(child.cwd !== null && out(child.cwd) ? [`starts ${where} in ${child.cwd || "the repo's root"}, outside its untraced children's recorded roots`] : []),
  ];
}

/** Every breach of the map in one test file's records, its own process's and its children's, each in words. */
export function breachesOf(records: Recorded[], file: string, by: { map: ReadMap; fallback: Fallback; loads?: string[] }): string[] {
  const { map, fallback, loads = [] } = by;
  const held = heldFor(map, file);
  // A directory on the list, `dir` for `dir/**`, is the list's too.
  const listed = (p: string) => fallback.paths.some((f) => globMatch(f.glob, p) || globMatch(f.glob, pathOfKey(p)) || globMatch(f.glob, `${pathOfKey(p)}/`));
  // Its own path, its snapshots' and what its edges load are the file's own, which the selection runs it for whatever the map says.
  const readHeld = (p: string) => p === file || snapshotOwner(p) === file || loads.includes(p) || listed(p) || held.keys.some((k) => keyHolds(k, p));
  const listHeld = (l: string) => listed(l) || held.keys.some((k) => listingHeld(k, l));
  const reads = new Set(records.flatMap((r) => [...r.reads, ...(r.child ? r.modules : [])]).filter((p) => !/^src\/lib\/read-recorder[^/]*\.m[jt]s$/.test(p)));
  const lists = new Set(records.flatMap((r) => r.lists));
  const children = records.flatMap((r) => r.untraced);
  const breaches = [...[...reads].filter((p) => !readHeld(p)).map((p) => `reads ${p || "the repo's root"}, which the read map doesn't list for it`), ...[...lists].filter((l) => !listHeld(l)).map((l) => `lists ${l}, which the read map doesn't list for it`)];
  if (children.length > 0 && held.roots === null) breaches.push(`starts ${[...new Set(children.map((c) => `\`${c.command}\``))].join(", ")}, an untraced child the read map records none of for it`);
  else for (const c of children) breaches.push(...childBreaches(c, held.roots ?? []));
  return [...new Set(breaches)].sort();
}

/** The records in a directory, as the recorder writes them. */
export function recordsIn(dir: string): Recorded[] {
  return readdirSync(dir).map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Recorded);
}

/** The refusal a test file fails with. */
export function refusal(file: string, breaches: string[]): string {
  return `${file} ${breaches.length === 1 ? "breaks" : `breaks ${breaches.length} times`} the suite's read map (scripts/suite-select/reads.json, AFK-11886), which a landing's suite reads to choose the test files a change reaches:\n${breaches.map((b) => `- it ${b}`).join("\n")}\nRecord it again and add what it reads to the map: ${MERGE_COMMAND}`;
}

/**
 * The check a test file's setup takes before its tests run, reading the
 * map, the fall-back list and the edges before the recorder wraps node:fs,
 * so none of those reads is recorded: it reads the records in `dir` once the tests end and gives
 * the breaches.
 */
export function mapCheck(root: string, file: string): (dir: string) => string[] {
  const map = JSON.parse(readFileSync(path.join(root, "scripts/suite-select/reads.json"), "utf8")) as ReadMap;
  const fallback = JSON.parse(readFileSync(path.join(root, "scripts/suite-select/fallback.json"), "utf8")) as Fallback;
  const edges = JSON.parse(readFileSync(path.join(root, "scripts/suite-select/edges.json"), "utf8")) as Edges;
  return (dir) => breachesOf(recordsIn(dir), file, { map, fallback, loads: edges.tests[file] ?? [] });
}
