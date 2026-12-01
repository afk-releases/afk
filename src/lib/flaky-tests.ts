import { BY_PLATFORM } from "./domain/todos";
import path from "node:path";
import { recordTestFileTimes } from "./store/bound/landings";
import { searchTodos, todoPrefixFor } from "./store/bound/products";
import { appendTodoBody, createTodo } from "./store/bound/todo-writes";
import type { Product } from "./domain/products";
import type { Todo } from "./domain/todos";
import { currentRules } from "./redaction-rules";
import { redactText } from "./redaction";
import type { CheckOutcome } from "./check-place/shared";
import { checkLabel } from "./check-column";
import { flakyTests, parseTestReport, ReportError, testsRan, type ReportedTest, type TestReport } from "./test-report";
import { log } from "./log";
import { fitOnPlan } from "./title-cut";

/**
 * A flaky test's fix todo (AFK-3086): a test that failed and then passed on
 * its runner's own retry, read from a check's report, keeps one open todo on
 * its product's list, in no epic, so in upkeep. Each sighting is a dated line
 * on it naming the landing, so the count is the lander's own rather than the
 * one Do's that met it.
 *
 * Which todo takes a sighting, among the product's open todos, in order:
 * - one this filed for the same test (its `- **Test:**` line);
 * - one whose title names the test's file by its name (AFK-2882's
 *   "order-shared.test.ts reads the open work twice under load"), as this
 *   filed titles until AFK-5731;
 * - one whose body names the file by its path in the repo and the test by its
 *   own title on the same line (AFK-3055's names `src/lib/read-memo.test.ts`
 *   and "answers the Inbox with a 304" only there). A body that only
 *   mentions the file takes none (AFK-3795), and the sighting lines this
 *   writes are left out of that reading, so a sighting once misplaced doesn't
 *   keep its todo matching.
 *
 * Only the first takes one this filed for another test: its title named its
 * file, and so its file's other tests took its sightings (AFK-5731).
 *
 * Otherwise one is filed. A test the report names no file for matches only
 * its own todo.
 */

export interface FlakySighting {
  /** The landing it flaked in. */
  landingId: string;
  /** The branch landing, as `s/<ref>/<branch>`. */
  branch: string;
  /** The todo the landing was for, where it was for one. */
  todoRef: string | null;
  /** The check whose report named it. */
  check: string;
  at: Date;
}

export interface FlakyRecorded {
  file: string | null;
  name: string;
  /** The fix todo that took the sighting. */
  todo: string;
  /** Whether this sighting filed it. */
  filed: boolean;
}

/** The line a fix todo this filed names its test by. */
export function testLine(t: Pick<ReportedTest, "file" | "name">): string {
  return `- **Test:** ${t.file ? `\`${t.file}\` › ` : ""}${t.name}`;
}

/** A dated sighting, as its line on the fix todo. */
export function sightingLine(t: Pick<ReportedTest, "file" | "name" | "message">, s: FlakySighting): string {
  const of = s.todoRef ? ` (${s.todoRef})` : "";
  const where = `landing ${s.landingId.slice(0, 8)} of \`${s.branch}\`${of}, check \`${s.check}\``;
  const message = t.message ? `: ${t.message.replace(/`/g, "'")}` : "";
  return `- ${utcMinute(s.at)}: ${where}, ${t.file ? `\`${path.posix.basename(t.file)}\` › ` : ""}${t.name}${message}`;
}

/** Whether a line of a body is a sighting `sightingLine` wrote. */
export function isSightingLine(line: string): boolean {
  return /^- \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2} UTC: landing [0-9a-f]{8} of `/.test(line);
}

/** A test's own title: the last segment of its name, without a Playwright project. */
export function testTitle(name: string): string {
  const parts = name.replace(/ \[[^\]]+\]$/, "").split(" › ");
  return parts[parts.length - 1];
}

/** What makes a sighting the same one again: a landing retried after a later step names it twice. */
function sightingKey(s: FlakySighting): string {
  return `landing ${s.landingId.slice(0, 8)} of \`${s.branch}\``;
}

const RETRY = "”, which passes only on a retry";

/**
 * A fix todo's headline (AFK-5731, AFK-11295): the work, then the test's own
 * title, quoted so it reads as a name, cut with … only where Plan's row at a
 * desk wouldn't show it whole. The file and the full name are in the body.
 */
export function fixTitle(t: Pick<ReportedTest, "name">, prefix: string): string {
  return fitOnPlan("Fix “", testTitle(t.name).trim() || t.name.trim(), RETRY, prefix);
}

export function fixBody(t: Pick<ReportedTest, "file" | "name" | "message">, s: FlakySighting): string {
  return [
    `Filed by the lander (AFK-3086): this test failed, then passed on its runner's own retry, as the report of the check \`${s.check}\` showed. A landing it flakes in still lands, but each flake costs a retry, and one that fails both times sinks a landing that never touched it. Each landing it flakes in adds a dated sighting below, so the count here is the lander's own.`,
    "",
    testLine(t),
    `- **Check:** \`${s.check}\``,
    "",
    "**Done when** the cause is found and fixed, or the test made to hold under load, and a run that forces that cause (a held response, a held clock, a stalled spawn: whatever it turns out to be) fails before the change and passes after it. Unforced runs pass without a fix, so no count of them shows one.",
    "",
    "**Sightings**",
    sightingLine(t, s),
  ].join("\n");
}

/** Whether an open todo already takes this test's sightings, and how surely: lower is surer. */
function matchOf(todo: Pick<Todo, "title" | "body">, t: Pick<ReportedTest, "file" | "name">): number | null {
  if (todo.body.includes(testLine(t))) return 0;
  if (!t.file || filedForATest(todo.body)) return null;
  if (titleNames(todo.title, t.file)) return 1;
  if (bodyNames(todo.body, t.file, testTitle(t.name))) return 2;
  return null;
}

