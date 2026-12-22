// AFK-8807. Activity's board where the cells' schedule behind Up next
// couldn't be read: the cards still answer, Up next says it couldn't be read
// and when afk reads it again, and a person on a hub is sent every field of
// Up next, an Admin at All as much as a member of one product.

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, listTodosOnActivity, setTodoOnActivity, setTodoRest, setTodoWait } from "@/lib/store/bound/products";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { HIDDEN_TODO } from "@/lib/wait-loops";
import { createTodo, fileHold, updateTodo } from "@/lib/store/bound/todo-writes";
import { createTeam } from "@/lib/store/bound/teams";
import { signInPerson } from "@/lib/store/bound/people";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { ACTIVITY_COLUMN_CAP, ACTIVITY_URL, activityUrl, UNSENT_ON_ACTIVITY, type ActivityBoard, type ActivityBoardOnWire } from "@/lib/domain/route-contracts";
import { cardFromWire } from "@/lib/activity-wire";
import { NO_NEEDS, NO_PLACING } from "@/lib/todo-reading";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { FAILED_HEADER } from "@/lib/route-timings";
import { forgetReads, sayFresh } from "@/lib/read-memo";
import { notePress, withRequestNote } from "@/lib/request-note";
import { changeCount } from "@/lib/live";
import { countStatements } from "@/lib/store/connection";
import { ORDERS_KEEP_MS } from "@/lib/order-read";
import { FAILED_RETRY_MS, FAILED_STAND_MS, freshenSchedule } from "@/lib/schedule-kept";
import { log } from "@/lib/log";
import { setPace } from "@/lib/store/bound/roadmap";
import { queue } from "@/lib/order-testing";
import { deferQuestion } from "@/lib/store/bound/deferred-questions";
import { createSession } from "@/lib/store/bound/sessions";
import { grantRole } from "@/lib/store/bound/roles";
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

describe("Activity's board while the line moves (AFK-12538)", () => {
  /** The whole board, as a bare GET asks it: every card of every product, uncapped. */
  const WHOLE = "/api/activity";

  /** What the memo worked out afresh since the last call, as its log line names each read. */
  function freshSince(info: ReturnType<typeof vi.spyOn>): string[] {
    info.mockClear();
    sayFresh();
    return info.mock.calls.map((c: unknown[]) => String(c[1]));
  }

  /** A product with one todo on Activity and one queued, so Up next shows it. */
  async function queuedBoard() {
    const { p, t } = await onBoard();
    await setPace(p.id, 20);
    const queued = await createTodo(p.id, "Work queued", BY_HUMAN);
    await queue([queued.id]);
    await freshenSchedule();
    return { p, t, queued };
  }

  /** How Up next was read: unread, still being read, or from a kept reading. */
  const readOf = (board: ActivityBoardOnWire) => ({ unread: board.upNext!.unread, reading: board.upNext!.reading, kept: board.upNext!.age !== undefined });
  /** Up next read from a kept reading. */
  const READ = { unread: undefined, reading: undefined, kept: true };

  /** Up next's todos of one product. */
  const upNextOf = (board: ActivityBoardOnWire, productId: string) => board.upNext!.cards.filter((c) => c.product.id === productId).map((c) => c.todo.id);

  it("works out Up next alone where the kept schedule's refresh moved nothing, the cards' memo standing", async () => {
    const { queued } = await queuedBoard();
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    freshSince(info);
    const first = await look({}, WHOLE);
    expect(upNextOf(first.board, queued.productId)).toEqual([queued.id]);

    // The orders' bucket passes, and the kept schedule's refresh keeps a reading that moved nothing.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + ORDERS_KEEP_MS + 1);
    await freshenSchedule();
    // A person's press, so the look reads the board afresh rather than from its settle.
    notePress();
    const second = await look({}, WHOLE);
    expect(second.board.cards.map((c) => c.todo.ref)).toEqual(first.board.cards.map((c) => c.todo.ref));
    const lines = freshSince(info);
    expect(lines).toContain("activity cards computed 1 times: first 1");
    expect(lines).toContain("activity up next computed 2 times: first 1, kept schedule 1");
  });

  it("shows in Up next what an orders move changed", async () => {
    const { p, queued } = await queuedBoard();
    const first = (await look({}, WHOLE)).board;
    // How Up next was read before its cards, so a sighting names the end it met (AFK-14747).
    expect(readOf(first)).toEqual(READ);
    expect(upNextOf(first, p.id)).toEqual([queued.id]);
    const next = await createTodo(p.id, "Work queued next", BY_HUMAN);
    await queue([next.id]);
    await freshenSchedule();
    notePress();
    const second = (await look({}, WHOLE)).board;
    expect(readOf(second)).toEqual(READ);
    expect(upNextOf(second, p.id)).toEqual([queued.id, next.id]);
  });

  it("draws the cards in one order whichever look works the board out from one cards entry", async () => {
    const { p } = await onBoard();
    for (const title of ["Second in flight", "Third in flight"]) {
      const t = await createTodo(p.id, title, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, t.id, true);
    }
    const { adminAtAll, member } = await people(p.id);
    const refs = (board: ActivityBoardOnWire) => board.cards.filter((c) => c.product.id === p.id).map((c) => c.todo.ref);
    const first = refs((await look(adminAtAll, WHOLE)).board);
    expect(first).toHaveLength(3);
    // The board worked out again from the same cards entry, for another person and a bare GET.
    notePress();
    expect(refs((await look(member, WHOLE)).board)).toEqual(first);
    notePress();
    expect(refs((await look({}, WHOLE)).board)).toEqual(first);
  });

  it("answers a look while only the line has moved from the last board, with no statement, and the next from the recompute behind it", async () => {
    const { t } = await onBoard();
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    freshSince(info);
    const first = await look({}, WHOLE);
    await updateTodo(BY_PLATFORM, t.id, { title: "Renamed by the line" });
    // Well past the settle and inside the memo's net: the last board answers, and one recompute starts behind it.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 20_000);
    const before = changeCount();
    const settled = await countStatements(() => look({}, WHOLE), { warm: true });
    expect(settled.count).toBe(0);
    expect(settled.value.res.headers.get("ETag")).toBe(first.res.headers.get("ETag"));
    expect(settled.value.board.cards.find((c) => c.todo.id === t.id)!.todo.title).toBe("Work in flight");
    // Looks while it runs arm no recompute of their own.
    await look({}, WHOLE);
    await look({}, WHOLE);
    await vi.waitFor(async () => expect((await look({}, WHOLE)).board.cards.find((c) => c.todo.id === t.id)!.todo.title).toBe("Renamed by the line"), {
      timeout: 5_000,
    });
    expect(changeCount()).toBeGreaterThan(before);
    expect(freshSince(info)).toContain("activity board computed 2 times: first 1, settled 1");
  });

  it("reads afresh at once after a person's press", async () => {
    const { t } = await onBoard();
    await look({}, WHOLE);
    await withRequestNote({ source: "person", route: "POST /api/test", statements: 0, bytes: null }, () =>
      updateTodo(BY_PLATFORM, t.id, { title: "Renamed by a person" }),
    );
    expect((await look({}, WHOLE)).board.cards.find((c) => c.todo.id === t.id)!.todo.title).toBe("Renamed by a person");
  });
});

