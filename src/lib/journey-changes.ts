import { access } from "node:fs/promises";
import { criteriaOfTodos } from "./store/bound/journeys";
import { run, tool, type Ran } from "./delivery/exec";
import { allFull, keptGit } from "./delivery/git-kept";
import { commitsBetween } from "./delivery/verdicts";
import { journeysNamed } from "./journey-lines";
import { JOURNEYS_PATH, parseJourneys, type JourneyDeclaration, type JourneysFile } from "./journeys-spec";

/* ---------------------------------------------------------------------------
 * What changed a journey (AFK-3754): one rule, decision 10 of AFK-1826's
 * plan, "a journey counts as changed only when its test changes or a todo
 * naming it lands", for everything that asks.
 *
 * - **Its test file** is in the paths a change touches: the file main
 *   declared, or the file the change declares.
 * - **Its entry** in `.afk/journeys.yaml` is added, removed or changed, where
 *   the change touches that file.
 * - **A todo naming it landed**: one whose criteria, or its epic's where it
 *   has none, name the journey on a `Journey:` line. At a landing that is the
 *   landing's own todo; across a range, each todo a commit's `Afk-Todo`
 *   trailer names.
 * - **It became complete** at a landing, which the recorder alone counts:
 *   its first recording.
 *
 * Who reads it: the lander's forced checks and the Verify brief's journeys
 * row (`journeys-gate.ts`), the recorder's marks at landing
 * (`journey-record.ts`), and between an accepted recording's commit and a
 * later one, production's `journeys-accepted` (`delivery/journeys-gates.ts`)
 * and the Journeys pages (`journeys-read.ts`), through `rangeChanges`, so a
 * page reads Accepted exactly where the gate would pass it.
 *
 * Two more reasons mark a journey for a recording without changing it: it
 * has never been recorded, and afk's recorder changed since its newest
 * recording (AFK-3738). Neither changes what a person accepted (decision 10
 * of AFK-1847's plan): the recorder marks only a journey whose newest
 * recording nobody accepted, so production's gate and the pages never count
 * them.
 * ------------------------------------------------------------------------- */

/** Why a journey changed, or is marked for a recording. */
export type JourneyReason =
  | { kind: "completed" }
  | { kind: "test"; file: string }
  | { kind: "entry"; how: "added" | "removed" | "changed"; fields: string[] }
  | { kind: "named"; todo: string }
  | { kind: "never-recorded" }
  | { kind: "recorder" };

/** A reason in the words a recording's mark and production's gate give it. */
export function reasonLine(r: JourneyReason): string {
  switch (r.kind) {
    case "completed":
      return "it became complete";
    case "test":
      return `its test changed (${r.file})`;
    case "entry":
      return `its entry in ${JOURNEYS_PATH} changed`;
    case "named":
      return `${r.todo} landed`;
    case "never-recorded":
      return "it has never been recorded";
    case "recorder":
      return "afk's recorder changed";
  }
}

/** What the rule reads of a declaration: its ref and test, and the rest of its entry where the reader has it. */
export type Declared = Pick<JourneyDeclaration, "ref" | "test"> & Partial<Pick<JourneyDeclaration, "fast" | "slow" | "surfaces" | "waiting">>;

/** What one change, or one range of commits, did that could change a journey. */
export interface ChangeFacts {
  /** The declarations before it; null where there was no file. */
  before: readonly Declared[] | null;
  /** The declarations after it; null where it removed the file. */
  after: readonly Declared[] | null;
  /** Every path it touches, both sides of a rename. */
  paths: readonly string[];
  /** The todos it landed, each with the journeys its criteria's `Journey:` lines name. */
  named: readonly { todo: string; refs: readonly string[] }[];
  /** The journeys it made complete. */
  completed?: readonly string[];
}

/**
 * Each journey a change changed, with every reason, in this order: it
 * became complete, its test file, its entry, each todo naming it. A journey
 * no side declares is changed only by a todo naming it.
 */
