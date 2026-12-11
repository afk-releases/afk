import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Check } from "./checks";
import type { JourneyDeclaration, RecordKinds } from "./journeys-spec";

/**
 * afk's kit for a journey's slow run (AFK-1861, AFK-1864), from afk's own
 * plugin: what the run is given from outside, so the product's test names
 * nothing of afk's.
 *
 * - `KIT_FILES`: the Playwright preload and what it loads, which a browser
 *   journey's container mounts read-only and a simulator journey's Mac job
 *   takes too, for a browser leg on the Mac.
 * - `HTTP_KIT_FILES` besides, for an http journey's run on an image: the
 *   recording proxy it starts (AFK-1865).
 * - `SIM_KIT_FILES` besides, for a simulator journey's Mac job: the
 *   simulator's recorder and tap proxy (`simtaps.mjs`) and the sound tap.
 * - `COMPOSE_FILES`, from afk's own source, for the same job: what composes
 *   the clip inside it once its run has ended (`job-compose.ts`, AFK-3651),
 *   run by the place's node with its types stripped. Each imports only the
 *   others by `./<name>.ts`, so they work side by side in one directory.
 */
export const KIT_FILES = ["preload.cjs", "cursor.js", "pace.cjs", "rec.cjs"];
/** The recording proxy, which only an http journey's run is given (AFK-1865). */
export const HTTP_KIT_FILES = ["http-rec.cjs"];
export const SIM_KIT_FILES = ["simtaps.mjs", "aptap.mjs", "aptap.swift"];
export const COMPOSE_FILES = ["job-compose.ts", "journey-blob.ts", "journey-test.ts", "still-blob.ts", "clip-core.ts", "clip-layout.ts", "remove-tree.ts", "work-class.ts"];

/** What a journey's slow run appends to its `slow:` command: a blob reporter for its steps, and the test's trace off, since a trace's screencast would size the kit's (AFK-3685). */
export const SLOW_FLAGS = "--reporter=list,blob --trace off";

/**
 * The journey's slow run, as a check: its fast check with the slow command, a
 * blob reporter beside the product's, and the test's trace off, since a
 * trace's screencast would size the kit's (AFK-3685, `preload.cjs`).
 */
export function slowCheck(fast: Check, decl: JourneyDeclaration): Check {
  return { ...fast, run: `${decl.slow} ${SLOW_FLAGS}`, report: null, handsBack: null, paths: null };
}

/** A terminal journey's slow run: its fast check with the slow command as it is, since nothing is appended to a terminal's (AFK-1865). */
export function terminalCheck(fast: Check, decl: JourneyDeclaration): Check {
  return { ...fast, run: decl.slow, report: null, handsBack: null, paths: null };
}

/** How long a slow run may take, beside its fast check's: pacing and each page's tail make it slower. */
const SLOW_FACTOR = 3;

/** The check a journey's slow run runs as, by its surfaces: a recording's, and a simulator's or terminal's replay, which runs as its recording does (AFK-4638). */
export function recordingCheck(fast: Check, decl: JourneyDeclaration, kinds: Pick<RecordKinds, "terminal">): Check {
  return { ...(kinds.terminal ? terminalCheck(fast, decl) : slowCheck(fast, decl)), timeoutMs: fast.timeoutMs * SLOW_FACTOR };
}

export function kitSource(): string {
  return path.join(/*turbopackIgnore: true*/ process.cwd(), "plugin", "afk", "driving");
}

/** Where `COMPOSE_FILES` are read from: afk's own source, which a server's build carries beside it (`next.config.ts`). */
export function composeSource(): string {
  return path.join(/*turbopackIgnore: true*/ process.cwd(), "src", "lib");
}

/** The kit a simulator journey's recording job takes to its Mac, by file name. */
export async function recordKit(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const f of [...KIT_FILES, ...SIM_KIT_FILES]) out[f] = await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ kitSource(), f), "utf8");
  for (const f of COMPOSE_FILES) out[f] = await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ composeSource(), f), "utf8");
  return out;
}

/*
 * The recorder a recording was made by (AFK-3738): a hash of the files a
 * journey's surfaces have its run and its composing use, from the install's
 * own tree, kept on the recording. An install that changes one marks the
 * unaccepted journeys it records again; one that changes only another
 * kind's files leaves them alone, so a browser-kit change takes no rented
 * Mac. The composer's sources ship beside the server for this
 * (next.config.ts). A cell composes with its runner image's copy, which can
 * lag the install's.
 */

/** The composer of a page's or a simulator's clip: how the run's pages and holds are read, and the clip cut and labelled. */
const CLIP_COMPOSER = ["src/lib/clip-core.ts", "src/lib/clip-layout.ts", "src/lib/clip-compose.ts", "src/lib/record-compose.ts", "src/lib/journey-blob.ts", "src/lib/journey-test.ts"];

/** The files each kind of surface's recording uses, beside the install's root, and whether its run is given `SLOW_FLAGS`. */
export function recorderFiles(kinds: RecordKinds): { files: string[]; flags: boolean } {
  const kit = (fs: string[]) => fs.map((f) => `plugin/afk/driving/${f}`);
  const files = new Set<string>();
  if (kinds.browser || kinds.simulator) for (const f of [...kit(KIT_FILES), ...CLIP_COMPOSER]) files.add(f);
  // A simulator's job also composes its clip with COMPOSE_FILES (AFK-3651), so a change to them re-records it.
  if (kinds.simulator) for (const f of [...kit(SIM_KIT_FILES), ...COMPOSE_FILES.map((c) => `src/lib/${c}`)]) files.add(f);
  // An http-only walk holds each exchange as http-exchanges.ts reads it (AFK-13855), so a change to its timing re-records it too.
  if (kinds.http) for (const f of [...kit(HTTP_KIT_FILES), "src/lib/http-record.ts", "src/lib/http-exchanges.ts"]) files.add(f);
  if (kinds.terminal) files.add("src/lib/terminal-cast.ts");
  return { files: [...files].sort(), flags: !kinds.terminal };
}

/** The stamp of the recorder these surfaces are recorded by, from the tree at `root` (the install's own, by default). A file it lacks hashes as missing. */
export async function recorderStamp(kinds: RecordKinds, root: string = process.cwd()): Promise<string> {
  const { files, flags } = recorderFiles(kinds);
  const hash = createHash("sha256");
  for (const f of files) {
    const text = await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ root, f)).catch(() => null);
    hash.update(`${f}\0`).update(text ?? "\0missing").update("\0");
  }
  if (flags) hash.update(`flags\0${SLOW_FLAGS}`);
  return hash.digest("hex").slice(0, 16);
}
