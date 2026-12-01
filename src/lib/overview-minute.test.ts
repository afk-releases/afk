import { describe, expect, it, vi } from "vitest";
import { openStore } from "./store";
import type { DoEnd, DoEvent, DoEventType, DoneTodo } from "./store/measures";
import type { SpendRollup } from "./domain/spend";
import { BY_HUMAN } from "./domain/todos";
import { forgetMetricsKept } from "./metrics-kept";
import { buildMetricsScreen } from "./metrics-screen";
import type { MetricsScreenDeps } from "./metrics-screen-types";
import {
  computeOverviewMinute,
  forgetOverviewMinute,
  keptFinishedWindows,
  overviewMinute,
  OVERVIEW_MINUTE_MS,
  type OverviewMinute,
  type OverviewMinuteDeps,
} from "./overview-minute";
import { requestNote, withRequestNote, type RequestNote } from "./request-note";
import { TEST_DB } from "./store/test-store";

/**
 * Overview's once-a-minute figures (AFK-979): the same board Metrics reads,
 * so This week's hands-off and lead time are Metrics' own, and the spend
 * windows Spend's. "Now" is Thursday 1 Oct 2026, the week of Monday 28 Sep.
 */
const NOW = "2026-10-01T12:00:00.000Z";
const at = (day: string, hour = 12) => new Date(Date.parse(`${day}T12:00:00.000Z`) + (hour - 12) * 3_600_000).toISOString();

async function board() {
  const store = openStore(TEST_DB);
  const client = await store.createClient(`Client ${Math.random()}`);
  const widget = await store.createProduct(`Widget ${Math.random()}`, { clientId: client.id });
  const gadget = await store.createProduct(`Gadget ${Math.random()}`, { clientId: client.id });
  const ends: DoEnd[] = [];
  const events: DoEvent[] = [];
  const done: DoneTodo[] = [];
  const firstDo = new Map<string, string>();
  let n = 0;
  const measures = {
    doEndsSince: async (from: string) => ends.filter((e) => e.endedAt >= from),
    doEventsBetween: async (types: readonly DoEventType[], from: string, to: string) =>
      events.filter((e) => types.includes(e.type) && e.at >= from && e.at < to),
    doneTodosBetween: async (from: string, to: string) => done.filter((t) => t.closedAt >= from && t.closedAt < to),
    firstDoAtFor: async (ids: readonly string[]) => new Map(ids.filter((id) => firstDo.has(id)).map((id) => [id, firstDo.get(id)!])),
  };
  const deps: OverviewMinuteDeps = {
    ...store,
    ...measures,
    accountsWithReadings: async () => [],
    listAccounts: async () => [],
  };
  const metrics: MetricsScreenDeps = {
    ...store,
    ...measures,
    firstDoAt: async () => "2026-08-25T09:00:00.000Z",
    filedTodosBetween: async () => [],
    wontDoTodosBetween: async () => [],
    hrefs: { todo: (productId, ref) => `/p/${productId}/t/${ref}` },
  };

  /** A Do on `product` from `start` to `end`, with `typed` user inputs and maybe a card. */
  const doOn = async (product: { id: string }, start: string, end: string, o: { typed?: number; card?: boolean; status?: "ended" | "error" } = {}) => {
    const todo = await store.createTodo(product.id, `Todo ${++n}`, BY_HUMAN);
    const base = { sessionId: `s${n}`, todoId: todo.id, productId: product.id };
    for (let i = 0; i < (o.typed ?? 1); i++) events.push({ ...base, type: "user_input", at: start });
    if (o.card) events.push({ ...base, type: "permission_request", at: start, requestId: "r", toolName: "Bash" });
    ends.push({ ...base, createdAt: start, endedAt: end, status: o.status ?? "ended" });
  };
  /** A todo filed at `filedAt` and closed done at `closedAt`, its first Do at `doAt` where given, `costs` spent on it. */
  const doneTodo = async (product: { id: string }, o: { filedAt: string; closedAt: string; doAt?: string; kind?: DoneTodo["kind"]; costs?: number[] }) => {
    const todo = await store.createTodo(product.id, `Done ${++n}`, BY_HUMAN);
    for (const usd of o.costs ?? []) {
      const s = await store.createSession("todo", todo.id, "Do", "do");
      await store.recordSpend({ source: "session", accountId: "default", sessionId: s.id, costUsd: usd, at: o.closedAt });
    }
    done.push({ id: todo.id, productId: product.id, kind: o.kind === undefined ? "feature" : o.kind, createdAt: o.filedAt, closedAt: o.closedAt });
    if (o.doAt) firstDo.set(todo.id, o.doAt);
    return todo;
  };
  return { store, deps, metrics, doOn, doneTodo, widget, gadget, client };
}

