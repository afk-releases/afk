import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

/**
 * What one request the board serves cost, as far as anything on its way
 * knows (AFK-1745): the statements it sent, counted by the store as it sends
 * them, and the bytes of its answer, which only `readRoute` knows. Route
 * timings (`route-timings.ts`) open one note per request and read it once the
 * answer has gone.
 *
 * On `globalThis`, as `read-memo.ts`'s memo is: Next loads this module once
 * for instrumentation and again for each route's bundle, and the note opened
 * in one copy has to be the note the others write to.
 */
export interface RequestNote {
  /** The request's id (AFK-2224): its `x-request-id`, which its log lines carry; absent on a note of a shared read's own. */
  id?: string;
  /** The route it was served as (`readingKey`), where route timings know it: who asked, for the stall profile (AFK-6139). */
  route?: string;
  /**
   * Who it is for (AFK-6139): a person, or the line (a route held open by
   * design, which software alone calls, or a script's or a session's
   * browser). The store hands a person's statements a connection first
   * (`store/dispatch.ts`); one outside any request is the server's own.
   */
  source?: "person" | "line";
  /**
   * The session whose harness call it is, marked by the runner's mcp and
   * call routes (AFK-5991): the store holds one session's calls to a share
   * of its connections (`store/dispatch.ts`).
   */
  session?: string;
  /** The harness tool a runner's mcp call is for (AFK-11714), so the thread's share names it beside the route. */
  tool?: string;
  /** Statements sent while the request was served, its own work and anything it awaited. */
  statements: number;
  /** The answer's bytes, where `readRoute` rendered it; null elsewhere. */
  bytes: number | null;
  /** Processes forked while it was served (AFK-2271), as route timings count them; absent until the first. */
  processes?: number;
  /**
   * Processes forked behind it (AFK-2271): by work it began and runs
   * `behindRequest`, such as a kept read's flight, which may outlive it.
   * Told of each as it is forked, since the request may have answered.
   */
  behind?: () => void;
  /** Where its time went, as the store saw it (AFK-2213): made by the first statement that marks it. */
  split?: Split;
  /** A shared read's own note's name (AFK-9105): the memoised read it computes, which the thread's shares name (`thread-share.ts`). */
  read?: string;
  /** The stages of its time marked on the way (AFK-7934): made by the first that enters. */
  stages?: Partial<Record<Stage, StageTime>>;
  /**
   * The named parts of a read its own code times (`timePart`, AFK-11001),
   * in the order they started: made by the first. A request following a
   * shared read takes the read's (`follow`), so a look names where the
   * read's time went.
   */
  parts?: Map<string, PartTime>;
  /** How the read memo answered it (AFK-11001): computed the read, joined one on its way, or answered from what it kept. */
  memo?: "computed" | "joined" | "answered";
  /** Its waits on kept readings (AFK-13204), summed by `keptWaitKey`: made by the first. */
  keeps?: Map<string, KeptWaitTime>;
  /**
   * When its waits on kept readings end, by `performance.now()` (AFK-13821):
   * taken at the first wait that shares the look's bound (`keptWaitMs`), so
   * the waits it meets in series wait that bound in all.
   */
  keptUntil?: number;
}

/**
 * One kind of wait on a kept reading (`keep` in `releases-kept.ts`,
 * AFK-13204): which reading, by its key's kind alone (`releases`,
 * `judgement`, `range`), never its ids; why it had nothing fresh to serve;
 * whether it had nothing at all (`cold`, so the look waited the longer cold
 * wait); whether the look joined a read another had begun, which `why`
 * then gives the reason for; and whether a read behind the look, such as a
 * nest's, waited rather than the look itself.
 */
export interface KeptWait {
  kind: string;
  why: string;
  cold: boolean;
  joined: boolean;
  behind: boolean;
}

/** The waits of one kind (`KeptWait`): how many, and the longest. */
export interface KeptWaitTime extends KeptWait {
  count: number;
  ms: number;
}

const keptWaitKey = (w: KeptWait) => `${w.kind} ${w.why} ${w.cold} ${w.joined} ${w.behind}`;

