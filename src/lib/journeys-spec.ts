import { parse as parseYaml } from "yaml";
import { parseCpu, parseMemory } from "./check-sizes";
import type { ChecksFile } from "./checks";
import { isRef, normalizeRef } from "./refs";

/**
 * `.afk/journeys.yaml`: how a repo runs each of its product's journeys
 * (AFK-1850, epic AFK-1847). A journey's record — its title, roles, why and
 * where it stands — is afk's, in the store; this file holds only how its test
 * runs, so the product's tests carry no afk refs.
 *
 * ```yaml
 * base_url: E2E_BASE_URL           # the variable the product's test config reads its base URL from
 * copy:                            # how a replay serves the product at its commit, beside the test
 *   run: E2E_HOME=$(mktemp -d) sh e2e/serve.sh "$PORT"
 *   memory: 8g                     # the replay's limit, in place of its fast check's
 * room_waits: /api/sessions/room-waits  # where a staging place says what waited for room
 * journeys:
 *   AFK-1859:                      # the journey's ref, as add_journey minted it
 *     test:
 *       file: e2e/journeys/explore-and-file.spec.ts
 *       name: an idea explored and filed as a todo
 *     fast: e2e                    # the check in .afk/checks.yaml that runs it
 *     slow: pnpm exec playwright test e2e/journeys/explore-and-file.spec.ts
 *     surfaces:                    # what it runs on, by kind
 *       - kind: browser
 *         name: Desk
 *     waiting:                     # the steps that wait on work, by step title
 *       - The exploration asks a question
 *     replay: copy                 # replayed on a copy of the candidate, never on staging
 * ```
 *
 * - `test` is the file, relative to the repo's root, and the test's name in it.
 * - `fast` names a check in the same commit's `.afk/checks.yaml`: fast runs
 *   are ordinary lander checks, and a recording or a replay runs its pod from
 *   that check's entry. A check on a schedule gates no landing (afk's own
 *   `e2e`, AFK-5518), so its journeys are judged only where they replay.
 * - `slow` is the command afk runs for a recording, with its kit preloaded
 *   from outside. afk appends its own arguments to it (a Playwright run gets
 *   a blob reporter beside the product's, for the step marks: AFK-1849), so
 *   it must pass extra arguments through to the runner.
 * - `surfaces` lists each surface it runs on, by kind: `browser`, `simulator`,
 *   `terminal` and `http` (AFK-1865).
 * - `waiting`, where wanted, lists the steps that wait on work, by the title
 *   the test gives each step (AFK-4635): a step whose time is the work's,
 *   such as an agent answering, rather than the product's. A replay judges
 *   every other step against the product's Q2 target (AFK-4637,
 *   `replay-steps.ts`), and a change to it alone changes no journey
 *   (`journeyChanges`).
 * - `replay: copy`, where wanted, says the journey replays on a copy of
 *   the candidate, never against a staging place (AFK-10901): a journey
 *   only a copy can play, such as one that signs a person in to a stand-in
 *   the copy serves. A staging round still asks it each round, and its
 *   attempt serves the product at the candidate's commit as `copy:` says,
 *   judged as any other attempt. A file whose journeys mark it must have a
 *   `copy:` (`journeysProblems`), and the mark alone changes no journey.
 * - `base_url`, at the top, names the environment variable the product's
 *   test config reads its base URL from (AFK-3636). A replay sets it to the
 *   build being delivered, so the test runs against that build rather than
 *   starting its own server; unset, the product's config starts its own, so
 *   the test still runs without afk. A file without it can't be replayed.
 * - `copy`, at the top, says how a replay serves the product at the commit
 *   it replays, where no step before holds a build to replay against (afk's
 *   own, AFK-3703): `run` is a command that serves it on `$PORT` until it is
 *   stopped, in the background of the replay's own run, which points
 *   `base_url`'s variable at `http://127.0.0.1:$PORT` once `health` (a path,
 *   `/` by default) answers. `memory` is that run's limit, the copy's build
 *   included, in place of its fast check's. A cell runs it (AFK-3703); a
 *   Mac's replay serves afk from a copy of its own instead (AFK-3636).
 * - `room_waits`, at the top, is a path on a staging place that says what
 *   of the test's own work waited there for room (AFK-8193): a GET taking
 *   `since` and `until` (ISO times) that answers JSON `{ waits: [{ session,
 *   since }] }`, each a wait still open at `until` by work made since
 *   `since`. Where a round's test fails, its pod asks it for the test's own
 *   run, and a wait it names ends the attempt lost, the place's capacity
 *   rather than the journey's failure. Unset, a failed test is the
 *   journey's.
 *
 * Gating reads main's copy, never a branch's, as the lander reads
 * `.afk/checks.yaml`: a branch can't change what gates it. A branch that
 * changes the file must leave it parsing and naming only the product's own
 * journeys and real checks (`journeysProblems`).
 */
