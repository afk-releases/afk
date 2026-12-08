import { createHash } from "node:crypto";
import type { Check } from "./checks";
import type { Reading, ReadingsKept } from "./domain/check-readings";

/**
 * A check's readings (AFK-10240): the figures a product's own check writes
 * to the file its `readings:` names, which afk keeps against the run.
 *
 * The file is the product's own JSON, as small as a gate's figures:
 *
 *   {"readings": [{"name": "answers correct", "value": 0.91, "unit": "share", "target": 0.9, "better": "higher"}]}
 *
 * Each entry has a `name` and a finite `value`; `unit`, a finite `target`
 * and `better` (`higher` or `lower`) are its own to give. The file is read
 * whole or not at all: one entry past these leaves the run's readings
 * unread, saying why, so a reader never sees half a gate.
 *
 * Nothing of afk reaches the cell for it: a check that declares readings is
 * handed to its cell as a check whose command runs the check's own and then
 * puts what it wrote into one file, its carry ({@link carriedCheck}), which
 * the cell hands back as it hands back a `report:` (AFK-3178). The hub takes
 * the carry apart again ({@link fromCarry}). A readings file missing,
 * malformed or past its cap never changes how the check or its landing
 * ends: the run keeps its readings as unread, with why.
 */

/**
 * The most of a readings file afk reads: 64 KiB, the cap AFK-10240 set. The
 * hub holds a carry's readings in memory to parse them, and a run's row in
 * check_runs keeps them as jsonb, so this bounds both, and what
 * read_readings answers for one check's run.
 */
export const READINGS_MAX_BYTES = 65_536;
/**
 * The most readings one file may hold. The 64 KiB above bounds the file,
 * not what is kept of it: each reading is kept with its unit, target and
 * better, null where the file left them out, so a file of short readings
 * (`{"name":"a","value":1}`, 22 bytes, kept as 62) would keep about 2.8
 * times its size.
 * A reading at its longest kept form, a name of {@link READING_NAME_MAX}
 * and a unit of {@link READING_UNIT_MAX} ASCII characters with two numbers
 * of 23 characters and its keys, is 264 bytes, so 248 fit in 64 KiB; 200 keeps
 * a run's row, and a reader's answer, inside the file's own cap.
 */
export const READINGS_MAX = 200;
/**
 * The longest a reading's name may be, in characters. A name ties one
 * figure's runs together over time, and a reader quotes it, so it is a
 * label, not a sentence: 120 is the cap browser errors give a name
 * (`BROWSER_ERROR_NAME_MAX`), as AFK-10209 settled for this file.
 */
export const READING_NAME_MAX = 120;
/**
 * The longest a reading's unit may be, in characters: 40 holds a unit in
 * words, such as "requests per second per pod" (27), as AFK-10209 settled.
 * With the name's cap it sets the longest kept reading {@link READINGS_MAX}
 * is derived from.
 */
export const READING_UNIT_MAX = 40;
/**
 * How long `timeout` gives a check past its bound, after its TERM, before
 * it KILLs it: time for the check to write its files out on the TERM, as a
 * test runner writes its report in a few seconds; ten holds that, and is
 * the share of {@link CARRY_GRACE_MS} the cell's pod spends before the copies.
 */
export const CARRY_KILL_GRACE_S = 10;

/**
 * Starts the clock a step's run reads to tell whether `timeout` ended it
 * (AFK-13437): in nanoseconds where the image's `date` prints `%N` as
 * digits, so a step that exits 124 by itself under its bound never reads as
 * ended at it because its run crossed a second boundary, and in whole
 * seconds where it can't. It sets `t0`, `tf`, the format `date` reads it in,
 * and `tu`, its units in a second, for {@link pastBoundSh}.
 */
export const BOUND_CLOCK_SH = `tf=%s%N; t0=$(date +$tf 2>/dev/null); case "$t0" in ''|*[!0-9]*) tf=%s;; *) [ \${#t0} -gt 10 ] || tf=%s;; esac; if [ "$tf" = %s ]; then t0=$(date +%s); tu=1; else tu=1000000000; fi`;

/** A shell test of whether `secs` have passed since {@link BOUND_CLOCK_SH} started its clock. */
export const pastBoundSh = (secs: number) => `[ $(( $(date +$tf) - t0 )) -ge $(( ${secs} * tu )) ]`;
/**
 * How long a carried check's pod runs past the check's own bound: the kill
 * grace above, then the carry's two copies of a report of up to the 64 MiB a
 * cell reads (`REPORT_MAX_BYTES`), 128 MiB written, which take 6.7 s even
 * at 20 MB/s, a slow network disk's rate. That is about 17 s; a minute holds
 * it more than three times over, so a slow disk never has the cell end the
 * pod before the carry is written.
 */
export const CARRY_GRACE_MS = 60_000;

