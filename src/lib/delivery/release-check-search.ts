import type { CheckRun } from "../domain/chrome-status";
import type { Product } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { log } from "../log";
import { landingsLandedAt } from "../store/bound/landings";
import { getTodo } from "../store/bound/products";
import { markReleaseProbe, markReleaseSearched, releaseProbesOf, releaseRunsOf } from "../store/bound/release-runs";
import { appendTodoBody } from "../store/bound/todo-writes";
import type { TestReport } from "../test-report";
import type { CheckGate } from "./release-check";
import { detached, runListed } from "./release-check-run";
import { LOST_MAX } from "./release-check-lines";
import { bisect, probeResult, short, type Found, type Probe, type ProbeResult, type SearchPoint } from "./release-check-bisect";
import { run as runTool, tool } from "./exec";
import { commitsBetween, isAncestor } from "./verdicts";

/**
 * The search for the landing that broke a red release run (AFK-11882,
 * AFK-11815's plan P5): the failing test files rerun at main as it stood
 * after each landing between the newest release commit where they passed
 * whole and the red one, halving the range, until the first landing whose
 * run fails them where the one before passes. Each probe is a `listed` run
 * of the same check handed those files, so the gate never reads one as
 * whole. The incident and the culprit's own todo say what it found.
 */

/** The test files a report's failed tests are in. */
const failedIn = (report: TestReport | null): string[] | null => (report ? [...new Set(report.tests.filter((t) => t.state === "failed" && t.file).map((t) => t.file!))] : null);

/**
 * The files a red run's search looks for (AFK-11882): its failing files the
 * incident's earlier red runs didn't fail, so a run that only adds a Seen
 * again line searches only for what is new.
 */
export function newFiles(red: CheckRun, earlier: readonly CheckRun[]): string[] {
  const named = new Set(earlier.flatMap((r) => r.failedFiles ?? []));
  return (red.failedFiles ?? []).filter((f) => !named.has(f));
}

/** What the search reads and writes, handed in so a test can stand in for the check place. */
export interface SearchWorld {
  /** Run the check at `sha` handed `files`, recorded as a probe of `redRunId`. */
  probe: (ask: ProbeAsk) => Promise<ProbeResult>;
}

/** One probe a search asks for: the check at `sha`, handed `files`, for the red run `redRunId`. */
export interface ProbeAsk {
  product: Product;
  gate: CheckGate;
  sha: string;
  files: string[];
  redRunId: string;
}

/** The platform's: a `listed` run in the product's check place, marked as the red run's probe with the files its report failed. */
export const platformSearchWorld: SearchWorld = {
  probe: async ({ product, gate, sha, files, redRunId }) => {
    const { outcome, report } = await runListed(product, gate, sha, files);
    const failed = failedIn(report);
    if (outcome.runId) await markReleaseProbe(outcome.runId, redRunId, failed);
    return probeResult(outcome.state, failed, files);
  },
};

/** The searches under way in this server, by red run, on globalThis so every bundle shares them. */
const g = globalThis as unknown as { __afkReleaseSearches?: Set<string> };
const searches = () => (g.__afkReleaseSearches ??= new Set());

/** Whether a red run needs no search from here: searched already, told no incident, or searched now by this server. */
const settled = (red: CheckRun): boolean => Boolean(red.searchedAt) || !red.incident || searches().has(red.id);

/**
 * Search for the landing that broke `red` (AFK-11882), unless this server
 * searches for it already: it reads the probes an earlier life ran, writes
 * the incident's line and the culprit's, and marks the run searched. Never
 * throws.
 */
export async function searchRed(product: Product, gate: CheckGate, red: CheckRun, world: SearchWorld = platformSearchWorld): Promise<void> {
  if (settled(red)) return;
  searches().add(red.id);
  try {
    const line = await search(product, gate, red, world);
    if (line) await writeLines(product, gate, red, line);
    await markReleaseSearched(red.id);
  } catch (e) {
    log.error("release-gate", `${product.slug}: the search for the landing that broke the whole ${gate.check} at ${short(red.sha)} failed`, e);
  } finally {
    searches().delete(red.id);
  }
}

