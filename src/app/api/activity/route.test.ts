// AFK-8807. Activity's board where the cells' schedule behind Up next
// couldn't be read: the cards still answer, Up next says it couldn't be read
// and when afk reads it again, and a person on a hub is sent every field of
// Up next, an Admin at All as much as a member of one product.

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, listTodosOnActivity, setTodoOnActivity } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { signInPerson } from "@/lib/store/bound/people";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { ACTIVITY_COLUMN_CAP, ACTIVITY_URL, activityUrl, UNSENT_ON_ACTIVITY, type ActivityBoard, type ActivityBoardOnWire } from "@/lib/domain/route-contracts";
import { cardFromWire } from "@/lib/activity-wire";
import { NO_NEEDS, NO_PLACING } from "@/lib/todo-reading";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { FAILED_HEADER } from "@/lib/route-timings";
import { forgetReads } from "@/lib/read-memo";
import { FAILED_RETRY_MS, FAILED_STAND_MS, freshenSchedule } from "@/lib/schedule-kept";
import { log } from "@/lib/log";
import { setPace } from "@/lib/store/bound/roadmap";
import { queue } from "@/lib/order-testing";
import { GET } from "./route";

/** The shared orders' read, made to fail, to hold, or to leave one product's averages unread so its cell fails, where a test says. */
const reads = vi.hoisted(() => ({ failing: false, hold: null as Promise<void> | null, unreadOf: null as string | null }));

vi.mock("@/lib/order-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/order-read")>();
  return {
    ...real,
    sharedOrders: async () => {
      if (reads.hold) await reads.hold;
      if (reads.failing) throw new Error("canceling statement due to statement timeout");
      const read = await real.sharedOrders();
      const pace = reads.unreadOf === null ? undefined : read.paces.get(reads.unreadOf);
      if (!pace) return read;
      const failed = { ...pace, averages: null, averagesFailed: new Error("the averages read timed out") };
      return { ...read, paces: new Map(read.paces).set(reads.unreadOf!, failed) };
    },
  };
});

/** A todo on Activity, on a product of its own. */
async function onBoard() {
  const p = await createProduct(`Activity unread ${Math.random()}`);
  const t = await createTodo(p.id, "Work in flight", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, t.id, true);
  return { p, t };
}

/** Activity as a person on a hub is sent it: through the sight cut, as the proxy gives every hub person a sight (`heldTo`). */
async function look(headers: Record<string, string> = {}, path = ACTIVITY_URL): Promise<{ res: Response; board: ActivityBoardOnWire }> {
  // As Next calls it: the handler takes no arguments of its own, and `readRoute` reads the request it is passed.
  const res = await (GET as (req: Request) => Promise<Response>)(new Request(`http://x${path}`, { headers }));
  return { res, board: (await res.json()) as ActivityBoardOnWire };
}

async function people(productId: string) {
  const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
  const grace = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Grace Hopper" });
  return {
    adminAtAll: { [SIGHT_HEADER]: JSON.stringify({ all: "admin", clients: {}, products: {} }), [PERSON_HEADER]: `person:${ada.id}` },
    member: { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [productId]: "member" } }), [PERSON_HEADER]: `person:${grace.id}` },
  };
}

beforeEach(() => {
  forgetReads();
  vi.spyOn(log, "error").mockImplementation(() => {});
});

afterEach(() => {
  reads.failing = false;
  reads.hold = null;
  reads.unreadOf = null;
  vi.restoreAllMocks();
});

