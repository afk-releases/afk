/* ---------------------------------------------------------------------------
 * A terminal journey's recording (AFK-1865, P19 of AFK-1826's plan).
 *
 * The slow run runs under `docker run -t`, so Docker's pseudo-terminal is the
 * one afk wraps around the command, and afk stamps each chunk of its output
 * as it arrives. The command runs with its shell tracing (`set -x`) behind a
 * marker in PS4 (`recordScript` in `journey-surfaces.ts`), so each command
 * it runs arrives as a marked line before its output.
 *
 * - **Steps** are the commands run at depth one: never one run inside a
 *   function, a subshell or a command substitution, and a pipeline's stages
 *   are one step, so a `cd` in a helper or a pipe stage is never a step a
 *   person is asked to accept. An assignment alone is no step. Where the
 *   shell is not bash, which says nothing of depth, every command is one.
 *   Where the runner names its own steps, those win (`retime`'s `named`).
 * - **Re-timed** so it reads: each step's command is typed at reading pace
 *   after a prompt, a silence inside the output is cut to a second, and the
 *   output before the next command is held long enough to read. Commands
 *   that are not steps are not shown; their output is.
 * - **Kept** as asciicast v2: a header line, then `[seconds, "o", text]`.
 * ------------------------------------------------------------------------- */

/** One chunk of the pty's output, stamped by afk as it arrived (ms, afk's clock). */
export interface TerminalChunk {
  at: number;
  data: string;
}

/** What the pty's stream holds, read: commands traced and output, in order. */
export type TerminalEvent =
  | { kind: "command"; at: number; text: string; step: boolean }
  | { kind: "output"; at: number; data: string };

export interface TerminalRun {
  events: TerminalEvent[];
  /**
   * afk's clock minus the container's, where the stream said the container's
   * time to the millisecond: what turns a time the container stamped (a blob
   * report's step, the proxy's exchanges) into afk's. Null where it didn't.
   */
  clockOffsetMs: number | null;
  /** Where each of the recording proxy's exchanges started in the stream, by its number: the index of its place in `events`. */
  exchanges: Map<number, number>;
}

const MARKER = /\x1b+\]697;afk-(cmd|clock|http)(?:;([^\x07]*))?\x07/g;

/** An assignment alone, such as `x=1` or `x='a b'`, which the trace shows as a command. */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*=('[^']*'|"[^"]*"|\S)*\s*)+$/;

/**
 * A compound command's own line, which bash traces on each pass of a loop,
 * or a script sourced into the run: the commands inside it are the steps.
 */