/**
 * Note on the request being served, or `note`, a wait of `ms` on a kept
 * reading (AFK-13204), summed with the waits of its kind: a cold Releases
 * read waits on one judgement per step, so a line names each kind once
 * however large the board.
 */
export function noteKeptWait(w: KeptWait, ms: number, note: RequestNote | undefined = notes.getStore()): void {
  if (!note) return;
  const keeps = (note.keeps ??= new Map());
  const k = keptWaitKey(w);
  const t = keeps.get(k);
  if (t) {
    t.count++;
    t.ms = Math.max(t.ms, ms);
  } else keeps.set(k, { ...w, count: 1, ms });
}

/**
 * How long a wait on a kept reading beginning at `now` may last (AFK-13821),
 * its own bound being `ms`: the first such wait of the request being served,
 * or of `note`, takes the look's deadline, its start and bound, and each
 * later one waits until the earlier of its own bound and that deadline,
 * nothing once it has passed. A wait of no bound takes no deadline, and one
 * outside any request waits its own bound.
 */
export function keptWaitMs(ms: number, now: number, note: RequestNote | undefined = notes.getStore()): number {
  if (!note) return ms;
  if (note.keptUntil === undefined) {
    if (ms > 0) note.keptUntil = now + ms;
    return ms;
  }
  return Math.max(0, Math.min(ms, note.keptUntil - now));
}

/**
 * One part of a read (`timePart`, AFK-11001): its wall time beside its own
 * statements', since parts overlap and a statement that waits for a
 * connection, or goes down one behind the look's own, is booked as `query`
 * by the split and so blames whichever part sent it last.
 */
export interface PartTime {
  /** From its start to its answer, or its failure; NaN while it runs. */
  ms: number;
  /** Statements it sent, a part inside it not counted (`timePart` nests). */
  statements: number;
  /** Their summed time in flight, from sent to answered: overlapping ones each count whole. */
  queryMs: number;
  /** How many of them waited: queued for a connection, or sent down one behind the look's own (`dispatch.ts`). */
  behind: number;
}

/**
 * A stage of a request's time that the code it runs through marks
 * (AFK-7934), for route timings to split a slow look by: `proxy`, the
 * sign-in gate (`proxy.ts`); `keys`, waiting on the issuer's keys inside it
 * (`id-token.ts`); `kept`, waiting on a kept reading's read (`keep` in
 * `releases-kept.ts`). Each counts once while any of the request's own is
 * in it, so two kept reads awaited together count their overlap once.
 */
export type Stage = "proxy" | "keys" | "kept";

interface StageTime {
  /** How many of the request's own are in the stage now. */
  in: number;
  /** When the count last went from none to one. */
  since: number;
  /** The milliseconds banked so far. */
  ms: number;
}

/**
 * What a request waited on (AFK-2213), kept as it happens: how many of its
 * statements are in each state now, and the milliseconds it has spent in
 * each. The request is in the first state that has a statement in it:
 *
 * - `wait`: a statement of its own is in flight while as many earlier ones
 *   are as the pool has connections (`store/in-flight.ts`): inferred to be
 *   waiting for one, pipelined or queued behind another's;
 * - `turn`: a transaction of its own waits behind another transaction, in
 *   this process (`turn()` in `store/connection.ts`) or in another (the
 *   advisory lock), which no larger pool shortens;
 * - `query`: a statement of its own is on its connection.
 *
 * What is left of the request's time is none of them: the thread, the
 * render and the response. That line, a statement of its own in flight or
 * none, is exact; the one between `wait` and `query` is inferred. Statements that overlap (a `Promise.all`) count
 * once. A computation requests share (the read memo's, or a `db.cached`
 * read's) is marked on a note of its own (`sharedRead`, AFK-2277), and its
 * starter and every request that joins it follow that note while they wait
 * on it (`follow`): each banks the computation's states, and nothing else
 * its starter is doing meanwhile.
 */
export interface Split {
  wait: number;
  turn: number;
  query: number;
  /** Statements in each state now: each set of three counts the request's own and those it follows. */
  in: Record<Phase, number>;
  /** When the counts last changed. */
  since: number;
  /** Requests following this one's computations, each told of every change. */
  followers: Set<RequestNote> | null;
}

export type Phase = "wait" | "turn" | "query";

