// First, so a module's own `promisify(execFile)` is of the counted one (AFK-1744).
import { countOutside } from "./outside-count";
import { expect } from "vitest";
import { addTodoNeed } from "./store/bound/needs";
import { appendSessionEvent, createSession, setSessionStatus, setSessionVerifyKind } from "./store/bound/sessions";
import { createDoc } from "./store/bound/docs";
import { createEpic, setTodoEpic } from "./store/bound/epics";
import { createGuardrailHold, judgeGuardrailHold, markHoldTold } from "./store/bound/guardrail-holds";
import { markVulnerabilitiesWoken, recordVulnerabilityScan } from "./store/bound/vulnerabilities";
import { createProduct, getProduct, markReadinessChecked, setTodoOnActivity, setTodoRest, setWaitReading } from "./store/bound/products";
import { createTodo, fileHold, setTodoState } from "./store/bound/todo-writes";
import { deferQuestion } from "./store/bound/deferred-questions";
import { createVerification, endVerification, startVerification } from "./store/bound/verifications";
import { draftAmendment, markAmendmentTold } from "./store/bound/amendments";
import { importSpend, recordTurnSpend } from "./store/bound/spend";
import { listPoolMembers } from "./store/bound/pools";
import { placeRow } from "./store/bound/roadmap";
import { recordLimitReading } from "./store/bound/limit-readings";
import * as realBoard from "./real-board";
import type { BoardProduct, UnitStore } from "./real-board";
import { countStatements, type Span } from "./store/connection";
import { forgetOverviewMinute } from "./overview-minute";
import { forgetReads } from "./read-memo";
import { invalidatePaceSpend } from "./pace-read";

/**
 * The suite's statement budgets (AFK-720). On Postgres every statement is a
 * round trip, and the 10 Oct cutover stalled on how many there were, not on
 * how slow any one was (AFK-653). A budget runs the same call on a board of
 * N units and of 2N, and expects the same number of statements: what a hot
 * path costs must not grow with the board.
 *
 * Where a path grows today, its test records the growth as a ceiling naming
 * the todo that removes it, and holds it there exactly. A change that adds a
 * loop fails it; the todo that removes one lowers the number as it lands.
 */

/**
 * What one call costs, by text, so a failure can say which grew: the
 * statements it makes, the subprocesses it starts and the fetches it makes
 * (AFK-1744), where it answers with a Response, its body's bytes, and its
 * longest chain of statements (AFK-3341). `clocked` is how many of the
 * statements the time set rather than the board (`countClocked`, AFK-9248),
 * such as Metrics' parts a finished hour each.
 */
export type Measure = { count: number; clocked?: number; statements: string[]; chain: string[]; spawned: string[]; fetched: string[]; bytes: number | null };

/** `turns` has each statement answer a turn of the event loop later, as the route budgets read a chain (AFK-3341). */
export async function measure(call: () => Promise<unknown>, opts: { turns?: boolean } = {}): Promise<Measure> {
  const { value, spawned, fetched } = await countOutside(() => countStatements(call, { turns: opts.turns }));
  const { count, clocked, statements } = value;
  const answer = value.value;
  const bytes = answer instanceof Response ? (await answer.clone().arrayBuffer()).byteLength : null;
  return { count, clocked, statements, chain: longestChain(value.spans), spawned, fetched, bytes };
}

/**
 * The holds a call fills and later calls are served from until a time
 * runs out: the Mac's person and a hub's sign-ins (60 s), the tailnet's
 * login (`sign-in.ts`) and the pace's spend (30 s). Forgotten before each
 * action's warm call, and each route's counted call before its measure
 * (AFK-9395), so that call fills them afresh and the measure, seconds
 * later, finds them all held. Left to lapse on their own, one ran out
 * between a warm call and its measure on a slow host, and the measure paid
 * for refilling it: three statements for a sign-in, two `tailscale` runs,
 * three for the spend (AFK-3911). A link code's recorded holds (`people.ts`)
 * go too. A hold missing from this list is what each action's 3N measure,
 * taken `JUMP_MS` on, finds (AFK-4138). The tailnet's display name alone is
 * held fresh rather than forgotten, its stand renewed: reading it again runs
 * `tailscale` twice, where a suite's image has neither binary (AFK-10149).
 */