/** What became of a run's readings file: its text, or why there is none, in afk's own words. */
export type ReadingsBack = { text: string } | { missing: string };

/** A word for `sh`, single-quoted, as a pod's command quotes one (`cells/pod-checks.ts`). */
const shWord = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/**
 * A readings file's text, read whole (AFK-10240): every reading, or why the
 * file went unread. The words never quote what the check wrote.
 */
export function parseReadings(text: string): ReadingsKept {
  if (Buffer.byteLength(text, "utf8") > READINGS_MAX_BYTES) return { unread: `the file is past the ${READINGS_MAX_BYTES / 1024} KiB afk reads` };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { unread: "the file isn't JSON" };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json) || !Array.isArray((json as { readings?: unknown }).readings)) {
    return { unread: `the file isn't an object whose "readings" is a list` };
  }
  const list = (json as { readings: unknown[] }).readings;
  if (list.length > READINGS_MAX) return { unread: `the file holds ${list.length} readings, past the ${READINGS_MAX} afk keeps` };
  const readings: Reading[] = [];
  const names = new Set<string>();
  for (const [i, x] of list.entries()) {
    const at = `reading ${i + 1}`;
    if (typeof x !== "object" || x === null || Array.isArray(x)) return { unread: `${at} isn't an object` };
    const r = x as Record<string, unknown>;
    if (typeof r.name !== "string" || !r.name.trim() || r.name.length > READING_NAME_MAX) return { unread: `${at}'s name isn't a string of 1 to ${READING_NAME_MAX} characters` };
    if (names.has(r.name)) return { unread: `${at}'s name is another reading's too` };
    names.add(r.name);
    if (!finite(r.value)) return { unread: `${at}'s value isn't a finite number` };
    if (r.unit !== undefined && r.unit !== null && (typeof r.unit !== "string" || r.unit.length > READING_UNIT_MAX)) return { unread: `${at}'s unit isn't a string of at most ${READING_UNIT_MAX} characters` };
    if (r.target !== undefined && r.target !== null && !finite(r.target)) return { unread: `${at}'s target isn't a finite number` };
    if (r.better !== undefined && r.better !== null && r.better !== "higher" && r.better !== "lower") return { unread: `${at}'s better isn't "higher" or "lower"` };
    readings.push({
      name: r.name,
      value: r.value,
      unit: typeof r.unit === "string" ? r.unit : null,
      target: finite(r.target) ? r.target : null,
      better: r.better === "higher" || r.better === "lower" ? r.better : null,
    });
  }
  return { readings };
}

/** What a run keeps of what came back: the readings read, or why not. */
export function readingsKept(back: ReadingsBack): ReadingsKept {
  return "text" in back ? parseReadings(back.text) : { unread: back.missing };
}

/** The carry's first line, and the version a reader takes. */
const CARRY_HEAD = "afk-carry 1";

/** Where in the checkout a check's carry goes: outside the tree's own files, one directory a check, gone with the pod. */
export const carryDir = (name: string) => `.afk-carry/${createHash("sha256").update(name).digest("hex").slice(0, 16)}`;

/**
 * The command that runs a check's own and then writes its carry
 * (AFK-10240): a header of lines naming what it holds, then the report's
 * bytes where the check declares one, then the readings file's bytes, each
 * copied first and counted as copied, so a process the check left behind
 * can't change a file between its count and its copy. A link, or anything
 * but a plain file, is never followed. With `timeoutMs`, the check runs
 * under `timeout` at its own bound where the image has it, so a check past
 * it still writes its carry, and its line says so; the command exits as the
 * check did.
 */
export function carryScript(o: { name: string; run: string; readings: string; report: string | null; timeoutMs: number | null; root?: string }): string {
  const root = o.root ?? "/work";
  const dir = `${root}/${carryDir(o.name)}`;
  const secs = o.timeoutMs === null ? null : Math.max(1, Math.round(o.timeoutMs / 1000));
  // Copies a file the check wrote, saying what it was: its size as copied, or none, link or other.
  const copy = (from: string, to: string, cap: number | null) => [
    `if [ -L ${from} ]; then w=link; elif [ ! -e ${from} ]; then w=none; elif [ ! -f ${from} ]; then w=other;`,
    `elif ${cap === null ? `cat ${from} > ${to}` : `head -c ${cap + 1} ${from} > ${to}`} 2>/dev/null; then w=$(wc -c < ${to} | tr -d ' '); else w=none; fi`,
  ];
  const run =
    secs === null
      ? `sh -c ${shWord(o.run)}; c=$?`
      : `${BOUND_CLOCK_SH}; if command -v timeout >/dev/null 2>&1; then timeout -k ${CARRY_KILL_GRACE_S} ${secs} sh -c ${shWord(o.run)}; c=$?; if { [ "$c" = 124 ] || [ "$c" = 137 ]; } && ${pastBoundSh(secs)}; then t=t; fi; else sh -c ${shWord(o.run)}; c=$?; fi`;
  return [
    `d=${shWord(dir)}; rm -rf "$d"; mkdir -p "$d"; t=`,
    run,
    ...(o.report ? copy(shWord(`${root}/${o.report}`), `"$d/report"`, null) : [`w=-`]),
    `p=$w`,
    ...copy(shWord(`${root}/${o.readings}`), `"$d/readings"`, READINGS_MAX_BYTES),
    `if [ "$w" -eq "$w" ] 2>/dev/null && [ "$w" -gt ${READINGS_MAX_BYTES} ]; then w=over; fi`,
    `{ printf '%s\\ncode %s\\nreport %s\\nreadings %s\\n' ${shWord(CARRY_HEAD)} "\${t:-$c}" "$p" "$w"; case "$p" in *[!0-9]*|'') ;; *) cat "$d/report";; esac; case "$w" in *[!0-9]*|'') ;; *) cat "$d/readings";; esac; } > "$d/carry.tmp" && mv "$d/carry.tmp" "$d/carry"`,
    `exit $c`,
  ].join("\n");
}