const g = globalThis as unknown as {
  __afkRequestNoteV1?: AsyncLocalStorage<RequestNote>;
  __afkBehindNoteV1?: AsyncLocalStorage<RequestNote>;
  __afkMarkNoteV1?: AsyncLocalStorage<RequestNote>;
  __afkPartV1?: AsyncLocalStorage<{ name: string; time: PartTime }>;
};
const notes = (g.__afkRequestNoteV1 ??= new AsyncLocalStorage<RequestNote>());
/** The part being timed (`timePart`, AFK-11001), which a statement sent now counts on. */
const timing = (g.__afkPartV1 ??= new AsyncLocalStorage<{ name: string; time: PartTime }>());
const behinds = (g.__afkBehindNoteV1 ??= new AsyncLocalStorage<RequestNote>());
/** A shared read's own note (AFK-2277): where the marks of the work done inside it go, in place of the request's. */
const marks = (g.__afkMarkNoteV1 ??= new AsyncLocalStorage<RequestNote>());

/** Run `fn` with a fresh note, which it and everything it starts writes to. */
export function withRequestNote<T>(note: RequestNote, fn: () => T): T {
  return notes.run(note, fn);
}

/** The note of the request being served, if any. */
export function requestNote(): RequestNote | undefined {
  return notes.getStore();
}

/** Mark the request being served as a call of `sessionId`'s (AFK-5991). */
export function markSession(sessionId: string): void {
  const note = notes.getStore();
  if (note) note.session = sessionId;
}

/** The harness tool a JSON-RPC `tools/call` names, where its name is a plain one a log line may print. */
function toolNameOf(message: unknown): string | null {
  if (typeof message !== "object" || message === null) return null;
  const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
  if (method !== "tools/call") return null;
  const name = params?.name;
  return typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name) ? name : null;
}

/** Mark the request being served as a call of the harness tool its JSON-RPC message names (AFK-11714), where the name is a plain one. */
export function markTool(message: unknown): void {
  const note = notes.getStore();
  const name = toolNameOf(message);
  if (note && name) note.tool = name;
}

/** Run `fn` outside the request being served: work it starts and never waits on is not that request's cost (AFK-1806). */
export function outsideRequest<T>(fn: () => T): T {
  return notes.exit(() => marks.exit(() => timing.exit(fn)));
}

/**
 * Run `fn` behind the request being served (AFK-2271): the processes it
 * forks are counted apart, as its `behind`, never as the request's own, so
 * a look that finds a reading kept reads none of its own. Its statements
 * are still the request's while it waits on them, as before.
 */
export function behindRequest<T>(fn: () => T): T {
  const note = notes.getStore();
  return note ? behinds.run(note, fn) : fn();
}

/** The request that began the work being done behind it, if any. */
export function behindNote(): RequestNote | undefined {
  return behinds.getStore();
}

function splitOf(note: RequestNote, now: number): Split {
  return (note.split ??= { wait: 0, turn: 0, query: 0, in: { wait: 0, turn: 0, query: 0 }, since: now, followers: null });
}

/** The state a split is in: the first with a statement in it. */
function stateOf(s: Split): Phase | null {
  return s.in.wait > 0 ? "wait" : s.in.turn > 0 ? "turn" : s.in.query > 0 ? "query" : null;
}

/** Bank the time since the last change into the state the split was in. */
function bank(s: Split, now: number): void {
  const state = stateOf(s);
  if (state) s[state] += now - s.since;
  s.since = now;
}

function shift(note: RequestNote, by: Record<Phase, number>, now: number, seen: Set<RequestNote> | null): void {
  const s = splitOf(note, now);
  bank(s, now);
  s.in.wait += by.wait;
  s.in.turn += by.turn;
  s.in.query += by.query;
  if (!s.followers) return;
  const visited = seen ?? new Set<RequestNote>();
  visited.add(note);
  for (const f of s.followers) if (!visited.has(f)) shift(f, by, now, visited);
}

