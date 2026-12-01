import { describe, expect, it } from "vitest";
import { openConnection, openStore, storeOver } from "./index";
import { TEST_DB } from "./test-store";
import { edgesFrom, openEdgesFrom } from "./loops";
import { BY_HUMAN, type TodoWait, BY_PLATFORM } from "../domain/todos";
import type { LoopEdge } from "../domain/wait-loops";

/*
 * AFK-1923: Activity's chain walks the graph by `outOf`, the edges out of
 * each todo it reaches, where a write's loop check builds the whole store's
 * `EDGES` first. They are one graph read two ways, so these hold them to the
 * same edges, every kind at once.
 */

const key = (e: LoopEdge) => `${e.fromRef}>${e.toRef}:${e.kind}:${e.label ?? ""}`;

/** What `edgesFrom` reaches from `starts` through open todos only, open edges only: `openEdgesFrom`'s answer read the whole-store way. */
function openReach(edges: LoopEdge[], starts: string[], open: Set<string>): string[] {
  const reached = new Set(starts.filter((s) => open.has(s)));
  const out: LoopEdge[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of edges) {
      if (!e.open || !reached.has(e.fromId) || out.includes(e)) continue;
      out.push(e);
      if (!reached.has(e.toId)) (reached.add(e.toId), (grew = true));
    }
  }
  return out.map(key).sort();
}

describe("the chain's walk and the loop check read one graph (AFK-1923)", () => {
  it("reaches the same open edges, of every kind, through open todos only", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`Loops ${Math.random()}`);
    const slug = (await store.getProduct(product.id))!.slug;
    const make = (title: string) => store.createTodo(product.id, title, BY_HUMAN);
    const park = async (id: string, on: TodoWait) => {
      await store.setTodoOnActivity(BY_PLATFORM, id, true);
      await store.setTodoWait(BY_PLATFORM, id, { on, why: "parked" });
    };
    const [a, b, c, d, fix, old, gone, e] = await Promise.all(["A", "B", "C", "D", "fix", "old", "gone", "E"].map(make));
    // A waits on B by todo, B on C by message, C on the held target "hub", whose fix needs D.
    await park(a.id, { kind: "todo", todoId: b.id, ref: b.ref });
    await park(b.id, { kind: "session", name: `${slug}/do/${c.ref}` });
    await park(c.id, { kind: "delivery", target: "hub", repo: "afk", commit: "0123456789abcdef" });
    // E, on the Backlog, awaits the same held target (AFK-2611): its live condition is an edge as C's parked wait is.
    await store.setTodoAwait(BY_PLATFORM, e.id, { kind: "delivery", target: "hub", repo: "afk", commit: "0123456789abcdef" });
    const review = await store.createRangeReview({ productId: product.id, chain: "infra", target: "hub", ranges: [], askedBy: null });
    await store.endRangeReview(review.id, "failed", [], null);
    await store.setRangeReviewFixes(review.id, [fix.ref]);
    await store.addTodoNeed(BY_PLATFORM, fix.id, d.id);
    // History the walk must stop at: D needs a closed todo, which needs another.
    await store.addTodoNeed(BY_PLATFORM, d.id, old.id);
    await store.addTodoNeed(BY_PLATFORM, old.id, gone.id);
    await store.setTodoState(BY_PLATFORM, old.id, "closed", "done");

    const starts = [a.id, e.id];
    const open = new Set([a, b, c, d, fix, gone, e].map((t) => t.id));
    const walked = (await openEdgesFrom(conn.db, starts)).map(key).sort();
    expect(walked).toEqual(openReach(await edgesFrom(conn.db, starts), starts, open));
    expect(walked).toEqual(
      [
        `${a.ref}>${b.ref}:todo:`,
        `${b.ref}>${c.ref}:session:${slug}/do/${c.ref}`,
        `${c.ref}>${fix.ref}:delivery:hub`,
        `${e.ref}>${fix.ref}:delivery:hub`,
        `${fix.ref}>${d.ref}:need:`,
      ].sort(),
    );
    // Only the Backlog await's edge says it is one, so its words name no Do.
    const delivery = (await openEdgesFrom(conn.db, starts)).filter((x) => x.kind === "delivery");
    expect(delivery.map((x) => [x.fromRef, x.awaits ?? false]).sort()).toEqual([[c.ref, false], [e.ref, true]].sort());
  });
});

describe("a loop through a Backlog delivery await (AFK-2611)", () => {
  it("is refused when a need would close it, and named as the todo's own wait", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct(`Awaits ${Math.random()}`);
    const [waiting, fix] = [await store.createTodo(product.id, "awaits hub", BY_HUMAN), await store.createTodo(product.id, "fix", BY_HUMAN)];
    await store.setTodoAwait(BY_PLATFORM, waiting.id, { kind: "delivery", target: "hub", repo: "afk", commit: "0123456789abcdef" });
    const review = await store.createRangeReview({ productId: product.id, chain: "infra", target: "hub", ranges: [], askedBy: null });
    await store.endRangeReview(review.id, "failed", [], null);
    await store.setRangeReviewFixes(review.id, [fix.ref]);
    await expect(store.addTodoNeed(BY_PLATFORM, fix.id, waiting.ref)).rejects.toThrow(
      `${fix.ref} needs ${waiting.ref} would close a loop, since ${waiting.ref} waits on hub, which ${fix.ref} holds as a failed release Verify's fix`,
    );
    expect((await store.needsOf(fix.id)).needs).toEqual([]);
    // A Backlog await of another kind is no edge, so nothing loops.
    await store.setTodoAwait(BY_PLATFORM, waiting.id, { kind: "install", commit: "0123456789abcdef" });
    await store.addTodoNeed(BY_PLATFORM, fix.id, waiting.ref);
    expect((await store.needsOf(fix.id)).needs.map((n) => n.ref)).toEqual([waiting.ref]);
  });
});