export function forgetHeld() {
  const g = globalThis as unknown as {
    __afkMacPerson?: unknown;
    __afkSignIns?: Map<string, unknown>;
    __afkUser?: unknown;
    __afkUserName?: { login: string; name: string | null; at: number };
    __afkLinkHolds?: Map<string, number>;
  };
  delete g.__afkMacPerson;
  g.__afkSignIns?.clear();
  delete g.__afkUser;
  // Forgotten before every warm call, it ran about 900 failed `tailscale` forks a route-budgets run (AFK-10149).
  if (g.__afkUserName) g.__afkUserName = { ...g.__afkUserName, at: Date.now() };
  g.__afkLinkHolds?.clear();
  invalidatePaceSpend();
}

/**
 * `Date.now()`, an argless `new Date()` and `performance.now()` moved on by
 * `ms` while `fn` runs, as a measure taken that much later would see them;
 * a negative `ms` takes it that much earlier. A Date made from a value,
 * `Date.parse` and `Date.UTC` are left as they are, and a Date made before
 * the jump is still `instanceof Date`.
 */
export async function jumped<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  if (!ms) return await fn();
  const RealDate = Date;
  const realNow = RealDate.now;
  const realPerf = performance.now;
  class JumpedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(realNow() + ms);
      else super(...(args as [string | number | Date]));
    }
    static override now() {
      return realNow() + ms;
    }
    static [Symbol.hasInstance](v: unknown) {
      return v instanceof RealDate;
    }
  }
  globalThis.Date = JumpedDate as unknown as DateConstructor;
  performance.now = () => realPerf.call(performance) + ms;
  try {
    return await fn();
  } finally {
    globalThis.Date = RealDate;
    performance.now = realPerf;
  }
}

/**
 * A call's longest chain of statements (AFK-3341), as AFK-2869 read it on a
 * rehearsal tier: the most statements of which each started after the one
 * before it had answered, taken greedily by end. Each link waits its turn on
 * the board's thread and the store's path, so a read pays every hold once
 * per link (Verification standard 2.18). Read from the order the statements
 * started and answered in, never from wall time, so it holds on a busy VM.
 */
export function longestChain(spans: Span[]): string[] {
  const links: string[] = [];
  let last = 0;
  for (const s of [...spans].sort((a, b) => a.end - b.end)) {
    if (s.start <= last) continue;
    links.push(s.text);
    last = s.end;
  }
  return links;
}

/**
 * A call's longest chain must be exactly its recorded length at every size
 * measured. A longer one names each link, so the change that added one can
 * be found; a shorter one says to lower the number, as `expectGrowth` does.
 */
export function expectChain(name: string, measures: [string, Measure][], recorded: number) {
  const off = measures.find(([, m]) => m.chain.length !== recorded);
  if (!off) return;
  const [size, m] = off;
  const lines = [
    `${name}'s longest chain of statements at ${size} is ${m.chain.length} long, and its recorded chain is ${recorded}.`,
    m.chain.length > recorded
      ? "Something now waits for another statement's answer before it starts. Its links, in order:"
      : `It is shorter than recorded: lower its chain to ${m.chain.length}. Its links, in order:`,
    ...m.chain.map((text, i) => `  ${i + 1}. ${text.replace(/\s+/g, " ").slice(0, 160)}`),
    "A link is the first statement to answer after the one before it. On PGlite a statement answers without a round trip, so a branch that awaits more steps before its first statement can start after another branch's statement answered without needing it: a link is real only where the awaits between the two show the second needs the first's answer.",
  ];
  expect.fail(lines.join("\n"));
}

/**
 * The growth between a measure at N and one at 2N must be exactly the
 * recorded `ceiling`: 0 is a budget met, and anything else names `by`, the
 * todo that brings it to 0. `sizes` names the two measures' sizes where they
 * are others, as the action budgets' 2N and 3N. The statements the clock set
 * (`clocked`) are left out of the growth, so two measures an hour's turn
 * apart compare as two at one time (AFK-9248).
 */
export function expectGrowth(name: string, small: Measure, large: Measure, ceiling: { growth: number; by?: string }, sizes: [string, string] = ["N", "2N"]) {
  const growth = large.count - (large.clocked ?? 0) - (small.count - (small.clocked ?? 0));
  if (growth === ceiling.growth) return;
  const grew = grewBy(small.statements, large.statements);
  const at = (m: Measure) => `${m.count} statements${m.clocked ? ` (${m.clocked} set by the clock)` : ""}`;
  const lines = [
    `${name} makes ${at(small)} at ${sizes[0]} and ${at(large)} at ${sizes[1]}: it grows by ${growth}, and its recorded ceiling is ${ceiling.growth}${ceiling.by ? ` (${ceiling.by} lowers it)` : ""}.`,
    growth > ceiling.growth
      ? "Something added a loop of statements over the board. What grew, and what the smaller made more of:"
      : `It grows less than recorded: lower its ceiling to ${growth}. What grew, and what the smaller made more of:`,
    ...grew.map(([text, n]) => `  ${n > 0 ? "+" : ""}${n}  ${text.replace(/\s+/g, " ").slice(0, 160)}`),
  ];
  expect.fail(lines.join("\n"));
}