/**
 * The check its cell runs for one that declares readings (AFK-10240): its
 * command is the carry's, and its report the carry. The carry holds its own
 * report too where `report` says the cell would have read it. `ownTimeout`
 * holds the check to its own bound inside the command, for a check run
 * alone; its pod then gets {@link CARRY_GRACE_MS} more, so the carry is written before
 * the cell ends it. A pod's member runs under its pod's `timeout` instead.
 */
export function carriedCheck(check: Check, o: { report: boolean; ownTimeout: boolean }): Check {
  const readings = check.readings!;
  return {
    ...check,
    run: carryScript({ name: check.name, run: check.run!, readings, report: o.report ? check.report : null, timeoutMs: o.ownTimeout ? check.timeoutMs : null }),
    report: `${carryDir(check.name)}/carry`,
    ...(o.ownTimeout ? { timeoutMs: check.timeoutMs + CARRY_GRACE_MS } : {}),
  };
}

/** What a carry held: the check's report where it was asked for, its readings, and whether the check ran past its own bound. */
export interface Uncarried {
  report: { text: string } | { missing: string } | null;
  readings: ReadingsBack;
  timedOut: boolean;
}

const MISSING: Record<string, (path: string) => string> = {
  none: (p) => `the check wrote nothing at ${p}`,
  link: (p) => `the check left a link at ${p}, not a file, so it wasn't read`,
  other: (p) => `the check left something other than a file at ${p}, so it wasn't read`,
};

/**
 * A carry taken apart (AFK-10240), from the text its cell handed back, or
 * the words of why none came. The readings are the carry's last bytes, by
 * their count, so a report that isn't UTF-8 can't move them; the report is
 * what lies between.
 */
export function fromCarry(back: { text: string } | { missing: string }, declared: { readings: string; report: string | null }): Uncarried {
  const none = (why: string): Uncarried => ({ report: declared.report ? { missing: why } : null, readings: { missing: why }, timedOut: false });
  if ("missing" in back) return none(`the check's pod handed back no carry of it (${back.missing})`);
  const bytes = Buffer.from(back.text, "utf8");
  const lines: string[] = [];
  let at = 0;
  for (let i = 0; i < 4; i++) {
    const end = bytes.indexOf(10, at);
    if (end < 0) return none("its readings came back in a carry afk can't read");
    lines.push(bytes.subarray(at, end).toString("utf8"));
    at = end + 1;
  }
  const [head, code, report, readings] = lines;
  const field = (line: string, name: string) => (line.startsWith(`${name} `) ? line.slice(name.length + 1) : null);
  const r = field(report, "report");
  const w = field(readings, "readings");
  if (head !== CARRY_HEAD || field(code, "code") === null || r === null || w === null) return none("its readings came back in a carry afk can't read");
  const count = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);
  const wn = count(w);
  const rn = count(r);
  if ((wn !== null && wn > bytes.length - at) || (rn !== null && rn + (wn ?? 0) > bytes.length - at)) return none("its readings came back in a carry afk can't read");
  const readingsBack: ReadingsBack =
    wn !== null ? { text: bytes.subarray(bytes.length - wn).toString("utf8") }
    : w === "over" ? { missing: `the file at ${declared.readings} is past the ${READINGS_MAX_BYTES / 1024} KiB afk reads` }
    : { missing: (MISSING[w] ?? MISSING.other)(declared.readings) };
  const reportBack =
    !declared.report ? null
    : rn !== null ? { text: bytes.subarray(at, bytes.length - (wn ?? 0)).toString("utf8") }
    : { missing: (MISSING[r] ?? MISSING.other)(declared.report) };
  return { report: reportBack, readings: readingsBack, timedOut: field(code, "code") === "t" };
}
