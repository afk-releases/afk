import { names, passagesOf } from "./code-health/record";
import { run } from "./run-command";

/**
 * The Test shape files list at a Verify ask (AFK-11532, the Verification
 * standard's rule 5.7): each listed file a change touches goes to its
 * Verify with its row, and a rise in the calls the file asserts, from the
 * merge base to the head, refuses the ask unless a commit message on the
 * branch explains it, as a code-health finding is explained (AFK-10366).
 * The explanation is the Do's claim, which the Verify judges against rules
 * 5.5 and 5.7.
 */

/** The list's title, as the Test shape retrofit names it (`wakes.ts`): its parts' titles begin with it. */
export const TEST_SHAPE_LIST_TITLE = "Test shape files list";

/** The words that, beside a listed file's whole path in one paragraph or list item of a commit message, explain a rise in its calls. */
export const CALLS_ASSERTED = "calls asserted";

/** What `wait_for`'s description and the briefing's Landing lines say a Verify ask refuses on the list's account. */
export const CALLS_RISE = `adds to the calls asserted in a test file the product's ${TEST_SHAPE_LIST_TITLE} names (\`toHaveBeenCalled…\`, \`.mock.calls\` and their kin), unless one paragraph or list item of a commit message on the branch names the file's whole path and "${CALLS_ASSERTED}"`;

/** One of the list's rows: a file, its cost in minutes a landing, what in it breaks the rules, and its home (a todo, or *when touched*). */
export interface ShapeRow {
  path: string;
  minutes: string;
  breaks: string;
  home: string;
}

/** A row of the list's table: a backticked path and three more cells. */
const ROW = /^\|\s*`([^`]+)`\s*\|([^|]*)\|([^|]*)\|([^|]*)\|\s*$/;

/** The rows of the list and its parts, by path; a line of any other shape is no row. */
export function rowsOf(markdown: string): Map<string, ShapeRow> {
  const rows = new Map<string, ShapeRow>();
  for (const line of markdown.split("\n")) {
    const m = ROW.exec(line.trim());
    if (m) rows.set(m[1], { path: m[1], minutes: m[2].trim(), breaks: m[3].trim(), home: m[4].trim() });
  }
  return rows;
}

/**
 * Every form the list counts as a call asserted (rule 5.5): the call and
 * return matchers, Jest's aliases and `not.` forms among them, and reads of
 * a mock's calls and results, each counted by occurrence.
 */
const CALL_FORMS = /\btoHaveBeen(?:Last|Nth)?Called\w*|\btoBe(?:Last|Nth)?Called\w*|\b(?:last|nth)CalledWith\b|\btoHave(?:Last|Nth)?Returned\w*|\.mock\.(?:calls|results|lastCall)\b/g;

/** How many calls `source` asserts, as the list counts them. */
export function assertedCalls(source: string): number {
  return source.match(CALL_FORMS)?.length ?? 0;
}

/** A message's paragraphs, each list item its own, so a list of paths explains only the item that says why: the splitter a function's explanation reads too (AFK-11679). */
export const paragraphsOf = passagesOf;

/** Whether `message` explains a rise in the calls `path` asserts: one paragraph or list item names the whole path and `CALLS_ASSERTED`. */
export function explainsCalls(message: string, path: string): boolean {
  return paragraphsOf(message).some((p) => p.includes(CALLS_ASSERTED) && names(p, path));
}

/** A listed file the change touches: its row, where it is at the head, and the calls it asserts at each end, with the commit that explains a rise. */
export interface ListedTouch {
  row: ShapeRow;
  /** Its path at the head, which a rename moves; null where the change deletes it. */
  headPath: string | null;
  base: number;
  head: number;
  /** The commit whose message explains a rise, where one does. */
  explainedBy?: string;
}

/** Whether the change adds to the calls a listed file asserts. */
export function rises(t: ListedTouch): boolean {
  return t.head > t.base;
}

/** A commit on the branch: its sha and its whole message. */
export interface BranchCommit {
  sha: string;
  message: string;
}

/** The listed files among `paths`, each with its counts at both ends and the commit that explains a rise. */
export function touchesOf(rows: Map<string, ShapeRow>, paths: readonly string[], counts: ReadonlyMap<string, { headPath: string | null; base: number; head: number }>, commits: readonly BranchCommit[]): ListedTouch[] {
  const out: ListedTouch[] = [];
  for (const path of new Set(paths)) {
    const row = rows.get(path);
    const count = counts.get(path);
    if (!row || !count) continue;
    const touch: ListedTouch = { row, ...count };
    const by = rises(touch) ? commits.find((c) => explainsCalls(c.message, count.headPath ?? path)) : undefined;
    out.push(by ? { ...touch, explainedBy: by.sha } : touch);
  }
  return out;
}

/** How a touch's row and counts read, for the refusal and the brief. */
function touchWords(t: ListedTouch): string {
  const moved = t.headPath && t.headPath !== t.row.path ? ` (\`${t.headPath}\` at the head)` : "";
  return `\`${t.row.path}\`${moved}, whose row reads ${JSON.stringify(t.row.breaks)} (home ${JSON.stringify(t.row.home)}, ${t.row.minutes} minutes a landing), asserts ${t.base} call${t.base === 1 ? "" : "s"} at the merge base and ${t.head} at the head`;
}

