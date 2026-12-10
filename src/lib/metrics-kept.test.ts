import { addDays, dayStart, weekStart } from "./board-calendar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openStore } from "./store";
import type { DoEnd, DoEvent, DoneTodo } from "./store/measures";
import type { VerdictRound } from "./store/verifications";
import type { MainReading } from "./domain/code-health";
import { BY_HUMAN } from "./domain/todos";
import { buildMetricsScreen } from "./metrics-screen";
import type { MetricsScreenDeps } from "./metrics-screen-types";
import {
  forgetMetricsKept,
  hourAfter,
  isPartUnread,
  isStillReading,
  kept,
  KEEP_FAILED_MS,
  keptBefore,
  keptRangesBefore,
  keptWeekly,
  MERGED_UNUSED_MS,
  METRICS_KEEP_MS,
  type WeeklyReads,
  metricsLook,
  WEEKS_KEEP_MS,
  withinLookWait,
} from "./metrics-kept";
import { computeOverviewMinute, OVERVIEW_KEEP_MS, type OverviewMinuteDeps } from "./overview-minute";
import { TEST_DB } from "./store/test-store";
import { countStatements } from "./store/connection";
import { DO_EVENT_TYPES } from "./store/measures";

/**
 * Metrics' keep (AFK-1989): what falls before the split is read once, and a
 * read with it kept works out the same figures as one without. "Now" is
 * Thursday 1 Oct 2026. Most cases split at the running week's Monday, 28
 * Sep, as Metrics did until AFK-8511; `readMetrics` now splits at today's
 * midnight, which the cases under "split at today's midnight" read.
 */
const NOW = "2026-10-01T12:00:00.000Z";
const SPLIT = weekStart(new Date(NOW)).toISOString();
/** The look's own time, which sets the hour it reads live (AFK-8511). */
const T = Date.parse(NOW);
const H = 60 * 60 * 1000;
const at = (day: string, hour = 12) => new Date(Date.parse(`${day}T12:00:00.000Z`) + (hour - 12) * H).toISOString();

/** Code health's three records (AFK-11279): a landing, an ask and a reading of main each side of the split, and on today. */
function healthRecords(productId: string) {
  return {
    landed: ["2026-09-24", "2026-09-30", "2026-10-01"].map((day, i) => ({ productId, at: at(day, 9), counts: { "functions new or changed": 10 + i, "functions with a smell": i } })),
    asks: ["2026-09-24", "2026-09-30", "2026-10-01"].map((day, i) => ({ productId, askedAt: at(day, 9), refusedForHealth: i === 1 })),
    readings: ["2026-09-24", "2026-09-30", "2026-10-01"].map((day, i): MainReading => ({
      id: `r${i}`,
      productId,
      repo: "app",
      startedAt: at(day, 3),
      endedAt: at(day, 4),
      sha: "s",
      failures: 0,
      state: "read",
      counts: { filesRead: 1, filesUnread: 0, functionsRead: 9, functionsPast: 5 - i, filesPast: 0, changedWithFindings: 1, filesWithFindings: 1, hotspots: [], peakBytes: null },
    })),
    // A quiet repo, read once before the six weeks and standing since (AFK-13691).
    standing: [{
      id: "q0",
      productId,
      repo: "site",
      startedAt: at("2026-08-03", 3),
      endedAt: at("2026-08-03", 4),
      sha: "s",
      failures: 0,
      state: "read",
      counts: { filesRead: 1, filesUnread: 0, functionsRead: 9, functionsPast: 7, filesPast: 0, changedWithFindings: 1, filesWithFindings: 1, hotspots: [], peakBytes: null },
    } satisfies MainReading],
  };
}

