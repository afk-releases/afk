import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createAccount, defaultAccount, setAccountBudgets } from "../store/bound/accounts";
import { createClient } from "../store/bound/clients";
import { createEpic, getEpicWithMembers, setTodoEpic } from "../store/bound/epics";
import { recordLimitReading } from "../store/bound/limit-readings";
import { setPool } from "../store/bound/pools";
import { setPace } from "../store/bound/roadmap";
import { recordSpend } from "../store/bound/spend";
import { createTodo } from "../store/bound/todo-writes";
import { isLiveStatus } from "../domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { LiveSession } from "../live-session";
import { sessionManager } from "../session-manager";
import type { QueryFn } from "../session-runner";
import { liveSessions } from "../live-sessions";
import { addUnits, boardProduct, expectGrowth, forgetHeld, jumped, measure, type BoardProduct, type Measure } from "../statement-budget";
import { forgetReads } from "../read-memo";
import { tick } from "../ready-sweep";
// The session factories (AFK-5214), wired as the server's take-over wires them, so an action whose handler reaches one runs as it does on the board.
import "../session-wire";

/**
 * The action budgets' harness (AFK-3676, P3 of
 * [the plan](doc:5a5e8988-0969-4445-b56e-b21a9f8928f2)): what
 * `route-budgets.test.ts` does for every GET, done for every POST, PATCH,
 * PUT and DELETE a page calls (`page-writes.ts`). Each area's test names its
 * actions' budgets and hands them to `actionBudgets`, which calls each on a
 * board of N units a product, then 2N and 3N, and expects what it costs to
 * stay the same:
 *
 * - **statements**, as `statement-budget.ts` counts them, at N, 2N and 3N;
 * - **subprocesses**, git's among them, and **outside fetches**
 *   (`outside-count.ts`) at N, 2N and 3N.
 *
 * A write changes what it acts on, so each measure acts on something its
 * `arrange` makes afresh, uncounted, on the board as it then stands, after
 * one warm call on another of its own: what a process does once is not the
 * action's. Counts, not timings. An action that grows today records its
 * growth as a ceiling naming the upkeep todo that brings it to 0, and is
 * held there exactly. An action Q2's readings showed slow also carries
 * `most`, the statements it may make at N (AFK-3656's answer): growth alone
 * passes a flat but heavy action. Since AFK-3727 none of them awaits a
 * ready tick, so each `most` is its action's own count and names no todo;
 * one that is lowered later names the upkeep todo lowering it in `by`.
 *
 * A session an action starts runs on a scripted CLI that says it is up and
 * never answers (`quietQuery`), never a runner, so no Claude process starts
 * and its spec is never built off disk: what is counted is the route's own
 * work. Every session started since the setup is ended after each action.
 * The ready sweep is held out of each measure (`heldSweep`), and measured
 * on its own (`ready-tick.test.ts`). Only an action whose work is a
 * terminal, a browser or GitHub may be exempt, each saying why. Install
 * now's release script, once exempt, is the settings test's stub, so its
 * press is measured like any other (AFK-4644).
 */

/** Units a product gains each step. */
export const N = 2;
export const PRODUCTS = 2;

/** What a growth is held to: 0, or a recorded ceiling and the upkeep todo that lowers it. */
export type Ceiling = { growth: number; by?: string };

/** One call: its params, its body, and where named, a query string and headers. */
export type Call = { params: Record<string, string>; body?: unknown; query?: string; headers?: Record<string, string> };

export type Measured = {
  /** Makes what one call acts on, afresh and uncounted: its params and body. */
  arrange: (b: Board) => Promise<Call>;
  /** The status it answers with; 200 unless named. */
  status?: number;
  statements?: Ceiling;
  spawned?: Ceiling;
  fetched?: Ceiling;
  /** The most statements it may make at N (Q2's slow actions), and where one lowers it, the upkeep todo that does. */
  most?: { statements: number; by?: string };
  /** Variables set while it is arranged and called, such as `AFK_HUB` for what only a hub does; the board runs as a Mac otherwise. */
  env?: Record<string, string>;
};

export type Exempt = { exempt: "terminal" | "browser" | "github"; why: string };