describe("Activity where the schedule behind Up next couldn't be read (AFK-8807)", () => {
  it("answers its cards, and Up next unread with when afk reads it again, counted as a failure; the first look after that time reads again", async () => {
    const { p, t } = await onBoard();
    const { adminAtAll, member } = await people(p.id);
    reads.failing = true;
    const before = Date.now();
    for (const headers of [{}, adminAtAll, member]) {
      const { res, board } = await look(headers);
      expect(res.status).toBe(200);
      expect(res.headers.get(FAILED_HEADER)).toBe("unread");
      expect(board.cards.map((c) => c.todo.id)).toContain(t.id);
      expect(board.upNext).toMatchObject({ cards: [], unread: true });
      expect(board.upNext!.reading).toBeUndefined();
      const retryAt = Date.parse(board.upNext!.retryAt!);
      expect(retryAt).toBeGreaterThanOrEqual(before + FAILED_RETRY_MS);
      expect(retryAt).toBeLessThanOrEqual(Date.now() + FAILED_RETRY_MS);
    }

    reads.failing = false;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + FAILED_RETRY_MS + 1);
    const { res, board } = await look(member);
    expect(res.headers.get(FAILED_HEADER)).toBeNull();
    expect(board.upNext!.unread).toBeUndefined();
    expect(board.upNext!.age).toBeDefined();
  });

  it("answers Up next unread once a kept reading's refreshes have failed past their stand, within the cold wait, never a 500", async () => {
    const { p, t } = await onBoard();
    const { member } = await people(p.id);
    expect((await look(member)).board.upNext!.age).toBeDefined();
    reads.failing = true;
    const now = Date.now();
    // Past the reading's backstop, so a look starts a refresh, and it fails.
    vi.spyOn(Date, "now").mockReturnValue(now + 24 * 60 * 60_000);
    await freshenSchedule();
    vi.spyOn(Date, "now").mockReturnValue(now + 24 * 60 * 60_000 + FAILED_STAND_MS + 1);
    const { res, board } = await look(member);
    expect(res.status).toBe(200);
    expect(board.cards.map((c) => c.todo.id)).toContain(t.id);
    expect(board.upNext).toMatchObject({ cards: [], unread: true });
  });

  it("sends a person on a hub that Up next is still being read, an Admin at All included", async () => {
    const { p } = await onBoard();
    const { adminAtAll, member } = await people(p.id);
    let release!: () => void;
    reads.hold = new Promise<void>((r) => (release = r));
    try {
      for (const headers of [adminAtAll, member]) {
        const { board } = await look(headers);
        expect(board.upNext).toMatchObject({ cards: [], reading: true });
      }
    } finally {
      reads.hold = null;
      release();
    }
  }, 15_000);
});

describe("Activity where a cell's schedule failed in the kept reading (AFK-11787)", () => {
  it("answers Up next unread with a retry still to come, then, past it with no look between, whole from the refresh the look waits for", async () => {
    const { p } = await onBoard();
    await setPace(p.id, 20);
    const queued = await createTodo(p.id, "Work queued", BY_HUMAN);
    await queue([queued.id]);
    vi.spyOn(log, "warn").mockImplementation(() => {});
    reads.unreadOf = p.id;
    await freshenSchedule();

    const first = await look();
    expect(first.res.headers.get(FAILED_HEADER)).toBe("unread");
    expect(first.board.upNext).toMatchObject({ cards: [], unread: true });
    const retryAt = Date.parse(first.board.upNext!.retryAt!);
    expect(retryAt).toBeGreaterThan(Date.now());

    // Hours past the retry, with no look between, the cell reads again: the look waits for the refresh it starts.
    reads.unreadOf = null;
    vi.spyOn(Date, "now").mockReturnValue(retryAt + 9 * 60 * 60_000);
    const whole = await look();
    expect(whole.res.headers.get(FAILED_HEADER)).toBeNull();
    expect(whole.board.upNext!.unread).toBeUndefined();
    expect(whole.board.upNext!.cards.map((c) => c.todo.id)).toContain(queued.id);
  });
});

describe("Activity's cards on the wire (AFK-8801)", () => {
  it("asked lean, send each card without its todo's null fields or the fields Activity never reads, the sight cut's too, and cardFromWire gives back the card's todo", async () => {
    const { p, t } = await onBoard();
    const { adminAtAll, member } = await people(p.id);
    const listed: Record<string, unknown> = { ...(await listTodosOnActivity()).find((x) => x.id === t.id)! };
    for (const k of UNSENT_ON_ACTIVITY) delete listed[k];
    for (const headers of [{}, adminAtAll, member]) {
      forgetReads();
      const { board } = await look(headers);
      const sent = board.cards.find((c) => c.todo.id === t.id)!;
      expect(Object.values(sent.todo)).not.toContain(null);
      for (const k of UNSENT_ON_ACTIVITY) expect(sent.todo).not.toHaveProperty(k);
      // An idle card: no session, Verify or wait, so none of the card's own fields that say so.
      for (const k of ["session", "verify", "chain", "queued", "placing", "needs", "classifying", "retryComing"]) expect(sent).not.toHaveProperty(k);
      const card = cardFromWire(sent);
      expect(card.todo).toEqual(listed);
      expect(card).toMatchObject({ session: null, verify: null, chain: null, queued: null, placing: NO_PLACING, needs: NO_NEEDS, classifying: false, retryComing: false });
    }
  });

  it("asked bare, as a tab on the release before asks, send every card whole: the todo with its nulls and every list field, and the card's idle fields", async () => {
    const { p, t } = await onBoard();
    const { adminAtAll, member } = await people(p.id);
    const listed = (await listTodosOnActivity()).find((x) => x.id === t.id)!;
    for (const headers of [{}, adminAtAll, member]) {
      forgetReads();
      const board = (await look(headers, "/api/activity")).board as unknown as ActivityBoard;
      const sent = board.cards.find((c) => c.todo.id === t.id)!;
      expect(sent.todo).toEqual(listed);
      expect(sent).toMatchObject({ session: null, verify: null, chain: null, queued: null, placing: NO_PLACING, needs: NO_NEEDS, classifying: false, retryComing: false });
    }
  });
});

