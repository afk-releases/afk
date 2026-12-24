import { BY_PLATFORM } from "./domain/todos";
import { describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { createDoc } from "@/lib/store/bound/docs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct } from "@/lib/store/bound/products";
import { listWorkToReview } from "@/lib/store/bound/reviews";
import { HELD_FINDING_CLOSERS } from "@/lib/filing-floor";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { reviewFinishedWork, type ReviewWorld } from "./work-review-sweep";
import type { WorkGroup } from "./store/reviews";

/**
 * The review sweep (AFK-289, re-keyed on the session by AFK-305 and AFK-1319), against a
 * scripted world: waking a session is a list this suite writes, so nothing
 * here spawns a CLI. What the session is *told* is `preambles-exploration.test.ts`'s and
 * who hears it is `session-manager-*.test.ts`'s; this is about when it is told.
 */
function world(wakes = true) {
  const woken: string[] = [];
  const w: ReviewWorld = {
    reviewWork: async (group) => {
      woken.push(name(group));
      return wakes;
    },
    notifyProductManager: () => {},
  };
  return { w, woken };
}

/** A session's work as this suite names it: whose it is. */
const name = (g: { sessionRef: string | null }) => `${g.sessionRef}`;

/**
 * An exploration with `n` todos in an epic of its own, each closable by
 * index, and a plan, so that one todo is over the floor.
 */
async function filed(n: number, { epic: wantEpic = true, plan = true } = {}) {
  const product = await createProduct(`Review ${Math.random()}`);
  const session = await createSession("product", product.id, "An exploration");
  if (plan) await createDoc({ sessionId: session.id, plan: true }, "The plan", "what it set out to do");
  const epic = wantEpic
    ? await createEpic({ productId: product.id, title: "Run", creatorSessionId: session.id })
    : null;
  const members: Awaited<ReturnType<typeof createTodo>>[] = [];
  for (let i = 0; i < n; i++) {
    members.push(await createTodo(product.id, `m${i + 1}`, { creator: "agent", sessionId: session.id }));
  }
  if (epic) for (const m of members) await setTodoEpic(BY_PLATFORM, m.id, epic.id);
  return { product, session, epic, members, group: name({ sessionRef: session.ref ?? null }) };
}

/** Past the millisecond a close was written at — see `listWorkToReview`. */
const laterMs = () => new Promise((r) => setTimeout(r, 2));

/** This tick's groups, named — the store holds every other suite's leavings. */
const swept = async (w: ReviewWorld) => (await reviewFinishedWork(w)).map(name);

describe("the work review sweep", () => {
  it("takes the stamp back off where the filer it woke never came up (AFK-548)", async () => {
    const { group, members } = await filed(1);
    const failed: WorkGroup[] = [];
    const w: ReviewWorld = {
      reviewWork: async (g, onNotStarted) => {
        failed.push(g);
        await onNotStarted("the token could not be read");
        return true;
      },
      notifyProductManager: () => {},
    };
    await setTodoState(BY_PLATFORM, members[0].id, "closed");
    await laterMs();
    expect(await swept(w)).toContain(group);
    // Due again on the next tick, since nobody reviewed it.
    expect((await listWorkToReview(HELD_FINDING_CLOSERS)).map(name)).toContain(group);
    expect(await swept(world().w)).toContain(group);
    expect((await listWorkToReview(HELD_FINDING_CLOSERS)).map(name)).not.toContain(group);
  });

  it("wakes a filer once when two ticks overlap (AFK-654)", async () => {
    const { group, members } = await filed(1);
    const woken: string[] = [];
    const slow: ReviewWorld = {
      reviewWork: async (g) => {
        woken.push(name(g));
        await new Promise((r) => setTimeout(r, 10));
        return true;
      },
      notifyProductManager: () => {},
    };
    await setTodoState(BY_PLATFORM, members[0].id, "closed");
    await laterMs();
    const [first, second] = await Promise.all([swept(slow), swept(slow)]);
    expect(first).toContain(group);
    expect(second).toEqual([]);
    expect(woken.filter((g) => g === group)).toHaveLength(1);
  });

  it("wakes the filer when its last todo closes, and not before", async () => {
    const { group, members } = await filed(3);
    const { w, woken } = world();

    await setTodoState(BY_PLATFORM, members[0].id, "closed");
    await setTodoState(BY_PLATFORM, members[1].id, "closed");
    await laterMs();
    expect(await swept(w)).not.toContain(group);
    expect(woken).not.toContain(group);

    await setTodoState(BY_PLATFORM, members[2].id, "closed");
    await laterMs();
    expect(await swept(w)).toContain(group);
    expect(woken).toEqual([group]);
  });

  it("wakes it once, and again only when a todo closes after the review", async () => {
    const { product, session, epic, group, members } = await filed(1);
    const { w, woken } = world();
    await setTodoState(BY_PLATFORM, members[0].id, "closed");
    await laterMs();
    expect(await swept(w)).toContain(group);
    expect(await swept(w)).not.toContain(group);
    expect(woken).toEqual([group]);

    // What the first review filed, joining the epic and then landing.
    const late = await createTodo(product.id, "filed by the review", {
      creator: "agent",
      sessionId: session.id,
    });
    await setTodoEpic(BY_PLATFORM, late.id, epic!.id);
    expect(await swept(w)).not.toContain(group);
    await laterMs();
    await setTodoState(BY_PLATFORM, late.id, "closed");
    await laterMs();
    expect(await swept(w)).toContain(group);
    expect(woken).toEqual([group, group]);
  });

  /* AFK-305: an epic is optional, and an exploration that made none was
     never reviewed at all. Two todos, because one with no plan is not a
     plan drawn across work (AFK-1319's floor). */
  it("wakes the filer for the todos it filed into no epic, with no plan", async () => {
    const lone = await filed(1, { epic: false, plan: false });
    await setTodoState(BY_PLATFORM, lone.members[0].id, "closed");
    await laterMs();
    expect(await swept(world().w)).not.toContain(lone.group);
    const { group, members } = await filed(2, { epic: false, plan: false });
    const { w, woken } = world();
    for (const m of members) await setTodoState(BY_PLATFORM, m.id, "closed");
    await laterMs();
    expect(await swept(w)).toContain(group);
    expect(woken).toEqual([group]);
  });

  it("wakes for work that was abandoned rather than done", async () => {
    const { group, members } = await filed(2);
    const { w, woken } = world();
    for (const m of members) await setTodoState(BY_PLATFORM, m.id, "closed", "wont_do");
    await laterMs();
    expect(await swept(w)).toContain(group);
    expect(woken).toEqual([group]);
  });

  it("stamps a group whose filer cannot be woken, so it is skipped once rather than for ever", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const { group, members } = await filed(1);
    const { w, woken } = world(false);
    await setTodoState(BY_PLATFORM, members[0].id, "closed");
    await laterMs();

    expect(await swept(w)).toContain(group);
    expect(woken).toEqual([group]);
    expect(warn.mock.calls.flat().join(" ")).toContain(group);

    expect(await swept(w)).not.toContain(group);
    expect(woken).toEqual([group]);
    warn.mockRestore();
  });

  it("stamps and carries on when a wake throws, so one bad group never holds the rest", async () => {
    const error = vi.spyOn(log, "error").mockImplementation(() => {});
    const first = await filed(1);
    const second = await filed(1);
    const woken: string[] = [];
    const w: ReviewWorld = {
      reviewWork: async (group: WorkGroup) => {
        woken.push(name(group));
        if (name(group) === first.group) throw new Error("no process");
        return true;
      },
      notifyProductManager: () => {},
    };
    await setTodoState(BY_PLATFORM, first.members[0].id, "closed");
    await setTodoState(BY_PLATFORM, second.members[0].id, "closed");
    await laterMs();

    const reviewed = await swept(w);
    expect(reviewed).toContain(first.group);
    expect(reviewed).toContain(second.group);
    expect(error.mock.calls.flat().join(" ")).toContain(first.group);
    expect(await swept(w)).not.toContain(first.group);
    error.mockRestore();
  });

  it("leaves an exploration that filed nothing alone", async () => {
    const product = await createProduct(`Review ${Math.random()}`);
    const session = await createSession("product", product.id, "An exploration");
    await createEpic({ productId: product.id, title: "empty", creatorSessionId: session.id });
    const { w } = world();
    await laterMs();
    expect(await swept(w)).not.toContain(name({ sessionRef: session.ref ?? null }));
  });

  /* AFK-1319: one wake for a session whose todos span two epics and none,
     when the last of them closes. */
  it("wakes a session whose todos span two epics and none once, when the last closes", async () => {
    const { product, session, epic, group, members } = await filed(1);
    const other = await createEpic({ productId: product.id, title: "Another" });
    const second = await createTodo(product.id, "in another epic", { creator: "agent", sessionId: session.id });
    await setTodoEpic(BY_PLATFORM, second.id, other.id);
    const third = await createTodo(product.id, "in none", { creator: "agent", sessionId: session.id });
    const { w, woken } = world();
    await setTodoState(BY_PLATFORM, members[0].id, "closed");
    await setTodoState(BY_PLATFORM, second.id, "closed");
    await laterMs();
    expect(await swept(w)).not.toContain(group);
    await setTodoState(BY_PLATFORM, third.id, "closed");
    await laterMs();
    expect(await swept(w)).toContain(group);
    expect(await swept(w)).not.toContain(group);
    expect(woken).toEqual([group]);
    expect(epic).not.toBeNull();
  });

  /* The sweep reads the store and the store alone, so a tick that finds
     nothing costs one query — the property that lets it run every five
     minutes beside three other clocks. */
  it("reads the same groups the store offers", async () => {
    const { group, members } = await filed(1);
    const { w } = world();
    await setTodoState(BY_PLATFORM, members[0].id, "closed");
    await laterMs();
    expect((await listWorkToReview(HELD_FINDING_CLOSERS)).map(name)).toContain(group);
    await swept(w);
    expect((await listWorkToReview(HELD_FINDING_CLOSERS)).map(name)).not.toContain(group);
  });
});
