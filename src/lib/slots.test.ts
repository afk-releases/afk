import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLanding, updateLanding } from "@/lib/store/bound/landings";
import { createProduct, getTodo, listDueRests, setTodoOnActivity, setTodoRest } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, startVerification } from "@/lib/store/bound/verifications";
import { type Landing } from "@/lib/domain/chrome-status";
import { type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { cellRooms, LOCAL_CELL_ID, localCell, resumeCell, setLocalCeiling } from "./capacity";
import { fullWords } from "./hold-words";
import { clearOrders, queue } from "./order-testing";
import { readNow } from "./order-horizon";
import { queueStatus, queuedReasonFor, sweep, type SweepWorld } from "./ready-sweep";
import { liveSessions } from "./live-sessions";
import { landingsHoldingSlots, slotHolders, slotsHeld } from "./slots";
import { workingRead } from "./working";

/*
 * AFK-2287: what holds a slot of the local cell — live Dos, live Verifies,
 * and running landings whose asker is no live Do already counted — counted
 * once, and read alike by the ready sweep's headroom, a parked card's
 * queued reason and the Working menu.
 */

type Live = { id: string; status: SessionStatus; wokenByRoute?: boolean };

/** Landings this file left running, ended after each case so the next starts clean. */
const running: string[] = [];

async function landing(productId: string, ref: string, opts: { sessionId?: string | null; state?: "queued" | "running" } = {}): Promise<Landing> {
  const l = await createLanding({ productId, repoName: "app", sessionId: opts.sessionId ?? null, ref, branch: "b", headSha: "a".repeat(40) });
  if ((opts.state ?? "running") === "running") {
    await updateLanding(l.id, { state: "running", step: "checking: suite" });
    running.push(l.id);
  }
  return l;
}

async function product() {
  return await createProduct(`Slots ${Math.random()}`);
}

async function liveDo(productId: string, title: string, live: Live[], extra: Partial<Live> = {}) {
  const todo = await createTodo(productId, title, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await createSession("todo", todo.id, "Do", "do");
  live.push({ id: row.id, status: "running", ...extra });
  return { todo, session: row };
}

beforeEach(async () => {
  await clearOrders();
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  await setLocalCeiling(4);
  await resumeCell(LOCAL_CELL_ID);
});

afterEach(async () => {
  for (const id of running.splice(0)) await updateLanding(id, { state: "failed", result: { error: "the case ended" } });
});

describe("which running landings hold a slot", () => {
  const l = (ref: string, sessionId: string | null) => ({ ref, sessionId }) as Landing;

  it("leaves out one whose asker is a live Do, matched by its todo's ref or by its session", () => {
    const dos = [
      { sessionId: "do-1", ref: "AFK-1" },
      { sessionId: "do-2", ref: "AFK-2" },
    ];
    // AFK-1's Do was woken under a session other than the one that queued it.
    const kept = landingsHoldingSlots([l("AFK-1", "queued-it"), l("AFK-9", "do-2"), l("AFK-3", "role"), l("afk-docs", null)], dos);
    expect(kept.map((x) => x.ref)).toEqual(["AFK-3", "afk-docs"]);
  });
});

describe("the one count (AFK-2287)", () => {
  it("counts a running landing whose asker is no live Do, and not one whose Do is live under another session", async () => {
    const p = await product();
    const live: Live[] = [];
    const mine = await liveDo(p.id, "landing its change", live);
    const role = await createSession("product", p.id, "Role");
    await landing(p.id, mine.todo.ref, { sessionId: "the-session-that-queued-it" });
    const theirs = await landing(p.id, role.ref!, { sessionId: role.id });

    const h = await slotHolders(live);
    expect(h.dos.map((d) => d.sessionId)).toEqual([mine.session.id]);
    expect(h.landings.map((x) => x.id)).toEqual([theirs.id]);
    expect(slotsHeld(h)).toBe(2);
  });

  it("counts a landing whose Do is only answering another's questions, since that Do holds no slot", async () => {
    const p = await product();
    const live: Live[] = [];
    const mine = await liveDo(p.id, "answering", live, { wokenByRoute: true });
    await landing(p.id, mine.todo.ref);
    const h = await slotHolders(live);
    expect([h.dos.length, h.landings.length]).toEqual([0, 1]);
  });

  it("counts nothing for a queued landing", async () => {
    const p = await product();
    await landing(p.id, "AFK-7", { state: "queued" });
    expect(slotsHeld(await slotHolders([]))).toBe(0);
  });

  it("stops counting at the push, or at the landing's end", async () => {
    const p = await product();
    const pushed = await landing(p.id, "AFK-7");
    const ending = await landing(p.id, "AFK-8");
    expect(slotsHeld(await slotHolders([]))).toBe(2);
    // Stamped with its landed commit, it has pushed, whatever its state says.
    await updateLanding(pushed.id, { landedSha: "c".repeat(40) });
    expect((await slotHolders([])).landings.map((x) => x.id)).toEqual([ending.id]);
    await updateLanding(ending.id, { state: "landed", landedSha: "d".repeat(40) });
    expect(slotsHeld(await slotHolders([]))).toBe(0);
  });

  it("reads alike in the sweep, a parked card's queued reason and the Working menu, while a landing holds the last slot", async () => {
    await setLocalCeiling(3);
    const p = await product();
    const live: Live[] = [];
    const busy = await liveDo(p.id, "busy", live);
    // A live Verify on a parked Do's todo.
    const parked = await createTodo(p.id, "parked on its Verify", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, parked.id, true);
    const v = await createVerification({
      productId: p.id,
      todoId: parked.id,
      doSessionId: "the-do",
      repoName: "app",
      branch: "b",
      headSha: "a".repeat(40),
      patchId: "p".repeat(40),
      messagesId: "m".repeat(64),
      round: 1,
      proof: "ran it",
      disputes: [],
      rulings: [],
    });
    const verify = await createSession("product", p.id, "Verify", "verify");
    await startVerification(v.id, verify.id);
    live.push({ id: verify.id, status: "running" });
    // An exploration's landing takes the last slot.
    const lander = await createTodo(p.id, "landing on a full board", BY_HUMAN);
    const l = await landing(p.id, lander.ref);

    // The sweep starts nothing placed into the slot the landing holds.
    const placed = await createTodo(p.id, "placed", BY_HUMAN);
    await queue([placed.id]);
    const resting = await createTodo(p.id, "resting", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, resting.id, true);
    await setTodoRest(BY_PLATFORM, resting.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });
    const started: string[] = [];
    const w: SweepWorld = {
      startFailed: async () => [],
      retryAnswers: async () => false,
      liveSessions: () => live,
      startDo: async (id) => void started.push(id),
      reviveRest: async (id) => {
        started.push(id);
        return null;
      },
    };
    await sweep(w);
    expect(started).toEqual([]);
    expect((await getTodo(placed.id))!.onActivityAt).toBeNull();

    // A parked card says the ceiling is full.
    const cell = (await localCell())!;
    expect(await queuedReasonFor(resting, w)).toContain(fullWords(cell.name, 3));

    // The Working menu counts all three, and lists the landing holding its slot.
    const read = await workingRead(live);
    const [block] = read.cells;
    expect(block).toMatchObject({ kind: "local", ceiling: 3, doSlots: 3 });
    const rows = block.clients.flatMap((c) => c.sessions);
    expect(rows.find((r) => r.id === l.id)).toEqual({
      id: l.id,
      ref: lander.ref,
      title: "landing on a full board",
      job: "landing",
      slot: true,
      href: `/activity?todo=${encodeURIComponent(lander.ref)}`,
    });
    expect(rows.find((r) => r.id === verify.id)).toMatchObject({ job: "Verify", slot: true });
    expect(rows.find((r) => r.id === busy.session.id)).toMatchObject({ job: "Do", slot: true });

    // One an exploration asked for names and opens that exploration.
    const explorer = await createSession("product", p.id, "Explore the landing");
    const theirs = await landing(p.id, explorer.ref!, { sessionId: explorer.id });
    const again = (await workingRead(live)).cells[0].clients.flatMap((c) => c.sessions);
    expect(again.find((r) => r.id === theirs.id)).toMatchObject({
      ref: explorer.ref,
      title: "Explore the landing",
      job: "landing",
      slot: true,
      href: `/p/${p.slug}/explorations?session=${explorer.id}`,
    });
    await updateLanding(theirs.id, { state: "failed", result: { error: "done with it" } });

    // The chrome's cell count and the Overview's say the same (AFK-2041).
    const q = await queueStatus(w);
    expect(q.live).toBe(3);
    expect(q.cells[0]).toMatchObject({ kind: "local", ceiling: 3, live: 3 });

    // Once it ends, the slot is free again for all three.
    await updateLanding(l.id, { state: "landed", landedSha: "e".repeat(40) });
    expect((await workingRead(live)).cells[0].doSlots).toBe(2);
    expect(await queuedReasonFor(resting, w)).not.toContain(fullWords(cell.name, 3));
    expect((await queueStatus(w)).cells[0].live).toBe(2);
  });

  it("is what Settings › Cells and the projection read (AFK-2041)", async () => {
    const p = await product();
    const live: Live[] = [];
    const busy = await liveDo(p.id, "busy", live);
    const verified = await createTodo(p.id, "parked on its Verify", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, verified.id, true);
    const v = await createVerification({
      productId: p.id,
      todoId: verified.id,
      doSessionId: "the-do",
      repoName: "app",
      branch: "b",
      headSha: "a".repeat(40),
      patchId: "p".repeat(40),
      messagesId: "m".repeat(64),
      round: 1,
      proof: "ran it",
      disputes: [],
      rulings: [],
    });
    const verify = await createSession("product", p.id, "Verify", "verify");
    await startVerification(v.id, verify.id);
    live.push({ id: verify.id, status: "running" });
    const explorer = await createSession("product", p.id, "Explore the landing");
    await landing(p.id, explorer.ref!, { sessionId: explorer.id });
    const listLive = vi
      .spyOn(liveSessions, "listLive")
      .mockReturnValue(
        live.map((s) => ({ ...s, userTurn: false, statusSince: new Date().toISOString(), rest: null, wokenByRoute: s.wokenByRoute ?? false, asksFirst: false, known: null })),
      );
    try {
      // Settings › Cells names each holder of the local cell's slots.
      const local = (await localCell())!;
      const room = (await cellRooms([local])).get(local.id)!;
      expect(room.running).toEqual(expect.arrayContaining([busy.todo.ref, verified.ref, explorer.ref]));
      expect(room.shares.find((s) => s.clientId === p.clientId)?.live).toBe(3);
      expect(room.waiting).toEqual([]);
      // A Do whose pod waits for room is named waiting, never running (AFK-6586).
      const held = (await cellRooms([local], { waitingIn: () => new Set([busy.session.id]) })).get(local.id)!;
      expect(held.waiting).toEqual([busy.todo.ref]);
      expect(held.running).not.toContain(busy.todo.ref);
      // The projection holds a todo under its live Verify as running.
      const now = await readNow();
      expect([...now.live].sort()).toEqual([busy.todo.id, verified.id].sort());
    } finally {
      listLive.mockRestore();
    }
  });
});