/** A board across the six weeks, its event log as rows, every read it is asked logged with its range. */
async function board() {
  const store = openStore(TEST_DB);
  const widget = await store.createProduct("Widget");
  const ends: DoEnd[] = [];
  const events: DoEvent[] = [];
  const done: DoneTodo[] = [];
  const filed: { productId: string; createdAt: string }[] = [];
  const rounds: VerdictRound[] = [];
  const asked: { name: string; from: string | null; to: string | null }[] = [];
  /** The Do sessions live now: the store leaves their ends out of every read of ends. */
  const live = new Set<string>();
  const log = (name: string, from: string | null | undefined, to: string | null | undefined) =>
    asked.push({ name, from: from ?? null, to: to ?? null });
  /** Each session's last end in `[from, to)`, as the store's DISTINCT ON reads it. */
  const lastEnds = (from: string, to: string) => {
    const last = new Map<string, DoEnd>();
    for (const e of ends) if (!live.has(e.sessionId) && e.endedAt >= from && e.endedAt < to && (last.get(e.sessionId)?.endedAt ?? "") <= e.endedAt) last.set(e.sessionId, e);
    return [...last.values()];
  };
  const deps: MetricsScreenDeps = {
    ...store,
    // The session events below are the test's own, so no finished day is read from the store's kept days (AFK-8736).
    doEndsOfDay: undefined,
    doEventsOfDay: undefined,
    firstDoAt: async () => "2026-08-25T09:00:00.000Z",
    doEndsSince: async (from) => (log("ends", from, null), lastEnds(from, "9999")),
    doEndsBetween: async (from, to) => (log("ends", from, to), lastEnds(from, to)),
    liveDoSessionIds: async () => [...live],
    doEventsBetween: async (types, from, to) => (
      log("events", from, to),
      // A type to a statement, then sorted by time, as the store reads them: ties in the types' order.
      types.flatMap((type) => events.filter((e) => e.type === type && e.at >= from && e.at < to)).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    ),
    doneTodosBetween: async (from, to) => (log("done", from, to), done.filter((t) => t.closedAt >= from && t.closedAt < to)),
    filedTodosBetween: async (from, to) => (log("filed", from, to), filed.filter((t) => t.createdAt >= from && t.createdAt < to)),
    wontDoTodosBetween: async (from, to) => (log("wont do", from, to), []),
    asksBetween: async (from, to) => (log("asks", from, to), await store.asksBetween(from, to)),
    handEventsBetween: async (from, to) => (log("hands", from, to), await store.handEventsBetween(from, to)),
    // As the store reads them: every round before `to` of a change with a round in `[from, to)`.
    verdictRoundsFor: async (from, to) => {
      log("rounds", from, to);
      const changes = new Set(rounds.filter((r) => r.endedAt >= from && r.endedAt < to).map((r) => `${r.todoId} ${r.repoName}`));
      return rounds.filter((r) => r.endedAt < to && changes.has(`${r.todoId} ${r.repoName}`));
    },
    rollupSpend: async (query = {}) => (log("spend", query.from, query.to), await store.rollupSpend(query)),
    // Code health's three records (AFK-11279), kept as the others are.
    codeHealthBegan: async () => [{ productId: widget.id, counts: "2026-08-25T09:00:00.000Z", asks: "2026-08-25T09:00:00.000Z", readings: "2026-08-25T03:00:00.000Z" }],
    codeHealthPolicyReadings: async () => ({ [widget.id]: { standard: true, register: null } }) as never,
    codeHealthLandedBetween: async (from, to) => (log("health landed", from, to), health.landed.filter((r) => r.at >= from && r.at < to)),
    verifyAsksBetween: async (from, to) => (log("health asks", from, to), health.asks.filter((r) => r.askedAt >= from && r.askedAt < to)),
    mainReadingsBetween: async (from, to) => (log("main readings", from, to), health.readings.filter((r) => r.startedAt >= from && r.startedAt < to)),
    mainReadingsStandingAt: async (at) => (log("main standing", at, null), health.standing.filter((r) => r.startedAt < at)),
    hrefs: { todo: (productId, ref) => `/p/${productId}/t/${ref}` },
  };

  const health = healthRecords(widget.id);

  let n = 0;
  /** A Do on a fresh todo, with its user_input at `start`; `end` ends it and logs the end. */
  const doOn = async (start: string) => {
    const todo = await store.createTodo(widget.id, `Todo ${++n}`, BY_HUMAN);
    const base = { sessionId: `s${n}`, todoId: todo.id, productId: widget.id };
    events.push({ ...base, type: "user_input", at: start });
    const end = (when: string) => {
      events.push({ ...base, type: "status", at: when, status: "ended" });
      ends.push({ ...base, createdAt: start, endedAt: when, status: "ended" });
    };
    const event = (e: Partial<DoEvent> & Pick<DoEvent, "type" | "at">) => events.push({ ...base, ...e });
    return { todo, base, end, event };
  };

  // A Do in each week, every one ended.
  for (const day of ["2026-08-25", "2026-09-01", "2026-09-08", "2026-09-15", "2026-09-22", "2026-09-29"]) (await doOn(at(day, 9))).end(at(day, 10));
  // A Do ended in a finished week, then revived and ended again in the running week: counted once, in the later.
  const revived = await doOn(at("2026-09-23", 9));
  revived.end(at("2026-09-23", 10));
  revived.event({ type: "status", at: at("2026-09-29", 9), status: "running" });
  revived.end(at("2026-09-29", 11));
  // A wait on you across the Monday: asked on Sunday, answered on Tuesday.
  const waiting = await doOn(at("2026-09-27", 9));
  waiting.event({ type: "rest", at: at("2026-09-27", 10), state: "needs_you", line: "Over the Monday" });
  waiting.event({ type: "user_input", at: at("2026-09-29", 10) });
  waiting.end(at("2026-09-29", 11));
  // Todos filed and closed done each side of the split, one spending in both.
  for (const [filedAt, closedAt] of [
    [at("2026-09-02"), at("2026-09-10")],
    [at("2026-09-21"), at("2026-09-30")],
  ]) {
    const todo = await store.createTodo(widget.id, `Done ${++n}`, BY_HUMAN);
    filed.push({ productId: widget.id, createdAt: filedAt });
    done.push({ id: todo.id, productId: widget.id, kind: "feature", createdAt: filedAt, closedAt });
    const s = await store.createSession("todo", todo.id, "Do", "do");
    await store.recordSpend({ source: "session", accountId: "default", sessionId: s.id, costUsd: 3, at: at("2026-09-24") });
    await store.recordSpend({ source: "session", accountId: "default", sessionId: s.id, costUsd: 4, at: at("2026-09-30") });
  }
  // A change sent back twice before the split and passed after it: three rounds to its pass.
  const changed = done[1].id;
  for (const [state, endedAt] of [
    ["sent_back", at("2026-09-22")],
    ["sent_back", at("2026-09-25")],
    ["passed", at("2026-09-29")],
  ] as const)
    rounds.push({ todoId: changed, productId: widget.id, repoName: "app", state, endedAt } as VerdictRound);

  return { deps, asked, widget, store, doOn, live, events };
}

const build = (deps: MetricsScreenDeps, week?: string) => buildMetricsScreen(deps, { now: NOW, week });

beforeEach(() => forgetMetricsKept());
afterEach(() => vi.useRealTimers());