const ONE: Record<Phase, Record<Phase, number>> = {
  wait: { wait: 1, turn: 0, query: 0 },
  turn: { wait: 0, turn: 1, query: 0 },
  query: { wait: 0, turn: 0, query: 1 },
};
const LESS_ONE: Record<Phase, Record<Phase, number>> = {
  wait: { wait: -1, turn: 0, query: 0 },
  turn: { wait: 0, turn: -1, query: 0 },
  query: { wait: 0, turn: 0, query: -1 },
};

const NOTHING = () => {};

/**
 * The note a statement sent now is marked on: the shared read it is sent
 * inside, if any (`sharedRead`), else the request being served.
 */
export function markNote(): RequestNote | undefined {
  return marks.getStore() ?? notes.getStore();
}

/**
 * Mark the note statements are marked on now (`markNote`), or `note`, as
 * having a statement in `phase` until the returned function is called,
 * once. Outside a request and a shared read it marks nothing.
 */
export function enter(phase: Phase, note: RequestNote | undefined = markNote()): () => void {
  if (!note) return NOTHING;
  shift(note, ONE[phase], performance.now(), null);
  let left = false;
  return () => {
    if (left) return;
    left = true;
    shift(note, LESS_ONE[phase], performance.now(), null);
  };
}

/**
 * Start `read`, a computation other requests may join, on a note of its own
 * (AFK-2277): its statements are marked there, not on the request that
 * started it, which waits on it through `follow` as any joiner does. So a
 * joiner banks the read's states and not its starter's other work, such as
 * a transaction's turn, and the starter banks both. Statements are still
 * counted on the starter's request, and a read started outside any request
 * still has a note for a request that joins it to follow.
 */
export function sharedRead<T>(read: () => Promise<T>, name?: string): { note: RequestNote; done: Promise<T> } {
  const note: RequestNote = { statements: 0, bytes: null, ...(name ? { read: name } : {}) };
  return { note, done: marks.run(note, read) };
}

/**
 * Wait on `done`, a computation marked on `leader` (`sharedRead`), as the
 * note statements are marked on now: while it waits, its split follows the
 * leader's. A shared read inside another follows as the outer read, so the
 * outer read's own followers follow it too.
 */
export async function follow<T>(leader: RequestNote | undefined, done: Promise<T>): Promise<T> {
  const note = markNote();
  if (!note || !leader || leader === note) return await done;
  const l = splitOf(leader, performance.now());
  if (l.followers?.has(note)) return await done;
  shift(note, { ...l.in }, performance.now(), null);
  (l.followers ??= new Set()).add(note);
  try {
    return await done;
  } finally {
    // The read's parts are what it cost whoever waited on it (AFK-11001): a copy, which the follower's own parts add to.
    if (leader.parts) note.parts = new Map([...(note.parts ?? []), ...leader.parts]);
    l.followers.delete(note);
    shift(note, { wait: -l.in.wait, turn: -l.in.turn, query: -l.in.query }, performance.now(), null);
  }
}

/**
 * Mark the request being served, or `note`, as in `stage` until the
 * returned function is called, once (AFK-7934). Outside a request it marks
 * nothing. A flight run behind the look (`behindRequest`) still marks the
 * look it started in, clamped to the look's time: a `keep()` awaited there
 * counts as the look's own kept time.
 */
export function enterStage(stage: Stage, note: RequestNote | undefined = notes.getStore()): () => void {
  if (!note) return NOTHING;
  const t = ((note.stages ??= {})[stage] ??= { in: 0, since: 0, ms: 0 });
  if (t.in++ === 0) t.since = performance.now();
  let left = false;
  return () => {
    if (left) return;
    left = true;
    if (--t.in === 0) t.ms += performance.now() - t.since;
  };
}

/** The milliseconds `note` has spent in `stage` so far, the time it is still in counted. */
export function stageMs(note: RequestNote, stage: Stage, now = performance.now()): number {
  const t = note.stages?.[stage];
  if (!t) return 0;
  return t.ms + (t.in > 0 ? now - t.since : 0);
}

/**
 * Time `work` as the part `name` of the read being computed (AFK-11001),
 * marked on the note statements are marked on now (`markNote`): its wall
 * time, to its answer or its failure, and its own statements' (`PartTime`).
 * Parts that overlap, as a `Promise.all`'s do, each count their own whole
 * time. A part inside another is named under it (`outer/inner`), and its
 * statements are its own, not the outer's. Outside a request and a shared
 * read it marks nothing.
 */
