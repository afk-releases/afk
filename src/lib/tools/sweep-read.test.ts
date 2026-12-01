import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "../store/test-store";
import { BY_PLATFORM, bySession, byPerson } from "../domain/todos";
import type { SweepAnswer } from "../sweep-read";
import { readSweep, sweepTools, type SweepToolDeps } from "./sweep-read";

/** `read_sweep` (AFK-10938) over a seeded store: who holds it, what it reads, and its mark. */

describe("read_sweep's seats", () => {
  it("is served to the tech lead and the ops manager with their roles on and the codebase pass, and to no other seat", async () => {
    const { productSurface } = await import("@/lib/harness-mcp");
    const { createProduct } = await import("@/lib/store/bound/products");
    const product = await createProduct(`Sweep seats ${Math.random().toString(36).slice(2)}`);
    const has = async (seat: { job: import("@/lib/domain/jobs").SessionJob | null; rolesOn: import("@/lib/domain/jobs").RoleJob[]; todoId?: string }) =>
      (await productSurface({ productId: product.id, sessionId: "probe", ...seat })).some((t) => t.name === "read_sweep");
    expect(await has({ job: "tech_lead", rolesOn: ["tech_lead"] })).toBe(true);
    expect(await has({ job: "architecture", rolesOn: [] })).toBe(true);
    expect(await has({ job: "tech_lead", rolesOn: [] })).toBe(false);
    expect(await has({ job: "explore", rolesOn: [] })).toBe(false);
    expect(await has({ job: "do", rolesOn: ["tech_lead"], todoId: "probe-todo" })).toBe(false);
    expect(await has({ job: "verify", rolesOn: ["tech_lead"], todoId: "probe-todo" })).toBe(false);
    expect(await has({ job: "ops_manager", rolesOn: ["ops_manager"] })).toBe(true);
    expect(await has({ job: "ops_manager", rolesOn: [] })).toBe(false);
    expect(await has({ job: "do", rolesOn: ["ops_manager"], todoId: "probe-todo" })).toBe(false);
    expect(await has({ job: "ux_manager", rolesOn: ["ux_manager"] })).toBe(false);
  });

  it("reads and moves the ops manager's own mark as served to it, and the tech lead's as served to the tech lead (AFK-11124)", async () => {
    const { productSurface } = await import("@/lib/harness-mcp");
    const { createProduct } = await import("@/lib/store/bound/products");
    const { moveSweepMark, sweepMark } = await import("@/lib/store/bound/sweep-reads");
    const product = await createProduct(`Sweep marks ${Math.random().toString(36).slice(2)}`);
    const opsFrom = new Date(Date.now() - 120 * 60_000).toISOString();
    const leadFrom = new Date(Date.now() - 30 * 60_000).toISOString();
    await moveSweepMark("ops_manager", product.id, opsFrom);
    await moveSweepMark("tech_lead", product.id, leadFrom);
    const served = async (job: "ops_manager" | "tech_lead") => {
      const tools = await productSurface({ productId: product.id, sessionId: "probe", job, rolesOn: [job] });
      const tool = tools.find((t) => t.name === "read_sweep") as unknown as { run(args: object): Promise<string> };
      return JSON.parse(await tool.run({})) as SweepAnswer;
    };
    const ops = await served("ops_manager");
    expect(ops.from).toBe(opsFrom);
    expect(await sweepMark("ops_manager", product.id)).toBe(ops.to);
    expect(await sweepMark("tech_lead", product.id)).toBe(leadFrom);
    const lead = await served("tech_lead");
    expect(lead.from).toBe(leadFrom);
    expect(await sweepMark("tech_lead", product.id)).toBe(lead.to);
    expect(await sweepMark("ops_manager", product.id)).toBe(ops.to);
  });
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/**
 * A day on one product: two landings, a `hub` delivery carrying the first,
 * a todo closed, a live check lifted by a staging delivery beside a Do's own
 * wait and a person's clear that lifted nothing, and documents naming them,
 * a role's among them, with another product's document that must not be read.
 */
async function seeded() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const product = await store.createProduct(`Sweep ${Math.random().toString(36).slice(2)}`);
  const other = await store.createProduct(`Sweep other ${Math.random().toString(36).slice(2)}`);
  await store.createProductRepo(product.id, "app");
  const first = await store.createTodo(product.id, "First change", { creator: "human" });
  const second = await store.createTodo(product.id, "Second change", { creator: "human" });
  const land = async (ref: string, paths: string[], minutesAgo: number, sha: string) => {
    const l = await store.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref, branch: "b", headSha: sha, request: { confirm: { what: "x", paths, diff: "" } } });
    await store.updateLanding(l.id, { state: "landed", landedSha: sha, result: { checkedOn: { main: "base0", sha } } });
    await conn.db.prepare("UPDATE landings SET ended_at = ? WHERE id = ?").run(ago(minutesAgo), l.id);
  };
  await land(first.ref, ["src/lib/store/landings.ts", "docs/notes.md"], 50, "a".repeat(40));
  await land(second.ref, ["src/app/page.tsx"], 20, "b".repeat(40));
  // One that landed before the bound.
  await land("T-OLD", ["src/lib/store/landings.ts"], 600, "c".repeat(40));

  await store.setTodoState(BY_PLATFORM, first.id, "closed", "done");

  const check = await store.createTodo(product.id, "Live check: the first change on staging", { creator: "agent" });
  const own = await store.createTodo(product.id, "A Do proving its own commit", { creator: "agent" });
  const byHand = await store.createTodo(product.id, "Started by hand", { creator: "agent" });
  // Live checks nobody is on, each holding its wait on the todo (`awaits`, AFK-11460): one the await sweep lifts, one a person lifts.
  const held = await store.createTodo(product.id, "Live check nobody is on", { creator: "agent" });
  const heldByHand = await store.createTodo(product.id, "Live check lifted by hand", { creator: "agent" });
  const awaited = { kind: "delivery", target: "stg-hub", repo: "app", commit: "a".repeat(40) } as never;
  await store.setTodoAwait(bySession("s4"), held.id, awaited);
  await store.setTodoAwait(bySession("s5"), heldByHand.id, awaited);
  const wait = (commit: string, extra: Record<string, unknown> = {}) => ({ on: { kind: "delivery", target: "stg-hub", repo: "app", commit, ...extra } as never, why: "waits" });
  await store.setTodoWait(bySession("s1"), check.id, wait("a".repeat(40)));
  await store.setTodoWait(bySession("s2"), own.id, wait("a".repeat(40), { own: true }));
  await store.setTodoWait(bySession("s3"), byHand.id, wait("a".repeat(40)));
  const delivery = randomUUID();
  await conn.db
    .prepare(`INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, created_at, finished_at) VALUES (?, ?, 'stg-hub', ?, 'delivered', '[]', '', statement_timestamp(), statement_timestamp())`)
    .run(delivery, product.id, "a".repeat(40));
  await store.setTodoRest(BY_PLATFORM, check.id, null);
  await store.setTodoRest(BY_PLATFORM, own.id, null);
  await store.setTodoRest(byPerson({ id: "p1", name: "Pat" } as never), byHand.id, null);
  await store.liftTodoAwait(BY_PLATFORM, held.id, awaited, "Met: delivered to stg-hub.");
  await store.setTodoAwait(byPerson({ id: "p1", name: "Pat" } as never), heldByHand.id, null, "Lifted by hand.");

  const tree = await store.createDoc({ productId: product.id }, "Landings", [
    `${first.ref} keeps the queue in order.`,
    "`src/lib/store/landings.ts` holds the queue. `landingsAhead` counts it.",
    `From the \`hub\` delivery that carries ${first.ref}'s change, the queue reads in order.`,
    "Nothing here names anything.",
  ].join("\n"));
  const role = await store.createDoc({ productId: product.id, roleJob: "tech_lead" }, "Tech lead: pages", "The page is `page.tsx`, and `landingsAhead` is gone.");
  await store.createDoc({ productId: other.id }, "Elsewhere", `${first.ref} is named on another product.`);

  const hubAt = ago(30);
  const deps: SweepToolDeps = {
    product: (id) => store.getProduct(id),
    landings: store.sweepLandings,
    names: async (_, l) => (l.ref === first.ref ? ["landingsAhead"] : { unread: "no diff in this world" }),
    hub: async () => ({ since: ago(14 * 24 * 60), deliveries: [{ id: "hub-1", deliveredAt: hubAt, repo: "app", sha: "a".repeat(40), refs: [first.ref] }] }),
    closed: store.sweepClosed,
    lifts: store.sweepLifts,
    docs: store.sweepDocs,
    mark: store.sweepMark,
    moveMark: store.moveSweepMark,
    now: () => new Date(Date.now() + 1000),
  };
  return { conn, store, product, first, second, check, held, delivery, tree, role, hubAt, deps };
}

