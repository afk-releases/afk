import type { ClockSpec } from "./clock";
import { getSetting, setSettingQuietly } from "./store/bound/settings";
import {
  filerEvents,
  nextUnfiledFiler,
  recoverFiling,
  recoveredFilings,
  unfiledElsewhere,
  unfiledTodosOf,
} from "./store/bound/todo-filing-backfill";
import type { UnfiledTodo } from "./store/todo-filing-backfill";
import { log } from "./log";

/**
 * The filing backfill (AFK-3143): each todo filed before its history began
 * (AFK-3142) gets the history's first entry, what it was filed with,
 * recovered from the `add_todo` call its filer made.
 *
 * **What it writes.** One `filed` entry a todo, dated at the call and by the
 * filer, holding the call's own inputs under the call's own names and only
 * those it gave ({@link FILED_INPUTS}), and `recovered`, the event it came
 * from, which tells it apart from a filing the log wrote. Later edits are not
 * replayed. A call is matched through its result, which names the todo it
 * filed, by id or by ref: the first result in the filer's transcript that
 * names a todo is its filing's, since both were minted there.
 *
 * **Where nothing matches, it writes nothing,** and counts the todo by why:
 * filed by a person, by a part of afk, or with no filer recorded; or, filed
 * by a session, by another tool, with the transcript gone, or with the call
 * not found. Another tool is one whose result first names the todo, as
 * `file_ask`'s does, or an `ask_questions` draft of the todo's title, which
 * was filed once someone accepted it, and whose result names nothing.
 *
 * **Small steps, after boot, resumed.** A step reads one window of one
 * filer's events by a seek on `(session_id, seq)` (ADR 0048), sized so a
 * step runs under {@link STEP_BUDGET_MS}. A filer's todos are recovered once
 * its walk ends, and its id becomes the cursor, kept in a settings mark
 * ({@link MARK}) with the counts. A restart walks the filer in hand again
 * from its start; what it recovered already has its filing, so is neither
 * written nor counted twice. Once every filer is walked the mark says done,
 * with the counts, and no later boot walks again.
 */

/** The settings key of the backfill's mark. */
export const MARK = "todo_filing_backfill";

/** The `add_todo` inputs a recovered filing keeps, by the call's own names. */
export const FILED_INPUTS = ["title", "body", "needs", "surfaces_on", "wait", "epic", "incident", "milestone"] as const;

/** The longest a step should take. */
export const STEP_BUDGET_MS = 100;
const MIN_CHUNK = 100;
const MAX_CHUNK = 2000;
/** Rest between steps, so what queued behind one is served. */
const PAUSE_MS = 25;

/** Why a todo has no recovered filing. */
export type Unrecovered = "person" | "part" | "unrecorded" | "tool" | "gone" | "unfound";

/** What the backfill has done, kept as it goes. */
export interface BackfillMark {
  /** The last filer walked, by session id. */
  after: string;
  /** When it finished, or null while filers are left. */
  done: string | null;
  /** The filers walked, the todos of theirs left without a filing and why; every reason once done. */
  sessions: number;
  counts: Partial<Record<Unrecovered | "recovered", number>>;
  steps: number;
  slowestMs: number;
  /** The time its steps took, summed. */
  stepMs: number;
}

const FRESH: BackfillMark = { after: "", done: null, sessions: 0, counts: {}, steps: 0, slowestMs: 0, stepMs: 0 };

/** An `add_todo` call, as its transcript holds it. */
interface Call {
  seq: number;
  at: string;
  input: Record<string, unknown>;
}

/** What one filer's walk has seen so far. */
interface Walk {
  sessionId: string;
  /** Its todos with no filing, by id, and their ids by ref. */
  todos: Map<string, UnfiledTodo>;
  refs: Map<string, string>;
  pattern: string;
  afterSeq: number;
  events: number;
  calls: Map<string, Call>;
  /** Each todo's first naming result, by its tool_use id. */
  named: Map<string, string>;
  /** The titles of the drafts its `ask_questions` calls handed off. */
  drafts: Set<string>;
}

const ADD_TODO = /(?:^|__)add_todo$/;
const ASK_QUESTIONS = /(?:^|__)ask_questions$/;

/** A tool result's text: a string, or its text blocks joined. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("");
}

/** The id and ref a result names at its top, where it is a JSON object. */
function named(text: string): { id: unknown; ref: unknown } | null {
  if (!text.trimStart().startsWith("{")) return null;
  try {
    return JSON.parse(text) as { id: unknown; ref: unknown };
  } catch {
    return null;
  }
}