describe("Overview's minute (AFK-979)", () => {
  it("reads hands-off and lead time exactly as Metrics does, week by week", async () => {
    const b = await board();
    await b.doOn(b.widget, at("2026-09-29", 9), at("2026-09-29", 11));
    await b.doOn(b.widget, at("2026-09-29", 9), at("2026-09-30", 11), { typed: 2 });
    await b.doOn(b.gadget, at("2026-09-30", 9), at("2026-09-30", 10), { card: true });
    await b.doOn(b.gadget, at("2026-09-22", 9), at("2026-09-22", 10), { status: "error" });
    await b.doOn(b.gadget, at("2026-09-15", 9), at("2026-09-15", 10));
    await b.doneTodo(b.widget, { filedAt: at("2026-09-27"), closedAt: at("2026-09-29"), doAt: at("2026-09-28") });
    await b.doneTodo(b.gadget, { filedAt: at("2026-09-20"), closedAt: at("2026-09-30"), doAt: at("2026-09-28") });
    await b.doneTodo(b.gadget, { filedAt: at("2026-09-29"), closedAt: at("2026-09-30") });

    const minute = await computeOverviewMinute(b.deps, NOW);
    const metrics = await buildMetricsScreen(b.metrics, { now: NOW });
    expect(minute.mondays).toEqual(metrics.withoutYou.weeks.map((w) => w.monday));
    for (let i = 0; i < 6; i++) {
      const ended = minute.ends.filter((e) => e.week === i);
      expect([ended.length, ended.filter((e) => e.handsOff).length]).toEqual([
        metrics.withoutYou.weeks[i].doEnded,
        metrics.withoutYou.weeks[i].handsOff,
      ]);
      const led = minute.done.filter((t) => t.week === i && t.leadMs !== null).map((t) => t.leadMs!).sort((x, y) => x - y);
      expect(led.length).toBe(metrics.flow.weeks[i].led);
      if (led.length === 2) expect((led[0] + led[1]) / 2).toBe(metrics.flow.weeks[i].leadMs);
    }
    expect(minute.ends.filter((e) => e.week === 5)).toHaveLength(3);
    expect(minute.ends.filter((e) => e.week === 5 && e.handsOff)).toHaveLength(1);
  });

  it("costs a done todo by its spend all time, of its own only, with a kind or not (AFK-3404)", async () => {
    const b = await board();
    await b.doneTodo(b.widget, { filedAt: at("2026-09-29"), closedAt: at("2026-09-29"), costs: [2, 3] });
    await b.doneTodo(b.widget, { filedAt: at("2026-09-29"), closedAt: at("2026-09-30"), costs: [] });
    await b.doneTodo(b.widget, { filedAt: at("2026-09-29"), closedAt: at("2026-09-30"), costs: [4], kind: null });
    const minute = await computeOverviewMinute(b.deps, NOW);
    expect(minute.done.filter((t) => t.productId === b.widget.id).map((t) => t.costUsd)).toEqual([5, null, 4]);
  });

  it("cuts each account's last six windows by product and by client-wide session, as Spend does", async () => {
    const b = await board();
    const todo = await b.store.createTodo(b.widget.id, "spent", BY_HUMAN);
    const onTodo = await b.store.createSession("todo", todo.id, "Do", "do");
    const clientWide = await b.store.createSession("client", b.client.id, "Explore");
    await b.store.recordSpend({ source: "session", accountId: "default", sessionId: onTodo.id, costUsd: 6, at: at("2026-09-30") });
    await b.store.recordSpend({ source: "session", accountId: "default", sessionId: clientWide.id, costUsd: 1.5, at: at("2026-09-30") });
    const windows = [
      { startsAt: at("2026-09-21", 22), resetsAt: at("2026-09-28", 22) },
      { startsAt: at("2026-09-28", 22), resetsAt: at("2026-10-05", 22) },
    ];
    const minute = await computeOverviewMinute(
      {
        ...b.deps,
        accountsWithReadings: async () => [{ id: "default", name: "Default", provider: "subscription" }] as never,
        limitWindowBounds: async () => new Map([["default", windows]]),
      },
      NOW,
    );
    expect(minute.accounts.default).toHaveLength(2);
    expect(minute.accounts.default[0].products[b.widget.id] ?? 0).toBe(0);
    expect(minute.accounts.default[1].products[b.widget.id]).toBe(6);
    expect(minute.accounts.default[1].clients[b.client.id]).toBe(1.5);
  });
});