/** Search for the landing that broke a told red run (AFK-11882), on past the call: probes wait for room as the run did. */
export function startSearch(product: Product, gate: CheckGate, red: CheckRun): void {
  void detached(() => searchRed(product, gate, red));
}

/** The lines a search ends with: the incident's, and the culprit's own todo's where it named one. */
interface Lines {
  incident: string;
  culprit?: { ref: string; line: string };
}

/** One search's own facts, read once and handed to each step. */
interface Hunt {
  product: Product;
  gate: CheckGate;
  red: CheckRun;
  incident: string;
  /** The failing test files it searches for. */
  files: string[];
  /** The opening of its lines: empty, or which files a Seen again run searched. */
  lead: string;
  /** The product's bare repo of record for the gate's repo. */
  git: string;
  world: SearchWorld;
}

/** The search itself: null where it has nothing to say (no new files on a Seen again run, or the incident closed). */
async function search(product: Product, gate: CheckGate, red: CheckRun, world: SearchWorld): Promise<Lines | null> {
  const incident = red.incident!;
  if (!(await stillOpen(incident))) return null;
  const earlier = (await releaseRunsOf(product.id, gate, "failed", 50)).filter((r) => r.id !== red.id && r.incident === incident && r.startedAt < red.startedAt);
  const seenAgain = earlier.length > 0;
  const files = newFiles(red, earlier);
  const lead = seenAgain ? `For the test files first failing at ${short(red.sha)}: ` : "";
  if (!files.length) return seenAgain ? null : { incident: noneLine(lead, "the run named no failing test file, so afk couldn't probe the landings") };
  const h: Hunt = { product, gate, red, incident, files, lead, git: bareRepoPath(product.slug, gate.repo), world };
  const base = await baseFor(h);
  if (!base) return { incident: noneLine(lead, `afk read no earlier release commit at which ${files.length === 1 ? "it" : "they"} passed whole, so it had no range to search`) };
  const points = await pointsBetween(h, base);
  return linesFor(await bisect({ ref: null, sha: base }, points, probeOf(h)), h, base, points);
}

const noneLine = (lead: string, why: string) => `${lead}No single landing fails these tests alone: ${why}`;

/** The lines for what the search found, the range named where no single landing broke it. */
function linesFor(found: Found, h: Hunt, base: string, points: readonly SearchPoint[]): Lines | null {
  if (found.kind === "stopped") return null;
  if (found.kind === "none") {
    const refs = points.flatMap((p) => (p.ref ? [p.ref] : []));
    return { incident: `${noneLine(h.lead, found.why)}. The range searched: ${short(base)} to ${short(h.red.sha)}, landings ${refs.length ? refs.join(", ") : "none read"}.` };
  }
  const { at } = found;
  return {
    incident: `${h.lead}Broken by ${at.ref}, landed as ${short(at.sha)}: its own run of the failing test files fails, and the landing before it passes`,
    culprit: { ref: at.ref, line: `Its landing ${short(at.sha)} broke whole ${h.gate.check} at release (${h.incident})` },
  };
}

/**
 * The newest release run before the red one at a commit it descends from
 * where the files passed whole: a passed run, or a failed one whose report
 * named none of them. A skipped run ran no tests, and a failed one with no
 * report says nothing of them.
 */
async function baseFor(h: Hunt): Promise<string | null> {
  const { product, gate, red, files } = h;
  const runs = [...(await releaseRunsOf(product.id, gate, "passed", 20)), ...(await releaseRunsOf(product.id, gate, "failed", 20))]
    .filter((r) => r.sha !== red.sha && (r.state === "passed" || (r.failedFiles != null && !r.failedFiles.some((f) => files.includes(f)))))
    .sort((a, b) => (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt));
  for (const r of runs) if (await isAncestor(h.git, r.sha, red.sha).catch(() => false)) return r.sha;
  return null;
}