export function journeyChanges(f: ChangeFacts): Map<string, JourneyReason[]> {
  const paths = new Set(f.paths);
  const before = new Map((f.before ?? []).map((d) => [d.ref, d]));
  const after = new Map((f.after ?? []).map((d) => [d.ref, d]));
  const out = new Map<string, JourneyReason[]>();
  const add = (ref: string, r: JourneyReason) => out.set(ref, [...(out.get(ref) ?? []), r]);
  for (const ref of f.completed ?? []) add(ref, { kind: "completed" });
  const refs = [...new Set([...before.keys(), ...after.keys()])];
  for (const ref of refs) {
    const files = new Set([before.get(ref)?.test.file, after.get(ref)?.test.file].filter((x): x is string => !!x));
    for (const file of files) if (paths.has(file)) add(ref, { kind: "test", file });
  }
  if (paths.has(JOURNEYS_PATH)) {
    for (const ref of refs) {
      const b = before.get(ref);
      const a = after.get(ref);
      if (!b && a) add(ref, { kind: "entry", how: "added", fields: [] });
      else if (b && !a) add(ref, { kind: "entry", how: "removed", fields: [] });
      // Which steps wait on work changes neither what a person does nor the recording (AFK-4635), nor does where a round replays it (AFK-10901).
      else if (b && a && JSON.stringify({ ...b, waiting: undefined, onCopy: undefined }) !== JSON.stringify({ ...a, waiting: undefined, onCopy: undefined })) {
        add(ref, { kind: "entry", how: "changed", fields: (["test", "fast", "slow", "surfaces"] as const).filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k])) });
      }
    }
  }
  for (const n of f.named) for (const ref of new Set(n.refs)) add(ref, { kind: "named", todo: n.todo });
  return out;
}

/* ---------- reading what a commit declares ---------- */

/**
 * git in `cwd`, as the delivery gates run it (`tool("git")`, so a test's
 * `AFK_GIT` stand-in counts it): how it ended, `code` null where git never
 * answered (a spawn error, a kill, a timeout). Kept for good where every
 * revision it names is a full commit (`keptGit`, AFK-10005), and only what
 * git answered cleanly.
 */
async function git(cwd: string, args: string[], revs: string[], timeout = 30_000): Promise<Ran> {
  return allFull(...revs) ? await keptGit(cwd, args, { timeout }) : await run(tool("git"), args, { cwd, timeout });
}

/** What a commit declares in `.afk/journeys.yaml`. */
export type DeclarationsAt =
  | { state: "read"; file: JourneysFile }
  /** The commit has no such file. */
  | { state: "none" }
  /** The file doesn't parse, and why, in the parser's words. */
  | { state: "unparsed"; why: string }
  /** The commit itself can't be read. */
  | { state: "unread"; why: string };

/**
 * `.afk/journeys.yaml` as a commit has it, in a repo's bare or a clone: the
 * one way afk reads it at a commit. `rev` is a commit or a ref; at a full
 * commit, what it declares is kept for good. `held` says the caller knows
 * the repo holds the commit, as the lander does of what it just rebased
 * onto, so a commit with no file is told without asking git whether the
 * commit is there (AFK-14743).
 */
export async function declarationsAt(repo: string, rev: string, timeoutMs = 30_000, held = false): Promise<DeclarationsAt> {
  if (!allFull(rev)) return readDeclarations(repo, rev, timeoutMs, held);
  const key = `${repo}\n${rev}`;
  const had = declarations.get(key);
  if (had) return had;
  const at = await readDeclarations(repo, rev, timeoutMs, held);
  // A commit afk's copy lacks may arrive: only what it read of one it holds is kept.
  if (at.state !== "unread") {
    if (declarations.size >= MAX_DECLARATIONS) declarations.delete(declarations.keys().next().value!);
    declarations.set(key, at);
  }
  return at;
}

/** What each full commit declares, by repo and commit, kept for good (AFK-10005): on `globalThis`, as `keptGit`'s answers are. */
const declarations = ((globalThis as unknown as { __afkDeclarationsAtV1?: Map<string, DeclarationsAt> }).__afkDeclarationsAtV1 ??= new Map());
/**
 * Declarations kept, which bounds the heap they hold (each a commit's
 * journeys file, a few KB): Releases read whole at afk's size and judged
 * again after a move of three places read 7 (24 Nov 2026), about two a moved
 * version, so 2,000 hold those of about a thousand moves, weeks of them, and
 * a dropped one is read again once.
 */
const MAX_DECLARATIONS = 2_000;

/**
 * What a commit declares, read now. A read git never answered (a spawn
 * error, a kill, a timeout) is unread, never a commit with no file, so a gate
 * holds on it and the next read asks again (AFK-10005).
 */
async function readDeclarations(repo: string, rev: string, timeoutMs: number, held: boolean): Promise<DeclarationsAt> {
  // No copy at all is no answer git could give, and no fault of git's either.
  // Asked off the thread: a hub's bare repos are on the replicas' shared volume (AFK-14252).
  if (!(await access(/*turbopackIgnore: true*/ repo).then(() => true, () => false))) return missingAt(rev);
  const shown = await git(repo, ["show", `${rev}:${JOURNEYS_PATH}`], [rev], timeoutMs);
  if (!shown.ok) return shown.code === null ? unansweredAt(rev) : await noFileAt(repo, rev, timeoutMs, held);
  try {
    return { state: "read", file: parseJourneys(shown.stdout) };
  } catch (e) {
    return { state: "unparsed", why: (e as Error).message };
  }
}

