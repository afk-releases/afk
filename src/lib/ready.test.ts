import { describe, expect, it } from "vitest";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, markWaitMet, setTodoHold, setTodoIced, setTodoOnActivity, setTodoRest, setTodoWait, setTodoSurfacesOn } from "@/lib/store/bound/products";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM, type TodoWait } from "@/lib/domain/todos";
import { type WaitChain } from "@/lib/domain/route-contracts";
import { isStalled, readyBlock, readyClosure, readyClosures, type Parks } from "./ready";

async function todos(...titles: string[]) {
  const product = await createProduct(`Closure ${Math.random()}`);
  return await Promise.all(titles.map(async (t) => await createTodo(product.id, t, BY_HUMAN)));
}

const refs = (list: { ref: string }[]) => list.map((t) => t.ref).sort();
const NONE = new Set<string>();

describe("readyClosure", () => {
  it("is empty for a todo with no unmet needs, a met need included", async () => {
    const [todo, done] = await todos("todo", "done");
    await addTodoNeed(BY_PLATFORM, todo.id, done.id);
    await setTodoState(BY_PLATFORM, done.id, "closed", "done");
    expect(await readyClosure(todo.id, NONE, NONE)).toEqual({ marks: [], blockedBy: [] });
  });

  it("marks unmet needs transitively, walking through one in the order or live", async () => {
    const [top, ready, deep, live, underLive] = await todos("top", "ready", "deep", "live", "underLive");
    await addTodoNeed(BY_PLATFORM, top.id, ready.id);
    await addTodoNeed(BY_PLATFORM, ready.id, deep.id);
    await addTodoNeed(BY_PLATFORM, top.id, live.id);
    await addTodoNeed(BY_PLATFORM, live.id, underLive.id);
    await setTodoOnActivity(BY_PLATFORM, live.id, true);
    const closure = await readyClosure(top.id, new Set([live.id]), new Set([ready.id]));
    expect(refs(closure.marks)).toEqual(refs([deep, underLive]));
    expect(closure.blockedBy).toEqual([]);
  });

  it("names each blocker with its word, and does not walk past a closed need", async () => {
    const [top, parked, iced, scheduled, abandoned, behindAbandoned] = await todos(
      "top", "parked", "iced", "scheduled", "abandoned", "behind",
    );
    for (const n of [parked, iced, scheduled, abandoned]) await addTodoNeed(BY_PLATFORM, top.id, n.id);
    await addTodoNeed(BY_PLATFORM, abandoned.id, behindAbandoned.id);
    await setTodoOnActivity(BY_PLATFORM, parked.id, true);
    await setTodoIced(BY_PLATFORM, iced.id, true);
    await setTodoSurfacesOn(BY_PLATFORM, scheduled.id, "2099-01-01");
    await setTodoState(BY_PLATFORM, abandoned.id, "closed", "wont_do");
    const closure = await readyClosure(top.id, NONE, NONE);
    expect(closure.marks).toEqual([]);
    expect(Object.fromEntries(closure.blockedBy.map((b) => [b.todo.ref, b.why]))).toEqual({
      [parked.ref]: "parked",
      [iced.ref]: "iced",
      [scheduled.ref]: "scheduled",
      [abandoned.ref]: "won't do",
    });
  });

  // AFK-1988's row of AFK-2011: a need a person stopped is placed but waits for a person's Start.
  it("names a need a person stopped as stopped, even in the order, so a queued todo needing it stalls", async () => {
    const [top, stopped] = await todos("top", "stopped");
    await addTodoNeed(BY_PLATFORM, top.id, stopped.id);
    await setTodoOnActivity(BY_PLATFORM, stopped.id, true);
    await setTodoOnActivity(BY_PLATFORM, stopped.id, false);
    const closure = await readyClosure(top.id, NONE, new Set([top.id, stopped.id]));
    expect(closure.blockedBy.map((b) => [b.todo.ref, b.why])).toEqual([[stopped.ref, "stopped"]]);
    expect(isStalled(true, closure)).toBe(true);
  });

  it("reads many roots at once, and calls only a queued todo stalled", async () => {
    const [a, b, need] = await todos("a", "b", "need");
    await addTodoNeed(BY_PLATFORM, a.id, need.id);
    await addTodoNeed(BY_PLATFORM, b.id, need.id);
    const all = await readyClosures([a.id, b.id], NONE, NONE);
    expect(refs(all.get(a.id)!.marks)).toEqual([need.ref]);
    expect(refs(all.get(b.id)!.marks)).toEqual([need.ref]);
    expect(isStalled(true, all.get(a.id)!)).toBe(true);
    expect(isStalled(false, all.get(b.id)!)).toBe(false);
  });
});