describe("keptBefore", () => {
  it("works out the same figures as a read with nothing kept, at the running week and a past one", async () => {
    const { deps } = await board();
    for (const week of [undefined, "2026-09-14"]) {
      const fresh = await build(deps, week);
      expect(await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T), week)).toEqual(fresh);
      // And again, from what is kept.
      expect(await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T), week)).toEqual(fresh);
    }
  });

  it("counts a Do revived across the Monday once, a wait across it in both weeks, and a change's rounds before it", async () => {
    const { deps } = await board();
    await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T));
    const s = await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T));
    expect(s.withoutYou.weeks.map((w) => w.doEnded)).toEqual([1, 1, 1, 1, 1, 3]);
    const [lastWeek, running] = s.withoutYou.weeks.slice(-2);
    // Sunday 10:00 UTC to the split, and the split to Tuesday 10:00 UTC.
    expect((lastWeek.waitingMs ?? 0) + (running.waitingMs ?? 0)).toBe(48 * H);
    expect(s.verify.weeks[5]).toMatchObject({ passed: 1, passedRounds: 3 });
    // $3 before the split and $4 after it, one todo's whole cost.
    expect(s.unitCost.kinds.find((k) => k.kind === "feature")!.medians.slice(-1)).toEqual([7]);
  });

  it("doesn't read the finished weeks again on a second read", async () => {
    const { deps, asked } = await board();
    await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T));
    expect(asked.some((r) => (r.to ?? "infinity") <= SPLIT)).toBe(true);
    asked.length = 0;
    await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((r) => (r.from ?? "") < SPLIT)).toEqual([]);
  });

  it("keeps a past week's view whole, but for the reads that run to now", async () => {
    const { deps, asked } = await board();
    await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T), "2026-09-14");
    asked.length = 0;
    await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T), "2026-09-14");
    // A Do's last end and a todo's spend all time run to now, so the hour now is in and the running week are read live.
    // The sections read together (AFK-12250), so the reads are a set.
    expect(asked.map((r) => [r.name, r.from, r.to]).sort()).toEqual([
      ["ends", hourAfter(SPLIT, T), null],
      ["spend", SPLIT, null],
      ["spend", SPLIT, null],
    ]);
  });

  it("serves what is kept past the hour, and reads it again behind the visit", async () => {
    const { deps, asked } = await board();
    await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + METRICS_KEEP_MS);
    asked.length = 0;
    const visit = await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T));
    // The visit was answered from the keep; the refreshes it began read the finished part again.
    await vi.waitFor(() => expect(asked.some((r) => (r.to ?? "infinity") <= SPLIT)).toBe(true));
    expect(visit).toEqual(await build(deps));
  });
});

describe("keptBefore against an unsplit read (AFK-3862)", () => {
  it("works out the same figures at a product and at a client", async () => {
    const { deps, widget, store } = await board();
    const other = await store.createProduct("Gadget");
    const scopes = [
      { kind: "product" as const, name: "Widget", clientId: widget.clientId, productIds: [widget.id] },
      { kind: "client" as const, name: "Client", clientId: widget.clientId, productIds: [widget.id, other.id] },
    ];
    for (const scope of scopes) {
      const fresh = await buildMetricsScreen(deps, { now: NOW, scope });
      expect(await buildMetricsScreen(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T), { now: NOW, scope })).toEqual(fresh);
      expect(await buildMetricsScreen(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T), { now: NOW, scope })).toEqual(fresh);
    }
  });

  it("reads events from a since that isn't a midnight as an unsplit read does, and keeps them a day to a part", async () => {
    const { deps, asked } = await board();
    const since = at("2026-09-03", 15);
    const fresh = await deps.doEventsBetween(["user_input", "status", "rest"], since, NOW);
    const weekly = keptWeekly(deps, SPLIT, T);
    asked.length = 0;
    expect(await weekly.doEventsBetween(["user_input", "status", "rest"], since, NOW)).toEqual(fresh);
    const parts = asked.filter((r) => r.name === "events" && (r.from ?? "") < SPLIT);
    // Each statement a day, from a midnight to the next (AFK-8041, AFK-8511).
    expect(parts.every((r) => r.from === dayStart(new Date(r.from!)).toISOString() && r.to === addDays(new Date(r.from!), 1).toISOString())).toBe(true);
    // A later since in the same week reads nothing finished again.
    asked.length = 0;
    expect(await weekly.doEventsBetween(["user_input"], at("2026-09-04"), NOW)).toEqual(await deps.doEventsBetween(["user_input"], at("2026-09-04"), NOW));
    expect(asked.filter((r) => r.name === "events" && (r.from ?? "") < SPLIT).length).toBe(1);
  });

  it("counts a Do revived across a finished week's turn once, at its later end", async () => {
    const { deps, doOn } = await board();
    const across = await doOn(at("2026-09-10", 9));
    across.end(at("2026-09-11", 10));
    across.end(at("2026-09-16", 10));
    const fresh = await deps.doEndsSince("2026-08-24T00:00:00.000Z");
    const split = await keptWeekly(deps, SPLIT, T).doEndsSince("2026-08-24T00:00:00.000Z");
    const sorted = (xs: { sessionId: string }[]) => [...xs].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    expect(sorted(split)).toEqual(sorted(fresh));
    expect(split.filter((e) => e.sessionId === across.base.sessionId).map((e) => e.endedAt)).toEqual([at("2026-09-16", 10)]);
  });

  it("stands its weeks of session events a day, and its other parts an hour", async () => {
    const { deps, asked } = await board();
    await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + METRICS_KEEP_MS + 1000);
    asked.length = 0;
    await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T));
    await vi.waitFor(() => expect(asked.some((r) => r.name === "done" && (r.to ?? "") <= SPLIT)).toBe(true));
    expect(asked.filter((r) => (r.name === "ends" || r.name === "events") && (r.from ?? "") < SPLIT)).toEqual([]);
    vi.setSystemTime(Date.now() + WEEKS_KEEP_MS);
    asked.length = 0;
    await build(keptBefore(deps, SPLIT, METRICS_KEEP_MS, T));
    await vi.waitFor(() => expect(asked.some((r) => r.name === "ends" && (r.from ?? "") < SPLIT)).toBe(true));
  });
});

