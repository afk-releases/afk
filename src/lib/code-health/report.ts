/**
 * The code-health reading's report (AFK-10364), as `code_health.py` writes
 * it: one CSV, every field quoted by Python's csv module, read here by a
 * strict RFC 4180 reader. A file's name or contents reach the hub only
 * inside a quoted field, so neither can forge a row: a quote is doubled, a
 * newline stays in its field, and anything else ends the read as garbled.
 */

export type Side = "base" | "head";

export interface FileRow {
  side: Side;
  path: string;
  /** lizard's name for the reader that read it: `typescript`, `python`. */
  language: string;
  lines: number;
  functions: number;
  averageComplexity: number;
  /** The file's functions' cognitive complexity, summed. */
  cognitive: number;
  /** The lengths of its runs of two or more asserts in a row, where it is a test file. */
  assertionRuns: number[];
}

export interface FunctionRow {
  side: Side;
  path: string;
  name: string;
  line: number;
  endLine: number;
  lines: number;
  complexity: number;
  cognitive: number;
  arguments: number;
  /** Null in a language whose blocks lizard doesn't track. */
  nesting: number | null;
  bumps: number | null;
  conditionOperators: number | null;
  returns: number;
  isConstructor: boolean;
  /** The digests of its own lines, trimmed, as a change's reading gives them (AFK-10594); empty on a whole repo's. */
  digests: string[];
}

export interface DuplicateRow {
  side: Side;
  group: number;
  path: string;
  line: number;
  endLine: number;
  /** The digest of the block's lines, trimmed: equal blocks at base and head digest alike. */
  digest: string;
}

export interface Report {
  files: FileRow[];
  functions: FunctionRow[];
  unread: { side: Side; path: string }[];
  errors: { side: Side; path: string; why: string }[];
  duplicates: DuplicateRow[];
}

/**
 * How many characters the hub reads before it lets its thread go
 * (Verification standard 2.20): a whole repo's report runs to millions of
 * characters, and is read a slice at a time, never in one hold of the
 * stall line's 500 ms (`AFK_STALL_MS`). Measured on afk's whole-repo report
 * (12.2 M characters, 109,509 rows, 104,865 functions; AFK-10364's round
 * 2): with this slice, `READ_ROWS` and `JUDGE_FILES`, the longest hold was
 * 55 to 90 ms over six runs on two machines, so a slice could grow fivefold
 * before nearing the line, and a slower CPU keeps a margin of the same
 * size. 256 Ki characters is about a fiftieth of afk's report, parsed in a
 * few milliseconds a slice.
 */
export const READ_CHARS = 1 << 18;
/** How many rows the hub checks and types before it lets its thread go: 5,000, about a twentieth of afk's report, held in well under the longest hold `READ_CHARS` measured. */
export const READ_ROWS = 5_000;

/** Let the server's thread go, for whatever else waits on it. */
export const letGo = () => new Promise((resolve) => setImmediate(resolve));