export async function timePart<T>(name: string, work: () => Promise<T>): Promise<T> {
  const note = markNote();
  if (!note) return await work();
  const outer = timing.getStore();
  const full = outer ? `${outer.name}/${name}` : name;
  const time: PartTime = { ms: Number.NaN, statements: 0, queryMs: 0, behind: 0 };
  // In the order they started, still running until its answer.
  (note.parts ??= new Map()).set(full, time);
  const start = performance.now();
  try {
    return await timing.run({ name: full, time }, work);
  } finally {
    time.ms = performance.now() - start;
  }
}

/**
 * A statement sent now, counted on the part being timed (AFK-11001): what
 * it returns, called once its answer is back, adds its time in flight.
 * Outside a part it counts nothing.
 */
export function partStatement(): () => void {
  const part = timing.getStore()?.time;
  if (!part) return NOTHING;
  part.statements++;
  const start = performance.now();
  return () => void (part.queryMs += performance.now() - start);
}

/** A statement sent now waits, for a connection or behind the look's own on one (`dispatch.ts`): counted on the part being timed (AFK-11001). */
export function partBehind(): void {
  const part = timing.getStore()?.time;
  if (part) part.behind++;
}

/** Note how the read memo answered the request being served (AFK-11001). */
export function noteMemo(how: NonNullable<RequestNote["memo"]>): void {
  const note = notes.getStore();
  if (note) note.memo = how;
}

/** A request's time split, `ms` long in all, as it stands now: `other` is what is left. */
export function splitTime(note: RequestNote, ms: number): { wait: number; turn: number; query: number; other: number } {
  if (!note.split) return { wait: 0, turn: 0, query: 0, other: ms };
  const s = note.split;
  bank(s, performance.now());
  const wait = Math.min(ms, s.wait);
  const turn = Math.min(ms - wait, s.turn);
  const query = Math.min(ms - wait - turn, s.query);
  return { wait, turn, query, other: ms - wait - turn - query };
}

/* ---------------------------------------------------------------------------
 * A person's presses (AFK-9105).
 * ------------------------------------------------------------------------- */

/**
 * A person's presses (AFK-9105): how many writes and hand nudges this
 * process has committed inside a person's own request that is not a GET,
 * or heard of from another replica's NOTIFY. The read memo settles the
 * Inbox's and status's answers for a few seconds while only the line moves
 * (`settleMs` in `read-memo.ts`), and a press since an answer began breaks
 * that, so whoever pressed sees what they did on their next look.
 *
 * A session's tool calls and event posts are POSTs too, but their notes
 * read `source: "line"` (`heldRoute` in `route-timings.ts`), so they are
 * never a press; nor is a person's GET that happens to write.
 *
 * On `globalThis`, as the notes are: the store that marks a press and the
 * memo that reads the count are loaded once per bundle.
 */
interface Presses {
  /** Every press, the summary's included. */
  all: number;
  /** A person's own presses alone: what a summary read is judged by (`inbox-summary.ts`). */
  person: number;
}

const pressed = globalThis as unknown as { __afkPressesV1?: Presses };
const presses = (): Presses => (pressed.__afkPressesV1 ??= { all: 0, person: 0 });

/** Whether the request being served is a person's press: their own, and not a GET. */
export function inPress(): boolean {
  const note = notes.getStore();
  return note?.source === "person" && note.route !== undefined && !note.route.startsWith("GET ");
}

/** A press committed: a person's write or hand nudge, here or on the other replica. */
export function notePress(): void {
  const p = presses();
  p.all++;
  p.person++;
}

/**
 * A change that follows a press counts as one (AFK-9105): the Inbox's
 * summary moved by a read begun after a person's press, which status reads
 * as a table and would otherwise settle. Counted among every press, never
 * among the person's own, so the summary's next move is not one too.
 */
export function noteFollowingPress(): void {
  presses().all++;
}

/** Every press so far: what a memoised answer snapshots at its start. */
export function pressCount(): number {
  return presses().all;
}

/** A person's own presses so far. */
export function personPressCount(): number {
  return presses().person;
}