/** A commit afk's copy lacks. */
const missingAt = (rev: string) => ({ state: "unread" as const, why: `${short(rev)} isn't in afk's copy of the repo` });
/** A read git never answered. */
const unansweredAt = (rev: string) => ({ state: "unread" as const, why: `${short(rev)} couldn't be read: git gave no answer` });

/**
 * A commit git showed no journeys file at: one with none, or one afk's copy
 * lacks, which git words alike, so git is asked whether the copy holds it,
 * unless the caller already knows it does (`held`, AFK-14743).
 */
async function noFileAt(repo: string, rev: string, timeoutMs: number, held: boolean): Promise<DeclarationsAt> {
  if (held) return { state: "none" };
  const there = await git(repo, ["cat-file", "-e", `${rev}^{commit}`], [rev], timeoutMs);
  if (there.code === null) return unansweredAt(rev);
  return there.ok ? { state: "none" } : missingAt(rev);
}

/** The journeys a commit declares: none where it has no file, or one that doesn't parse, or the commit can't be read. */
export function declaredIn(at: DeclarationsAt): JourneyDeclaration[] {
  return at.state === "read" ? at.file.journeys : [];
}

/* ---------- the todos a change landed ---------- */

/**
 * The criteria each of these todos is held to: its own, or its epic's where
 * it has none, by ref. A ref no todo has is left out.
 */
export async function criteriaOf(refs: readonly string[]): Promise<Map<string, string | null>> {
  return criteriaOfTodos(refs);
}

/** The todos among these whose criteria's `Journey:` lines name any of `journeys`, with those they name. */
export async function todosNaming(todos: readonly string[], journeys: readonly string[]): Promise<{ todo: string; refs: string[] }[]> {
  if (todos.length === 0 || journeys.length === 0) return [];
  const criteria = await criteriaOf(todos);
  return [...new Set(todos)].flatMap((todo) => {
    const refs = journeysNamed(criteria.get(todo) ?? null, journeys);
    return refs.length > 0 ? [{ todo, refs }] : [];
  });
}

/* ---------- a range of commits ---------- */

const short = (sha: string) => sha.slice(0, 7);

/** What changed the journeys between two commits of a repo, and what of it couldn't be read. */
export interface RangeChanges {
  /** Each journey changed, with every reason. */
  changes: Map<string, JourneyReason[]>;
  /** What couldn't be read, a line each. A reader holds every journey on it, and says that it couldn't read, never that the journey changed. */
  unread: string[];
}

/**
 * What changed each journey `to` declares between `from` and `to`: its test
 * file, its entry, and each landed todo naming it. Never throws: what can't
 * be read is a line in `unread`, which holds a gate (it fails closed) but
 * changes no journey.
 */
export async function rangeChanges(repo: string, from: string, to: string): Promise<RangeChanges> {
  if (from === to) return { changes: new Map(), unread: [] };
  const [before, after] = await Promise.all([declarationsAt(repo, from), declarationsAt(repo, to)]);
  if (before.state === "unread") return { changes: new Map(), unread: [before.why] };
  if (after.state === "unread") return { changes: new Map(), unread: [after.why] };
  const unread: string[] = [];
  const changed = await git(repo, ["diff", "--name-only", from, to], [from, to]);
  const diff = changed.ok ? changed.stdout : null;
  if (diff === null) unread.push(`the files changed from ${short(from)} to ${short(to)} couldn't be read`);
  const declared = declaredIn(after).map((d) => d.ref);
  let todos: string[] = [];
  try {
    todos = (await commitsBetween(repo, from, to, null)).map((c) => c.todo).filter((t): t is string => !!t);
  } catch {
    unread.push(`the todos landed from ${short(from)} to ${short(to)} couldn't be read`);
  }
  const changes = journeyChanges({
    before: declaredIn(before),
    after: declaredIn(after),
    paths: (diff ?? "").split("\n").filter(Boolean),
    named: await todosNaming(todos, declared),
  });
  for (const ref of changes.keys()) if (!declared.includes(ref)) changes.delete(ref);
  return { changes, unread };
}

/** What changed one journey across a range, a line each in the words its reasons take; none where nothing did. */
export function rangeLines(range: RangeChanges, ref: string): string[] {
  return (range.changes.get(ref) ?? []).map(reasonLine);
}