describe("split at today's midnight (AFK-8511)", () => {
  /** Today's midnight in the installation's zone, as `readMetrics` splits. */
  const todayOf = (now: string) => dayStart(new Date(now)).toISOString();
  type Opts = { week?: string; scope?: NonNullable<Parameters<typeof buildMetricsScreen>[1]>["scope"] };
  const lookAt = (deps: MetricsScreenDeps, now: string, opts: Opts = {}) =>
    buildMetricsScreen(keptBefore(deps, todayOf(now), METRICS_KEEP_MS, Date.parse(now)), { now, ...opts });
  const unsplit = (deps: MetricsScreenDeps, now: string, opts: Opts = {}) =>
    buildMetricsScreen(deps, { now, ...opts });

  it("works out the same figures as an unsplit read, and reads nothing before today on a second look", async () => {
    const { deps, asked, doOn } = await board();
    (await doOn(at("2026-10-01", 8))).end(at("2026-10-01", 9));
    for (const week of [undefined, "2026-09-14"]) {
      const fresh = await unsplit(deps, NOW, { week });
      expect(await lookAt(deps, NOW, { week })).toEqual(fresh);
      asked.length = 0;
      expect(await lookAt(deps, NOW, { week })).toEqual(fresh);
      expect(asked.filter((r) => r.from !== null && r.from < todayOf(NOW))).toEqual([]);
    }
  });

  it("keeps Code health's three records before today, and reads only today's on each look (AFK-11279)", async () => {
    const { deps, asked } = await board();
    const fresh = await unsplit(deps, NOW);
    // The quiet repo's standing reading counts beside the busy one's newest (AFK-13691).
    expect(fresh.codeHealth.weeks[5]).toMatchObject({ landed: { newOrChanged: 23, missed: 3 }, asks: { all: 2, refused: 1 }, main: { pastLimit: 10 } });
    expect(await lookAt(deps, NOW)).toEqual(fresh);
    asked.length = 0;
    expect(await lookAt(deps, NOW)).toEqual(fresh);
    // The readings standing at the six weeks' start are all before today, so kept whole and never read again on a look.
    const health = asked.filter((r) => ["health landed", "health asks", "main readings", "main standing"].includes(r.name));
    expect(health.map((r) => [r.name, r.from])).toEqual([
      ["health landed", todayOf(NOW)],
      ["health asks", todayOf(NOW)],
      ["main readings", todayOf(NOW)],
    ]);
  });

  it("reads live only the hour a look is in, and keeps today's finished hours an hour to a part", async () => {
    const { deps, asked, doOn } = await board();
    // Past the minute's grace, so 12:00 is the hour this look reads live.
    await lookAt(deps, "2026-10-01T12:05:00.000Z");
    const d = await doOn(at("2026-10-01", 12.25));
    d.end(at("2026-10-01", 12.5));
    const later = "2026-10-01T13:30:00.000Z";
    const fresh = await unsplit(deps, later);
    asked.length = 0;
    expect(await lookAt(deps, later)).toEqual(fresh);
    const sessionReads = asked.filter((r) => r.name === "ends" || r.name === "events");
    // Live from 13:00 alone, and before it only the hour that ended since the last look.
    expect(sessionReads.filter((r) => r.to === null || r.to > "2026-10-01T13:00:00.000Z").every((r) => r.from! >= "2026-10-01T13:00:00.000Z")).toBe(true);
    for (const r of sessionReads.filter((r) => r.to !== null && r.to <= "2026-10-01T13:00:00.000Z")) expect([r.from, r.to]).toEqual([NOW, "2026-10-01T13:00:00.000Z"]);
  });

  it("across a day's turn: the day before is read once, a day to a part, and the figures stay an unsplit read's", async () => {
    const { deps, asked, doOn } = await board();
    (await doOn(at("2026-10-01", 8))).end(at("2026-10-01", 9));
    await lookAt(deps, NOW);
    const tomorrow = "2026-10-02T12:00:00.000Z";
    (await doOn(at("2026-10-02", 8))).end(at("2026-10-02", 9));
    asked.length = 0;
    expect(await lookAt(deps, tomorrow)).toEqual(await unsplit(deps, tomorrow));
    // Before the new split, only Thursday is read, a day to a statement.
    const before = asked.filter((r) => (r.name === "ends" || r.name === "events") && r.from !== null && r.from < todayOf(tomorrow) && r.to !== null && r.to <= todayOf(tomorrow));
    expect(before.length).toBeGreaterThan(0);
    for (const r of before) expect([r.from, r.to]).toEqual([todayOf(NOW), todayOf(tomorrow)]);
  });

  it("across a Monday's turn: reads only the Sunday that ended, and the figures stay an unsplit read's", async () => {
    const { deps, asked, doOn } = await board();
    const sunday = "2026-10-04T12:00:00.000Z";
    const monday = "2026-10-05T12:00:00.000Z";
    const late = await doOn(at("2026-10-03", 9));
    late.event({ type: "rest", at: at("2026-10-04", 10), state: "needs_you", line: "Over the Monday" });
    late.event({ type: "user_input", at: at("2026-10-05", 9) });
    late.end(at("2026-10-05", 10));
    await lookAt(deps, sunday);
    asked.length = 0;
    expect(await lookAt(deps, monday)).toEqual(await unsplit(deps, monday));
    const before = asked.filter((r) => (r.name === "ends" || r.name === "events") && r.from !== null && r.to !== null && r.to <= todayOf(monday));
    for (const r of before) expect([r.from, r.to]).toEqual([todayOf(sunday), todayOf(monday)]);
  });

  it("counts a Do revived across a day's turn as an unsplit read does: once at its later end, and not at all while it is live", async () => {
    const { deps, doOn, live } = await board();
    const again = await doOn(at("2026-09-30", 9));
    again.end(at("2026-09-30", 10));
    const running = await doOn(at("2026-09-30", 11));
    running.end(at("2026-09-30", 12));
    // Kept before either is revived, at 08:00 UTC.
    await lookAt(deps, at("2026-10-01", 8));
    again.event({ type: "status", at: at("2026-10-01", 9), status: "running" });
    again.end(at("2026-10-01", 10));
    running.event({ type: "status", at: at("2026-10-01", 9), status: "running" });
    live.add(running.base.sessionId);
    const since = "2026-08-24T00:00:00.000Z";
    const sorted = (xs: { sessionId: string }[]) => [...xs].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    const split = await keptWeekly(deps, todayOf(NOW), T).doEndsSince(since);
    expect(sorted(split)).toEqual(sorted(await deps.doEndsSince(since)));
    expect(split.filter((e) => e.sessionId === again.base.sessionId).map((e) => e.endedAt)).toEqual([at("2026-10-01", 10)]);
    expect(split.some((e) => e.sessionId === running.base.sessionId)).toBe(false);
    expect(await lookAt(deps, NOW)).toEqual(await unsplit(deps, NOW));
  });

  it("works out the same figures at a product and at a client", async () => {
    const { deps, widget, store } = await board();
    const other = await store.createProduct("Gadget");
    const scopes = [
      { kind: "product" as const, name: "Widget", clientId: widget.clientId, productIds: [widget.id] },
      { kind: "client" as const, name: "Client", clientId: widget.clientId, productIds: [widget.id, other.id] },
    ];
    for (const scope of scopes) {
      const fresh = await unsplit(deps, NOW, { scope });
      expect(await lookAt(deps, NOW, { scope })).toEqual(fresh);
      expect(await lookAt(deps, NOW, { scope })).toEqual(fresh);
    }
  });

  it("splits a day as the installation's zone has it, 25 hours across a clock change", () => {
    const day = dayStart(new Date("2026-10-25T12:00:00.000Z"));
    expect(addDays(day, 1).getTime() - day.getTime()).toBe(25 * H);
  });
});