export type ActionBudget = Measured | Exempt;

export const isExempt = (b: ActionBudget): b is Exempt => "exempt" in b;

/** An action's key: `METHOD /pattern`, and a `#shape` where one route is measured more than one way. */
export const actionOf = (key: string) => key.split("#")[0];

/** The board the actions are measured on. */
export type Board = {
  products: BoardProduct[];
  /** The products of the clients the board gains, each with a scaffold and no units. */
  grown: BoardProduct[];
  /** Measures taken so far: what an `arrange` names its things by, so each is new. */
  step: number;
  /** Anything an area's `setup` keeps for its arranges. */
  kept: Record<string, string>;
  /** The sessions live once the setup is done, which every measure finds live. */
  live: Set<string>;
};

/** An epic with one open member on `p`, as a product gains one with its work. */
async function epicOn(p: BoardProduct) {
  const epic = await createEpic({ productId: p.id, title: `Epic ${p.units} of ${p.id.slice(0, 8)}` });
  const member = await createTodo(p.id, `Member of epic ${epic.ref}`, BY_HUMAN, "An epic's open member.");
  await setTodoEpic(BY_PLATFORM, member.id, epic.id);
}

/** Two Claude accounts a step, a subscription and a paid one, each with spend, as `route-budgets.test.ts` grows them. */
async function accountsOn(b: Board, step: number) {
  const p = b.products[0];
  const now = Date.now();
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const token = (name: string) => path.join(/*turbopackIgnore: true*/ process.env.AFK_HOME!, `grown-${name}-${step}.token`);
  const sub = await createAccount(`Grown subscription ${step}`, token("subscription"));
  const resetsAt = iso(2 * 24 * 3_600_000);
  await recordLimitReading({ accountId: sub.id, at: iso(-3_600_000), window: "seven_day", resetsAt, utilization: 0.3 });
  await recordLimitReading({ accountId: sub.id, at: iso(-3_600_000), window: "five_hour", resetsAt: iso(3_600_000), utilization: 0.4 });
  const paid = await createAccount(`Grown paid ${step}`, token("paid"), { provider: "anthropic" });
  await setAccountBudgets(paid.id, { daily: 100, weekly: 500, monthly: 1000 });
  const member = (await getEpicWithMembers(p.epic))!.members[0];
  for (const accountId of [sub.id, paid.id]) {
    await recordSpend({ source: "session", accountId, sessionId: p.hubSession, todoId: p.hub.id, costUsd: 1, at: iso(-90 * 60_000) });
    if (member) await recordSpend({ source: "session", accountId, todoId: member.id, costUsd: 1, at: iso(-90 * 60_000) });
  }
}

/** What the board gains each step: N units a product, a client with a product of its own, an epic on each product and two accounts. */
export async function grow(b: Board) {
  const client = await createClient(`Grown client ${b.grown.length + 1}`);
  await setPool({ kind: "client", id: client.id }, [{ accountId: (await defaultAccount()).id }]);
  const product = await boardProduct(`Grown product ${b.grown.length + 1}`, client.id);
  b.grown.push(product);
  for (const p of [...b.products, product]) await epicOn(p);
  for (const p of b.products) await addUnits(p, N);
  await accountsOn(b, b.grown.length);
}

/**
 * A CLI that says it is up and then never answers, as a Claude process
 * mid-thought: a session an action starts goes live on it and stays so.
 */