/** Whether a body carries a `- **Test:**` line, as one this filed does: it is that test's, and takes no other's. */
function filedForATest(body: string): boolean {
  return body.split("\n").some((line) => line.startsWith("- **Test:** "));
}

/** Whether a line of a body, past its sighting lines, names both the file and the test's title. */
function bodyNames(body: string, file: string, title: string): boolean {
  if (!title) return false;
  return body.split("\n").some((line) => !isSightingLine(line) && line.includes(file) && line.includes(title));
}

/**
 * Whether a title names this file: by its whole path, or by its bare name
 * where the title gives it no directory. A title naming
 * `src/other/index.test.ts` doesn't name `src/lib/index.test.ts`.
 */
function titleNames(title: string, file: string): boolean {
  if (title.includes(file)) return true;
  const base = path.posix.basename(file);
  for (let at = title.indexOf(base); at >= 0; at = title.indexOf(base, at + 1)) {
    if (at === 0 || !/[/\\\w.-]/.test(title[at - 1])) return true;
  }
  return false;
}

async function openFixFor(product: Product, t: Pick<ReportedTest, "file" | "name">): Promise<Todo | null> {
  const term = t.file ? path.posix.basename(t.file) : t.name;
  const hits = (await searchTodos(product.id, term, 50)).filter((h) => h.state === "open");
  let best: { todo: Todo; rank: number } | null = null;
  for (const h of hits) {
    const rank = matchOf(h, t);
    if (rank !== null && (!best || rank < best.rank)) best = { todo: h, rank };
  }
  return best?.todo ?? null;
}

/**
 * Record each flaky test of a check's report against its fix todo, filing
 * one where no open todo takes it. Each test's error is redacted by afk's
 * current rules before it is written, as a check's output is before it is
 * shown.
 */
export async function recordFlakyTests(product: Product, tests: ReportedTest[], s: FlakySighting): Promise<FlakyRecorded[]> {
  if (tests.length === 0) return [];
  const rules = await currentRules();
  const { prefix } = await todoPrefixFor(product.id);
  const out: FlakyRecorded[] = [];
  for (const raw of tests) {
    const t = { ...raw, message: raw.message ? redactText(raw.message, rules).text : null };
    const open = await openFixFor(product, t);
    if (open) {
      const key = sightingKey(s);
      const line = sightingLine(t, s);
      // The same landing's checks run again after a later step sent it round (AFK-2280's attempts): one sighting.
      if (!(open.body.includes(key) && open.body.includes(t.name))) await appendTodoBody(BY_PLATFORM, open.id, line);
      out.push({ file: t.file, name: t.name, todo: open.ref, filed: false });
      continue;
    }
    const filed = await createTodo(product.id, fixTitle(t, prefix), { creator: "agent", part: "lander" }, fixBody(t, s));
    out.push({ file: t.file, name: t.name, todo: filed.ref, filed: true });
  }
  return out;
}

function utcMinute(d: Date): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ${hh}:${mm} UTC`;
}

/** What a landing's reports came to: the flaky tests each took a sighting for, why any report went unread, and the test files each timed. */
export interface ReportsRead {
  flaky: (FlakyRecorded & { check: string })[];
  unread: string[];
  /** How many test files each check's report timed, kept against its run (AFK-2361). */
  timed: { check: string; files: number }[];
}

/**
 * Read each check's report (AFK-3086), record its flaky tests and keep each
 * test file's time against its run (AFK-2361). Never throws: a report that
 * can't be read, or a sighting or a time that can't be written, is said in
 * `unread`, and the landing goes on as its checks' exit codes say.
 */
export async function recordReports(product: Product, outcomes: Pick<CheckOutcome, "name" | "shard" | "report" | "runId">[], s: Omit<FlakySighting, "check">): Promise<ReportsRead> {
  const read: ReportsRead = { flaky: [], unread: [], timed: [] };
  // Each shard's report is read as a check's own (AFK-4129), named as its shard where one is unread.
  for (const o of outcomes) {
    if (!o.report) continue;
    if ("missing" in o.report) {
      read.unread.push(`${checkLabel(o)}: ${o.report.missing}`);
      continue;
    }
    let report: TestReport;
    try {
      report = parseTestReport(o.report.text);
    } catch (e) {
      // Only the parser's own fixed words: anything else might quote what the branch's code wrote.
      read.unread.push(`${checkLabel(o)}: its report doesn't parse, as ${e instanceof ReportError ? e.message : "it couldn't be read"}`);
      continue;
    }
    if (o.runId && report.files.length > 0) {
      try {
        await recordTestFileTimes(o.runId, report.files, testsRan(report), report.wholeFiles);
        read.timed.push({ check: o.name, files: report.files.length });
      } catch (e) {
        log.warn("lander", `${product.slug}: ${o.name}'s test file times weren't recorded`, e);
        // Fixed words: the store's error can quote the paths the branch's report named.
        read.unread.push(`${o.name}: its test file times weren't recorded`);
      }
    }
    const tests: ReportedTest[] = flakyTests(report);
    try {
      for (const r of await recordFlakyTests(product, tests, { ...s, check: o.name })) read.flaky.push({ ...r, check: o.name });
    } catch (e) {
      log.warn("lander", `${product.slug}: ${o.name}'s flaky tests weren't recorded`, e);
      read.unread.push(`${o.name}: its flaky tests weren't recorded, as ${(e as Error).message}`);
    }
  }
  return read;
}