const read = async (productId: string, ask: { since?: string | null; ref?: string | null }, deps: SweepToolDeps) =>
  JSON.parse(await readSweep(productId, { since: ask.since ?? null, ref: ask.ref ?? null }, deps)) as SweepAnswer;

describe("read_sweep over a seeded day", () => {
  it("lists each landing since the bound with its paths, and the sentences naming its ref, a changed file or a name its diff adds or removes", async () => {
    const w = await seeded();
    const a = await read(w.product.id, { since: ago(120) }, w.deps);
    expect(a.landings.map((l) => [l.ref, l.repo, l.landedSha[0], l.paths])).toEqual([
      [w.first.ref, "app", "a", ["src/lib/store/landings.ts", "docs/notes.md"]],
      [w.second.ref, "app", "b", ["src/app/page.tsx"]],
    ]);
    expect(a.landings[0].names).toEqual(["landingsAhead"]);
    expect(a.landings[0].sentences.map((s) => [s.doc, s.text, s.names])).toEqual([
      [w.tree.id, `${w.first.ref} keeps the queue in order.`, [w.first.ref]],
      [w.tree.id, "`src/lib/store/landings.ts` holds the queue.", ["src/lib/store/landings.ts"]],
      [w.tree.id, "`landingsAhead` counts it.", ["landingsAhead"]],
      [w.tree.id, `From the \`hub\` delivery that carries ${w.first.ref}'s change, the queue reads in order.`, [w.first.ref]],
      [w.role.id, "The page is `page.tsx`, and `landingsAhead` is gone.", ["landingsAhead"]],
    ]);
    expect(a.landings[1].names).toEqual({ unread: "no diff in this world" });
    expect(a.landings[1].sentences.map((s) => s.doc)).toEqual([w.role.id]);
    expect(a.documents[w.tree.id]).toEqual({ title: "Landings", version: expect.any(Number) });
    expect(a.documents[w.role.id]?.title).toBe("Tech lead: pages");
    expect(Object.keys(a.documents)).toHaveLength(2);
  });

  it("lists each `hub` delivery with the refs it carries and the sentences tying something to a `hub` delivery that name them", async () => {
    const w = await seeded();
    const a = await read(w.product.id, { since: ago(120) }, w.deps);
    expect(a.hubDeliveries).toEqual([
      { id: "hub-1", deliveredAt: w.hubAt, repo: "app", sha: "a".repeat(40), refs: [w.first.ref], sentences: [{ doc: w.tree.id, text: `From the \`hub\` delivery that carries ${w.first.ref}'s change, the queue reads in order.`, names: [w.first.ref] }] },
    ]);
  });

  it("lists each todo closed with its outcome, and the delivery that lifted a live check's wait, parked or on a todo nobody is on, never a Do's own nor a person's clear", async () => {
    const w = await seeded();
    const a = await read(w.product.id, { since: ago(120) }, w.deps);
    expect(a.closed.map((c) => [c.ref, c.outcome])).toEqual([[w.first.ref, "done"]]);
    expect(a.lifts.map((l) => [l.deliveryId, l.target, l.checks.map((c) => [c.ref, c.wait])])).toEqual([
      [w.delivery, "stg-hub", [[w.check.ref, "parked"], [w.held.ref, "todo"]]],
    ]);
  });

  it("refuses a first call with no bound, records the mark it read to, starts there with none named, and moves it only on a read from it", async () => {
    const w = await seeded();
    await expect(read(w.product.id, {}, w.deps)).rejects.toThrow(/has no mark yet, so name `since`/);
    const first = await read(w.product.id, { since: ago(120) }, w.deps);
    expect(first.mark).toBe(`moved to ${first.to}`);
    expect(await w.store.sweepMark("tech_lead", w.product.id)).toBe(first.to);

    // From the mark: nothing new since.
    const later = { ...w.deps, now: () => new Date(Date.parse(first.to) + 60_000) };
    const next = await read(w.product.id, {}, later);
    expect(next.from).toBe(first.to);
    expect(next.landings).toEqual([]);
    expect(next.mark).toBe(`moved to ${next.to}`);

    // A narrower, later bound, and one ref, read without moving it.
    const after = { ...w.deps, now: () => new Date(Date.parse(next.to) + 60_000) };
    const narrow = await read(w.product.id, { since: new Date(Date.parse(next.to) + 1).toISOString() }, after);
    expect(narrow.mark).toContain(`left at ${next.to}`);
    const one = await read(w.product.id, { since: ago(120), ref: w.first.ref }, after);
    expect(one.landings.map((l) => l.ref)).toEqual([w.first.ref]);
    expect(one.closed).toEqual([]);
    expect(one.mark).toContain("a read of one ref never moves it");
    expect(await w.store.sweepMark("tech_lead", w.product.id)).toBe(next.to);
  });

  it("keeps each role's mark apart: another role's read neither starts from the tech lead's nor moves it", async () => {
    const w = await seeded();
    const lead = await read(w.product.id, { since: ago(120) }, w.deps);
    expect(await w.store.sweepMark("tech_lead", w.product.id)).toBe(lead.to);
    expect(await w.store.sweepMark("ops_manager", w.product.id)).toBeNull();
    const later = { ...w.deps, now: () => new Date(Date.parse(lead.to) + 60_000) };
    await expect(readSweep(w.product.id, { since: null, ref: null, role: "ops_manager" }, later)).rejects.toThrow(/has no mark yet/);
    const ops = JSON.parse(await readSweep(w.product.id, { since: ago(10), ref: null, role: "ops_manager" }, later)) as SweepAnswer;
    expect(await w.store.sweepMark("ops_manager", w.product.id)).toBe(ops.to);
    expect(await w.store.sweepMark("tech_lead", w.product.id)).toBe(lead.to);
  });

  it("lists the ops manager each `hub` delivery since its own mark with the refs it newly carries, as the tech lead's read does (AFK-11124)", async () => {
    const w = await seeded();
    const lead = await read(w.product.id, { since: ago(120) }, w.deps);
    await w.store.moveSweepMark("ops_manager", w.product.id, ago(120));
    const ops = JSON.parse(await readSweep(w.product.id, { since: null, ref: null, role: "ops_manager" }, w.deps)) as SweepAnswer;
    expect(ops.hubDeliveries.map((d) => [d.id, d.refs])).toEqual([["hub-1", [w.first.ref]]]);
    expect(ops.hubDeliveries).toEqual(lead.hubDeliveries);
    expect(await w.store.sweepMark("tech_lead", w.product.id)).toBe(lead.to);
  });

  it("writes no document", async () => {
    const w = await seeded();
    const before = await w.store.sweepDocs(w.product.id);
    await read(w.product.id, { since: ago(120) }, w.deps);
    expect(await w.store.sweepDocs(w.product.id)).toEqual(before);
  });

  it("is the tool's run, as served", async () => {
    const w = await seeded();
    const [tool] = sweepTools(w.product.id, w.deps) as unknown as [{ name: string; run(args: object): Promise<string> }];
    expect(tool.name).toBe("read_sweep");
    const a = JSON.parse(await tool.run({ since: ago(120) })) as SweepAnswer;
    expect(a.landings).toHaveLength(2);
  });
});
