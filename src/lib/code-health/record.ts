import type { CheckOutcome } from "../check-place/shared";
import { codeHealthLimit, type SmellKey } from "../code-health-limits";
import { OUTPUT_TAIL } from "../output-tail";
import { findingHead, findingLines, type DuplicateFinding, type FileFinding, type Findings, type FunctionFinding } from "./findings";
import type { Reading } from "./reading";

/**
 * A code-health reading as afk records it (AFK-10365, the code-health
 * plan's R3): the run `code-health` the lander records on every landing,
 * and the one a Verify ask records over its branch. The run's output is the
 * finding in the plan's words, capped so its head survives every cut after
 * it; a landing's run keeps its counts as the run's readings (AFK-10240),
 * so a query sums a product's week.
 */

/** The name its runs are recorded under, wherever they show. */
export const CODE_HEALTH_CHECK = "code-health";

/**
 * The most of a recorded finding's output: its lines are cut, with `and N
 * more` last, inside the tail a run's row keeps (`OUTPUT_TAIL`), so the
 * head is never what the tail drops.
 */
export const RECORDED_CHARS = OUTPUT_TAIL - 1_000;

const ANONYMOUS = "(anonymous)";

/** Where `text` names `word` whole: not inside a longer name or path. */
export function names(text: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$./-])${escaped}(?![\\w$/-])`).test(text);
}

/** A line that opens a markdown list item: `-`, `*` or `+`, or a number and a dot or bracket, then a space. */
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

/**
 * A message's paragraphs and list items (AFK-11679): text between blank
 * lines, each list item cut from the lines before it and running to the next
 * item or blank line, as markdown reads them.
 */
export function passagesOf(message: string): string[] {
  const out: string[] = [];
  let at: string[] = [];
  const close = () => {
    if (at.length) out.push(at.join("\n"));
    at = [];
  };
  for (const line of message.split("\n")) {
    if (line.trim() === "") close();
    else {
      if (LIST_ITEM.test(line)) close();
      at.push(line);
    }
  }
  close();
  return out;
}

/**
 * Whether one passage of `message` names `subject` and each of `limits`
 * (AFK-11679): a run of whitespace reads as one space, since a name often
 * crosses a body's wrap, and a limit's name is read in any case, since one
 * may open a sentence. What `subject` asks of the passage is its own.
 */
export function passageNames(message: string, subject: (passage: string) => boolean, limits: readonly string[]): boolean {
  return passagesOf(message).some((raw) => {
    const p = raw.replace(/\s+/g, " ");
    const lower = p.toLowerCase();
    return subject(p) && limits.every((l) => lower.includes(l.toLowerCase()));
  });
}

/** Whether one passage of `message` names `fn` as an exception: its path, its name and the short name of each limit it is past (AFK-11679). */
function explainsFunction(message: string, fn: FunctionFinding): boolean {
  if (fn.name === ANONYMOUS) return false;
  const limits = fn.figures.map((f) => codeHealthLimit(f.key).name);
  return passageNames(message, (p) => names(p, fn.path) && names(p, fn.name), limits);
}

/**
 * Whether a commit message explains a finding (AFK-10351's rule, 26 Nov
 * 2026), for the Verify to judge: one paragraph or list item of a message
 * names a function's path, its name and the short name of each limit it is
 * past (AFK-11679), so a body that only describes the change explains
 * nothing; one message names a file's path and the short name of each limit
 * it is past; or a path of a duplicated block's group and "duplicated
 * lines", each limit's name read in any case and across a wrap (AFK-12358). A path alone explains nothing, and an anonymous function never is
 * explained, since naming it is the fix.
 */
export function explains(message: string, finding: { fn: FunctionFinding } | { file: FileFinding } | { duplicate: DuplicateFinding }): boolean {
  if ("fn" in finding) return explainsFunction(message, finding.fn);
  // A limit's name read as a function's passage reads it (AFK-12358): a wrap or a capital hides nothing.
  const said = message.replace(/\s+/g, " ").toLowerCase();
  const limit = (key: SmellKey) => said.includes(codeHealthLimit(key).name.toLowerCase());
  if ("file" in finding) return names(message, finding.file.path) && finding.file.figures.every((f) => limit(f.key));
  return finding.duplicate.blocks.some((b) => names(message, b.path)) && limit("duplicatedLines");
}

/** The findings no commit message among `messages` explains: what R4's refusal lists, and what the landing's count leaves out. */
export function unexplained(f: Findings, messages: readonly string[]): Pick<Findings, "functions" | "files" | "duplicates"> {
  const by = (finding: Parameters<typeof explains>[1]) => messages.some((m) => explains(m, finding));
  return {
    functions: f.functions.filter((fn) => !by({ fn })),
    files: f.files.filter((file) => !by({ file })),
    duplicates: f.duplicates.filter((duplicate) => !by({ duplicate })),
  };
}

/** The finding in the plan's words, its lines cut to fit `chars` with `and N more` last. */
export function recordedWords(f: Findings, chars = RECORDED_CHARS): string {
  const head = findingHead(f);
  const lines = findingLines(f);
  const shown: string[] = [];
  let used = head.length;
  for (const [i, line] of lines.entries()) {
    const more = i + 1 < lines.length ? `\nand ${(lines.length - i - 1).toLocaleString("en-GB")} more`.length : 0;
    if (used + 1 + line.length + more > chars) {
      shown.push(`and ${(lines.length - i).toLocaleString("en-GB")} more`);
      break;
    }
    shown.push(line);
    used += 1 + line.length;
  }
  return [head, ...shown].join("\n");
}

/** The names a landing's run keeps its counts under, which a query sums a week by (AFK-10369, AFK-11276). */
export const READING_NAMES = {
  read: "functions read",
  smelly: "functions with a smell",
  explained: "functions a commit body explains",
  newOrChanged: "functions new or changed",
  alreadyPast: "functions new or changed, already past a limit and no worse",
  unread: "files not read",
} as const;

/** A landing's counts, as the run's readings file would give them (`check-readings.ts`'s form). */
export function readingsOf(f: Findings, messages: readonly string[]): string {
  const left = unexplained(f, messages);
  const count = (name: string, value: number, unit: string, better: "higher" | "lower" | null) => ({ name, value, unit, ...(better ? { better } : {}) });
  return JSON.stringify({
    readings: [
      count(READING_NAMES.read, f.read.functions, "functions", null),
      count(READING_NAMES.smelly, f.functions.length, "functions", "lower"),
      count(READING_NAMES.explained, f.functions.length - left.functions.length, "functions", null),
      count("files past a limit", f.files.length, "files", "lower"),
      count("duplicated blocks", f.duplicates.length, "blocks", "lower"),
      count(READING_NAMES.unread, f.unread.length, "files", "lower"),
      count(READING_NAMES.newOrChanged, f.read.newOrChanged, "functions", null),
      count(READING_NAMES.alreadyPast, f.read.alreadyPast, "functions", null),
    ],
  });
}

/**
 * How a recorded reading that didn't finish ended, on one line, in words
 * that follow "the code-health reading": its run's output, which
 * `readingOutcome` gave it in those words, cut to 300 characters; any other
 * output is why it couldn't run.
 */
export function endedWords(output: string): string {
  const own = output.startsWith("the code-health reading ");
  const said = output.replace(/^the code-health reading /, "").replace(/:?\s*\n\s*/g, ": ").slice(0, 300);
  return own ? said : `couldn't run: ${said}`;
}