/* AFK-775: a parked Do whose wait is over is revived by the sweep as soon as
   a slot is free, so it is no stall, and nor is anything that needs it. */
describe("a parked need whose wait is over", () => {
  const past = () => new Date(Date.now() - 60_000).toISOString();
  const ahead = () => new Date(Date.now() + 3_600_000).toISOString();

  async function behind(park: (parked: { id: string }, waited: { id: string; ref: string }) => Promise<unknown>) {
    const [top, parked, waited] = await todos("top", "parked", "waited");
    await addTodoNeed(BY_PLATFORM, top.id, parked.id);
    await setTodoOnActivity(BY_PLATFORM, parked.id, true);
    await park(parked, waited);
    return { top, parked, waited };
  }

  // AFK-10663: a clock rest lifts by itself, so it is no decision while its hour is ahead either.
  it("is no blocker while its clock rest is ahead, nor once it has passed", async () => {
    const { top, parked } = await behind((p) => setTodoRest(BY_PLATFORM, p.id, { at: ahead(), why: "soak", for: "blocked" }));
    expect(await readyClosure(top.id, NONE, NONE)).toEqual({ marks: [], blockedBy: [] });
    await setTodoRest(BY_PLATFORM, parked.id, { at: past(), why: "soak", for: "blocked" });
    const closure = await readyClosure(top.id, NONE, NONE);
    expect(closure).toEqual({ marks: [], blockedBy: [] });
    expect(isStalled(true, closure)).toBe(false);
  });

  it("is no blocker once its wait on the user's answer is stamped met, and parked before", async () => {
    const { top, parked } = await behind((p) => setTodoWait(BY_PLATFORM, p.id, { on: { kind: "card" }, why: "your answer" }));
    expect((await readyClosure(top.id, NONE, NONE)).blockedBy.map((b) => b.why)).toEqual(["parked"]);
    await markWaitMet(parked.id);
    expect(await readyClosure(top.id, NONE, NONE)).toEqual({ marks: [], blockedBy: [] });
  });

  it("is parked behind a todo that is an ask, and no blocker once it has closed, done or won't do", async () => {
    for (const outcome of ["done", "wont_do"] as const) {
      const { top, waited } = await behind((p, w) =>
        setTodoWait(BY_PLATFORM, p.id, { on: { kind: "todo", todoId: w.id, ref: w.ref }, why: "next" }),
      );
      await setTodoHold(waited.id, "ask", null, null);
      expect((await readyClosure(top.id, NONE, NONE)).blockedBy.map((b) => b.why)).toEqual(["parked"]);
      await setTodoState(BY_PLATFORM, waited.id, "closed", outcome);
      expect(await readyClosure(top.id, NONE, NONE)).toEqual({ marks: [], blockedBy: [] });
    }
  });

  it("is no blocker behind a todo whose chain ends at work rather than a person", async () => {
    const { top } = await behind((p, w) => setTodoWait(BY_PLATFORM, p.id, { on: { kind: "todo", todoId: w.id, ref: w.ref }, why: "next" }));
    expect((await readyClosure(top.id, NONE, NONE)).blockedBy).toEqual([]);
  });
});

/* AFK-10663: Place counts a parked need as a decision exactly where Activity
   puts its card in Needs you (`parkedColumn`), on both sides of each wait. */