/** The ask's refusal for the rises no commit message explains, or null where there are none. */
export function testShapeRefusal(touches: readonly ListedTouch[]): string | null {
  const left = touches.filter((t) => rises(t) && !t.explainedBy);
  if (left.length === 0) return null;
  return [
    `This branch adds to the calls asserted in ${left.length === 1 ? "a file" : `${left.length} files`} the ${TEST_SHAPE_LIST_TITLE} names, which rule 5.7 sends back unless the change says why, and no commit message on the branch explains ${left.length === 1 ? "it" : "them"}. No Verify was asked for.`,
    ...left.map((t) => `- ${touchWords(t)}.`),
    `Cut each added call, or, where each is an outcome at the process's edge (rule 5.5) or the file is no worse, say so in a commit message: one paragraph or list item naming the file's whole path and the words "${CALLS_ASSERTED}", with why, for your Verify to judge. Push again and ask for your Verify again.`,
  ].join("\n");
}

/** The brief's line: each listed file the change touches with its row, any rise with its counts and what explains it, and its times at both ends where the test-time run took them (AFK-14731), by its path at the base. */
export function testShapeLine(touches: readonly ListedTouch[], times: ReadonlyMap<string, string> = new Map()): string | null {
  if (touches.length === 0) return null;
  const each = touches.map((t) => {
    const timed = times.get(t.row.path);
    return `${touchWords(t)}${t.explainedBy ? `, a rise commit ${t.explainedBy} explains as the Do's claim` : ""}${timed ? `, afk's test-time run reading ${timed}` : ""}`;
  });
  return `- The ${TEST_SHAPE_LIST_TITLE}'s rows for the listed files this change touches (rule 5.7: a listed file is never made worse, and its time and count of tests at the merge base and the head are afk's test-time run's where it took them, the proof's where it didn't), weighed as the afk:verify skill says: ${each.join("; ")}.`;
}

/** The rename each deleted path took from `base` to `head`, by its old path, as `git diff -M` reads it. */
async function renamesOf(git: string, base: string, head: string): Promise<Map<string, string>> {
  const r = await run("git", ["diff", "-M", "--name-status", "-z", base, head], git);
  if (!r.ok) throw new Error(`the renames from ${base.slice(0, 7)} to ${head.slice(0, 7)} couldn't be read: ${r.stderr.slice(0, 300)}`);
  const parts = r.stdout.split("\0");
  const out = new Map<string, string>();
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith("R")) out.set(parts[i + 1], parts[i + 2]);
    if (/^[RC]/.test(parts[i])) i += 2;
    else if (parts[i]) i += 1;
  }
  return out;
}

/** The calls the file at `path` asserts at `sha`, or null where it isn't there. */
async function callsAt(git: string, sha: string, path: string): Promise<number | null> {
  const r = await run("git", ["show", `${sha}:${path}`], git);
  return r.ok ? assertedCalls(r.stdout) : null;
}

/** Each listed path among `paths` with its path at the head and the calls it asserts at both ends, following a rename. */
export async function countsOf(git: string, base: string, head: string, listed: readonly string[]): Promise<Map<string, { headPath: string | null; base: number; head: number }>> {
  const out = new Map<string, { headPath: string | null; base: number; head: number }>();
  if (listed.length === 0) return out;
  const renames = await renamesOf(git, base, head);
  for (const path of listed) {
    const moved = renames.get(path) ?? path;
    const [before, after] = await Promise.all([callsAt(git, base, path), callsAt(git, head, moved)]);
    out.set(path, { headPath: after === null ? null : moved, base: before ?? 0, head: after ?? 0 });
  }
  return out;
}

/** The branch's commits from `base` to `head`, each with its whole message. */
export async function commitsOf(git: string, base: string, head: string): Promise<BranchCommit[]> {
  const r = await run("git", ["log", "-z", "--format=%h%x1f%B", `${base}..${head}`], git);
  if (!r.ok) throw new Error(`the commits on ${head.slice(0, 7)} couldn't be read: ${r.stderr.slice(0, 300)}`);
  return r.stdout
    .split("\0")
    .map((record) => record.split("\x1f"))
    .filter((p) => p.length === 2)
    .map(([sha, message]) => ({ sha: sha.trim(), message }));
}

/** The listed files a change from `range.base` to `range.head` touches, read in `git`, against the list's `markdown`. */
export async function listedTouches(git: string, range: { base: string; head: string }, paths: readonly string[], markdown: string): Promise<ListedTouch[]> {
  const { base, head } = range;
  const rows = rowsOf(markdown);
  const listed = [...new Set(paths)].filter((p) => rows.has(p));
  if (listed.length === 0) return [];
  const [counts, commits] = await Promise.all([countsOf(git, base, head, listed), commitsOf(git, base, head)]);
  return touchesOf(rows, listed, counts, commits);
}