/** Every record of a CSV text, each a list of its fields, or why it isn't one. */
export async function csvRecords(text: string): Promise<string[][] | { garbled: string }> {
  const records: string[][] = [];
  let read = 0;
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let fieldStart = true;
  for (let i = 0; i < text.length; i++) {
    if (i - read >= READ_CHARS) {
      read = i;
      await letGo();
    }
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        const next = text[i + 1];
        if (next !== undefined && next !== "," && next !== "\n" && next !== "\r") return { garbled: `a quoted field ends at character ${i} before a comma or a line's end` };
      }
      continue;
    }
    if (c === '"') {
      if (!fieldStart) return { garbled: `a quote stands inside an unquoted field at character ${i}` };
      quoted = true;
      fieldStart = false;
    } else if (c === ",") {
      record.push(field);
      field = "";
      fieldStart = true;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      fieldStart = true;
    } else {
      field += c;
      fieldStart = false;
    }
  }
  if (quoted) return { garbled: "the text ends inside a quoted field" };
  if (!fieldStart || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

const WIDTH: Record<string, number> = { file: 9, function: 16, unread: 3, error: 4, duplicate: 7, end: 2 };

function count(v: string, what: string): number {
  if (!/^\d+$/.test(v)) throw new Error(`${what} isn't a count: ${JSON.stringify(v)}`);
  return Number(v);
}

function optional(v: string, what: string): number | null {
  return v === "" ? null : count(v, what);
}

/** A field's space-separated items, none where it is empty. */
const listed = (v: string): string[] => (v === "" ? [] : v.split(" "));

function side(v: string): Side {
  if (v !== "base" && v !== "head") throw new Error(`a row's side is ${JSON.stringify(v)}, neither base nor head`);
  return v;
}

/**
 * The report from its text, or why it isn't one: every row of a kind the
 * script writes, at its width, its numbers numbers, and the `end` row last,
 * counting the rows before it, so a report cut short never reads as whole.
 */
export async function readReport(text: string): Promise<Report | { garbled: string }> {
  const records = await csvRecords(text);
  if ("garbled" in records) return records;
  const report: Report = { files: [], functions: [], unread: [], errors: [], duplicates: [] };
  try {
    const last = records.at(-1);
    if (!last || last[0] !== "end" || last.length !== WIDTH.end) throw new Error("it has no end row, so it was cut short");
    if (count(last[1], "the end row") !== records.length - 1) throw new Error(`its end row counts ${last[1]} rows where ${records.length - 1} came before it`);
    for (const [n, r] of records.slice(0, -1).entries()) {
      if (n > 0 && n % READ_ROWS === 0) await letGo();
      const width = WIDTH[r[0]];
      if (width === undefined || r[0] === "end") throw new Error(`row ${n + 1} is of no kind the reading writes: ${JSON.stringify(r[0])}`);
      if (r.length !== width) throw new Error(`row ${n + 1}, a ${r[0]} row, has ${r.length} fields, not ${width}`);
      if (r[0] === "file") {
        const average = Number(r[6]);
        if (!/^\d+(\.\d+)?$/.test(r[6])) throw new Error(`row ${n + 1}'s average complexity isn't a number: ${JSON.stringify(r[6])}`);
        report.files.push({
          side: side(r[1]),
          path: r[2],
          language: r[3],
          lines: count(r[4], "a file's lines"),
          functions: count(r[5], "a file's functions"),
          averageComplexity: average,
          cognitive: count(r[7], "a file's cognitive complexity"),
          assertionRuns: listed(r[8]).map((x) => count(x, "a run of asserts")),
        });
      } else if (r[0] === "function") {
        if (r[14] !== "0" && r[14] !== "1") throw new Error(`row ${n + 1}'s constructor mark is ${JSON.stringify(r[14])}`);
        report.functions.push({
          side: side(r[1]),
          path: r[2],
          name: r[3],
          line: count(r[4], "a function's line"),
          endLine: count(r[5], "a function's last line"),
          lines: count(r[6], "a function's lines"),
          complexity: count(r[7], "a function's complexity"),
          cognitive: count(r[8], "a function's cognitive complexity"),
          arguments: count(r[9], "a function's arguments"),
          nesting: optional(r[10], "a function's nesting"),
          bumps: optional(r[11], "a function's bumps"),
          conditionOperators: optional(r[12], "a function's operators in a condition"),
          returns: count(r[13], "a function's returns"),
          isConstructor: r[14] === "1",
          digests: listed(r[15]),
        });
      } else if (r[0] === "unread") report.unread.push({ side: side(r[1]), path: r[2] });
      else if (r[0] === "error") report.errors.push({ side: side(r[1]), path: r[2], why: r[3] });
      else {
        report.duplicates.push({
          side: side(r[1]),
          group: count(r[2], "a duplicate's group"),
          path: r[3],
          line: count(r[4], "a duplicate's line"),
          endLine: count(r[5], "a duplicate's last line"),
          digest: r[6],
        });
      }
    }
  } catch (e) {
    return { garbled: (e as Error).message };
  }
  return report;
}