describe("overviewMinute: at most once a minute, never awaited after the first", () => {
  const value = (computedAt: string): OverviewMinute => ({ computedAt, mondays: [], ends: [], done: [], accounts: {} });

  it("waits on the first, serves what is kept within the minute, and refreshes past it without waiting", async () => {
    forgetOverviewMinute();
    let calls = 0;
    let release: (() => void) | null = null;
    const compute = vi.fn(async () => {
      calls += 1;
      if (calls === 2) await new Promise<void>((r) => (release = r));
      return value(`run ${calls}`);
    });
    const t0 = Date.now();
    expect((await overviewMinute(compute, t0)).computedAt).toBe("run 1");
    expect((await overviewMinute(compute, t0 + 1000)).computedAt).toBe("run 1");
    expect(compute).toHaveBeenCalledTimes(1);

    // Past the minute: served the kept value at once, while one refresh runs.
    const later = t0 + OVERVIEW_MINUTE_MS + 1;
    expect((await overviewMinute(compute, later)).computedAt).toBe("run 1");
    expect((await overviewMinute(compute, later + 10)).computedAt).toBe("run 1");
    expect(compute).toHaveBeenCalledTimes(2);
    release!();
    await vi.waitFor(async () => expect((await overviewMinute(compute, later + 20)).computedAt).toBe("run 2"));
    forgetOverviewMinute();
  });

  it("refreshes outside the look that starts it, so the look counts and times none of its statements (AFK-5423)", async () => {
    forgetOverviewMinute();
    const store = openStore(TEST_DB);
    let calls = 0;
    const notes: (RequestNote | undefined)[] = [];
    // A stand-in computation that reads the store, as the real one does.
    const compute = async () => {
      calls += 1;
      notes.push(requestNote());
      await store.listClients();
      await store.listClients();
      return value(`run ${calls}`);
    };
    await overviewMinute(compute);
    const look: RequestNote = { statements: 0, bytes: null };
    const later = Date.now() + OVERVIEW_MINUTE_MS + 1;
    await withRequestNote(look, async () => {
      expect((await overviewMinute(compute, later)).computedAt).toBe("run 1");
    });
    await vi.waitFor(async () => expect((await overviewMinute(compute)).computedAt).toBe("run 2"));
    expect(notes).toEqual([undefined, undefined]);
    expect(look.statements).toBe(0);
    expect(look.split).toBeUndefined();
    forgetOverviewMinute();
  });

  it("starts a failed computation again at most once a minute, answering the last good minute meanwhile (rule 2.14)", async () => {
    forgetOverviewMinute();
    let calls = 0;
    const compute = vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw new Error("statement timeout");
      return value(`run ${calls}`);
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();
      await overviewMinute(compute);
      vi.setSystemTime(t0 + OVERVIEW_MINUTE_MS + 1);
      expect((await overviewMinute(compute)).computedAt).toBe("run 1");
      await vi.waitFor(() => expect(compute).toHaveBeenCalledTimes(2));
      await new Promise((r) => setImmediate(r));
      // A look straight after the failure starts none, and is answered the last good minute.
      vi.setSystemTime(t0 + OVERVIEW_MINUTE_MS + 2);
      expect((await overviewMinute(compute)).computedAt).toBe("run 1");
      expect(compute).toHaveBeenCalledTimes(2);
      // A minute after the failure, the next look starts one.
      vi.setSystemTime(t0 + 2 * OVERVIEW_MINUTE_MS + 2);
      await overviewMinute(compute);
      expect(compute).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
    forgetOverviewMinute();
  });

  it("with nothing kept, answers a failure for a minute rather than starting it again at every look", async () => {
    forgetOverviewMinute();
    const compute = vi.fn(async (): Promise<OverviewMinute> => {
      throw new Error("statement timeout");
    });
    await expect(overviewMinute(compute)).rejects.toThrow("statement timeout");
    await expect(overviewMinute(compute)).rejects.toThrow("statement timeout");
    expect(compute).toHaveBeenCalledTimes(1);
    await expect(overviewMinute(compute, Date.now() + OVERVIEW_MINUTE_MS + 1)).rejects.toThrow("statement timeout");
    expect(compute).toHaveBeenCalledTimes(2);
    forgetOverviewMinute();
  });
});

describe("keptFinishedWindows (AFK-5423)", () => {
  it("reads an account's ended windows once and its running one each time, each window's buckets in its place", async () => {
    forgetMetricsKept();
    const asked: string[][] = [];
    const read = async (spans: { from: string; to: string }[]) => {
      asked.push(spans.map((w) => w.from));
      return spans.map((w) => [{ costUsd: Date.parse(w.from) } as SpendRollup]);
    };
    const spans = ["2026-09-17", "2026-09-24", "2026-10-01"].map((d, i, all) => ({
      from: `${d}T00:00:00.000Z`,
      to: i < all.length - 1 ? `${all[i + 1]}T00:00:00.000Z` : "2026-10-08T00:00:00.000Z",
      accountId: "a",
    }));
    for (let i = 0; i < 2; i++) {
      const got = await keptFinishedWindows(read, spans, ["product"], NOW);
      expect(got.map((b) => b[0].costUsd)).toEqual(spans.map((w) => Date.parse(w.from)));
    }
    expect(asked).toEqual([[spans[0].from, spans[1].from], [spans[2].from], [spans[2].from]]);
    forgetMetricsKept();
  });
});