// AFK-13950: a card names the person its Do's oldest stored question naming anyone is for, so Waiting on people names them.
describe("Activity's card for a Do whose question names someone", () => {
  // On a hub, where Bo steers at the product as a Member; the Inbox sends a question naming someone who doesn't to its owner.
  beforeEach(() => vi.stubEnv("AFK_HUB", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it("carries the person its oldest named question is for, and nobody where none names anyone", async () => {
    const { p, t } = await onBoard();
    const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    const bo = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Bo Lind" });
    await grantRole({ personId: bo.id, scope: { kind: "product", id: p.id }, role: "member", by: { id: ada.id, name: ada.name } });
    const session = await createSession("todo", t.id, "Do", "do");
    const ask = (question: string, toPerson?: { id: string; name: string }) =>
      deferQuestion({ productId: p.id, todoId: t.id, sessionId: session.id, question, options: [{ label: "Yes" }, { label: "No" }], ...(toPerson ? { toPerson } : {}) });
    const { adminAtAll } = await people(p.id);
    const cardOf = async () => (await look(adminAtAll, activityUrl({ products: [p.id], limits: {}, todo: t.ref }))).board.cards.map(cardFromWire).find((c) => c.todo.id === t.id)!;
    await ask("Preset a tip?");
    expect((await cardOf()).askee).toBeUndefined();
    forgetReads();
    await ask("Round the tip?", { id: bo.id, name: bo.name });
    expect((await cardOf()).askee).toEqual({ id: bo.id, name: "Bo Lind" });
  });
});

// AFK-13961: a chain ending at a Do parked on its stored question names the person that question is for, in the owner's place.
describe("Activity's card whose chain ends behind a question naming someone", () => {
  beforeEach(() => vi.stubEnv("AFK_HUB", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it("carries whom the question it ends behind names, and nobody where it names nobody and nobody owns it", async () => {
    const { p, t: front } = await onBoard();
    const behind = await createTodo(p.id, "Asks a question", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, behind.id, true);
    await setTodoWait(BY_PLATFORM, behind.id, { on: { kind: "card" }, why: "an answer" });
    await setTodoWait(BY_PLATFORM, front.id, { on: { kind: "todo", todoId: behind.id, ref: behind.ref }, why: "its need" });
    const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    const bo = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Bo Lind" });
    await grantRole({ personId: bo.id, scope: { kind: "product", id: p.id }, role: "member", by: { id: ada.id, name: ada.name } });
    const { adminAtAll } = await people(p.id);
    const chainOf = async () =>
      (await look(adminAtAll, activityUrl({ products: [p.id], limits: {}, todo: front.ref }))).board.cards.map(cardFromWire).find((c) => c.todo.id === front.id)!.chain?.behind;
    expect(await chainOf()).toMatchObject({ act: "card", ref: behind.ref, whom: null });
    forgetReads();
    const session = await createSession("todo", behind.id, "Do", "do");
    await deferQuestion({ productId: p.id, todoId: behind.id, sessionId: session.id, question: "Round the tip?", options: [{ label: "Yes" }, { label: "No" }], toPerson: { id: bo.id, name: bo.name } });
    expect((await chainOf())?.whom).toEqual({ id: bo.id, name: "Bo Lind" });
  });
});

// AFK-14299: a chain ending at a request carries where that request stands, read once for the cards.
describe("Activity's card whose chain ends at a request", () => {
  beforeEach(() => vi.stubEnv("AFK_HUB", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it("carries the request's team and place on its end", async () => {
    const { p, t: front } = await onBoard();
    const team = await createTeam({ clientId: p.clientId, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
    const request = { teamId: team.id, kind: "know" as const, need: "Whether a refund splits", why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null };
    const filed = (await fileHold({ productId: p.id, hold: "request", title: "Can a refund split?", body: "", action: null, check: null, request, filedBy: { creator: "agent", sessionId: null }, forTodos: [front.ref] })).hold;
    await setTodoWait(BY_PLATFORM, front.id, { on: { kind: "todo", todoId: filed.id, ref: filed.ref }, why: "its request" });
    const { adminAtAll } = await people(p.id);
    const behind = (await look(adminAtAll, activityUrl({ products: [p.id], limits: {}, todo: front.ref }))).board.cards.map(cardFromWire).find((c) => c.todo.id === front.id)!.chain?.behind;
    expect(behind).toMatchObject({ act: "request", ref: filed.ref, requestId: filed.id, request: { team: "Payments platform", place: "not_raised", holder: null } });
  });
});

// AFK-14300: a chain ending at an Ask carries where its person stands on it, read once for the cards.
describe("Activity's card whose chain ends at an Ask", () => {
  beforeEach(() => vi.stubEnv("AFK_HUB", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it("carries the Ask's person's state on its end", async () => {
    const { p, t: front } = await onBoard();
    const working = { wall: "not_invited" as const, platform: "the portal", why: "no API", tried: "https://example.com/api" };
    const ask = (await fileHold({ productId: p.id, hold: "ask", title: "Submit the form", body: "", action: null, steps: [{ text: "Submit it" }], check: null, working, filedBy: { creator: "agent", sessionId: null }, forTodos: [front.ref] })).hold;
    const { changePersonState } = await import("@/lib/store/bound/teams");
    await changePersonState(ask.id, () => ({ state: "on_it", at: new Date().toISOString(), by: { id: "jo", name: "Jo Bell" }, block: null, told: null, writing: null }));
    await setTodoWait(BY_PLATFORM, front.id, { on: { kind: "todo", todoId: ask.id, ref: ask.ref }, why: "its ask" });
    const { adminAtAll } = await people(p.id);
    const behind = (await look(adminAtAll, activityUrl({ products: [p.id], limits: {}, todo: front.ref }))).board.cards.map(cardFromWire).find((c) => c.todo.id === front.id)!.chain?.behind;
    expect(behind).toMatchObject({ act: "ask", ref: ask.ref, askId: ask.id, person: { state: "on_it", by: { name: "Jo Bell" } } });
  });
});

// AFK-14634: a card held by its needs names each only where its reader sees that need's product, in read_todo's words.
describe("a card its needs hold, read by someone who can't see one of them (AFK-14634)", () => {
  it("names the need they can't see as a todo on a product they can't see, and by its ref for someone who can", async () => {
    const { p, t } = await onBoard();
    const elsewhere = await createProduct(`Activity elsewhere ${Math.random()}`);
    const ours = await createTodo(p.id, "Our own work first", BY_HUMAN);
    const theirs = await createTodo(elsewhere.id, "Another client's work", BY_HUMAN);
    await setTodoRest(BY_PLATFORM, t.id, { at: new Date(Date.now() - 60_000).toISOString(), why: "proving it", for: "proving" });
    await addTodoNeed(BY_PLATFORM, t.id, ours.id);
    await addTodoNeed(BY_PLATFORM, t.id, theirs.id);
    const as = async (products: Record<string, "member">) => {
      forgetReads();
      const grace = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Grace Hopper" });
      const { board } = await look({ [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products }), [PERSON_HEADER]: `person:${grace.id}` });
      return board.cards.find((c) => c.todo.id === t.id)!;
    };
    const cut = await as({ [p.id]: "member" });
    expect(cut.queued?.heldBy).toEqual([ours.ref, HIDDEN_TODO]);
    expect(JSON.stringify(cut)).not.toContain(theirs.ref);
    expect((await as({ [p.id]: "member", [elsewhere.id]: "member" })).queued?.heldBy).toEqual([ours.ref, theirs.ref]);
  });
});