/**
 * Each statement whose count differs between two measures, signed: more in
 * `large` is positive, and one only `small` made is negative (AFK-10053), so
 * a measure one statement short names the statement it lacks.
 */
export function grewBy(small: string[], large: string[]): [string, number][] {
  const tally = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const [a, z] = [tally(small), tally(large)];
  return [...new Set([...a.keys(), ...z.keys()])]
    .map((text) => [text, (z.get(text) ?? 0) - (a.get(text) ?? 0)] as [string, number])
    .filter(([, n]) => n !== 0)
    .sort((x, y) => y[1] - x[1]);
}

/**
 * Whether two measures of one call on one board differ in what a budget
 * holds: its statements less the clock's, its chain, its subprocesses or
 * its fetches (AFK-10053). Two that agree are the call's own; two that
 * don't met something beside it, a refresh begun or a hold lapsed, and a
 * third settles which.
 */
export function measuresDiffer(a: Measure, b: Measure): boolean {
  const own = (m: Measure) => m.count - (m.clocked ?? 0);
  return own(a) !== own(b) || a.chain.length !== b.chain.length || a.spawned.length !== b.spawned.length || a.fetched.length !== b.fetched.length;
}

/**
 * The median of three measures of one call (AFK-10053), figure by figure:
 * the statements less the clock's, the chain, the subprocesses, the fetches
 * and the bytes each from the measure whose figure is the median, with its
 * own list, so a failure names the statements that measure made. A stray
 * read in one measure, an extra statement or one served from a cache a
 * refresh beside it refilled, is outvoted by the other two either way.
 */
export function medianMeasure(ms: [Measure, Measure, Measure]): Measure {
  const mid = (figure: (m: Measure) => number) => [...ms].sort((x, y) => figure(x) - figure(y))[1];
  const s = mid((m) => m.count - (m.clocked ?? 0));
  return {
    count: s.count,
    clocked: s.clocked,
    statements: s.statements,
    chain: mid((m) => m.chain.length).chain,
    spawned: mid((m) => m.spawned.length).spawned,
    fetched: mid((m) => m.fetched.length).fetched,
    bytes: mid((m) => m.bytes ?? 0).bytes,
  };
}

/**
 * The board a budget measures is the real board's unit (`real-board.ts`,
 * AFK-2035), built through the platform's store, which the routes read: its
 * bindings, with the todo writes through their wrapper.
 */
export type { BoardProduct } from "./real-board";

const store: UnitStore = {
  addTodoNeed,
  appendSessionEvent,
  createDoc,
  createEpic,
  createGuardrailHold,
  judgeGuardrailHold,
  markHoldTold,
  markVulnerabilitiesWoken,
  recordVulnerabilityScan,
  createProduct,
  createSession,
  createTodo,
  setWaitReading,
  deferQuestion,
  createVerification,
  draftAmendment,
  endVerification,
  fileHold,
  getProduct,
  importSpend,
  listPoolMembers,
  markAmendmentTold,
  markReadinessChecked,
  placeRow,
  recordLimitReading,
  recordTurnSpend,
  setSessionStatus,
  setSessionVerifyKind,
  startVerification,
  setTodoEpic,
  setTodoOnActivity,
  setTodoRest,
  setTodoState,
};

export const boardProduct = (name: string, clientId?: string): Promise<BoardProduct> => realBoard.boardProduct(store, name, undefined, clientId);
export const addUnit = (p: BoardProduct): Promise<void> => realBoard.addUnit(store, p);
export const addUnits = (p: BoardProduct, n: number): Promise<void> => realBoard.addUnits(store, p, n);

/**
 * Overview's read (AFK-979) as a poll meets it: This week already kept, since
 * it is computed at most once a minute and never on the poll that asks, and
 * no answer memoised, so the measure is the read's own statements. Run before
 * each measure of `/api/overview`.
 */
export async function warmOverview(call: () => Promise<unknown>): Promise<void> {
  forgetOverviewMinute();
  forgetReads();
  await call();
  forgetReads();
}