export const JOURNEYS_PATH = ".afk/journeys.yaml";

export const SURFACE_KINDS = ["browser", "simulator", "terminal", "http"] as const;
export type SurfaceKind = (typeof SURFACE_KINDS)[number];

export interface JourneySurface {
  kind: SurfaceKind;
  /** What a person calls it, such as Desk, the manager's phone or Till. */
  name: string;
}

export interface JourneyDeclaration {
  /** The journey's ref, upper-cased. */
  ref: string;
  test: { file: string; name: string };
  /** The check in `.afk/checks.yaml` that runs it fast, at landing. */
  fast: string;
  /** The command a slow run, a recording, runs. */
  slow: string;
  surfaces: JourneySurface[];
  /** The titles of the steps that wait on work, in the file's order; empty where it names none (AFK-4635). */
  waiting: string[];
  /** Whether a staging round replays it on a copy of the candidate rather than against the place (`replay: copy`, AFK-10901). */
  onCopy: boolean;
}

/** How a replay serves the product at its commit, beside its test (AFK-3703). */
export interface JourneyCopy {
  /** Serves the product on `$PORT` until stopped. */
  run: string;
  /** The path that answers once it serves. */
  health: string;
  /** The replay's memory limit, in place of its fast check's, or null to keep that. */
  memoryBytes: number | null;
  /**
   * The replay's CPU, in millicores, in place of its fast check's, or null to keep that. The copy's
   * server, the sessions it starts and the browser share it, and a replay's step times follow it (AFK-6039).
   */
  cpuMillis: number | null;
}

export interface JourneysFile {
  journeys: JourneyDeclaration[];
  /** The variable the product's test config reads its base URL from, or null where the file names none. */
  baseUrl: string | null;
  /** How a replay serves the product at its commit, or null where the file says nothing. */
  copy: JourneyCopy | null;
  /** The path on a staging place that says what of the test's work waited there for room (AFK-8193), or null where the file names none. */
  roomWaits: string | null;
}

/** An environment variable's name, as a shell takes one. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const TOP_KEYS = new Set(["journeys", "base_url", "copy", "room_waits"]);
/** A path a pod's shell puts in a URL as it is: no query, quote or space. */
const ROOM_WAITS_PATH = /^\/[A-Za-z0-9._~\/-]{0,200}$/;
const JOURNEY_KEYS = new Set(["test", "fast", "slow", "surfaces", "waiting", "replay"]);
const COPY_KEYS = new Set(["run", "health", "memory", "cpu"]);

/**
 * Parse a journeys file. Throws, saying where, on anything a gate would
 * misread: a declaration read wrongly is worse than one refused.
 */
export function parseJourneys(source: string): JourneysFile {
  let doc: unknown;
  try {
    doc = parseYaml(source);
  } catch (e) {
    throw new Error(`${JOURNEYS_PATH} is not YAML: ${(e as Error).message}`);
  }
  if (doc === null || doc === undefined) return { journeys: [], baseUrl: null, copy: null, roomWaits: null };
  if (!isRecord(doc)) throw new Error(`${JOURNEYS_PATH} must be a map with journeys:`);
  for (const key of Object.keys(doc)) {
    if (!TOP_KEYS.has(key)) throw new Error(`${JOURNEYS_PATH} has ${key}:, which it doesn't know — it holds only base_url:, copy:, room_waits: and journeys:`);
  }
  let roomWaits: string | null = null;
  if (doc.room_waits !== undefined && doc.room_waits !== null) {
    roomWaits = text(doc.room_waits, `${JOURNEYS_PATH}'s room_waits:`, "a path on the staging place, such as /api/sessions/room-waits");
    if (!ROOM_WAITS_PATH.test(roomWaits)) throw new Error(`${JOURNEYS_PATH}'s room_waits: is ${roomWaits} — write a path on the staging place with no query, such as /api/sessions/room-waits`);
  }
  let baseUrl: string | null = null;
  if (doc.base_url !== undefined && doc.base_url !== null) {
    baseUrl = text(doc.base_url, `${JOURNEYS_PATH}'s base_url:`, "the name of the variable the product's test config reads its base URL from");
    if (!ENV_NAME.test(baseUrl)) throw new Error(`${JOURNEYS_PATH}'s base_url: is ${baseUrl} — write the name of an environment variable, such as E2E_BASE_URL`);
  }
  const journeys = doc.journeys === undefined || doc.journeys === null ? {} : doc.journeys;
  if (!isRecord(journeys)) throw new Error(`${JOURNEYS_PATH}'s journeys: must be a map of journey refs to how each runs`);
  const seen = new Set<string>();
  const entries = Object.entries(journeys).map(([key, value]) => {
    const ref = normalizeRef(key);
    if (!isRef(ref)) throw new Error(`journeys: ${key} is not a ref — each key is a journey's ref, such as AFK-12`);
    if (seen.has(ref)) throw new Error(`journeys: ${ref} is declared twice`);
    seen.add(ref);
    return [ref, value] as const;
  });
  return { journeys: entries.map(([ref, value]) => declarationOf(ref, value)), baseUrl, copy: copyOf(doc.copy), roomWaits };
}

