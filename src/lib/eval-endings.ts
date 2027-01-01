/**
 * How each run of a plugin eval ended, read from the trace the CLI keeps
 * (AFK-15357).
 *
 * `aggregate-result.json` says which graders failed and never why a session
 * stopped: a run whose shell could write nothing reads `error: null`, like one
 * that finished. Its trace says so in the session's own last message, but an
 * eval pod goes with its traces. So `scripts/eval.ts` prints one line a run
 * from here, after everything else, where the tail `run_eval` hands back
 * still holds it.
 */

/** The most one run's line takes, and all of them together: `run_eval` hands back the last 8,000 characters a run printed. */
export const ENDING_CHARS = 420;
export const ENDINGS_CHARS = 6_000;

/** What a shell in a sandbox that refuses its writes answers. */
const READ_ONLY = /read-only file system/i;

interface Block {
  type?: string;
  name?: string;
  text?: string;
  content?: unknown;
}

/** One line of a trace, as much of it as an ending reads. */
interface TraceEvent {
  type?: string;
  subtype?: string;
  model?: string;
  num_turns?: number;
  stop_reason?: string | null;
  message?: { content?: string | Block[] };
}

export interface Ending {
  model: string | null;
  turns: number | null;
  /** The result's own subtype and stop reason; null where the trace has no result, as when a run was killed. */
  stop: string | null;
  /** The last three tools called, oldest first, without the harness's prefix. */
  lastCalls: string[];
  lastMessage: string;
  /** How many tool results said the file system is read-only. */
  readOnly: number;
}

/** A trace's ending. A line that isn't JSON, as a killed run's last may be, is passed over. */
export function endingOf(trace: string): Ending {
  const events = trace.split("\n").map(eventOf);
  const blocks = events.flatMap(blocksOf);
  const result = events.findLast((e) => e.type === "result");
  return {
    model: events.find((e) => e.subtype === "init")?.model ?? null,
    turns: result?.num_turns ?? null,
    stop: result ? stopOf(result) : null,
    lastCalls: blocks.flatMap(callIn).slice(-3),
    lastMessage: events.filter((e) => e.type === "assistant").flatMap(blocksOf).flatMap(textIn).at(-1) ?? "",
    readOnly: blocks.filter(saysReadOnly).length,
  };
}

function eventOf(line: string): TraceEvent {
  try {
    return Object(JSON.parse(line)) as TraceEvent;
  } catch {
    return {};
  }
}

function blocksOf(event: TraceEvent): Block[] {
  const content = event.message?.content;
  return Array.isArray(content) ? content : [];
}

function stopOf(result: TraceEvent): string {
  return [result.subtype, result.stop_reason].filter(Boolean).join("/");
}

function callIn(block: Block): string[] {
  return block.type === "tool_use" ? [String(block.name).replace(/^mcp__harness__/, "")] : [];
}

function textIn(block: Block): string[] {
  return block.text?.trim() ? [block.text] : [];
}

function saysReadOnly(block: Block): boolean {
  return block.type === "tool_result" && READ_ONLY.test(JSON.stringify(block));
}

interface ReportRun {
  passed?: boolean;
  tracePath?: string;
}

interface LabelledRun {
  run: ReportRun;
  label: string;
}

/**
 * A line for each run in the report, failed runs first, cut to
 * `ENDINGS_CHARS` with a line saying how many were left out. A trace that
 * can't be read says so in its run's line, and a report that isn't JSON, or
 * isn't shaped as the CLI's, gives one line: nothing here throws.
 */
export function endingLines(report: string, read: (file: string) => string): string[] {
  let ordered: LabelledRun[];
  try {
    ordered = runsIn(report);
  } catch (e) {
    return [`[afk] how each run ended isn't known: the report can't be read (${e instanceof Error ? e.message : String(e)})`];
  }
  const lines: string[] = [];
  let room = ENDINGS_CHARS;
  for (const { run, label } of ordered) {
    const line = `[afk] ended ${label}: ${endingWords(run, read)}`.slice(0, ENDING_CHARS);
    if (line.length + 1 > room) {
      lines.push(`[afk] ${ordered.length - lines.length} more runs' endings left out, failed runs first`);
      break;
    }
    room -= line.length + 1;
    lines.push(line);
  }
  return lines;
}

/** Every run the report holds, failed runs first. Throws on a report of another shape. */
function runsIn(report: string): LabelledRun[] {
  const { cases = [] } = JSON.parse(report) as { cases?: { name?: string; arms?: Record<string, ReportRun[]> }[] };
  const runs = cases.flatMap((c) =>
    Object.entries(c.arms ?? {}).flatMap(([arm, of]) => of.map((run, i) => ({ run, label: `${c.name} ${arm} ${i + 1}/${of.length}` }))),
  );
  return [...runs.filter((r) => !r.run.passed), ...runs.filter((r) => r.run.passed)];
}

function endingWords(run: ReportRun, read: (file: string) => string): string {
  if (!run.tracePath) return "the report names no trace";
  try {
    return wordsFor(endingOf(read(run.tracePath)));
  } catch (e) {
    return `its trace can't be read (${e instanceof Error ? e.message : String(e)})`;
  }
}

function wordsFor(end: Ending): string {
  const readOnly = end.readOnly ? [`${end.readOnly} results said read-only file system`] : [];
  return [
    end.model ?? "no model named",
    `${end.turns ?? "?"} turns`,
    end.stop ?? "no result",
    ...readOnly,
    `last calls ${end.lastCalls.join(", ") || "none"}`,
    `last message: ${end.lastMessage.replace(/\s+/g, " ").trim() || "none"}`,
  ].join(" · ");
}