describe("a count tells the clock's parts apart (AFK-9248)", () => {
  /** Today's midnight in the installation's zone, as `readMetrics` splits. */
  const todayOf = (now: string) => dayStart(new Date(now)).toISOString();
  const FROM = todayOf("2026-09-28T12:00:00.000Z");
  const TO = todayOf("2026-10-05T12:00:00.000Z");
  /**
   * The weekly reads on a store of the test's own: the finished days the
   * store's own kept days, as `readMetrics` reads them, and every other read
   * one statement over the test's ends, as the store's are.
   */
  const weekly = () => {
    const store = openStore(TEST_DB);
    const ends: DoEnd[] = [];
    const statement = () => store.firstDoAt();
    const deps = {
      doEndsSince: async (from: string) => (await statement(), ends.filter((e) => e.endedAt >= from)),
      doEndsBetween: async (from: string, to: string) => (await statement(), ends.filter((e) => e.endedAt >= from && e.endedAt < to)),
      doEventsBetween: async () => (await statement(), [] as DoEvent[]),
      liveDoSessionIds: async () => (await statement(), [] as string[]),
      doEndsOfDay: store.doEndsOfDay,
      doEventsOfDay: store.doEventsOfDay,
    };
    return { deps, ends };
  };
  const lookAt = async (deps: ReturnType<typeof weekly>["deps"], now: string) => {
    const reads = keptWeekly(deps, todayOf(now), Date.parse(now));
    await reads.doEndsSince(FROM);
    await reads.doEventsBetween([...DO_EVENT_TYPES], FROM, TO);
  };
  /** A counted look at `now`, after an uncounted one, as a budget's warm call comes before its measure. */
  const counted = async (deps: ReturnType<typeof weekly>["deps"], now: string, warm = true) => {
    if (warm) await lookAt(deps, now);
    const { count, clocked } = await countStatements(() => lookAt(deps, now));
    return { count, clocked };
  };
  const end = (endedAt: string): DoEnd => ({ sessionId: "s1", todoId: "t1", productId: "p1", createdAt: endedAt, endedAt, status: "ended" });

  it("counts a minute past an hour 8 more, an hour's part in each of the seven chains and the live Dos its end reads, every one the clock's", async () => {
    const { deps, ends } = weekly();
    // Ended before the turn, so the part it falls in is live before the minute past and finished after it.
    ends.push(end("2026-10-01T09:30:00.000Z"));
    const before = await counted(deps, "2026-10-01T10:00:30.000Z");
    const after = await counted(deps, "2026-10-01T10:01:30.000Z");
    expect(after.count - before.count).toBe(8);
    expect(after.clocked - before.clocked).toBe(8);
    expect(after.count - after.clocked).toBe(before.count - before.clocked);
  });

  it("counts across midnight differently, and the same less what the clock set", async () => {
    const { deps, ends } = weekly();
    ends.push(end("2026-10-01T09:30:00.000Z"));
    const midnight = Date.parse(todayOf("2026-10-02T12:00:00.000Z"));
    const before = await counted(deps, new Date(midnight - 30 * 60 * 1000).toISOString());
    const after = await counted(deps, new Date(midnight + 30 * 60 * 1000).toISOString());
    expect(after.count).not.toBe(before.count);
    expect(after.clocked - before.clocked).toBe(after.count - before.count);
    expect(after.count - after.clocked).toBe(before.count - before.clocked);
  });

  it("reads a finished day nobody kept yet live, one more, the clock's, and keeps nothing", async () => {
    const now = "2026-10-01T12:30:00.000Z";
    const cold = await countStatements(() => lookAt(weekly().deps, now));
    const kept = await counted(weekly().deps, now);
    expect(cold.statements.filter((s) => /INSERT/i.test(s))).toEqual([]);
    // Three finished days before the split, in the ends chain and each event type's.
    expect(cold.count - kept.count).toBe(3 * (1 + DO_EVENT_TYPES.length));
    expect(cold.clocked - kept.clocked).toBe(3 * (1 + DO_EVENT_TYPES.length));
  });

  it("counts a Monday's range reads, which read the running week as one part, as a Tuesday's, which read it as two", async () => {
    const { deps } = await board();
    const week = [weekStart(new Date("2026-10-06T12:00:00.000Z")).toISOString(), addDays(weekStart(new Date("2026-10-06T12:00:00.000Z")), 7).toISOString()] as const;
    const look = async (now: string) => {
      const run = async () => {
        const split = keptBefore(deps, todayOf(now), METRICS_KEEP_MS, Date.parse(now));
        await split.asksBetween(...week);
        await split.handEventsBetween(...week);
        await split.rollupSpend({ from: week[0], to: week[1] });
      };
      await run();
      const { count, clocked } = await countStatements(run);
      return { count, clocked };
    };
    const monday = await look("2026-10-05T12:00:00.000Z");
    const tuesday = await look("2026-10-06T12:00:00.000Z");
    expect(tuesday.count - monday.count).toBe(3);
    expect(tuesday.clocked - monday.clocked).toBe(3);
  });
});