let quietCount = 0;
const quietQuery: QueryFn = ({ prompt }) => {
  let done = false;
  let up = false;
  let stop: (() => void) | null = null;
  const cliId = `quiet-${++quietCount}`;
  void (async () => {
    for await (const _ of prompt) if (done) break;
  })().catch(() => {});
  const stream = {
    async next(): Promise<IteratorResult<unknown>> {
      if (!up) {
        up = true;
        return { done: false, value: { type: "system", subtype: "init", session_id: cliId } };
      }
      if (!done) await new Promise<void>((resolve) => quiet.add((stop = resolve)));
      return { done: true, value: undefined };
    },
    async return(): Promise<IteratorResult<unknown>> {
      done = true;
      stop?.();
      return { done: true, value: undefined };
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
  return Object.assign(stream, {
    interrupt: async () => {},
    close: () => {
      done = true;
      stop?.();
    },
    setModel: async () => {},
    setPermissionMode: async () => {},
    supportedCommands: async () => [],
    supportedModels: async () => [],
    applyFlagSettings: async () => {},
  }) as unknown as ReturnType<QueryFn> extends Promise<infer Q> ? Q : ReturnType<QueryFn>;
};

/** The quiet CLIs' pending reads, ended when a suite is done. */
const quiet = new Set<() => void>();

/** Every session the manager starts runs on `quietQuery`, its spec a stand-in (`session-manager-testing.ts`'s `testSpec`). */
function quietSessions() {
  sessionManager.liveSession = (id) =>
    new LiveSession(id, async () => ({ cwd: "/tmp", name: "budget/AFK-0", mcpServers: {}, autoAllowToolPrefixes: ["mcp__harness__"], systemPromptAppend: "" }), {
      query: quietQuery,
    });
}

/** The ready sweep's latch (`ready-sweep.ts`): a tick a Place or a close started and never waited on. */
const readyTicks = globalThis as unknown as { __afkReadyTicking?: { ticking: boolean; again: boolean } };

/**
 * Run `fn` with the ready sweep's latch held, as a tick running holds it: a
 * tick asked for inside it, one the action awaits or one a Do's end set off
 * three seconds before, runs once it is done, uncounted. The tick is the
 * sweep's, and has a budget of its own (`ready-tick.test.ts`); counted here,
 * which tick met which measure followed the machine's speed.
 */
async function heldSweep<T>(fn: () => Promise<T>): Promise<T> {
  const latch = (readyTicks.__afkReadyTicking ??= { ticking: false, again: false });
  latch.ticking = true;
  try {
    return await fn();
  } finally {
    latch.ticking = false;
    if (latch.again) {
      latch.again = false;
      await tick();
    }
  }
}

/** The Inbox summary's one refresh on its way (`inbox.ts`'s `refreshSummary`), which an action that reads the schedule starts and never waits on. */
const inboxSummary = globalThis as unknown as { __afkInboxSummaryV1?: { flight?: Promise<void> } };

/**
 * Turns of the event loop before settle reads what is pending. An action's
 * unawaited work takes the ready latch or starts the summary's flight only
 * once the writes before it resolve, in PGlite's microtasks, and a turn
 * runs every microtask queued before it ends; five leave room for work
 * that reaches a nudge through a few awaited steps, as the sleep they
 * replace did.
 */
const TURNS = 5;

/** How long settle waits on any one thing before it throws, naming it. */
const SETTLE_CAP_MS = 30_000;

const turn = () => new Promise<void>((r) => setImmediate(r));
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Wait until `pending` reads false, checking every 5 ms, and throw naming
 * `what` where it still reads true at the cap: a measure taken over it
 * would read a board still changing.
 */
async function awaitPending(what: string, pending: () => boolean, capMs = SETTLE_CAP_MS) {
  const until = Date.now() + capMs;
  while (pending()) {
    if (Date.now() > until) throw new Error(`settle: ${what} is still pending after ${capMs / 1000} s`);
    await pause(5);
  }
}

/**
 * Let what an action started and never waited on finish before the next
 * arrange or measure reads the board: a ready tick (the sweep's latch) and
 * a refresh of the Inbox's summary. It waits on those, never on the time,
 * and reads the summary only where an action started a refresh: five
 * 10 ms timers and a whole Inbox read after every call took most of the
 * budgets' time (AFK-3896). So a measured call reads the summary as a
 * server's request does, as last kept, and a call that reads the schedule
 * starts its own refresh beside it, uncounted. Statements from work
 * started outside a measure are never counted in it (`countStatements`
 * keys by AsyncLocalStorage), so what this guards is the state the next
 * call reads; a lapse shows as a count that moves between sizes.
 */
export async function settle() {
  for (let round = 0; ; round++) {
    for (let i = 0; i < TURNS; i++) await turn();
    const ticking = !!readyTicks.__afkReadyTicking?.ticking;
    const flight = inboxSummary.__afkInboxSummaryV1?.flight;
    if (!ticking && !flight) return;
    if (round >= 100) throw new Error(`settle: ${ticking ? "a ready tick" : "the Inbox summary's refresh"} is still starting more work after 100 rounds`);
    await awaitPending("a ready tick (the sweep's latch)", () => !!readyTicks.__afkReadyTicking?.ticking);
    // A refresh that fails is the action's to meet, and `freshenInboxSummary`, which starts it beside a call, logs it: it fails no settle.
    await flight?.catch(() => {});
  }
}

/**
 * Each measure cold, as a cold count is (`countStatements`): the read memo,
 * and the closed rate windows the store keeps across calls, which a write
 * to spend forgets one by one, so what was kept differed between measures.
 */
export function forgetKept() {
  forgetReads();
  (globalThis as unknown as { __afkConnection?: { closedRates: { forgetAll(): void } } }).__afkConnection?.closedRates.forgetAll();
}

/**
 * How far on the clock is moved for each action's 3N measure (AFK-4138),
 * its warm call left on the real clock: a hold `forgetHeld` misses, filled
 * then or before, has lapsed by the measure, which pays its refill, so its
 * statements, subprocesses or fetches move from 2N to 3N and fail there.
 * Under the shortest life `forgetHeld` clears (`HELD_LEAST_MS`) less the
 * seconds from warm call to measure, since a longer jump would lapse the
 * holds it clears; where those seconds leave less, the jump is cut to fit.
 * So the check is sure of a missed hold that lives under 20 s, though such a
 * hold lapses at the jump whether `forgetHeld` clears it or not, and belongs
 * with what `forgetKept` forgets before every measure; one that lives longer fails only where what
 * is left of its life at the warm call is under the jump, a rare count at
 * random made a frequent one that names the jump. A hold a timer ends is
 * beyond any clock moved. `AFK_BUDGET_JUMP=<ms>` moves every measure that far
 * on instead, by hand, uncut: an action whose own state turns on the time
 * answers otherwise under it too, as the sittings do once a deck made later
 * on the real clock is older than one a jumped call made.
 */
export const JUMP_MS = 20_000;

/** The shortest life of a hold `forgetHeld` clears: the pace's spend (`pace-read.ts`). */
const HELD_LEAST_MS = 30_000;

/**
 * How far on the measure at size `size` (0 for N) is taken, its warm call
 * made at `warmAt`: `AFK_BUDGET_JUMP` at every size where set, else `JUMP_MS`
 * at 3N, cut so a hold `forgetHeld` cleared, filled at the warm call, is
 * still held a second past the measure's start.
 */
function jumpAt(size: number, warmAt: number): number {
  const byHand = Number(process.env.AFK_BUDGET_JUMP ?? 0);
  if (byHand) return byHand;
  if (size !== 2) return 0;
  return Math.max(0, Math.min(JUMP_MS, HELD_LEAST_MS - (Date.now() - warmAt) - 1_000));
}

/**
 * End every session live since the setup, each once it is up: one ended
 * while still starting is a start that failed, and its card a retry every
 * later tick reads.
 */
async function endSince(b: Board) {
  const since = () => liveSessions.listLive().filter((s) => !b.live.has(s.id));
  await awaitPending("a session still starting", () => since().some((s) => s.status === "starting"));
  for (let round = 0; round < 50; round++) {
    const left = since().filter((s) => isLiveStatus(s.status));
    if (left.length === 0) break;
    for (const s of left) await liveSessions.get(s.id)?.endByHand();
    await settle();
  }
}

type Handler = (req: Request, ctx: { params: Promise<Record<string, unknown>> }) => Promise<Response>;
const handlers = new Map<string, Handler>();

function fill(pattern: string, params: Record<string, string>): string {
  return pattern.replace(/\[\[?(?:\.\.\.)?(\w+)\]?\]/g, (_, name: string) => encodeURIComponent(params[name] ?? ""));
}

/** Call an action as Next would: its route module's handler for its method, a Request and its params. */
export async function callAction(key: string, call: Call): Promise<Response> {
  const [method, pattern] = actionOf(key).split(" ");
  let handler = handlers.get(key);
  if (!handler) {
    const mod = (await import(/* @vite-ignore */ `@/app${pattern}/route`)) as Record<string, Handler>;
    handler = mod[method];
    if (!handler) throw new Error(`${pattern}'s route has no ${method}`);
    handlers.set(key, handler);
  }
  const url = `http://x${fill(pattern, call.params)}${call.query ? `?${call.query}` : ""}`;
  // Raw bytes go as they are, as an artefact's send does (AFK-14486); anything else as JSON.
  const raw = call.body instanceof Uint8Array;
  const init: RequestInit = { method, headers: { ...(call.body !== undefined ? { "content-type": raw ? "application/octet-stream" : "application/json" } : {}), ...call.headers } };
  if (call.body !== undefined) init.body = raw ? (call.body as BodyInit) : JSON.stringify(call.body);
  return await handler(new Request(url, init), { params: Promise.resolve(call.params) });
}

/** The board, before its first step: two products at a chosen pace, and what `setup` adds; sessions start on the quiet CLI. */
export async function newBoard(setup?: (b: Board) => Promise<void>): Promise<Board> {
  quietSessions();
  const products: BoardProduct[] = [];
  for (let i = 0; i < PRODUCTS; i++) products.push(await boardProduct(`Action budget ${i + 1}`));
  // A chosen pace, so what reads the cells' schedule takes the branch the board's take (AFK-1814).
  for (const p of products) await setPace(p.id, 5000);
  const b: Board = { products, grown: [], step: 0, kept: {}, live: new Set() };
  await setup?.(b);
  b.live = new Set(liveSessions.listLive().map((s) => s.id));
  return b;
}

/** End the quiet CLIs' reads, once a suite is done. */
export function quietDone() {
  for (const stop of quiet) stop();
  quiet.clear();
}

/** A measure as taken, with the ms its clock was moved on. */
type Taken = { measure: Measure; status: number; error: string; jump: number };

/**
 * Measure `budgets` on a board of their own, which `setup` adds to before
 * the first step, and hold each to its budget. Called once per area's test.
 */
export function actionBudgets(area: string, budgets: Record<string, ActionBudget>, setup?: (b: Board) => Promise<void>) {
  // `AFK_BUDGET_ONLY=<text>` measures only the actions whose key holds it, to work on a few.
  const only = process.env.AFK_BUDGET_ONLY;
  const measured = Object.entries(budgets).filter((e): e is [string, Measured] => !isExempt(e[1]) && (!only || e[0].includes(only)));
  const sizes = [new Map<string, Taken>(), new Map<string, Taken>(), new Map<string, Taken>()];

  async function take(b: Board, into: Map<string, Taken>, size: number) {
    for (const [key, budget] of measured) {
      // Whatever its env and its arranges set is put back after it, so it never reaches the next action or the board's growing.
      const was = { ...process.env };
      Object.assign(process.env, budget.env);
      try {
        await takeOne(b, key, budget, into, size);
      } finally {
        for (const k of Object.keys(process.env)) if (!(k in was)) delete process.env[k];
        Object.assign(process.env, was);
      }
      // And every session live since the setup is ended, whatever started it, so the live ones a tick reads are the same at every size.
      await endSince(b);
    }
  }

  async function takeOne(b: Board, key: string, budget: Measured, into: Map<string, Taken>, size: number) {
    b.step++;
    const warm = await budget.arrange(b);
    forgetHeld();
    // Cold as the measure is (AFK-9105): a memoised answer settled since the arrange would keep the warm call from filling the holds the measure reads.
    forgetKept();
    const warmAt = Date.now();
    await callAction(key, warm);
    await settle();
    b.step++;
    const call = await budget.arrange(b);
    await settle();
    forgetKept();
    let status = 0;
    let error = "";
    const jump = jumpAt(size, warmAt);
    const taken = await heldSweep(() =>
      jumped(jump, () => measure(async () => {
        const res = await callAction(key, call);
        status = res.status;
        if (status >= 400) error = await res.clone().text();
        return res;
      })),
    );
    // As it stood at the answer: work the action left running goes on adding to the measure's lists after it.
    const m = { ...taken, statements: [...taken.statements], spawned: [...taken.spawned], fetched: [...taken.fetched] };
    into.set(key, { measure: m, status, error, jump });
    await settle();
    // `AFK_BUDGET_DEBUG=1` prints what each measure took.
    if (process.env.AFK_BUDGET_DEBUG) process.stderr.write(["ACTION", key, status, m.count, m.spawned.length, m.fetched.length, m.spawned.slice(0, 3).join(" | "), ...(process.env.AFK_BUDGET_DEBUG === "2" ? m.statements.map((s) => "\n    " + s.replace(/\s+/g, " ").slice(0, 140)) : [])].join(" ") + "\n");
  }

  describe(`action budgets: ${area}`, () => {
    beforeAll(async () => {
      const b = await newBoard(setup);
      for (const [size, into] of sizes.entries()) {
        await grow(b);
        await take(b, into, size);
      }
      quietDone();
    }, 600_000);

    it("exempts only a terminal, a browser and GitHub, each saying why", () => {
      for (const [key, b] of Object.entries(budgets)) if (isExempt(b)) expect(b.why.trim().length, `${key}'s exemption says why`).toBeGreaterThan(10);
    });

    for (const [key, budget] of measured) {
      describe(key, () => {
        const all = () => sizes.map((s) => s.get(key)!);

        it(`answers ${budget.status ?? 200}`, () => {
          for (const t of all()) expect(t.status, `${key} answered ${t.status}: ${t.error.slice(0, 300)}`).toBe(budget.status ?? 200);
        });

        it("makes as many statements at 2N as at N", () => {
          const [s, l] = all();
          expectGrowth(key, s.measure, l.measure, budget.statements ?? { growth: 0 });
        });

        it("starts as many subprocesses and makes as many fetches at 2N as at N", () => {
          const [s, l] = all();
          expectOutside(key, "subprocesses", s.measure.spawned, l.measure.spawned, budget.spawned ?? { growth: 0 });
          expectOutside(key, "fetches", s.measure.fetched, l.measure.fetched, budget.fetched ?? { growth: 0 });
        });

        // The 3N measure is taken JUMP_MS on (AFK-4138): a count that moves only here is a time-kept hold forgetHeld misses.
        it(`makes as many statements, subprocesses and fetches at 3N, taken ${JUMP_MS / 1000} s on, as at 2N`, () => {
          const [, l, h] = all();
          const name = h.jump ? `${key}, its 3N measure taken ${h.jump / 1000} s on (a count that moves only from 2N to 3N is a time-kept hold forgetHeld misses: clear it there),` : key;
          expectGrowth(name, l.measure, h.measure, budget.statements ?? { growth: 0 }, ["2N", "3N"]);
          expectOutside(name, "subprocesses", l.measure.spawned, h.measure.spawned, budget.spawned ?? { growth: 0 }, ["2N", "3N"]);
          expectOutside(name, "fetches", l.measure.fetched, h.measure.fetched, budget.fetched ?? { growth: 0 }, ["2N", "3N"]);
        });

        if (budget.most) {
          const most = budget.most;
          it(`makes at most ${most.statements} statements at N${most.by ? ` (${most.by} lowers it)` : ""}`, () => {
            const at = all()[0].measure.count;
            expect(at, `${key} makes ${at} statements at N; its most is ${most.statements}${at < most.statements ? ": lower it" : ""}`).toBeLessThanOrEqual(most.statements);
          });
        }
      });
    }
  });
}

function expectOutside(name: string, what: string, small: string[], large: string[], ceiling: Ceiling, sizes: [string, string] = ["N", "2N"]) {
  const growth = large.length - small.length;
  if (growth === ceiling.growth) return;
  const extra = large.filter((x, i) => small[i] !== x).slice(0, 10);
  expect.fail(
    [
      `${name} makes ${small.length} ${what} at ${sizes[0]} and ${large.length} at ${sizes[1]}: it grows by ${growth}, and its recorded ceiling is ${ceiling.growth}${ceiling.by ? ` (${ceiling.by} lowers it)` : ""}.`,
      ...extra.map((x) => `  ${x}`),
    ].join("\n"),
  );
}