function copyOf(x: unknown): JourneyCopy | null {
  if (x === undefined || x === null) return null;
  const at = `${JOURNEYS_PATH}'s copy:`;
  if (!isRecord(x)) throw new Error(`${at} must be a map with run:, and health:, memory: and cpu: where wanted`);
  for (const key of Object.keys(x)) {
    if (!COPY_KEYS.has(key)) throw new Error(`${at} has ${key}:, which it doesn't know — a copy has run:, health:, memory: and cpu:`);
  }
  const health = x.health === undefined ? "/" : text(x.health, `${at} health:`, "the path that answers once it serves");
  if (!/^\/[A-Za-z0-9._~\/-]*$/.test(health)) throw new Error(`${at} health: is ${health} — write a path, such as /api/version`);
  return {
    run: text(x.run, `${at} run:`, "the command that serves the product on $PORT"),
    health,
    memoryBytes: x.memory === undefined ? null : parseMemory(x.memory, `${at} memory:`),
    cpuMillis: x.cpu === undefined ? null : parseCpu(x.cpu, `${at} cpu:`),
  };
}

function declarationOf(ref: string, x: unknown): JourneyDeclaration {
  const at = `journeys: ${ref}`;
  if (!isRecord(x)) throw new Error(`${at} must be a map with test:, fast:, slow: and surfaces:`);
  for (const key of Object.keys(x)) {
    if (!JOURNEY_KEYS.has(key)) throw new Error(`${at} has ${key}:, which it doesn't know — a journey has test:, fast:, slow:, surfaces:, waiting: and replay:`);
  }
  if (!isRecord(x.test)) throw new Error(`${at}'s test: must be a map with file: and name:`);
  const file = text(x.test.file, `${at}'s test: file:`);
  if (file.startsWith("/") || file.split("/").includes("..")) {
    throw new Error(`${at}'s test: file: is ${file} — write it relative to the repo's root, inside it`);
  }
  return {
    ref,
    test: { file, name: text(x.test.name, `${at}'s test: name:`) },
    fast: text(x.fast, `${at}'s fast:`, "the name of the check in .afk/checks.yaml that runs it"),
    slow: text(x.slow, `${at}'s slow:`, "the command a recording runs"),
    surfaces: surfacesOf(x.surfaces, at),
    waiting: waitingOf(x.waiting, at),
    onCopy: onCopyOf(x.replay, at),
  };
}

/** Whether an entry's `replay:` marks it replayed on a copy (AFK-10901): `copy` is the one value it takes. */
function onCopyOf(x: unknown, at: string): boolean {
  if (x === undefined || x === null) return false;
  if (x !== "copy") throw new Error(`${at}'s replay: is ${String(x)} — the one it takes is copy, for a journey replayed on a copy of the candidate`);
  return true;
}

function waitingOf(x: unknown, at: string): string[] {
  if (x === undefined || x === null) return [];
  if (!Array.isArray(x)) throw new Error(`${at}'s waiting: must list the titles of the steps that wait on work`);
  const seen = new Set<string>();
  return x.map((t, i) => {
    const title = text(t, `${at}'s waiting[${i}]`, "a step's title, as the test names the step");
    if (seen.has(title)) throw new Error(`${at}'s waiting: names ${title} twice`);
    seen.add(title);
    return title;
  });
}