describe("Activity's capped columns (AFK-11914)", () => {
  /** A product with `n` todos on Activity, all in the column a fresh todo sits in. */
  async function many(n: number) {
    const p = await createProduct(`Activity capped ${Math.random()}`);
    for (let i = 0; i < n; i++) {
      const t = await createTodo(p.id, `Work in flight ${i}`, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, t.id, true);
    }
    return p;
  }

  /** The product's cards in the line's order, as a bare GET sends every card. */
  async function every(productId: string, headers: Record<string, string> = {}) {
    const board = (await look(headers, "/api/activity")).board as unknown as ActivityBoard;
    return board.cards.filter((c) => c.product.id === productId);
  }

  it("sends a column the cap's cards of the scope's products, in the line's order, with the column's whole count", async () => {
    const p = await many(ACTIVITY_COLUMN_CAP + 5);
    const whole = await every(p.id);
    const column = whole[0].column;
    expect(whole.every((c) => c.column === column)).toBe(true);
    const { board } = await look({}, activityUrl({ products: [p.id], limits: {}, todo: null }));
    expect(board.cards.map((c) => c.todo.ref)).toEqual(whole.slice(0, ACTIVITY_COLUMN_CAP).map((c) => c.todo.ref));
    expect(board.columns![column]).toEqual({ count: ACTIVITY_COLUMN_CAP + 5, queued: 0 });
    // The filter's rows still count every card of every product on the board.
    expect(board.products.find((x) => x.id === p.id)!.count).toBe(ACTIVITY_COLUMN_CAP + 5);
  });

  it("sends a column through the card ?todo= names past the cap, and a widened column to its limit", async () => {
    const p = await many(ACTIVITY_COLUMN_CAP + 5);
    const whole = await every(p.id);
    const past = whole[ACTIVITY_COLUMN_CAP + 2].todo.ref;
    const named = (await look({}, activityUrl({ products: [p.id], limits: {}, todo: past }))).board;
    expect(named.cards.map((c) => c.todo.ref)).toEqual(whole.slice(0, ACTIVITY_COLUMN_CAP + 3).map((c) => c.todo.ref));
    const widened = (await look({}, activityUrl({ products: [p.id], limits: { [whole[0].column]: 2 * ACTIVITY_COLUMN_CAP }, todo: null }))).board;
    expect(widened.cards).toHaveLength(ACTIVITY_COLUMN_CAP + 5);
  });

  it("counts and cuts only the cards a person may see, whoever asked the same URL first", async () => {
    const seen = await many(ACTIVITY_COLUMN_CAP + 1);
    const unseen = await many(3);
    const { adminAtAll, member } = await people(seen.id);
    const url = activityUrl({ products: [seen.id, unseen.id], limits: {}, todo: null });
    const column = (await every(seen.id))[0].column;
    const admin = (await look(adminAtAll, url)).board;
    expect(admin.columns![column].count).toBe(ACTIVITY_COLUMN_CAP + 4);
    const theirs = (await look(member, url)).board;
    expect(theirs.columns![column].count).toBe(ACTIVITY_COLUMN_CAP + 1);
    expect(theirs.cards).toHaveLength(ACTIVITY_COLUMN_CAP);
    expect(theirs.cards.every((c) => c.product.id === seen.id)).toBe(true);
    expect(theirs.products.map((x) => x.id)).not.toContain(unseen.id);
  });
});