describe("a look's bound (AFK-3862, rule 2.33)", () => {
  it("answers StillReading within its bound while a week of events never ends, and the read runs on", async () => {
    const { deps } = await board();
    let started = 0;
    const stuck: MetricsScreenDeps = {
      ...deps,
      doEventsBetween: (types, from, to) => (from < SPLIT ? (started++, new Promise(() => {})) : deps.doEventsBetween(types, from, to)),
    };
    const t0 = Date.now();
    const look = withinLookWait(200, () => build(keptBefore(stuck, SPLIT, METRICS_KEEP_MS, T)));
    await expect(look).rejects.toSatisfy(isStillReading);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(started).toBe(1);
    // The next look joins the same read rather than starting another, and is bounded too.
    await expect(withinLookWait(50, () => build(keptBefore(stuck, SPLIT, METRICS_KEEP_MS, T)))).rejects.toSatisfy(isStillReading);
    expect(started).toBe(1);
  });

  it("goes on reading the weeks a look stopped waiting for, so a later look finds them kept", async () => {
    const { deps, asked } = await board();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: MetricsScreenDeps = {
      ...deps,
      doEndsBetween: async (from, to) => {
        await gate;
        return await deps.doEndsBetween(from, to);
      },
    };
    await expect(withinLookWait(20, () => build(keptBefore(slow, SPLIT, METRICS_KEEP_MS, T)))).rejects.toSatisfy(isStillReading);
    release();
    await vi.waitFor(async () => expect(await withinLookWait(5000, () => build(keptBefore(slow, SPLIT, METRICS_KEEP_MS, T)))).toEqual(await build(deps)));
    asked.length = 0;
    await withinLookWait(50, () => build(keptBefore(slow, SPLIT, METRICS_KEEP_MS, T)));
    expect(asked.filter((r) => (r.from ?? "") < SPLIT)).toEqual([]);
  });

  it("bounds a wait in one copy of the module by a look begun in another, as the route's bundle and the screen's may be (rule 2.15)", async () => {
    vi.resetModules();
    const one = await import("./metrics-kept");
    vi.resetModules();
    const two = await import("./metrics-kept");
    expect(one).not.toBe(two);
    const t0 = Date.now();
    const look = one.withinLookWait(50, () => two.kept("two copies", () => new Promise<number>(() => {})));
    await expect(look).rejects.toSatisfy(one.isStillReading);
    expect(Date.now() - t0).toBeLessThan(1000);
    // And the part the second copy keeps is the first copy's too.
    expect(await two.kept("shared", async () => 7)).toBe(7);
    expect(await one.kept("shared", async () => 8)).toBe(7);
    one.forgetMetricsKept();
  });

  it("waits as long as a read takes outside a look, as the fill does", async () => {
    const { deps } = await board();
    // The first read of the weeks' Do ends outlasts the look's bound below, as a cold read outlasts METRICS_COLD_WAIT_MS:
    // one read that long stands for it, where a sleep in every read cost seconds (AFK-10149).
    const BOUND = 20;
    let reads = 0;
    const slow: MetricsScreenDeps = {
      ...deps,
      doEndsBetween: async (from, to) => {
        if (reads++ === 0) await new Promise((r) => setTimeout(r, BOUND * 5));
        return await deps.doEndsBetween(from, to);
      },
    };
    expect(await build(keptBefore(slow, SPLIT, METRICS_KEEP_MS, T))).toEqual(await build(deps));
    // A look with that bound on the same slow reads answers StillReading instead.
    forgetMetricsKept();
    reads = 0;
    await expect(withinLookWait(BOUND, () => build(keptBefore(slow, SPLIT, METRICS_KEEP_MS, T)))).rejects.toSatisfy(isStillReading);
    // The read runs on behind the look: let it end here, not in the next case.
    expect(await build(keptBefore(slow, SPLIT, METRICS_KEEP_MS, T))).toEqual(await build(deps));
  });
});