function surfacesOf(x: unknown, at: string): JourneySurface[] {
  if (!Array.isArray(x) || x.length === 0) throw new Error(`${at}'s surfaces: must list what it runs on, each with kind: and name:`);
  return x.map((s, i) => {
    const where = `${at}'s surfaces[${i}]`;
    if (!isRecord(s)) throw new Error(`${where} must be a map with kind: and name:`);
    const kind = text(s.kind, `${where}'s kind:`);
    if (!(SURFACE_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`${where}'s kind: is ${kind} — write one of ${SURFACE_KINDS.join(", ")}`);
    }
    return { kind: kind as SurfaceKind, name: text(s.name, `${where}'s name:`) };
  });
}

/* What a journey's slow run records, by the kinds of its surfaces (AFK-1865); journey-surfaces.ts says how each is recorded. */

export interface RecordKinds {
  browser: boolean;
  simulator: boolean;
  terminal: boolean;
  http: boolean;
}

export function recordKinds(decl: Pick<JourneyDeclaration, "surfaces">): RecordKinds {
  const has = (k: SurfaceKind) => decl.surfaces.some((s) => s.kind === k);
  return { browser: has("browser"), simulator: has("simulator"), terminal: has("terminal"), http: has("http") };
}

/** Why afk can't record these surfaces into one recording, or null where it can. */
export function unrecordable(k: RecordKinds): string | null {
  if (k.terminal && (k.browser || k.simulator)) return "it runs on a terminal beside a browser or a simulator, and afk doesn't record those into one recording yet";
  // A simulator's Mac journey job runs no recording proxy, so its http surface would come back with no exchanges (AFK-3783).
  if (k.simulator && k.http) return "it runs on a simulator beside an http surface, and afk doesn't record those together yet";
  return null;
}

/**
 * What is wrong with a parsed file against what it names: each journey must
 * be one of the product's own, and each `fast` a check the same commit's
 * `.afk/checks.yaml` declares. One run at landing needs a `report:` the
 * lander reads its result from (AFK-1852); one on a schedule gates no
 * landing, so its journey has no result there, and staging's rounds and the
 * Do's Accept stand in for it (AFK-5518). A journey marked `replay: copy`
 * needs the file's `copy:` to serve the candidate (AFK-10901). Empty where nothing is. `journeys` is the
 * product's journeys' refs, `checks` the same commit's checks file (null
 * where it has none).
 */
export function journeysProblems(file: JourneysFile, journeys: ReadonlySet<string>, checks: ChecksFile | null): string[] {
  const byName = new Map((checks?.checks ?? []).map((c) => [c.name, c]));
  const problems: string[] = [];
  for (const j of file.journeys) {
    if (!journeys.has(j.ref)) problems.push(`${j.ref} is not one of this product's journeys — add_journey mints a journey's ref`);
    const fast = byName.get(j.fast);
    if (!fast) problems.push(`${j.ref}'s fast: names ${j.fast}, which .afk/checks.yaml doesn't declare`);
    // A journey's result is read from its fast check's report at landing (AFK-1852). A scheduled one gates no
    // landing, and has no report: its journey is replayed and recorded from it alone (AFK-5518).
    else if (fast.on === "land" && !fast.report) problems.push(`${j.ref}'s fast: names ${j.fast}, which declares no report:, so its result can't be read at landing`);
    // A simulator journey runs, and is recorded, as one Mac journey job, which boots one device (AFK-1858, AFK-1864).
    const sims = j.surfaces.filter((x) => x.kind === "simulator").length;
    if (sims > 1) problems.push(`${j.ref} runs on ${sims} simulators, and a Mac journey check boots one`);
    if (fast && sims > 0 && !fast.mac?.journey) problems.push(`${j.ref} runs on a simulator, so its fast: must name a Mac journey check (mac: kind: journey), which ${j.fast} isn't`);
    // Surfaces afk can't record together are refused here, not first at the recording (AFK-3783).
    const unfit = unrecordable(recordKinds(j));
    if (unfit) problems.push(`${j.ref} ${unfit.replace(/^it /, "")}`);
  }
  return [...problems, ...unservedCopies(file)];
}

/** Each journey marked `replay: copy` in a file with no `copy:` to serve the candidate on (AFK-10901). */
function unservedCopies(file: JourneysFile): string[] {
  if (file.copy) return [];
  return file.journeys.filter((j) => j.onCopy).map((j) => `${j.ref} says replay: copy, but ${JOURNEYS_PATH} has no copy: to serve the candidate on`);
}

function text(x: unknown, what: string, hint?: string): string {
  if (typeof x !== "string" || !x.trim()) throw new Error(`${what} must be text${hint ? `: ${hint}` : ""}`);
  return x.trim();
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