/** Fold one event into a walk: the `add_todo` calls and drafts it makes, and the first result naming each todo. */
export function seeEvent(walk: Pick<Walk, "todos" | "refs" | "calls" | "named" | "drafts">, seq: number, at: string, payload: string): void {
  let event: { message?: { content?: unknown } };
  try {
    event = JSON.parse(payload) as typeof event;
  } catch {
    return;
  }
  const content = event?.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content as Record<string, unknown>[]) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string" && ADD_TODO.test(block.name)) {
      if (block.input && typeof block.input === "object") walk.calls.set(block.id, { seq, at, input: block.input as Record<string, unknown> });
    } else if (block.type === "tool_use" && typeof block.name === "string" && ASK_QUESTIONS.test(block.name)) {
      const questions = (block.input as { questions?: unknown } | null)?.questions;
      for (const q of Array.isArray(questions) ? questions : []) {
        const title = (q as { draft?: { title?: unknown } } | null)?.draft?.title;
        if (typeof title === "string") walk.drafts.add(title);
      }
    } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
      const result = named(resultText(block.content));
      const id =
        typeof result?.id === "string" && walk.todos.has(result.id) ? result.id
        : typeof result?.ref === "string" ? walk.refs.get(result.ref)
        : undefined;
      if (id && !walk.named.has(id)) walk.named.set(id, block.tool_use_id);
    }
  }
}

/** A recovered filing's `after`: what the call gave of {@link FILED_INPUTS}, and where it came from. */
export function filedFrom(call: Call, sessionId: string, toolUseId: string): Record<string, unknown> {
  const after: Record<string, unknown> = {};
  for (const key of FILED_INPUTS) if (call.input[key] !== undefined) after[key] = call.input[key];
  after.recovered = { session: sessionId, seq: call.seq, tool_use_id: toolUseId };
  return after;
}

/** What a step reads and writes: the real store, or the suite's. */
export interface BackfillStore {
  nextUnfiledFiler: typeof nextUnfiledFiler;
  unfiledTodosOf: typeof unfiledTodosOf;
  filerEvents: typeof filerEvents;
  recoverFiling: typeof recoverFiling;
  unfiledElsewhere: typeof unfiledElsewhere;
  recoveredFilings: typeof recoveredFilings;
  getSetting: typeof getSetting;
  setSettingQuietly: typeof setSettingQuietly;
}