describe("a look at a part whose read failed (AFK-8041)", () => {
  it("answers that the finished weeks couldn't be read and when, never a throw, and the first look after KEEP_FAILED_MS starts the read again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { deps } = await board();
    let reads = 0;
    let failing = true;
    const cold: MetricsScreenDeps = {
      ...deps,
      doEndsBetween: async (from, to) => {
        reads += 1;
        if (failing) throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
        return await deps.doEndsBetween(from, to);
      },
    };
    const look = () => metricsLook(5000, () => build(keptBefore(cold, SPLIT, METRICS_KEEP_MS, T)));
    const t0 = Date.now();
    const first = await look();
    expect(first).toEqual({ unread: true, retryAt: new Date(t0 + KEEP_FAILED_MS).toISOString() });
    expect(reads).toBe(1);
    // Within the minute a look answers the same, and starts nothing.
    vi.setSystemTime(t0 + KEEP_FAILED_MS - 1000);
    expect(await look()).toEqual(first);
    expect(reads).toBe(1);
    // The first look after it starts the read again, and draws the figures once it answers.
    failing = false;
    vi.setSystemTime(t0 + KEEP_FAILED_MS);
    expect(await look()).toEqual(await build(deps));
    expect(reads).toBeGreaterThan(1);
  });

  it("throws PartUnread from kept, naming the part and its cause", async () => {
    const t0 = Date.now();
    const e = await kept("ends a b", async () => {
      throw new Error("statement timeout");
    }).catch((x: unknown) => x);
    expect(isPartUnread(e)).toBe(true);
    expect((e as Error).message).toBe("Metrics couldn't read ends a b: statement timeout");
    expect((e as { retryAt: number }).retryAt).toBeGreaterThanOrEqual(t0 + KEEP_FAILED_MS);
  });
});

describe("Overview's minute's kept weeks (AFK-5423)", () => {
  it("reads the Do ends and events before the split a day per statement, one at a time, and works out the same minute (AFK-8041)", async () => {
    const { deps, asked, store } = await board();
    let running = 0;
    let most = 0;
    const one = <A extends unknown[], T>(f: (...a: A) => Promise<T>) => async (...a: A) => {
      running += 1;
      most = Math.max(most, running);
      try {
        await new Promise((r) => setTimeout(r, 1));
        return await f(...a);
      } finally {
        running -= 1;
      }
    };
    const minuteDeps: OverviewMinuteDeps & Pick<MetricsScreenDeps, "doEndsBetween" | "liveDoSessionIds"> = {
      ...store,
      ...deps,
      doEndsSince: one(deps.doEndsSince),
      doEndsBetween: one(deps.doEndsBetween),
      doEventsBetween: one(deps.doEventsBetween),
    };
    const fresh = await computeOverviewMinute(minuteDeps, NOW);
    const split = (d: typeof minuteDeps) => ({ ...keptRangesBefore(d, SPLIT, OVERVIEW_KEEP_MS, T), ...keptWeekly(d, SPLIT, T) });
    most = 0;
    asked.length = 0;
    expect(await computeOverviewMinute(split(minuteDeps), NOW)).toEqual(fresh);
    const weekly = asked.filter((r) => (r.name === "ends" || r.name === "events") && (r.from ?? "") < SPLIT);
    expect(weekly.length).toBeGreaterThan(5);
    for (const r of weekly) expect(Date.parse(r.to!) - Date.parse(r.from!)).toBeLessThanOrEqual(24 * H);
    expect(most).toBe(1);
    // And again, with every finished week kept.
    asked.length = 0;
    expect(await computeOverviewMinute(split(minuteDeps), NOW)).toEqual(fresh);
    expect(asked.filter((r) => (r.from ?? "") < SPLIT)).toEqual([]);
  });
});

describe("kept", () => {
  it("stands as long as its caller says before it reads again behind the visit", async () => {
    // The part is stamped when its read answers: a clock that ticks past t0 first would leave it short of its stand.
    vi.useFakeTimers({ toFake: ["Date"] });
    let reads = 0;
    const read = async () => ++reads;
    const t0 = Date.now();
    expect(await kept("k", read, t0, OVERVIEW_KEEP_MS)).toBe(1);
    expect(await kept("k", read, t0 + METRICS_KEEP_MS, OVERVIEW_KEEP_MS)).toBe(1);
    expect(reads).toBe(1);
    expect(await kept("k", read, t0 + OVERVIEW_KEEP_MS, OVERVIEW_KEEP_MS)).toBe(1);
    await vi.waitFor(() => expect(reads).toBe(2));
  });

  it("starts a failed read again at most once a minute, and answers the last good part for twice its stand at most (rule 2.14)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    let reads = 0;
    let failing = false;
    const read = async () => {
      reads += 1;
      if (failing) throw new Error("statement timeout");
      return reads;
    };
    expect(await kept("k", read)).toBe(1);
    failing = true;
    vi.setSystemTime(t0 + METRICS_KEEP_MS);
    expect(await kept("k", read)).toBe(1);
    await vi.waitFor(() => expect(reads).toBe(2));
    await new Promise((r) => setImmediate(r));
    // Straight after the failure: the good part answers, and nothing starts.
    expect(await kept("k", read)).toBe(1);
    expect(reads).toBe(2);
    // A minute on, one more read starts behind the visit.
    vi.setSystemTime(t0 + METRICS_KEEP_MS + KEEP_FAILED_MS + 1000);
    expect(await kept("k", read)).toBe(1);
    await vi.waitFor(() => expect(reads).toBe(3));
    await new Promise((r) => setImmediate(r));
    // Past twice the stand, still failing, the failure comes through.
    vi.setSystemTime(t0 + 2 * METRICS_KEEP_MS);
    await expect(kept("k", read)).rejects.toThrow("statement timeout");
    // And once a read answers, it is kept again.
    failing = false;
    vi.setSystemTime(t0 + 2 * METRICS_KEEP_MS + KEEP_FAILED_MS);
    expect(await kept("k", read)).toBe(5);
  });

  it("with nothing kept, answers a failure for a minute rather than reading again at every visit", async () => {
    let reads = 0;
    const read = async (): Promise<number> => {
      reads += 1;
      throw new Error("statement timeout");
    };
    await expect(kept("k", read)).rejects.toThrow("statement timeout");
    await expect(kept("k", read)).rejects.toThrow("statement timeout");
    expect(reads).toBe(1);
    await expect(kept("k", read, Date.now() + KEEP_FAILED_MS)).rejects.toThrow("statement timeout");
    expect(reads).toBe(2);
  });

  it("reads parts past their stand again one at a time behind the visit (AFK-5423)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    let running = 0;
    let most = 0;
    const read = (n: number) => async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 20));
      running -= 1;
      return n;
    };
    for (const k of ["a", "b", "c", "d"]) await kept(k, read(1));
    most = 0;
    vi.setSystemTime(t0 + METRICS_KEEP_MS);
    // Each visit is answered at once from what is kept, while the four re-reads queue.
    for (const k of ["a", "b", "c", "d"]) expect(await kept(k, read(2))).toBe(1);
    await vi.waitFor(async () => expect(await kept("d", read(3))).toBe(2));
    expect(most).toBe(1);
  });
});