describe("readyBlock on a parked need", () => {
  const need = {
    id: "n", state: "open" as const, outcome: null, icedAt: null, surfacesOn: null, onActivityAt: "x", stoppedAt: null, hold: null, awaits: null,
    waitOn: null, waitMetAt: null, restAt: null, restFor: null,
  };
  const on = (waitOn: TodoWait) => ({ ...need, waitOn });
  const parks = (p: Partial<Parks>): Parks => ({ due: NONE, held: NONE, chains: new Map(), ...p });
  const ask: WaitChain = { behind: { act: "ask", ref: "AFK-2", productId: "p", direct: true }, fixes: [] };

  it("reads parked with nothing to wake it, unless due or live", () => {
    expect(readyBlock(need, NONE)).toBe("parked");
    expect(readyBlock(need, NONE, parks({ due: new Set(["n"]) }))).toBeNull();
    expect(readyBlock(need, new Set(["n"]))).toBeNull();
  });

  it("reads no blocker on its own Verify, landing, a room, health or check wait, a role's, origin's or session's answer, or a written condition", () => {
    const waits: TodoWait[] = [
      { kind: "verify", verificationId: "v", repo: "app", branch: "b", round: 2 },
      { kind: "landing", landingId: "l", repo: "app", branch: "b" },
      { kind: "room", cellId: "c", holder: "h", since: "x", need: 1 },
      { kind: "health", url: "https://x/health", commit: "abc1234" },
      { kind: "check", check: { kind: "fixed", todoId: "t", ref: "AFK-3", check: "types" } } as unknown as TodoWait,
      { kind: "role", role: "tech lead" } as TodoWait,
      { kind: "origin", name: "afk/explore/AFK-1" } as TodoWait,
      { kind: "session", name: "afk/do/AFK-9" },
      { kind: "written", condition: "the DNS settles" } as TodoWait,
      { kind: "guardrail" } as TodoWait,
    ];
    for (const w of waits) expect([w.kind, readyBlock(on(w), NONE)]).toEqual([w.kind, null]);
    expect(readyBlock({ ...need, restAt: "2099-01-01T00:00:00Z", restFor: "blocked" }, NONE)).toBeNull();
  });

  it("reads parked on a card, the sitting, an Accept, an install and a widening", () => {
    const waits: TodoWait[] = [
      { kind: "card" },
      { kind: "sitting" },
      { kind: "accepted", repo: "app", branch: "b" } as TodoWait,
      { kind: "install", commit: "abc1234" },
      { kind: "guardrail", amendment: { ref: "AFK-4", title: "widen" } } as TodoWait,
    ];
    for (const w of waits) expect([w.kind, readyBlock(on(w), NONE)]).toEqual([w.kind, "parked"]);
  });

  it("reads a todo, needs or delivery wait parked only where its chain ends at a person's act", () => {
    const waits: TodoWait[] = [
      { kind: "todo", todoId: "t", ref: "AFK-3" },
      { kind: "needs" } as TodoWait,
      { kind: "delivery", target: "hub", repo: "afk", commit: "abc1234" } as TodoWait,
    ];
    for (const w of waits) {
      expect([w.kind, readyBlock(on(w), NONE)]).toEqual([w.kind, null]);
      expect([w.kind, readyBlock(on(w), NONE, parks({ chains: new Map([["n", ask]]) }))]).toEqual([w.kind, "parked"]);
    }
  });

  it("reads a rest an open need holds past its wait parked only where that need's chain ends at a person", () => {
    const met = { ...on({ kind: "verify", verificationId: "v", repo: "app", branch: "b", round: 2 }), waitMetAt: "x" };
    expect(readyBlock(met, NONE, parks({ held: new Set(["n"]) }))).toBeNull();
    expect(readyBlock(met, NONE, parks({ held: new Set(["n"]), chains: new Map([["n", ask]]) }))).toBe("parked");
  });

  // AFK-1988's row of AFK-2011: a need a person stopped waits for a person's Start, so Place leaves it as it is and it stalls.
  it("reads stopped from readyBlock for a need a person stopped, placed or not", () => {
    const need = {
      id: "n", state: "open" as const, outcome: null, icedAt: null, surfacesOn: null, onActivityAt: null, stoppedAt: "x", hold: null, awaits: null,
      waitOn: null, waitMetAt: null, restAt: null, restFor: null,
    };
    expect(readyBlock(need, NONE)).toBe("stopped");
    expect(readyBlock({ ...need, stoppedAt: null }, NONE)).toBeNull();
  });
});