/**
 * A reading as its run ends: a finished reading passes whatever it found,
 * in words, with its counts; one that didn't finish ends as its pod did
 * where it timed out or was interrupted, and otherwise as could not run,
 * saying why. None ever fails a landing.
 */
export function readingOutcome(reading: Reading, messages: readonly string[]): CheckOutcome {
  if ("failed" in reading) {
    const state = reading.ended === "timed_out" || reading.ended === "interrupted" ? reading.ended : "error";
    return { name: CODE_HEALTH_CHECK, state, output: reading.failed, readings: { missing: reading.failed.split("\n")[0] } };
  }
  return {
    name: CODE_HEALTH_CHECK,
    state: "passed",
    output: recordedWords(reading.findings),
    readings: { text: readingsOf(reading.findings, messages) },
    unexplained: unexplainedOf(reading.findings, messages),
  };
}

/** The findings no message among `messages` explains, counted by kind, with their lines; files not read are no finding. */
function unexplainedOf(f: Findings, messages: readonly string[]): NonNullable<CheckOutcome["unexplained"]> {
  const left = unexplained(f, messages);
  return { functions: left.functions.length, files: left.files.length, duplicates: left.duplicates.length, lines: findingLines({ ...f, ...left, unread: [] }) };
}

/** The most of a refusal's finding lines, past which it ends `and N more`: the refusal reaches the Do as a tool's answer. */
export const REFUSED_LINES = 40;

/**
 * Why a Verify ask is refused before its round (AFK-10366, the plan's
 * Decided 5), in the plan's words: each kind of finding no commit message
 * explains counted where it isn't nought, how each is explained, and the
 * findings' lines, capped at {@link REFUSED_LINES}.
 */
export function unexplainedRefusal(u: NonNullable<CheckOutcome["unexplained"]>): string {
  const counts = [
    u.functions ? plural(u.functions, "function", "functions") : null,
    u.files ? plural(u.files, "file", "files") : null,
    u.duplicates ? plural(u.duplicates, "duplicated block", "duplicated blocks") : null,
  ].filter((c): c is string => c !== null);
  const found = counts.length < 2 ? counts.join("") : `${counts.slice(0, -1).join(", ")} and ${counts[counts.length - 1]}`;
  const lines = u.lines.length > REFUSED_LINES ? [...u.lines.slice(0, REFUSED_LINES), `and ${(u.lines.length - REFUSED_LINES).toLocaleString("en-GB")} more`] : u.lines;
  return [
    `afk's code-health reading found ${found} in this branch past a Code health limit that no commit body explains. No Verify was asked for. Split each function, or, where its shape is inherent, name it in a commit body with why, for your Verify to judge: a function by its file and name and the name of each limit it is past, in one paragraph or list item, a file by its path and the limit's name, a duplicated block by a path in its group and "duplicated lines". Push again and ask for your Verify again. The reading said:`,
    ...lines,
  ].join("\n");
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