/** The landings after `base` up to the red commit, oldest first, each at its landed commit, with the red commit last where no landing landed it. */
async function pointsBetween(h: Hunt, base: string): Promise<SearchPoint[]> {
  const red = h.red.sha;
  const commits = await commitsBetween(h.git, base, red, null).catch(() => []);
  const landed = new Map((await landingsLandedAt(h.product.id, h.gate.repo, commits.map((c) => c.sha))).map((l) => [l.landedSha!, l.ref]));
  const points: SearchPoint[] = [...commits].reverse().flatMap((c) => (landed.has(c.sha) ? [{ ref: landed.get(c.sha)!, sha: c.sha }] : []));
  if (points.at(-1)?.sha !== red) points.push({ ref: null, sha: red });
  return points;
}

/**
 * Each probe of the search: the files that exist at the commit, so a test
 * file the range added is probed only from the landing that added it, and a
 * commit with none of them passes unrun. A name the red commit's tree lacks
 * too is no path of the repo's, as a report can name a file otherwise, so it
 * is handed to every probe. The probes an earlier life of the search
 * recorded are read back in their order first; a lost one is run again up
 * to `LOST_MAX` at a commit; null once the incident has closed.
 */
function probeOf(h: Hunt): Probe {
  const { files } = h;
  let kept: Promise<Map<string, ProbeResult[]>> | null = null;
  const keptProbes = () => (kept ??= keptOf(h));
  let atRed: Promise<string[]> | null = null;
  const tracked = () => (atRed ??= presentAt(h.git, h.red.sha, files));
  return async (sha) => {
    const paths = await tracked();
    const here = await presentAt(h.git, sha, paths);
    const present = files.filter((f) => !paths.includes(f) || here.includes(f));
    if (!present.length) return "passes";
    const earlier = (await keptProbes()).get(sha);
    if (earlier?.length) return earlier.shift()!;
    return probeAgain(h, sha, present);
  };
}

/** Probe the files at `sha`, again where the line lost the run, up to `LOST_MAX`; null once the incident has closed. */
async function probeAgain(h: Hunt, sha: string, files: string[]): Promise<ProbeResult | null> {
  for (let i = 0; i < LOST_MAX; i++) {
    if (!(await stillOpen(h.incident))) return null;
    const r = await h.world.probe({ product: h.product, gate: h.gate, sha, files, redRunId: h.red.id });
    if (r !== "lost") return r;
  }
  return "lost";
}

/** The probes an earlier life of the search recorded, by commit, oldest first, the lost ones left out: what it reads back rather than running again. */
async function keptOf(h: Hunt): Promise<Map<string, ProbeResult[]>> {
  const out = new Map<string, ProbeResult[]>();
  for (const p of await releaseProbesOf(h.product.id, h.gate, h.red.id)) {
    if (p.state === "running") continue;
    const r = probeResult(p.state, p.failedFiles ?? null, h.files);
    if (r !== "lost") out.set(p.sha, [...(out.get(p.sha) ?? []), r]);
  }
  return out;
}

/** The files of `files` that exist at `sha`. */
async function presentAt(git: string, sha: string, files: readonly string[]): Promise<string[]> {
  const r = await runTool(tool("git"), ["ls-tree", "-r", "--name-only", sha, "--", ...files], { cwd: git });
  if (!r.ok) return [...files];
  const there = new Set(r.stdout.split("\n").filter(Boolean));
  return files.filter((f) => there.has(f));
}

/** Whether the incident is still open: its fix landing closes it, which stops the search. */
async function stillOpen(ref: string): Promise<boolean> {
  return (await getTodo(ref))?.state === "open";
}

/** Write the search's lines, each once: on the incident, and on the culprit's own todo. */
async function writeLines(product: Product, gate: CheckGate, red: CheckRun, lines: Lines): Promise<void> {
  await appendOnce(red.incident!, lines.incident);
  if (lines.culprit) await appendOnce(lines.culprit.ref, lines.culprit.line).catch((e) => log.warn("release-gate", `${product.slug}: the line on ${lines.culprit!.ref} for the whole ${gate.check} wasn't written`, e));
}

/** Add `line` to a todo's body where it isn't there already, so a search a restart cut off between its writes never writes one twice. */
async function appendOnce(ref: string, line: string): Promise<void> {
  const todo = await getTodo(ref);
  if (!todo || todo.body.includes(line)) return;
  await appendTodoBody(null, todo.id, line);
}