const realStore: BackfillStore = {
  nextUnfiledFiler,
  unfiledTodosOf,
  filerEvents,
  recoverFiling,
  unfiledElsewhere,
  recoveredFilings,
  getSetting,
  setSettingQuietly,
};

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class TodoFilingBackfill {
  chunk = 500;
  private mark: BackfillMark | null = null;
  private walk: Walk | null = null;

  constructor(
    private readonly store: BackfillStore = realStore,
    private readonly clock: () => number = () => performance.now(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The mark as the store keeps it. */
  async read(): Promise<BackfillMark> {
    if (!this.mark) {
      const kept = await this.store.getSetting(MARK);
      this.mark = kept ? { ...FRESH, ...(JSON.parse(kept) as Partial<BackfillMark>) } : { ...FRESH, counts: {} };
    }
    return this.mark;
  }

  /** One step. False once every filer has been walked, on this boot or an earlier one. */
  async step(): Promise<boolean> {
    const mark = await this.read();
    if (mark.done) return false;
    const started = this.clock();
    let more = true;
    if (!this.walk) {
      const next = await this.store.nextUnfiledFiler(mark.after);
      if (next === null) {
        await this.finish(mark);
        more = false;
      } else {
        const unfiled = await this.store.unfiledTodosOf(next);
        const todos = new Map(unfiled.map((t) => [t.id, t]));
        const refs = new Map(unfiled.map((t) => [t.ref, t.id]));
        const pattern = ["add_todo", "ask_questions", ...unfiled.flatMap((t) => [t.id, t.ref]).map(escaped)].join("|");
        this.walk = { sessionId: next, todos, refs, pattern, afterSeq: 0, events: 0, calls: new Map(), named: new Map(), drafts: new Set() };
      }
    }
    const walk = this.walk;
    if (walk) {
      const rows = await this.store.filerEvents(walk.sessionId, walk.afterSeq, this.chunk, walk.pattern);
      for (const row of rows) if (row.payload !== null) seeEvent(walk, row.seq, row.at, row.payload);
      walk.events += rows.length;
      if (rows.length > 0) walk.afterSeq = rows[rows.length - 1].seq;
      if (rows.length < this.chunk) await this.settle(mark, walk);
    }
    const took = this.clock() - started;
    mark.steps += 1;
    mark.stepMs += took;
    mark.slowestMs = Math.max(mark.slowestMs, Math.round(took));
    if (took > STEP_BUDGET_MS) this.chunk = Math.max(MIN_CHUNK, Math.floor(this.chunk / 2));
    else if (took < STEP_BUDGET_MS / 4) this.chunk = Math.min(MAX_CHUNK, this.chunk * 2);
    return more;
  }

  /** A filer walked: recover each of its todos the transcript has the call for, count the rest, and move the cursor past it. */
  private async settle(mark: BackfillMark, walk: Walk): Promise<void> {
    // Counted apart and merged once every write has gone in, so a write that
    // throws leaves the mark as it was and the filer is settled again whole.
    const counted: BackfillMark["counts"] = {};
    const count = (why: Unrecovered) => (counted[why] = (counted[why] ?? 0) + 1);
    for (const [todoId, todo] of walk.todos) {
      const toolUseId = walk.named.get(todoId);
      const call = toolUseId ? walk.calls.get(toolUseId) : undefined;
      if (toolUseId && call) await this.store.recoverFiling(todoId, walk.sessionId, call.at, filedFrom(call, walk.sessionId, toolUseId));
      else if (toolUseId || walk.drafts.has(todo.title)) count("tool");
      else count(walk.events === 0 ? "gone" : "unfound");
    }
    for (const [why, n] of Object.entries(counted) as [Unrecovered, number][]) mark.counts[why] = (mark.counts[why] ?? 0) + n;
    mark.after = walk.sessionId;
    mark.sessions += 1;
    this.walk = null;
    await this.store.setSettingQuietly(MARK, JSON.stringify(mark));
  }

  /** Every filer walked: count what no session filed and what was recovered, and say so. */
  private async finish(mark: BackfillMark): Promise<void> {
    const [elsewhere, recovered] = await Promise.all([this.store.unfiledElsewhere(), this.store.recoveredFilings()]);
    mark.counts = { ...mark.counts, ...elsewhere, recovered };
    mark.done = this.now().toISOString();
    await this.store.setSettingQuietly(MARK, JSON.stringify(mark));
    log.info("todo-filing-backfill", `filing backfill done: ${sayCounts(mark)}`);
  }
}

/** A mark's counts and steps, in a line. */
export function sayCounts(mark: BackfillMark): string {
  const c = mark.counts;
  const n = (k: keyof BackfillMark["counts"]) => c[k] ?? 0;
  return (
    `${n("recovered")} recovered; none for ${n("person")} filed by a person, ${n("part")} by a part of afk, ` +
    `${n("unrecorded")} with no filer recorded, ${n("tool")} by another tool, ${n("gone")} whose transcript is gone, ` +
    `${n("unfound")} whose call was not found; ${mark.sessions} filers in ${mark.steps} steps, ` +
    `slowest ${mark.slowestMs}ms, mean ${mark.steps ? Math.round(mark.stepMs / mark.steps) : 0}ms`
  );
}

/** After a step that throws, the gap before the next: a minute, doubling to an hour. */
export function retryInMs(failures: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, failures - 1), 3_600_000);
}

let sweep: TodoFilingBackfill | null = null;
let failures = 0;

/**
 * The backfill's clock: a minute after boot, then a step every
 * {@link PAUSE_MS} until it is done, on any server that leads. A step that
 * throws is tried again after {@link retryInMs}, and one that passes resets
 * the gap. Once done, each boot's first tick reads the mark and writes nothing.
 */
export const todoFilingBackfillClock: ClockSpec = {
  name: "todo filing backfill",
  everyMs: 24 * 3_600_000,
  first: 60_000,
  tick: async () => {
    sweep ??= new TodoFilingBackfill();
    let more: boolean;
    try {
      more = await sweep.step();
    } catch (e) {
      failures += 1;
      log.error("todo-filing-backfill", `a step of the filing backfill failed (${failures} in a row); trying again in ${retryInMs(failures) / 60_000} min`, e);
      return { againInMs: retryInMs(failures) };
    }
    failures = 0;
    if (more) return { againInMs: PAUSE_MS };
  },
};