const COMPOUND = /^(for|select|while|until|case|if)\s|^\[\[\s|^\(\(|^(\.|source)\s/;

/** A pipe stage's markers join the one before when they come this close. */
const PIPE_JOIN_MS = 250;

/**
 * Read the stamped stream: each marked trace line a command, everything else
 * output, each piece at the time its chunk arrived. A marker's fields are
 * bash's subshell level, function, `$$` and `$BASHPID`; a marker without
 * them (plain `sh`) is a step.
 */
export function readTerminal(chunks: readonly TerminalChunk[]): TerminalRun {
  const text = chunks.map((c) => c.data).join("");
  const starts: number[] = [];
  let n = 0;
  for (const c of chunks) {
    starts.push(n);
    n += c.data.length;
  }
  const timeAt = (i: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= i) lo = mid;
      else hi = mid - 1;
    }
    return chunks[lo]?.at ?? 0;
  };
  const events: TerminalEvent[] = [];
  const output = (from: number, to: number) => {
    // Split at the chunks' edges, so a silence inside the output keeps its place.
    let i = from;
    while (i < to) {
      const k = starts.findIndex((s, j) => s <= i && (j === starts.length - 1 || starts[j + 1] > i));
      const end = Math.min(to, k === starts.length - 1 ? text.length : starts[k + 1]);
      const data = text.slice(i, end);
      if (data) events.push({ kind: "output", at: timeAt(i), data });
      i = end;
    }
  };
  let clockOffsetMs: number | null = null;
  const exchanges = new Map<number, number>();
  let last = 0;
  MARKER.lastIndex = 0;
  const raw: { at: number; text: string; depthOne: boolean; pipe: boolean; pid: number }[] = [];
  for (let m = MARKER.exec(text); m; m = MARKER.exec(text)) {
    output(last, m.index);
    const at = timeAt(m.index);
    if (m[1] === "http") {
      last = MARKER.lastIndex;
      // Its place among the output, empty, so the exchange falls exactly here.
      if (/^\d+$/.test(m[2] ?? "") && !exchanges.has(Number(m[2]))) exchanges.set(Number(m[2]), events.length);
      events.push({ kind: "output", at, data: "" });
      continue;
    }
    if (m[1] === "clock") {
      last = MARKER.lastIndex;
      // The first exact clock the stream says is the one kept.
      if (clockOffsetMs === null && /^\d{13}$/.test(m[2] ?? "")) clockOffsetMs = at - Number(m[2]);
      continue;
    }
    const nl = text.indexOf("\n", MARKER.lastIndex);
    const lineEnd = nl < 0 ? text.length : nl + 1;
    const line = text.slice(MARKER.lastIndex, lineEnd).replace(/\r?\n$/, "");
    last = lineEnd;
    // Plain sh's marker carries no fields: every command it traces counts as depth one.
    const fields = m[2] ? m[2].split(";") : [];
    const [subshell = "0", fn = "", pid = "", bashpid = ""] = fields;
    // Bash repeats PS4's first character for a sourced script as well as a
    // subshell, so its own fields say the depth; plain sh's marker has none.
    const depthOne = subshell === "0" && (fn === "" || fn === "source" || fn === "main");
    const pipe = depthOne && pid !== "" && bashpid !== "" && pid !== bashpid;
    raw.push({ at, text: line, depthOne, pipe, pid: Number(bashpid) || 0 });
    events.push({ kind: "command", at, text: line, step: false });
  }
  output(last, text.length);
  // Decide which commands are steps: depth one, not an assignment alone nor
  // a loop's own line, a pipeline's stages joined into one. Its stages trace
  // as they start, racing each other, but are forked in order, so they are
  // put in order by their pids.
  const commands = events.filter((e): e is Extract<TerminalEvent, { kind: "command" }> => e.kind === "command");
  let group: { step: Extract<TerminalEvent, { kind: "command" }>; stages: { pid: number; text: string }[]; at: number } | null = null;
  const close = () => {
    if (group) group.step.text = group.stages.sort((a, b) => a.pid - b.pid).map((s) => s.text).join(" | ");
    group = null;
  };
  commands.forEach((c, i) => {
    const r = raw[i];
    const text = r.text.trim();
    if (!r.depthOne || ASSIGNMENT.test(text) || COMPOUND.test(text)) return;
    if (r.pipe && group && r.at - group.at <= PIPE_JOIN_MS) {
      group.stages.push({ pid: r.pid, text: r.text });
      return;
    }
    close();
    c.step = true;
    if (r.pipe) group = { step: c, stages: [{ pid: r.pid, text: r.text }], at: r.at };
  });
  close();
  return { events, clockOffsetMs, exchanges };
}

/* ---------- re-timing ---------- */

export const CAST_WIDTH = 100;
export const CAST_HEIGHT = 30;

const LEAD_MS = 500;
const TYPE_MS = 45;
const TYPE_MAX_MS = 2500;
const AFTER_TYPING_MS = 400;
const GAP_MAX_MS = 1000;
const HOLD_MIN_MS = 800;
const HOLD_PER_LINE_MS = 60;
const HOLD_MAX_MS = 5000;
const TAIL_MS = 2500;

export const PROMPT = "\x1b[1;32m$\x1b[0m ";

export interface RetimedCast {
  /** The asciicast v2 file. */
  cast: string;
  durationMs: number;
  /** Each step, by where it starts in the cast. */
  steps: { title: string; offsetMs: number }[];
  /** Where a moment on afk's clock falls in the cast. */
  offsetOf: (at: number) => number;
  /** Where the run's event at this index falls in the cast. */
  offsetOfEvent: (index: number) => number;
}

/**
 * Each step's time as the run took it, not as the cast re-times it
 * (AFK-4638): the steps `retime` shows where the runner names none, each from
 * its command's start to the next step's, the last to the run's last output.
 */
export function terminalStepTimes(run: TerminalRun): { title: string; ms: number }[] {
  const starts = run.events.filter((e): e is Extract<TerminalEvent, { kind: "command" }> => e.kind === "command" && e.step);
  const end = Math.max(...run.events.map((e) => e.at));
  return starts.map((s, i) => ({ title: s.text, ms: Math.max(0, Math.round((starts[i + 1]?.at ?? end) - s.at)) }));
}

/**
 * Re-time a terminal run into a cast a person can follow. `named`, where the
 * runner named its steps, gives each step's title and its start on afk's
 * clock, and they are the steps; otherwise the run's own step commands are.
 */
export function retime(run: TerminalRun, opts: { title?: string; named?: { title: string; at: number }[] } = {}): RetimedCast {
  const out: [number, string][] = [];
  const marks: { at: number; t: number }[] = [];
  const commandSteps: { title: string; offsetMs: number }[] = [];
  let t = LEAD_MS;
  let lastOutputAt: number | null = null;
  let linesSince = 0;
  let typedYet = false;
  const emit = (data: string) => {
    const prev = out.at(-1);
    if (prev && prev[0] === t) prev[1] += data;
    else out.push([t, data]);
  };
  const placedAt: number[] = [];
  for (const e of run.events) {
    placedAt.push(t);
    if (e.kind === "output") {
      if (lastOutputAt !== null) t += Math.max(0, Math.min(e.at - lastOutputAt, GAP_MAX_MS));
      lastOutputAt = e.at;
      marks.push({ at: e.at, t });
      placedAt[placedAt.length - 1] = t;
      if (e.data) emit(e.data);
      linesSince += (e.data.match(/\n/g) ?? []).length;
      continue;
    }
    if (!e.step) continue;
    if (typedYet) t += Math.min(HOLD_MAX_MS, Math.max(HOLD_MIN_MS, HOLD_MIN_MS + HOLD_PER_LINE_MS * linesSince));
    typedYet = true;
    linesSince = 0;
    marks.push({ at: e.at, t });
    commandSteps.push({ title: e.text, offsetMs: t });
    emit(PROMPT);
    const perChar = Math.min(TYPE_MS, TYPE_MAX_MS / Math.max(1, e.text.length));
    for (const ch of e.text) {
      t += perChar;
      emit(ch);
    }
    t += AFTER_TYPING_MS;
    emit("\r\n");
    lastOutputAt = e.at;
  }
  t += TAIL_MS;
  const durationMs = Math.round(t);
  const offsetOf = (at: number) => {
    let best = 0;
    for (const m of marks) if (m.at <= at) best = m.t;
    return Math.round(best);
  };
  const steps = opts.named ? opts.named.map((s) => ({ title: s.title, offsetMs: offsetOf(s.at) })) : commandSteps.map((s) => ({ ...s, offsetMs: Math.round(s.offsetMs) }));
  const header = { version: 2, width: CAST_WIDTH, height: CAST_HEIGHT, ...(opts.title ? { title: opts.title } : {}) };
  const lines = [JSON.stringify(header), ...out.map(([at, data]) => JSON.stringify([Math.round(at) / 1000, "o", data]))];
  const offsetOfEvent = (i: number) => Math.round(placedAt[i] ?? 0);
  return { cast: `${lines.join("\n")}\n`, durationMs, steps, offsetOf, offsetOfEvent };
}

/* ---------- reading a cast ---------- */

/** A cast's output events, each at its time in ms. Lines that don't read as one are skipped. */
export function castEvents(cast: string): { at: number; data: string }[] {
  const events: { at: number; data: string }[] = [];
  for (const line of cast.split("\n").slice(1)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as unknown;
      if (Array.isArray(e) && typeof e[0] === "number" && e[1] === "o" && typeof e[2] === "string") events.push({ at: Math.round(e[0] * 1000), data: e[2] });
    } catch {
      // not an event
    }
  }
  return events;
}

/**
 * What a terminal shows as plain text: escape sequences dropped, a carriage
 * return starting its line again and a backspace taking a character back, so
 * a progress bar redrawn in place reads as its last state.
 */
export function plainText(data: string): string {
  const stripped = data
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "");
  const lines: string[] = [];
  let line = "";
  let col = 0;
  for (const ch of stripped) {
    if (ch === "\n") {
      lines.push(line);
      line = "";
      col = 0;
    } else if (ch === "\r") col = 0;
    else if (ch === "\b") col = Math.max(0, col - 1);
    else if (ch >= " " || ch === "\t") {
      line = line.slice(0, col) + ch + line.slice(col + 1);
      col++;
    }
  }
  if (line) lines.push(line);
  return lines.map((l) => l.trimEnd()).join("\n");
}

/** A cast read as text, one part per step: what the terminal showed from its start to the next's. */
export function castTextBySteps(cast: string, steps: readonly { offsetMs: number }[]): string[] {
  const events = castEvents(cast);
  return steps.map((s, i) => {
    const end = steps[i + 1]?.offsetMs ?? Infinity;
    return plainText(
      events
        .filter((e) => e.at >= s.offsetMs && e.at < end)
        .map((e) => e.data)
        .join(""),
    ).replace(/^\n+|\n+$/g, "");
  });
}