describe("the merges kept across hours (AFK-13541)", () => {
  const today = dayStart(new Date(NOW)).toISOString();
  const merges = () => (globalThis as unknown as { __afkMetricsMerged: Map<string, { parts: unknown[][]; rows: unknown[] }> }).__afkMetricsMerged;
  /** A rest event in every hour from 20 Sep to 2 Oct, read as the store reads a range: by type and time. */
  const rests: DoEvent[] = [];
  for (let t = Date.parse("2026-09-20T00:30:00.000Z"); t < Date.parse("2026-10-02T00:00:00.000Z"); t += H)
    rests.push({ sessionId: "s", todoId: "t", productId: "p", type: "rest", at: new Date(t).toISOString() });
  const deps: WeeklyReads = {
    doEndsSince: async () => [],
    doEndsBetween: async () => [],
    liveDoSessionIds: async () => [],
    doEventsBetween: async (types, from, to) => rests.filter((e) => types.includes(e.type) && e.at >= from && e.at < to),
  };
  const lookAt = (now: number, from: string, to: string) => {
    vi.setSystemTime(now);
    return keptWeekly(deps, today, now).doEventsBetween(["rest"], from, to);
  };

  it("keeps one merge up to now, in its last hour's place, and a past range's beside it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const from = "2026-09-21T00:00:00.000Z";
    for (let h = 13; h <= 23; h++) {
      const now = Date.parse(at("2026-10-01", h)) + 5 * 60 * 1000;
      expect(await lookAt(now, from, "2026-10-05T00:00:00.000Z")).toEqual(rests.filter((e) => e.at >= from));
      expect(await lookAt(now, from, "2026-09-28T00:00:00.000Z")).toHaveLength(7 * 24);
    }
    expect([...merges().keys()].sort()).toEqual([`rest ${from} 2026-09-28T00:00:00.000Z`, `rest ${from} now`]);
    // The merge up to now is 23:00's, which the earlier hours' merges were replaced by.
    expect(merges().get(`rest ${from} now`)!.rows).toEqual(rests.filter((e) => e.at >= from && e.at < at("2026-10-01", 23)));
  });

  it("lets a merge go once a day has passed without a look at it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.parse(NOW);
    const past = "2026-09-28T00:00:00.000Z";
    await lookAt(now, "2026-09-21T00:00:00.000Z", past);
    await lookAt(now, "2026-09-22T00:00:00.000Z", past);
    await lookAt(now + MERGED_UNUSED_MS - 60_000, "2026-09-22T00:00:00.000Z", past);
    expect([...merges().keys()]).toEqual([`rest 2026-09-21T00:00:00.000Z ${past}`, `rest 2026-09-22T00:00:00.000Z ${past}`]);
    await lookAt(now + MERGED_UNUSED_MS, "2026-09-22T00:00:00.000Z", past);
    expect([...merges().keys()]).toEqual([`rest 2026-09-22T00:00:00.000Z ${past}`]);
  });

  it("keeps 64 merges at most, the least recently used going first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.parse(NOW);
    const froms = Array.from({ length: 80 }, (_, i) => new Date(Date.parse("2026-09-21T00:00:00.000Z") + i * H).toISOString());
    await lookAt(now, froms[0], "2026-10-05T00:00:00.000Z");
    const first = merges().get(`rest ${froms[0]} now`)!.rows;
    for (const from of froms.slice(1)) {
      await lookAt(now, from, "2026-10-05T00:00:00.000Z");
      // The first look's merge is used again each time, so it stays while the others go.
      await lookAt(now, froms[0], "2026-10-05T00:00:00.000Z");
    }
    expect(merges().size).toBe(64);
    expect(merges().get(`rest ${froms[0]} now`)!.rows).toBe(first);
    expect(merges().has(`rest ${froms[1]} now`)).toBe(false);
  });
});

describe("hourAfter", () => {
  const split = "2026-10-01T00:00:00.000Z";
  const t = Date.parse(split);

  it("reads an hour live for a minute after it ends, so a write stamped in it that commits late is never left out of its part", () => {
    expect(hourAfter(split, t + 30 * 60 * 1000)).toBe(split);
    expect(hourAfter(split, t + H + 30 * 1000)).toBe(split);
    expect(hourAfter(split, t + H + 61 * 1000)).toBe("2026-10-01T01:00:00.000Z");
    expect(hourAfter(split, t + 5 * H + 2 * 60 * 1000)).toBe("2026-10-01T05:00:00.000Z");
  });

  it("never starts before the split", () => {
    expect(hourAfter(split, t + 10 * 1000)).toBe(split);
  });
});
