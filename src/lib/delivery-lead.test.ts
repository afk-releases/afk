import { afterEach, describe, expect, it, vi } from "vitest";
import { filerReach } from "@/lib/filer-reach";
import { createClient } from "@/lib/store/bound/clients";
import { listUpkeepScores, recordUpkeepScores, deliveryLeadEvents, getDeliveryLeadState, listStaleAsks, listUpkeepOrders, recordStaleAsks } from "@/lib/store/bound/delivery-lead";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { addJourney } from "@/lib/store/bound/journeys";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, getTodo, reopenHeldFinding, todoClosers, setProductRole, setTodoIncident, setTodoOnActivity, setTodoAcceptance, setTodoAwait, setTodoRest, setTodoReading } from "@/lib/store/bound/products";
import { explorationsAmong, setUpkeepPosition } from "@/lib/store/bound/roadmap";
import { createSession, appendSessionEvent, setSessionCliId } from "@/lib/store/bound/sessions";
import { appendTodoBody, createTodo, createTodoWith, setTodoState } from "@/lib/store/bound/todo-writes";
import { todoHistoryPage } from "@/lib/store/bound/todo-history";
import type { StaleAsk, UpkeepLikelihood } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import type { RoleWakeResult } from "./domain/sessions";
import type { ListedTodo, TodoWait } from "./domain/todos";
import { STALE_AFTER_MS } from "./domain/delivery-chains";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import {
  acceptedStandard,
  deadFilerWhy,
  deliveryLeadDay,
  filersAskedToday,
  staleTodos,
  stuckChains,
  stuckPark,
  stuckWait,
  type StuckWorld,
} from "./delivery-lead";
import type { ParkFacts } from "./park-stuck-types";
import { readOrders } from "./order-read";
import { UPKEEP } from "./order";
import { fileFirstDraft, settlePendingAmendment } from "./amendments";
import { DELIVERY_LEAD_DAY_MS, DELIVERY_LEAD_EVENT_MS, expireUpkeep, holdScoredUpkeep, tickProduct, type DeliveryLeadWorld } from "./delivery-lead-sweep";
import { DELIVERY_LEAD_ASKED_FOR_TASK, DELIVERY_LEAD_DRAFT_TASK, DELIVERY_LEAD_LIKELIHOOD_TASK, filerAskMessage } from "./wakes";
import { FLOOR_ANY_LIKELIHOOD, FLOOR_SECTION, UPKEEP_EXPIRY_CLOSER, UPKEEP_EXPIRY_MS } from "./upkeep-weigh";
import { FILING_FLOOR_CLOSER, HELD_FINDING_CLOSERS } from "./filing-floor";
import { answerStale, askedForOf, deliveryLeadTools } from "./tools/delivery-lead";
import { answerQuestionsTools, type SessionHooks } from "./tools/exploration";
import { ROLE_COPY } from "./role-copy";
import type { HarnessTool } from "./harness-tool";

let n = 0;

async function leadProduct(): Promise<Product> {
  const p = await createProduct(`Delivery ${++n} ${Math.random().toString(36).slice(2)}`);
  return await setProductRole(p.id, "delivery_lead", true);
}

async function accept(productId: string, content = "1. The line first."): Promise<void> {
  const doc = await createDoc({ productId, roleJob: "delivery_lead" }, "Balance standard", content);
  await setDocAccepted(doc.id, true);
}

/** An accepted standard carrying the likelihood amendment (AFK-2930), its floor at rare or unseen as first filed. */
async function acceptWeighing(productId: string): Promise<void> {
  await accept(productId, `## 1. Tiers\n\n1. The line first.\n\n${FLOOR_SECTION.replace("## ", "## 5. ").replace(FLOOR_ANY_LIKELIHOOD, "tier 6 or 7 at rare or unseen")}`);
}

/** An accepted standard whose floor reads the lead's score at any likelihood (AFK-7258). */
async function acceptScoreFloor(productId: string): Promise<void> {
  await accept(productId, `## 1. Tiers\n\n1. The line first.\n\n${FLOOR_SECTION.replace("## ", "## 4. ")}`);
}

/** A Do on a todo of its own, with a conversation to resume: what files upkeep. */
async function aDo(productId: string) {
  const host = await createTodo(productId, `Host ${++n}`, { creator: "agent", sessionId: null });
  const row = await createSession("todo", host.id, "Do", "do");
  await setSessionCliId(row.id, `cli-${row.id}`);
  return row;
}

/** `askFiler` as it is where the filer is reached: the asks recorded against it, and the message sent. */
function reaches() {
  return vi.spyOn(filerReach, "askFiler").mockImplementation(async (filer, _asker, _items, record) => {
    await record(filer);
    return filer;
  });
}

async function call(tools: HarnessTool[], name: string, args: object): Promise<string> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const out = await tool.run(args as never);
  return typeof out === "string" ? out : JSON.stringify(out);
}

function world(results: RoleWakeResult[] = []) {
  const woken: { productId: string; label: string; task: string }[] = [];
  const told: { productId: string; key: string; task: string }[] = [];
  const undos = new Map<string, () => Promise<void>>();
  const w: DeliveryLeadWorld = {
    wake: async (productId, label, task) => {
      woken.push({ productId, label, task });
      return results.shift() ?? { ok: true, sessionId: `lead-${woken.length}` };
    },
    ifStartFails: (sessionId, undo) => void undos.set(sessionId, undo),
    tell: async (productId, key, task) => void told.push({ productId, key, task }),
  };
  /** The session `n`th woken fails to start. */
  const startFails = async (n: number) => await undos.get(`lead-${n}`)!();
  return { w, woken, told, startFails };
}

afterEach(() => vi.restoreAllMocks());

describe("the sweep", () => {
  it("wakes the role to draft its standard, then once a day, then not again for a day", async () => {
    const product = await leadProduct();
    const { w, woken } = world();
    const now = new Date();
    expect(await tickProduct(product, now, w)).toBe("drafting");
    expect(woken[0].task).toBe(DELIVERY_LEAD_DRAFT_TASK);
    expect(await tickProduct(product, new Date(now.getTime() + 60_000), w)).toBeNull();

    await accept(product.id);
    expect(await tickProduct(product, new Date(now.getTime() + 120_000), w)).toBe("daily");
    expect(await tickProduct(product, new Date(now.getTime() + 180_000), w)).toBeNull();
  });

  /* AFK-3547: its first draft waits in the Inbox, and a person moves it next. */
  it("doesn't wake the role to draft while a first draft waits on an open trust todo, answered or not", async () => {
    const product = await leadProduct();
    const { w, woken } = world();
    const { trust, amendment } = await fileFirstDraft({ productId: product.id, document: "delivery_lead", sessionId: null, content: "1. The line first." });
    expect(await tickProduct(product, new Date(), w)).toBeNull();
    await settlePendingAmendment(amendment.id, "rejected", "not yet", null);
    expect(await tickProduct(product, new Date(), w)).toBeNull();
    expect(woken).toEqual([]);
    await setTodoState(BY_PLATFORM, trust.id, "closed", "wont_do");
    expect(await tickProduct(product, new Date(), w)).toBe("drafting");
  });

  it("wakes at once on an incident, hourly at most on other events, and not at all with none", async () => {
    const product = await leadProduct();
    await accept(product.id);
    const { w, woken } = world();
    // Upkeep's order can start something, so what is filed is no dry upkeep to wake for at once (AFK-1422):
    // since AFK-3591 a todo nobody recorded filing is upkeep too.
    await setUpkeepPosition(BY_PLATFORM, (await createTodo(product.id, "Ordered", { creator: "agent", sessionId: null })).id, "end");
    // The store stamps real times, so the daily run is put five hours back.
    const t0 = Date.now();
    expect(await tickProduct(product, new Date(t0 - 5 * 3_600_000), w)).toBe("daily");

    // Something filed after the daily run: an event wake, then nothing within the hour.
    await createTodo(product.id, "Filed after", { creator: "agent", sessionId: null });
    const t1 = Date.now() + 1;
    expect(await tickProduct(product, new Date(t1), w)).toBe("events");
    // The ordered one too: the daily run is stamped five hours back.
    expect(woken.at(-1)!.task).toContain("2 todos filed");
    await new Promise((r) => setTimeout(r, 5));
    await createTodo(product.id, "Filed again", { creator: "agent", sessionId: null });
    expect(await tickProduct(product, new Date(Date.now() + 60_000), w)).toBeNull();

    // An incident does not wait for the hour.
    const incident = await createTodo(product.id, "Landings stuck", { creator: "agent", sessionId: null });
    await setTodoIncident(BY_PLATFORM, incident.id, "every landing waits on an evicted pod");
    expect(await tickProduct(product, new Date(Date.now() + 120_000), w)).toBe("events");
    expect(woken.at(-1)!.label).toBe("Incident");
  });

  it("puts its stamps back where a wake's session never comes up, so the next tick wakes it with the same events (AFK-2569)", async () => {
    const product = await leadProduct();
    await accept(product.id);
    const { w, woken, startFails } = world();
    expect(await tickProduct(product, new Date(Date.now() - 5 * 3_600_000), w)).toBe("daily");
    const before = await getDeliveryLeadState(product.id);

    await createTodo(product.id, "Filed before the failed wake", { creator: "agent", sessionId: null });
    const t1 = Date.now() + 1;
    expect(await tickProduct(product, new Date(t1), w)).toBe("events");
    expect((await getDeliveryLeadState(product.id))!.seenAt).toBe(new Date(t1).toISOString());

    await startFails(woken.length);
    expect(await getDeliveryLeadState(product.id)).toEqual(before);
    expect(await tickProduct(product, new Date(t1 + 60_000), w)).toBe("events");
    expect(woken.at(-1)!.task).toContain("1 todo filed");
  });

  it("leaves a later wake's stamp standing where an earlier wake's session fails after it (AFK-2569)", async () => {
    const product = await leadProduct();
    await accept(product.id);
    const { w, woken, startFails } = world();
    const t0 = Date.now() - 5 * 3_600_000;
    expect(await tickProduct(product, new Date(t0), w)).toBe("daily");
    expect(await tickProduct(product, new Date(t0 + DELIVERY_LEAD_DAY_MS), w)).toBe("daily");
    const later = await getDeliveryLeadState(product.id);
    await startFails(woken.length - 1);
    expect(await getDeliveryLeadState(product.id)).toEqual(later);
  });

  it("wakes at the next tick on upkeep filed while its order can start nothing, never on what it has seen (AFK-1422)", async () => {
    const product = await leadProduct();
    await accept(product.id);
    const filer = await aDo(product.id);
    const { w, woken } = world();
    expect(await tickProduct(product, new Date(Date.now() - 5 * 3_600_000), w)).toBe("daily");

    // The order's only todo goes on Activity: an event wake, and the order is dry.
    const ordered = await createTodo(product.id, "Ordered", { creator: "agent", sessionId: filer.id });
    await setUpkeepPosition(BY_PLATFORM, ordered.id, "end");
    await setTodoOnActivity(BY_PLATFORM, ordered.id, true);
    expect(await tickProduct(product, new Date(Date.now() + 1), w)).toBe("events");

    // A loose end filed inside the hour wakes it at once.
    await new Promise((r) => setTimeout(r, 5));
    await createTodo(product.id, "Loose end", { creator: "agent", sessionId: filer.id });
    expect(await tickProduct(product, new Date(Date.now() + 60_000), w)).toBe("events");
    expect(woken.at(-1)!.label).toBe("Upkeep ran dry");
    expect(woken.at(-1)!.task).toContain("upkeep's order has nothing left that can start");

    // Left out on purpose and filed before it looked: still dry, but nothing new.
    expect(await tickProduct(product, new Date(Date.now() + 120_000), w)).toBeNull();
  });

  it("wakes hourly at most on filings while upkeep's order can still start something", async () => {
    const product = await leadProduct();
    await accept(product.id);
    const filer = await aDo(product.id);
    const { w } = world();
    expect(await tickProduct(product, new Date(Date.now() - 5 * 3_600_000), w)).toBe("daily");
    const ordered = await createTodo(product.id, "Ordered", { creator: "agent", sessionId: filer.id });
    await setUpkeepPosition(BY_PLATFORM, ordered.id, "end");
    expect(await tickProduct(product, new Date(Date.now() + 1), w)).toBe("events");
    await new Promise((r) => setTimeout(r, 5));
    await createTodo(product.id, "Loose end", { creator: "agent", sessionId: filer.id });
    expect(await tickProduct(product, new Date(Date.now() + 60_000), w)).toBeNull();
  });

  it("counts a tick a hair short of the hour, or of the day, as due (AFK-1422)", async () => {
    const product = await leadProduct();
    await accept(product.id);
    const { w } = world();
    const t0 = Date.now() - 3 * 3_600_000;
    expect(await tickProduct(product, new Date(t0), w)).toBe("daily");
    await createTodo(product.id, "Filed", { creator: "agent", sessionId: null });
    const wake = Date.now() + 1;
    expect(await tickProduct(product, new Date(wake), w)).toBe("events");
    await new Promise((r) => setTimeout(r, 5));
    await createTodo(product.id, "Filed again", { creator: "agent", sessionId: null });
    expect(await tickProduct(product, new Date(wake + DELIVERY_LEAD_EVENT_MS - 100), w)).toBe("events");
    expect(await tickProduct(product, new Date(t0 + DELIVERY_LEAD_DAY_MS - 5), w)).toBe("daily");
  });

  it("stamps nothing when the wake is refused, so the next tick tries again", async () => {
    const product = await leadProduct();
    const { w } = world([{ ok: false, reason: "already-live" }]);
    expect(await tickProduct(product, new Date(), w)).toBeNull();
    expect((await getDeliveryLeadState(product.id))?.draftedAt ?? null).toBeNull();
    expect(await tickProduct(product, new Date(), w)).toBe("drafting");
  });

  it("counts an epic delivered when its last open member on the product closes (AFK-1316)", async () => {
    const product = await leadProduct();
    const since = new Date(Date.now() - 1000).toISOString();
    const epic = await createEpic({ productId: product.id, title: "Two parts" });
    const [a, b] = [await createTodo(product.id, "a", { creator: "agent", sessionId: null }), await createTodo(product.id, "b", { creator: "agent", sessionId: null })];
    for (const t of [a, b]) await setTodoEpic(BY_PLATFORM, t.id, epic.id);
    await setTodoState(BY_PLATFORM, a.id, "closed", "done");
    expect((await deliveryLeadEvents(product.id, since)).delivered).toBe(0);
    await setTodoState(BY_PLATFORM, b.id, "closed", "wont_do");
    expect((await deliveryLeadEvents(product.id, since)).delivered).toBe(1);
    // Read from after the close, it happened before: nothing new.
    expect((await deliveryLeadEvents(product.id, new Date(Date.now() + 1000).toISOString())).delivered).toBe(0);
  });

  it("does nothing on a product with the role off", async () => {
    const p = await createProduct(`Off ${++n}`);
    const { w, woken } = world();
    expect(await tickProduct(p, new Date(), w)).toBeNull();
    expect(woken).toHaveLength(0);
  });
});

describe("staleness", () => {
  const todo = (over: Partial<ListedTodo>): ListedTodo =>
    ({
      id: `t${++n}`,
      ref: `T-${n}`,
      state: "open",
      hold: null,
      onActivityAt: null,
      stoppedAt: null,
      stoppedBy: null,
      icedAt: null,
      surfacesOn: null,
      awaits: null,
      awaitSetAt: null,
      awaitRecheckOn: null,
      awaitLiftedAt: null,
      incidentAt: null,
      updatedAt: "2026-09-01T00:00:00.000Z",
      rankedAt: "2026-09-01T00:00:00.000Z",
      ...over,
    }) as ListedTodo;
  const now = new Date("2026-10-18T00:00:00.000Z");

  it("asks about a todo unmoved for two weeks, never one moved since, on Activity, or already out with its filer", () => {
    const old = todo({});
    const moved = todo({ rankedAt: new Date(now.getTime() - STALE_AFTER_MS / 2).toISOString() });
    const busy = todo({ onActivityAt: "2026-10-17T00:00:00.000Z" });
    const out = todo({});
    const asked = { todoId: out.id, answeredAt: null } as StaleAsk;
    expect(staleTodos([old, moved, busy, out], [asked], now).map((t) => t.id)).toEqual([old.id]);
  });

  it("counts an answer as a move, so an answered todo rests another two weeks", () => {
    const t = todo({});
    const answered = { todoId: t.id, answeredAt: "2026-10-10T00:00:00.000Z" } as StaleAsk;
    expect(staleTodos([t], [answered], now)).toEqual([]);
  });

  it("counts one daily batch per filer on London's day, incidents apart", () => {
    const at = "2026-10-17T23:30:00.000Z"; // 00:30 on the 18th in London
    const asks = [
      { filerSessionId: "a", kind: "stale", askedAt: at },
      { filerSessionId: "b", kind: "incident", askedAt: at },
    ] as StaleAsk[];
    expect([...filersAskedToday(asks, now)]).toEqual(["a"]);
  });

  it("tells the filer what it is asked and how to answer", () => {
    const message = filerAskMessage("AFK-9", [{ ref: "AFK-1", title: "Old", kind: "stale", why: "unmoved since September" }]);
    expect(message).toContain("AFK-1");
    expect(message).toContain("answer_stale");
    expect(message).toContain("changes nothing on your behalf");
    expect(message).not.toContain("can't write");
  });

  it("tells a filer that can't write a todo to answer it as it stands, with the act in the line (AFK-5068)", () => {
    const message = filerAskMessage("AFK-9", [{ ref: "AFK-1", title: "Old", kind: "stale", why: "unmoved", cantWrite: true, cantRead: true }]);
    expect(message).toContain("AFK-1 \"Old\": does it still apply? unmoved (you can neither read nor write it)");
    expect(message).toMatch(/read_todo, close_todo, edit_todo and update_todo are refused on it/);
    expect(message).toMatch(/from your own record of what you filed/);
    expect(message).toMatch(/The Delivery lead makes that act and records it as your answer/);
  });
});

/*
 * AFK-1537. Blocked work nothing is moving: down each blocked todo's needs
 * to what finally holds it, one item per leaf.
 */
describe("stuck chains", () => {
  let k = 0;
  const now = new Date("2026-10-19T12:00:00.000Z");
  const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 3_600_000).toISOString();
  const todo = (over: Partial<ListedTodo> = {}): ListedTodo =>
    ({
      id: `s${++k}`,
      ref: `S-${k}`,
      title: `Todo ${k}`,
      productId: "here",
      state: "open",
      outcome: null,
      creatorSessionId: "filer",
      createdAt: daysAgo(30),
      hold: null,
      onActivityAt: null,
      stoppedAt: null,
      icedAt: null,
      surfacesOn: null,
      awaits: null,
      awaitSetAt: null,
      awaitRecheckOn: null,
      updatedAt: daysAgo(30),
      handedBackAt: null,
      sentBackAt: null,
      askRaisedAt: null,
      clickOp: null,
      readinessAskedAt: null,
      readinessCheckedAt: null,
      ...over,
    }) as ListedTodo;
  const written = { kind: "written", condition: "the user says so" } as const;
  const install = { kind: "install", commit: "b42c2dd" } as const;
  const run = (todos: ListedTodo[], over: Partial<StuckWorld> = {}) =>
    stuckChains({
      todos,
      needs: new Map(),
      inOrder: new Set(),
      readable: (id) => id === "here",
      unorderedUpkeep: new Set(),
      asks: [],
      now,
      ...over,
    });
  const said = (items: ReturnType<typeof run>) => items.map((i) => [i.todo.ref, i.kind, i.leaf.ref, i.holds.map((h) => h.ref)]);

  it("counts a written wait with no re-check date at once, a machine wait after a week, and a dated one once its day has passed", () => {
    expect(stuckWait(todo({ awaits: written, awaitSetAt: daysAgo(0) }), now)).toMatch(/written in prose, with no re-check date/);
    expect(stuckWait(todo({ awaits: install, awaitSetAt: daysAgo(2) }), now)).toBeNull();
    expect(stuckWait(todo({ awaits: install, awaitSetAt: daysAgo(8) }), now)).toMatch(/over a week ago/);
    expect(stuckWait(todo({ awaits: written, awaitRecheckOn: "2026-10-19" }), now)).toBeNull();
    expect(stuckWait(todo({ awaits: install, awaitSetAt: daysAgo(30), awaitRecheckOn: "2026-10-25" }), now)).toBeNull();
    expect(stuckWait(todo({ awaits: written, awaitRecheckOn: "2026-10-18" }), now)).toMatch(/re-check date on its wait, 2026-10-18, has passed/);
    expect(stuckWait(todo(), now)).toBeNull();
  });

  it("lists a stuck wait on its own todo, marking an install a person's act", () => {
    const stale = todo({ awaits: install, awaitSetAt: daysAgo(8) });
    const fresh = todo({ awaits: install, awaitSetAt: daysAgo(1) });
    const [item, ...rest] = run([stale, fresh]);
    expect(rest).toEqual([]);
    expect([item.todo.ref, item.kind, item.leaf.ref, item.personsAct]).toEqual([stale.ref, "wait", stale.ref, true]);
  });

  it("marks a stuck Backlog wait a person's act as WAIT_KINDS does, an install's included", () => {
    const installed = todo({ awaits: install, awaitSetAt: daysAgo(8) });
    const checked = todo({ awaits: { kind: "check", check: { kind: "credential", scope: "product", name: "STRIPE_TEST_KEY" } }, awaitSetAt: daysAgo(8) });
    const prose = todo({ awaits: written, awaitSetAt: daysAgo(0) });
    const marked = new Map(run([installed, checked, prose]).map((i) => [i.todo.ref, [i.kind, i.personsAct]]));
    expect(marked.get(installed.ref)).toEqual(["wait", true]);
    expect(marked.get(checked.ref)).toEqual(["wait", false]);
    expect(marked.get(prose.ref)).toEqual(["wait", false]);
  });

  it("lists at once, ahead of a re-check date still to come, a Backlog install wait the await sweep found nothing will lift, as no person's act (AFK-11130)", () => {
    const why = "cffafb18 is the id of a release build of afk, not an afk commit: that build carries afk 7c35103, so no install of afk will ever carry it: wait on install 7c35103 instead";
    const never = todo({ awaits: { kind: "install", commit: "cffafb18", impossible: why }, awaitSetAt: daysAgo(0), awaitRecheckOn: "2099-01-01" });
    const fresh = todo({ awaits: install, awaitSetAt: daysAgo(0), awaitRecheckOn: "2099-01-01" });
    expect(stuckWait(never, now)).toBe(why);
    expect(stuckWait(fresh, now)).toBeNull();
    expect(run([never, fresh]).map((i) => [i.todo.ref, i.kind, i.why, i.personsAct])).toEqual([[never.ref, "wait", why, false]]);
  });

  it("lists a need on won't-do work, on iced work, and on work nothing will start, on the todo carrying the need", () => {
    const dropped = todo({ state: "closed", outcome: "wont_do" });
    const iced = todo({ icedAt: daysAgo(3) });
    const unplaced = todo();
    const stopped = todo({ stoppedAt: daysAgo(2) });
    const placed = todo();
    const live = todo({ onActivityAt: daysAgo(0) });
    const ask = todo({ hold: "ask" });
    const later = todo({ surfacesOn: "2026-11-01" });
    const a = todo();
    const b = todo();
    const c = todo();
    const d = todo();
    const e = todo();
    const needs = new Map([
      [a.id, [dropped]],
      [b.id, [iced]],
      [c.id, [unplaced]],
      [d.id, [stopped]],
      [e.id, [placed, live, ask, later]],
    ]);
    const items = run([a, b, c, d, e], { needs, inOrder: new Set([placed.id, stopped.id]), unorderedUpkeep: new Set([unplaced.id]) });
    expect(said(items)).toEqual([
      [a.ref, "wont_do", dropped.ref, []],
      [b.ref, "iced", iced.ref, []],
      [c.ref, "unstarted", unplaced.ref, []],
      [d.ref, "unstarted", stopped.ref, []],
    ]);
    expect(items.find((i) => i.leaf.id === unplaced.id)!.orderable).toBe(true);
    expect(items.find((i) => i.leaf.id === stopped.id)!.why).toMatch(/a person stopped/);
  });

  it("follows a chain two needs deep to its leaf, and lists it once with what it holds", () => {
    const leaf = todo({ awaits: written, awaitSetAt: daysAgo(1) });
    const middle = todo();
    const top = todo();
    const needs = new Map([
      [top.id, [middle]],
      [middle.id, [leaf]],
    ]);
    const items = run([top, middle, leaf], { needs, inOrder: new Set([middle.id, leaf.id]) });
    expect(said(items)).toEqual([[leaf.ref, "wait", leaf.ref, [top.ref, middle.ref]]]);
  });

  it("lists nothing behind a chain still moving, or from a todo in somebody's hands", () => {
    const placed = todo();
    const waiting = todo({ awaits: install, awaitSetAt: daysAgo(1) });
    const a = todo();
    const b = todo();
    const busy = todo({ onActivityAt: daysAgo(0), awaits: written });
    const iced = todo({ icedAt: daysAgo(1), awaits: written });
    const needs = new Map([
      [a.id, [placed]],
      [b.id, [waiting]],
    ]);
    expect(run([a, b, waiting, busy, iced], { needs, inOrder: new Set([placed.id, waiting.id]) })).toEqual([]);
  });

  it("is quiet for a week after its filer answers, and while an ask about it is out", () => {
    const t = todo({ awaits: written, awaitSetAt: daysAgo(20) });
    const ask = (answeredAt: string | null) => ({ todoId: t.id, kind: "stuck", answeredAt }) as StaleAsk;
    expect(run([t], { asks: [ask(daysAgo(3))] })).toEqual([]);
    expect(run([t], { asks: [ask(null)] })).toEqual([]);
    expect(run([t], { asks: [ask(daysAgo(8))] }).map((i) => i.todo.ref)).toEqual([t.ref]);
  });

  // AFK-1576: a hold whose next move is the ops manager's, not the user's.
  it("lists a hold whose next move is the ops manager's on the hold itself, after two days unmoved", () => {
    const sentBack = todo({ hold: "ask", creatorSessionId: "ops", sentBackAt: daysAgo(3), updatedAt: daysAgo(3) });
    const handedBack = todo({ creatorSessionId: "ops", handedBackAt: daysAgo(4), updatedAt: daysAgo(4), readinessAskedAt: daysAgo(4) });
    const trust = todo({ hold: "trust", creatorSessionId: "ops", updatedAt: daysAgo(10) });
    const a = todo();
    const b = todo();
    const c = todo();
    const needs = new Map([
      [a.id, [sentBack]],
      [b.id, [handedBack]],
      [c.id, [trust, sentBack]],
    ]);
    const items = run([a, b, c], { needs, inOrder: new Set([handedBack.id]), owedSince: new Map([[trust.id, daysAgo(5)]]) });
    expect(said(items)).toEqual([
      [sentBack.ref, "hold", sentBack.ref, [a.ref, c.ref]],
      [handedBack.ref, "hold", handedBack.ref, [b.ref]],
      [trust.ref, "hold", trust.ref, [c.ref]],
    ]);
    expect(items.map((i) => i.todo.creatorSessionId)).toEqual(["ops", "ops", "ops"]);
    expect(items[0].why).toMatch(/sent back/);
    expect(items[1].why).toMatch(/handed back as work, waiting on the ops manager's readiness check/);
    expect(items[2].why).toMatch(/accepted, and the ops manager has not closed it/);
  });

  it("leaves out a hold waiting on the user, and one the ops manager moved within two days", () => {
    const steps = todo({ hold: "ask", askRaisedAt: daysAgo(10) });
    const raised = todo({ hold: "ask", sentBackAt: daysAgo(10), askRaisedAt: daysAgo(9) });
    const accept = todo({ hold: "trust" });
    const freshSend = todo({ hold: "ask", sentBackAt: daysAgo(1), updatedAt: daysAgo(1) });
    const edited = todo({ hold: "trust", updatedAt: daysAgo(1) });
    const readied = todo({ handedBackAt: daysAgo(5), readinessAskedAt: daysAgo(5), readinessCheckedAt: daysAgo(4) });
    const elsewhere = todo({ productId: "sibling", hold: "ask", sentBackAt: daysAgo(10) });
    const a = todo();
    const needs = new Map([[a.id, [steps, raised, accept, freshSend, edited, readied, elsewhere]]]);
    const owedSince = new Map([[edited.id, daysAgo(6)]]);
    expect(run([a], { needs, inOrder: new Set([readied.id]), owedSince, readable: () => true })).toEqual([]);
  });

  it("counts a handed-back ask nothing placed as work nothing will start, on the todo carrying the need", () => {
    const handedBack = todo({ handedBackAt: daysAgo(4), updatedAt: daysAgo(4) });
    const a = todo();
    expect(said(run([a], { needs: new Map([[a.id, [handedBack]]]) }))).toEqual([[a.ref, "unstarted", handedBack.ref, []]]);
  });

  it("counts only won't-do and iced across into a product whose order it can't read", () => {
    const theirs = todo({ productId: "elsewhere" });
    const theirsDropped = todo({ productId: "elsewhere", state: "closed", outcome: "wont_do" });
    const a = todo();
    const b = todo();
    const needs = new Map([
      [a.id, [theirs]],
      [b.id, [theirsDropped]],
    ]);
    expect(said(run([a, b], { needs }))).toEqual([[b.ref, "wont_do", theirsDropped.ref, []]]);
  });

  // AFK-1924: parked and resting cards on Activity.
  const park = (over: Partial<ParkFacts> = {}): ParkFacts => ({
    live: false,
    out: { heldFor: [], untold: 0 },
    restSince: null,
    waitSetAt: null,
    deliveryGone: null,
    healthNever: null,
    originGone: null,
    installNever: null,
    rolesOn: [],
    guardrailOwed: false,
    ...over,
  });
  const ahead = (d: number) => new Date(now.getTime() + d * 24 * 3_600_000).toISOString();

  it("counts a rest or a met wait a day past that never revived, and a run of rests a week old, but not while a need holds it", () => {
    const why = (t: Parameters<typeof stuckPark>[0], f: ParkFacts, needHeld = false, held = false) => stuckPark(t, f, needHeld, now, held)?.why ?? null;
    expect(why({ restAt: daysAgo(2), waitMetAt: null }, park())).toMatch(/came over a day ago, and its Do was never revived/);
    expect(why({ restAt: daysAgo(0.5), waitMetAt: null }, park())).toBeNull();
    expect(why({ restAt: null, waitMetAt: daysAgo(2) }, park())).toMatch(/its wait was met on .*, over a day ago/);
    expect(why({ restAt: daysAgo(2), waitMetAt: null }, park(), false, true)).toBeNull();
    expect(why({ restAt: ahead(2), waitMetAt: null }, park({ restSince: daysAgo(8) }))).toMatch(/rested since .*, over a week, on a reason written in prose/);
    expect(why({ restAt: ahead(2), waitMetAt: null }, park({ restSince: daysAgo(6) }))).toBeNull();
    expect(why({ restAt: ahead(2), waitMetAt: null }, park({ restSince: null }))).toBeNull();
    expect(why({ restAt: daysAgo(2), waitMetAt: null }, park(), true)).toBeNull();
    expect(why({ restAt: daysAgo(2), waitMetAt: null }, park({ live: true }))).toBeNull();
  });

  // AFK-2247's waits, which a parked Do shares with the Backlog.
  it("judges a parked Do's install, check or written wait by its re-check date, or with none by its age, marking a person's act", () => {
    const judged = (waitOn: TodoWait, f: ParkFacts = park()) => stuckPark({ restAt: null, waitMetAt: null, waitOn }, f, false, now);
    expect(judged({ kind: "written", condition: "Google grants the quota", recheckOn: "2026-10-18" })).toMatchObject({
      why: "the re-check date on its wait, 2026-10-18, has passed",
      personsAct: false,
    });
    expect(judged({ kind: "written", condition: "Google grants the quota", recheckOn: "2026-10-19" })).toBeNull();
    expect(judged({ kind: "written", condition: "Google grants the quota" })!.why).toMatch(/written in prose, with no re-check date/);
    expect(judged({ kind: "install", commit: "b42c2dd", recheckOn: "2026-10-18" })).toMatchObject({ personsAct: true });
    expect(judged({ kind: "install", commit: "b42c2dd" }, park({ waitSetAt: null }))).toBeNull();
    expect(judged({ kind: "check", check: { kind: "key_vault_secret", vault: "kv", secret: "s" } }, park({ waitSetAt: daysAgo(8) }))).toMatchObject({
      personsAct: false,
    });
    // A Do's is listed as a person's act, so its filer asks the ops manager.
    const installing = todo({ onActivityAt: daysAgo(10), waitOn: { kind: "install", commit: "b42c2dd" } });
    const [item] = run([installing], { parks: new Map([[installing.id, park({ waitSetAt: daysAgo(9) })]]) });
    expect([item.kind, item.personsAct]).toEqual(["park", true]);
  });

  it("asks once per wait: not about a park the park sweep surfaced once it was stuck, but about one stuck since", () => {
    const surfacedAfter = todo({ onActivityAt: daysAgo(20), restAt: ahead(1), parkSurfacedAt: daysAgo(1) });
    const surfacedBefore = todo({ onActivityAt: daysAgo(20), restAt: ahead(1), parkSurfacedAt: daysAgo(9) });
    const overdue = todo({ onActivityAt: daysAgo(5), restAt: daysAgo(3), parkSurfacedAt: daysAgo(4) });
    const parks = new Map([
      [surfacedAfter.id, park({ restSince: daysAgo(10) })],
      [surfacedBefore.id, park({ restSince: daysAgo(10) })],
      [overdue.id, park()],
    ]);
    expect(said(run([surfacedAfter, surfacedBefore, overdue], { parks }))).toEqual([[surfacedBefore.ref, "park", surfacedBefore.ref, []]]);
    // A re-check date that passed after the park was surfaced is asked about.
    const dated = todo({ onActivityAt: daysAgo(5), waitOn: { kind: "written", condition: "Google grants the quota", recheckOn: "2026-10-17" }, parkSurfacedAt: daysAgo(4) });
    const datedLate = todo({ onActivityAt: daysAgo(5), waitOn: { kind: "written", condition: "Google grants the quota", recheckOn: "2026-10-17" }, parkSurfacedAt: daysAgo(1) });
    expect(said(run([dated, datedLate], { parks: new Map([[dated.id, park()], [datedLate.id, park()]]) }))).toEqual([[dated.ref, "park", dated.ref, []]]);
  });

  it("walks a parked card on Activity: its stuck park, and a need of it closed as won't do", () => {
    const overdue = todo({ onActivityAt: daysAgo(5), restAt: daysAgo(2) });
    const old = todo({ onActivityAt: daysAgo(20), restAt: ahead(1) });
    const dropped = todo({ state: "closed", outcome: "wont_do" });
    const waitsOnDropped = todo({ onActivityAt: daysAgo(3) });
    const working = todo({ onActivityAt: daysAgo(1), restAt: daysAgo(2) });
    const surfaced = todo({ onActivityAt: daysAgo(5), restAt: daysAgo(2), parkSurfacedAt: daysAgo(1) });
    const parks = new Map([
      [overdue.id, park()],
      [old.id, park({ restSince: daysAgo(10) })],
      [waitsOnDropped.id, park()],
      [working.id, park({ live: true })],
      [surfaced.id, park()],
    ]);
    const needs = new Map([[waitsOnDropped.id, [dropped]]]);
    const items = run([overdue, old, waitsOnDropped, working, surfaced], { parks, needs });
    expect(said(items).sort()).toEqual(
      [
        [overdue.ref, "park", overdue.ref, []],
        [old.ref, "park", old.ref, []],
        [waitsOnDropped.ref, "wont_do", dropped.ref, []],
      ].sort(),
    );
    // Without what is read of Activity, nothing there is walked, as before.
    expect(run([overdue, old, waitsOnDropped])).toEqual([]);
  });

  it("follows a need into a parked card on Activity, listing what it holds, and walks its needs instead of a rest they hold", () => {
    const resting = todo({ onActivityAt: daysAgo(4), restAt: daysAgo(2) });
    const top = todo();
    const held = todo({ onActivityAt: daysAgo(4), restAt: daysAgo(2) });
    const unplaced = todo();
    const needs = new Map([
      [top.id, [resting]],
      [held.id, [unplaced]],
    ]);
    const parks = new Map([
      [resting.id, park()],
      [held.id, park()],
    ]);
    expect(said(run([top, resting, held], { needs, parks, inOrder: new Set([top.id]) })).sort()).toEqual(
      [
        [resting.ref, "park", resting.ref, [top.ref]],
        [held.ref, "unstarted", unplaced.ref, []],
      ].sort(),
    );
  });

  it("follows a delivery wait on a held target, a parked Do's or a Backlog todo's, to a fix nothing will start", () => {
    const delivery = { kind: "delivery", target: "hub", repo: "afk", commit: "a".repeat(40) } as const;
    const parkedDo = todo({ onActivityAt: daysAgo(3), waitOn: delivery });
    const awaiting = todo({ awaits: delivery, awaitSetAt: daysAgo(1) });
    const placedFix = todo();
    const strandedFix = todo();
    const fixesHolding = (productId: string, target: string) => (productId === "here" && target === "hub" ? [placedFix, strandedFix] : []);
    const items = run([parkedDo, awaiting], { parks: new Map([[parkedDo.id, park()]]), fixesHolding, inOrder: new Set([placedFix.id]) });
    expect(said(items).sort()).toEqual(
      [
        [parkedDo.ref, "unstarted", strandedFix.ref, []],
        [awaiting.ref, "unstarted", strandedFix.ref, []],
      ].sort(),
    );
    expect(items[0].why).toBe(`it waits on hub, held by the fix ${strandedFix.ref} a failed release Verify filed, which is in no placed row and not in upkeep's order, so nothing will start it`);
    // A met wait, or another target, holds nothing.
    const met = todo({ onActivityAt: daysAgo(3), waitOn: delivery, waitMetAt: daysAgo(0.1) });
    const other = todo({ awaits: { ...delivery, target: "prd" }, awaitSetAt: daysAgo(1) });
    expect(run([met, other], { parks: new Map([[met.id, park()]]), fixesHolding })).toEqual([]);
  });

  it("asks a stuck todo's filer to move, re-date or close it, and to route a person's act through the ops manager", () => {
    const message = filerAskMessage("AFK-1", [{ ref: "T-1", title: "After the restart", kind: "stuck", why: "Colima's restart" }]);
    expect(message).toMatch(/will you move it, re-date it, or close it\?/);
    expect(message).toMatch(/ask the ops manager on ask_questions, kind ops/);
    expect(filerAskMessage("AFK-1", [{ ref: "T-1", title: "Old", kind: "stale", why: "old" }])).not.toMatch(/kind ops/);
  });
});

describe("its tools", () => {
  async function setUp() {
    const product = await leadProduct();
    const lead = await createSession("product", product.id, "Delivery lead", "delivery_lead");
    const filer = await aDo(product.id);
    const tools = deliveryLeadTools(product.id, lead.id);
    return { product, lead, filer, tools };
  }

  it("orders nothing and asks no one until the standard is accepted", async () => {
    const { product, filer, tools } = await setUp();
    const t = await createTodo(product.id, "A loose end", { creator: "agent", sessionId: filer.id });
    await expect(call(tools, "order_upkeep", { order: [{ ref: t.ref, why: "first" }] })).rejects.toThrow(/no accepted Balance standard/);
    await expect(call(tools, "ask_filers", { todos: [{ ref: t.ref, kind: "stale", why: "old" }] })).rejects.toThrow(/no accepted Balance standard/);
    expect(JSON.parse(await call(tools, "read_upkeep", {})).standard).toEqual({ accepted: false });
    expect(await acceptedStandard(product.id)).toBeNull();
  });

  it("writes upkeep's order with its reasons, and refuses work that is not upkeep", async () => {
    const { product, filer, tools } = await setUp();
    await accept(product.id);
    const a = await createTodo(product.id, "Debt", { creator: "agent", sessionId: filer.id });
    const b = await createTodo(product.id, "Defect", { creator: "agent", sessionId: filer.id });
    const c = await createTodo(product.id, "Already ordered", { creator: "agent", sessionId: filer.id });
    await setUpkeepPosition(BY_PLATFORM, c.id, "end");
    // In an epic, it is no upkeep, whoever filed it.
    const mine = await createTodo(product.id, "In an epic", { creator: "human", sessionId: null });
    await setTodoEpic(BY_PLATFORM, mine.id, (await createEpic({ productId: product.id, title: "An epic" })).id);
    await expect(call(tools, "order_upkeep", { order: [{ ref: mine.ref, why: "no" }] })).rejects.toThrow(/Not upkeep/);

    const out = JSON.parse(await call(tools, "order_upkeep", { order: [{ ref: b.ref, why: "a person meets it" }, { ref: a.ref, why: "debt" }] }));
    expect(out.ordered).toEqual([b.ref, a.ref]);
    const positions = await Promise.all([b, a, c].map(async (t) => (await getTodo(t.id))!.upkeepPosition));
    expect(positions).toEqual([1, 2, 3]);
    const [record] = await listUpkeepOrders(product.id, "2000-01-01T00:00:00.000Z");
    expect(record.entries.map((e) => [e.ref, e.why])).toEqual([[b.ref, "a person meets it"], [a.ref, "debt"]]);
    const read = JSON.parse(await call(tools, "read_upkeep", {}));
    expect(read.upkeep.ordered.map((t: { ref: string }) => t.ref)).toEqual([b.ref, a.ref, c.ref]);
    const day = await deliveryLeadDay(product.id);
    expect(day.order?.entries.map((e) => e.title)).toEqual(["Defect", "Debt"]);
  });

  it("asks each filer one batch a day, sends the user's todos back, and keeps the asks", async () => {
    const { product, filer, tools } = await setUp();
    await accept(product.id);
    const ask = reaches();
    const a = await createTodo(product.id, "Old one", { creator: "agent", sessionId: filer.id });
    const b = await createTodo(product.id, "Waits in prose", { creator: "agent", sessionId: filer.id });
    const nobody = await createTodo(product.id, "Nobody filed", { creator: "agent", sessionId: null });
    const out = JSON.parse(
      await call(tools, "ask_filers", {
        todos: [
          { ref: a.ref, kind: "stale", why: "unmoved since September" },
          { ref: b.ref, kind: "wait", why: "an install carrying abc123" },
          { ref: nobody.ref, kind: "stale", why: "unmoved" },
        ],
      }),
    );
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toBe(filer.id);
    expect(ask.mock.calls[0][2].map((i) => i.ref)).toEqual([a.ref, b.ref]);
    expect(out.asked).toEqual([a.ref, b.ref]);
    expect(out.forUser.map((u: { ref: string }) => u.ref)).toEqual([nobody.ref]);

    const again = JSON.parse(await call(tools, "ask_filers", { todos: [{ ref: a.ref, kind: "stale", why: "again" }] }));
    expect(again.refused).toEqual([a.ref]);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(await listStaleAsks(product.id, "2000-01-01T00:00:00.000Z")).toHaveLength(3);
  });

  /* AFK-13476: a todo afk's journey recorder filed reached the user as "nobody filed it but the recorder, so the call on it is yours". */
  it("judges a todo a part of afk filed itself, beside one nobody filed, and none of it is the user's batch", async () => {
    const { product, lead, tools } = await setUp();
    await accept(product.id);
    reaches();
    const recorded = await createTodo(product.id, "Recorder found a lost run", { creator: "agent", part: "journey_recorder" });
    const nobody = await createTodo(product.id, "Nobody filed", { creator: "agent", sessionId: null });
    // A still the still taker owes stays the user's to accept.
    const still = await createTodo(product.id, "A still wasn't taken", { creator: "agent", part: "still_taker" });
    const out = JSON.parse(
      await call(tools, "ask_filers", {
        todos: [
          { ref: recorded.ref, kind: "stale", why: "its fix landed and its live check passed" },
          { ref: nobody.ref, kind: "stale", why: "unmoved" },
          { ref: still.ref, kind: "stale", why: "unmoved" },
        ],
      }),
    );
    expect(out).toMatchObject({ asked: [], judge: [recorded.ref], judgeNext: expect.stringMatching(/A part of afk filed/), forUser: [{ ref: nobody.ref }, { ref: still.ref }] });
    expect(out.refusedForUser).toBeUndefined();

    // The lead's own answer, recorded as its role's, and named on its page as the lead.
    await setTodoState(BY_PLATFORM, recorded.id, "closed", "done");
    expect(JSON.parse(await answerStale(lead.id, recorded.ref, "no_longer", "its live check passed")).answer).toBe("no_longer");
    const day = await deliveryLeadDay(product.id);
    expect(day.asks.find((g) => g.filerSessionId === lead.id)?.todos.map((t) => t.ref)).toEqual([recorded.ref]);
    expect(day.asks.find((g) => g.filerSessionId === null)?.todos.map((t) => t.ref).sort()).toEqual([nobody.ref, still.ref].sort());
  });

  it("lists a stuck wait in read_upkeep, and asks its filer about it as `stuck` (AFK-1537)", async () => {
    const { product, filer, tools } = await setUp();
    await accept(product.id);
    const ask = reaches();
    const held = await createTodo(product.id, "Waits in prose", { creator: "agent", sessionId: filer.id });
    await setTodoAwait(BY_PLATFORM, held.id, { kind: "written", condition: "AWS serves the 5.x models" });
    const read = JSON.parse(await call(tools, "read_upkeep", {}));
    expect(read.stuck).toEqual([
      expect.objectContaining({ ref: held.ref, kind: "wait", leaf: held.ref, filer: filer.id, waits: "AWS serves the 5.x models", holds: [] }),
    ]);
    const out = JSON.parse(await call(tools, "ask_filers", { todos: [{ ref: held.ref, kind: "stuck", why: read.stuck[0].why }] }));
    expect(out.asked).toEqual([held.ref]);
    expect(ask.mock.calls[0][2]).toEqual([expect.objectContaining({ ref: held.ref, kind: "stuck" })]);
    expect(JSON.parse(await call(tools, "read_upkeep", {})).stuck).toEqual([]);
  });

  it("judges a dead filer's todo itself: none goes to the user, and its answer is the lead's own (AFK-1349)", async () => {
    const { product, lead, tools } = await setUp();
    await accept(product.id);
    // A Do with no conversation to resume, as one whose transcript expired reads.
    const host = await createTodo(product.id, "Host", { creator: "agent", sessionId: null });
    const dead = await createSession("todo", host.id, "Do", "do");
    const a = await createTodo(product.id, "Old one", { creator: "agent", sessionId: dead.id });
    const b = await createTodo(product.id, "Older one", { creator: "agent", sessionId: dead.id });
    const ask = vi.spyOn(filerReach, "askFiler");
    const out = JSON.parse(
      await call(tools, "ask_filers", {
        todos: [
          { ref: a.ref, kind: "stale", why: "old" },
          { ref: b.ref, kind: "stale", why: "old" },
        ],
      }),
    );
    expect(ask).toHaveBeenCalledTimes(1);
    expect(out.judge).toEqual([a.ref, b.ref]);
    expect(out.forUser).toBeUndefined();
    // Recorded against its filer, not put to the user.
    const asks = await listStaleAsks(product.id, "2000-01-01T00:00:00.000Z");
    expect(asks.map((x) => x.filerSessionId)).toEqual([dead.id, dead.id]);
    const read = JSON.parse(await call(tools, "read_upkeep", {}));
    expect(read.judge.map((j: { ref: string; unwoken: string }) => [j.ref, j.unwoken])).toEqual(
      expect.arrayContaining([[a.ref, "it has no conversation to resume"], [b.ref, "it has no conversation to resume"]]),
    );

    // The lead closes what is superseded before it says so, and keeps what applies.
    await expect(answerStale(lead.id, a.ref, "no_longer", "AFK-9 did it")).rejects.toThrow(/close it first/);
    await setTodoState(BY_PLATFORM, a.id, "closed", "done");
    expect(JSON.parse(await answerStale(lead.id, a.ref, "no_longer", "AFK-9 built it")).answer).toBe("no_longer");
    expect(JSON.parse(await answerStale(lead.id, b.ref, "changed", "rewritten for the Postgres store")).answer).toBe("changed");
    const answered = await listStaleAsks(product.id, "2000-01-01T00:00:00.000Z");
    expect(answered.map((x) => x.answeredBySessionId)).toEqual([lead.id, lead.id]);
    expect(JSON.parse(await call(tools, "read_upkeep", {})).judge).toEqual([]);

    // Another session still can't answer it, and the lead can't answer a live filer's.
    const stranger = await aDo(product.id);
    const c = await createTodo(product.id, "Kept", { creator: "agent", sessionId: dead.id });
    await recordStaleAsks(product.id, lead.id, [{ todoId: c.id, filerSessionId: dead.id, batch: "day:x", kind: "stale", why: "old" }]);
    await expect(answerStale(stranger.id, c.ref, "applies", "yes")).rejects.toThrow(/not you/);
    const live = await aDo(product.id);
    const d = await createTodo(product.id, "Live filer's", { creator: "agent", sessionId: live.id });
    await recordStaleAsks(product.id, lead.id, [{ todoId: d.id, filerSessionId: live.id, batch: "day:x", kind: "stale", why: "old" }]);
    await expect(answerStale(lead.id, d.ref, "applies", "yes")).rejects.toThrow(/not you/);

    const day = await deliveryLeadDay(product.id);
    const row = day.asks.find((g) => g.filerSessionId === dead.id)!;
    expect(row.unwoken).toBe(true);
    expect(row.todos.filter((t) => t.judged).map((t) => t.answer)).toEqual(expect.arrayContaining(["no_longer", "changed"]));
    expect(day.asks.find((g) => g.filerSessionId === live.id)!.unwoken).toBe(false);
  });

  it("counts an open ask whose filer failed to start after it was sent as a dead filer's (AFK-1349)", async () => {
    const { product, lead, filer, tools } = await setUp();
    await accept(product.id);
    const up = await aDo(product.id);
    const stuck = await createTodo(product.id, "Stuck since 18 Oct", { creator: "agent", sessionId: filer.id });
    const heard = await createTodo(product.id, "Heard", { creator: "agent", sessionId: up.id });
    const [s, h] = [
      ...(await recordStaleAsks(product.id, lead.id, [{ todoId: stuck.id, filerSessionId: filer.id, batch: "day:x", kind: "stale", why: "old" }])),
      ...(await recordStaleAsks(product.id, lead.id, [{ todoId: heard.id, filerSessionId: up.id, batch: "day:x", kind: "stale", why: "old" }])),
    ];
    await new Promise((r) => setTimeout(r, 5));
    // Each revive as the store keeps it: one answered "No conversation found" before any init, as on 18 Oct.
    await appendSessionEvent(filer.id, "status", { status: "starting" });
    await appendSessionEvent(filer.id, "sdk", {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 0,
      errors: ["No conversation found with session ID: c663c69b"],
    });
    await appendSessionEvent(filer.id, "status", { status: "idle" });
    await appendSessionEvent(up.id, "status", { status: "starting" });
    await appendSessionEvent(up.id, "sdk", { type: "system", subtype: "init", session_id: "cli" });
    await appendSessionEvent(up.id, "status", { status: "ended" });

    expect(await deadFilerWhy(s)).toBe("No conversation found with session ID: c663c69b");
    expect(await deadFilerWhy(h)).toBeNull();
    const read = JSON.parse(await call(tools, "read_upkeep", {}));
    expect(read.judge.map((j: { ref: string }) => j.ref)).toEqual([stuck.ref]);
    // Its filer would answer it still; the lead may, as its own.
    expect(JSON.parse(await answerStale(lead.id, stuck.ref, "applies", "still wanted")).answer).toBe("applies");
    await expect(answerStale(lead.id, heard.ref, "applies", "yes")).rejects.toThrow(/not you/);
  });

  it("records an incident still live, and asks the filer at once about one that is not, leaving its mark", async () => {
    const { product, filer, tools } = await setUp();
    await accept(product.id);
    const ask = reaches();
    const t = await createTodo(product.id, "Landings stuck", { creator: "agent", sessionId: filer.id });
    await setTodoIncident(BY_PLATFORM, t.id, "every landing waits");
    await setTodoOnActivity(BY_PLATFORM, t.id, true);
    const read = JSON.parse(await call(tools, "read_upkeep", {}));
    expect(read.incidents.map((i: { ref: string; onActivity: boolean }) => [i.ref, i.onActivity])).toEqual([[t.ref, true]]);
    expect(JSON.parse(await call(tools, "check_incident", { ref: t.ref, live: true, why: "two landings still queued" })).live).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    const out = JSON.parse(await call(tools, "check_incident", { ref: t.ref, live: false, why: "the pod came back at 09:02" }));
    expect(out.askedFiler).toBe(true);
    expect(ask.mock.calls[0][2][0]).toMatchObject({ ref: t.ref, kind: "incident" });
    expect((await getTodo(t.id))!.incident).toBe("every landing waits");
    // An incident ask is outside the daily batch: the filer can still be asked today.
    const other = await createTodo(product.id, "Old one", { creator: "agent", sessionId: filer.id });
    expect(JSON.parse(await call(tools, "ask_filers", { todos: [{ ref: other.ref, kind: "stale", why: "old" }] })).asked).toEqual([other.ref]);
  });

  it("judges an incident a part of afk filed that is no longer live itself, and answers it as its own (AFK-13476)", async () => {
    const { product, lead, tools } = await setUp();
    await accept(product.id);
    reaches();
    const t = await createTodo(product.id, "Every landing stuck", { creator: "agent", part: "lander" });
    await setTodoIncident(BY_PLATFORM, t.id, "every landing waits");
    const out = JSON.parse(await call(tools, "check_incident", { ref: t.ref, live: false, why: "landings moved again at 09:02" }));
    expect(out).toMatchObject({ judge: [t.ref], next: expect.stringMatching(/A part of afk filed[\s\S]*incident: null/) });
    expect(JSON.parse(await answerStale(lead.id, t.ref, "applies", "kept: still marked until the queue drains")).answer).toBe("applies");
  });

  it("lists a parked card on Activity whose rest never revived it, for its filer (AFK-1924)", async () => {
    const { product, filer, tools } = await setUp();
    await accept(product.id);
    const t = await createTodo(product.id, "Resting", { creator: "agent", sessionId: filer.id });
    await setTodoOnActivity(BY_PLATFORM, t.id, true);
    await setTodoRest(BY_PLATFORM, t.id, { at: new Date(Date.now() - 2 * 24 * 3_600_000).toISOString(), why: "the soak", for: "proving" });
    const fresh = await createTodo(product.id, "Resting a while", { creator: "agent", sessionId: filer.id });
    await setTodoOnActivity(BY_PLATFORM, fresh.id, true);
    await setTodoRest(BY_PLATFORM, fresh.id, { at: new Date(Date.now() + 3_600_000).toISOString(), why: "the soak", for: "proving" });
    const read = JSON.parse(await call(tools, "read_upkeep", {}));
    const mine = read.stuck.filter((i: { ref: string }) => [t.ref, fresh.ref].includes(i.ref));
    expect(mine).toEqual([
      expect.objectContaining({ ref: t.ref, kind: "park", leaf: t.ref, filer: filer.id, doSaid: "the soak", why: expect.stringMatching(/never revived/) }),
    ]);
  });

  it("takes the filer's answer, the user's through the lead, and nobody else's", async () => {
    const { product, lead, filer, tools } = await setUp();
    await accept(product.id);
    reaches();
    const a = await createTodo(product.id, "Old one", { creator: "agent", sessionId: filer.id });
    const gone = await createTodo(product.id, "Gone", { creator: "agent", sessionId: filer.id });
    const nobody = await createTodo(product.id, "Nobody filed", { creator: "agent", sessionId: null });
    await call(tools, "ask_filers", {
      todos: [
        { ref: a.ref, kind: "stale", why: "old" },
        { ref: gone.ref, kind: "stale", why: "old" },
        { ref: nobody.ref, kind: "stale", why: "old" },
      ],
    });
    const stranger = await aDo(product.id);
    await expect(answerStale(stranger.id, a.ref, "applies", "yes")).rejects.toThrow(/asked .*'s filer, not you/);
    expect(JSON.parse(await answerStale(filer.id, a.ref, "applies", "still wanted for the cutover")).answer).toBe("applies");
    await expect(answerStale(filer.id, a.ref, "applies", "again")).rejects.toThrow(/nothing about/);
    await expect(answerStale(filer.id, gone.ref, "no_longer", "done elsewhere")).rejects.toThrow(/close it first/);
    await setTodoState(BY_PLATFORM, gone.id, "closed", "wont_do");
    expect(JSON.parse(await answerStale(filer.id, gone.ref, "no_longer", "done elsewhere")).answer).toBe("no_longer");
    await expect(answerStale(filer.id, nobody.ref, "applies", "yes")).rejects.toThrow(/not you/);
    expect(JSON.parse(await answerStale(lead.id, nobody.ref, "applies", "the user keeps it")).answer).toBe("applies");

    const day = await deliveryLeadDay(product.id);
    const byFiler = Object.fromEntries(day.asks.map((g) => [g.filerSessionId ?? "user", g.todos.map((t) => t.answer)]));
    expect(byFiler[filer.id]).toEqual(expect.arrayContaining(["applies", "no_longer"]));
    expect(byFiler.user).toEqual(["applies"]);
  });

  it("takes no_longer and changed from a filer that can't write the todo, and lists the act for the lead until it says it made it (AFK-5068)", async () => {
    const { product, lead, tools } = await setUp();
    await accept(product.id);
    const ask = reaches();
    // A tech lead of another client's product, which files on this one's list as add_todo lets any session.
    const theirs = await createProduct(`Theirs ${++n}`, { clientId: (await createClient(`Elsewhere ${n}`)).id });
    const filer = await createSession("product", theirs.id, "Questions from GX-1", "tech_lead");
    const stale = await createTodo(product.id, "Colima's VM slows landings", { creator: "agent", sessionId: filer.id });
    const wide = await createTodo(product.id, "Three things wrong", { creator: "agent", sessionId: filer.id });
    const kept = await createTodo(product.id, "Still wanted", { creator: "agent", sessionId: filer.id });
    await call(tools, "ask_filers", {
      todos: [
        { ref: stale.ref, kind: "stale", why: "old" },
        { ref: wide.ref, kind: "stale", why: "old" },
        { ref: kept.ref, kind: "stale", why: "old" },
      ],
    });
    expect(ask.mock.calls[0][2]).toEqual(
      [stale, wide, kept].map((t) => expect.objectContaining({ ref: t.ref, cantWrite: true, cantRead: true })),
    );

    const gone = JSON.parse(await answerStale(filer.id, stale.ref, "no_longer", "no lander check runs in that VM since the cutover"));
    expect(gone).toMatchObject({ answer: "no_longer", leadActs: expect.stringMatching(/the Delivery lead makes the act/) });
    expect(JSON.parse(await answerStale(filer.id, wide.ref, "changed", "only item 2 still stands")).answer).toBe("changed");
    expect(JSON.parse(await answerStale(filer.id, kept.ref, "applies", "still wanted")).leadActs).toBeUndefined();
    expect((await getTodo(stale.id))!.state).toBe("open");

    let read = JSON.parse(await call(tools, "read_upkeep", {}));
    expect(read.actOn).toEqual([
      expect.objectContaining({ ref: stale.ref, answer: "no_longer", line: "no lander check runs in that VM since the cutover", filer: filer.id, state: "open" }),
      expect.objectContaining({ ref: wide.ref, answer: "changed", line: "only item 2 still stands", filer: filer.id }),
    ]);

    // Nobody but this product's Delivery lead says the act was made.
    await expect(answerStale(filer.id, stale.ref, "no_longer", "again")).rejects.toThrow(/nothing about/);
    await setTodoState(BY_PLATFORM, stale.id, "closed", "wont_do");
    expect(JSON.parse(await answerStale(lead.id, stale.ref, "no_longer", "closed on the filer's answer")).acted).toEqual([
      { answer: "no_longer", line: "no lander check runs in that VM since the cutover", filer: filer.id },
    ]);
    read = JSON.parse(await call(tools, "read_upkeep", {}));
    expect(read.actOn.map((a: { ref: string }) => a.ref)).toEqual([wide.ref]);
  });

  it("tells the lead and the filer of the route for a filer that can't write, in the briefing and each tool (AFK-5068)", () => {
    expect(ROLE_COPY.delivery_lead.docShape).toContain(
      "A todo read_upkeep lists under `actOn` is the other: its filer, another client's session, can't write it, so named the act in its line. Read the todo and what afk added since the filing (an edit, an epic, an open todo needing it), which stays yours to judge; make the act, name whose answer it was in its body, then answer_stale on it to say you made it.",
    );
    const upkeep = deliveryLeadTools("p", "s").find((t) => t.name === "read_upkeep")!.description;
    expect(upkeep).toContain(
      "`actOn`, answers from filers that can't write the todo they filed (another client's sessions), `no_longer` or `changed` with the act in `line`, which is yours to make as your briefing says, each listed until you answer_stale on it to say you made it",
    );
    const stale = answerQuestionsTools({ answerQuestions: vi.fn(), answerStale: vi.fn() } as unknown as SessionHooks).find((t) => t.name === "answer_stale")!.description;
    expect(stale).toContain(
      "Where you can't write the todo (another client's list, with no grant letting your product edit it), answer it as it stands: `no_longer`, or `changed` with the act in `line` (the narrowed scope, the wait, the need to cut, the mark to clear), and the Delivery lead makes that act.",
    );
    expect(stale).toContain("once no ask about it is open, it says with it that it made the act a filer that can't write named, which read_upkeep lists under `actOn`.");
  });

  it("still asks a filer that can write the todo to close it before no_longer (AFK-5068)", async () => {
    const { product, filer, tools } = await setUp();
    await accept(product.id);
    const ask = reaches();
    const t = await createTodo(product.id, "Old one", { creator: "agent", sessionId: filer.id });
    await call(tools, "ask_filers", { todos: [{ ref: t.ref, kind: "stale", why: "old" }] });
    expect(ask.mock.calls[0][2][0].cantWrite).toBeUndefined();
    await expect(answerStale(filer.id, t.ref, "no_longer", "done elsewhere")).rejects.toThrow(/close it first/);
    expect(JSON.parse(await answerStale(filer.id, t.ref, "changed", "narrowed")).leadActs).toBeUndefined();
    expect(JSON.parse(await call(tools, "read_upkeep", {})).actOn).toEqual([]);
  });
});

describe("upkeep weighed by likelihood, with a floor and expiry (AFK-2930)", () => {
  async function setUp(weighs: boolean) {
    const product = await leadProduct();
    if (weighs) await acceptWeighing(product.id);
    else await accept(product.id);
    const lead = await createSession("product", product.id, "Delivery lead", "delivery_lead");
    const filer = await aDo(product.id);
    const tools = deliveryLeadTools(product.id, lead.id);
    const file = async (title: string) => await createTodo(product.id, title, { creator: "agent", sessionId: filer.id });
    return { product, lead, filer, tools, file };
  }

  it("orders the more likely todo first within a step and tiers 1 and 2 first, names the score in each why, and never orders one below the floor", async () => {
    const { product, tools, file } = await setUp(true);
    const rareDefect = await file("A defect few meet");
    const oftenDefect = await file("A defect many meet");
    const security = await file("A LOW finding");
    const tidy = await file("A stale comment");
    const out = JSON.parse(
      await call(tools, "order_upkeep", {
        order: [
          { ref: rareDefect.ref, tier: 3, likelihood: "rare", why: "a person meets it in one rare state" },
          { ref: oftenDefect.ref, tier: 3, likelihood: "often", why: "a person meets it on every Inbox load" },
          { ref: security.ref, tier: 2, likelihood: "unseen", why: "the Security lead judged it real" },
          { ref: tidy.ref, tier: 6, likelihood: "unseen", why: "read in passing" },
        ],
      }),
    );
    expect(out.ordered).toEqual([security.ref, oftenDefect.ref, rareDefect.ref]);
    expect(out.belowFloor).toEqual([tidy.ref]);
    expect((await getTodo(tidy.id))!.upkeepPosition).toBeNull();
    const [record] = await listUpkeepOrders(product.id, "2000-01-01T00:00:00.000Z");
    expect(record.entries.map((e) => e.why)).toEqual([
      "Tier 2, unseen: the Security lead judged it real",
      "Tier 3, often: a person meets it on every Inbox load",
      "Tier 3, rare: a person meets it in one rare state",
    ]);
    // Every score is kept, the one below the floor with its clock started.
    const scores = new Map((await listUpkeepScores(product.id)).map((x) => [x.todoId, x]));
    expect(scores.size).toBe(4);
    expect(scores.get(tidy.id)!.belowFloorSince).not.toBeNull();
    expect(scores.get(rareDefect.id)!.belowFloorSince).toBeNull();
  });

  it("takes a todo it scores below the floor out of an order it was already in, and keeps the scores it leaves out", async () => {
    const { product, tools, file } = await setUp(true);
    const was = await file("Ordered last week");
    await setUpkeepPosition(BY_PLATFORM, was.id, "end");
    const defect = await file("A defect");
    await call(tools, "order_upkeep", {
      order: [{ ref: defect.ref, tier: 3, likelihood: "often", why: "seen twice" }],
      scored: [{ ref: was.ref, tier: 7, likelihood: "rare" }],
    });
    expect((await getTodo(was.id))!.upkeepPosition).toBeNull();
    expect((await listUpkeepScores(product.id)).find((x) => x.todoId === was.id)!.belowFloorSince).not.toBeNull();
  });

  it("marks nothing below the floor and keeps the lead's order within a tier while the standard doesn't name the floor", async () => {
    const { product, tools, file } = await setUp(false);
    const rare = await file("Rare");
    const often = await file("Often");
    const tidy = await file("Tidy");
    const out = JSON.parse(
      await call(tools, "order_upkeep", {
        order: [
          { ref: rare.ref, tier: 3, likelihood: "rare", why: "first, as the lead wrote it" },
          { ref: often.ref, tier: 3, likelihood: "often", why: "second" },
          { ref: tidy.ref, tier: 6, likelihood: "unseen", why: "a tidy-up" },
        ],
      }),
    );
    expect(out.ordered).toEqual([rare.ref, often.ref, tidy.ref]);
    expect(out.floor).toMatch(/sets no floor/);
    expect((await listUpkeepScores(product.id)).every((x) => x.belowFloorSince === null)).toBe(true);
  });

  it("never marks below the floor a todo an open todo needs", async () => {
    const { product, tools, file } = await setUp(true);
    const need = await file("A milestone's need");
    const milestone = await createTodo(product.id, "Milestone", { creator: "human", sessionId: null });
    await addTodoNeed(BY_PLATFORM, milestone.id, need.id);
    await call(tools, "order_upkeep", { order: [{ ref: (await file("Other")).ref, tier: 3, likelihood: "often", why: "x" }], scored: [{ ref: need.ref, tier: 7, likelihood: "unseen" }] });
    expect((await listUpkeepScores(product.id)).find((x) => x.todoId === need.id)!.belowFloorSince).toBeNull();
  });

  it("closes a todo below the floor for 21 days as won't do with its reason, attributed to the sweep, sparing one seen again since its score or one an open todo needs, and read_upkeep lists it", async () => {
    const { product, tools, file } = await setUp(true);
    const now = new Date();
    const long = new Date(now.getTime() - UPKEEP_EXPIRY_MS - 3_600_000).toISOString();
    const recent = new Date(now.getTime() - 5 * 24 * 3_600_000).toISOString();
    const expires = await file("A tidy-up nobody hit");
    const seenAgain = await file("A tidy-up seen again");
    const needed = await file("A need");
    const fresh = await file("Below the floor only five days");
    const dependent = await createTodo(product.id, "Needs it", { creator: "human", sessionId: null });
    await addTodoNeed(BY_PLATFORM, dependent.id, needed.id);
    // Scored a moment from now, so each was unedited since its score...
    const scoredAt = new Date(now.getTime() + 1_000).toISOString();
    await recordUpkeepScores(
      product.id,
      null,
      [
        ...[expires, seenAgain, needed].map((t) => ({ todoId: t.id, tier: 7, likelihood: "unseen" as UpkeepLikelihood, belowFloorSince: long })),
        { todoId: fresh.id, tier: 6, likelihood: "rare" as UpkeepLikelihood, belowFloorSince: recent },
      ],
      scoredAt,
    );
    // ...but this one a finder saw again after it.
    await new Promise((r) => setTimeout(r, 1_100));
    await appendTodoBody(BY_PLATFORM, seenAgain.id, "Seen again by AFK-1, 26 Oct: on the Inbox too.");

    const closed = await expireUpkeep(new Date(now.getTime() + 2_000));
    expect(closed).toEqual([expires.ref]);
    const gone = (await getTodo(expires.id))!;
    expect(gone.state).toBe("closed");
    expect(gone.outcome).toBe("wont_do");
    expect(gone.body).toContain(`below upkeep's floor since ${long.slice(0, 10)}: tier 7, likelihood unseen`);
    expect((await getTodo(seenAgain.id))!.state).toBe("open");
    expect((await getTodo(needed.id))!.state).toBe("open");
    expect((await getTodo(fresh.id))!.state).toBe("open");
    const { todoClosers } = await import("./store/bound/products");
    expect((await todoClosers([expires.id])).get(expires.id)).toBe(UPKEEP_EXPIRY_CLOSER);
    const read = JSON.parse(await call(tools, "read_upkeep", {}));
    expect(read.expired.map((e: { ref: string }) => e.ref)).toEqual([expires.ref]);
    expect(read.upkeep.floor).toBe(true);
    // A second sweep finds nothing more.
    expect(await expireUpkeep(new Date(now.getTime() + 3_000))).toEqual([]);
  });

  it("closes no todo reopened since its score, on the score it had before it closed (AFK-5676)", async () => {
    const { product, file } = await setUp(true);
    const now = new Date();
    const long = new Date(now.getTime() - UPKEEP_EXPIRY_MS - 3_600_000).toISOString();
    const expires = await file("A tidy-up nobody hit");
    const reopened = await file("A tidy-up a session reopened");
    await recordUpkeepScores(
      product.id,
      null,
      [expires, reopened].map((t) => ({ todoId: t.id, tier: 7, likelihood: "unseen" as UpkeepLikelihood, belowFloorSince: long })),
      new Date(now.getTime() + 1_000).toISOString(),
    );
    // Closed and reopened after its score, as close_todo's reopen does: no edit, no stop.
    await new Promise((r) => setTimeout(r, 1_100));
    await setTodoState(BY_PLATFORM, reopened.id, "closed", "done");
    await setTodoState(BY_PLATFORM, reopened.id, "open", "done", null, null, false);
    expect(await expireUpkeep(new Date(now.getTime() + 2_000))).toEqual([expires.ref]);
    expect((await getTodo(reopened.id))!).toMatchObject({ state: "open", stoppedAt: null });
  });

  it("leaves open a lone todo below the floor that a journey holds, as the order reads it", async () => {
    const { product, file } = await setUp(true);
    const journey = await addJourney({ productId: product.id, title: "A guest orders", roles: ["Guest"], why: "It is the point." });
    const held = await file("Names a journey");
    await setTodoAcceptance(BY_PLATFORM, held.id, `1. It orders.\n2. Journey: ${journey.ref}, the order form.`);
    const lone = await file("A tidy-up nobody hit");
    const long = new Date(Date.now() - UPKEEP_EXPIRY_MS - 3_600_000).toISOString();
    await recordUpkeepScores(
      product.id,
      null,
      [held, lone].map((t) => ({ todoId: t.id, tier: 7, likelihood: "unseen" as UpkeepLikelihood, belowFloorSince: long })),
      new Date(Date.now() + 1_000).toISOString(),
    );
    const closed = await expireUpkeep(new Date(Date.now() + 2_000));
    expect(closed).toContain(lone.ref);
    expect(closed).not.toContain(held.ref);
    expect((await getTodo(held.id))!.state).toBe("open");
  });

  it("expires nothing on a product whose accepted standard doesn't name the floor", async () => {
    const { product, file } = await setUp(false);
    const t = await file("A tidy-up");
    const long = new Date(Date.now() - UPKEEP_EXPIRY_MS - 3_600_000).toISOString();
    await recordUpkeepScores(product.id, null, [{ todoId: t.id, tier: 7, likelihood: "unseen", belowFloorSince: long }], new Date(Date.now() + 1_000).toISOString());
    expect(await expireUpkeep(new Date(Date.now() + 2_000))).not.toContain(t.ref);
    expect((await getTodo(t.id))!.state).toBe("open");
  });

  it("tells each Delivery lead in scope once to file the amendment, and skips a product with no accepted standard or one already carrying it", async () => {
    const a = await leadProduct();
    await accept(a.id);
    const b = await leadProduct();
    await accept(b.id);
    const none = await leadProduct();
    const carries = await leadProduct();
    await acceptWeighing(carries.id);
    const { w, told } = world();
    const now = new Date();
    const likelihood = () => told.filter((t) => t.key === "likelihood_amendment");
    for (const p of [a, b, none, carries]) await tickProduct(p, now, w);
    expect(likelihood().map((t) => t.productId).sort()).toEqual([a.id, b.id].sort());
    expect(likelihood().every((t) => t.task === DELIVERY_LEAD_LIKELIHOOD_TASK)).toBe(true);
    expect(DELIVERY_LEAD_LIKELIHOOD_TASK).toContain(FLOOR_SECTION);
    // Never again, whatever the answer: a later tick tells no one.
    for (const p of [a, b, none, carries]) await tickProduct(p, new Date(now.getTime() + DELIVERY_LEAD_DAY_MS), w);
    expect(likelihood()).toHaveLength(2);
    expect((await getDeliveryLeadState(a.id))!.likelihoodToldAt).not.toBeNull();
    // The product with none is told once it has one.
    await accept(none.id);
    await tickProduct(none, new Date(now.getTime() + 2 * DELIVERY_LEAD_DAY_MS), w);
    expect(likelihood().map((t) => t.productId)).toContain(none.id);
  });
});

describe("upkeep's floor on the Delivery lead's tier 6–7 score (AFK-7258)", () => {
  async function setUp(reads = true) {
    const product = await leadProduct();
    if (reads) await acceptScoreFloor(product.id);
    else await acceptWeighing(product.id);
    const lead = await createSession("product", product.id, "Delivery lead", "delivery_lead");
    const filer = await aDo(product.id);
    const tools = deliveryLeadTools(product.id, lead.id);
    const file = async (title: string) => await createTodo(product.id, title, { creator: "agent", sessionId: filer.id });
    return { product, tools, file };
  }

  /**
   * A finding held at filing, then met again and reopened into upkeep, as
   * close_todo's reopen does. It is closed in the filing's own transaction,
   * as add_todo closes it, so the close sits on its history's `filed` entry
   * and no `state` entry closes it (AFK-7375).
   */
  async function reopenedOutOfFloor(productId: string, title: string) {
    const { todo: t } = await createTodoWith([productId, title, { creator: "agent", sessionId: null }], async (todo) => {
      await setTodoState(BY_PLATFORM, todo.id, "closed", "wont_do", FILING_FLOOR_CLOSER);
    });
    const entries = (await todoHistoryPage(t.id)).entries;
    expect(entries.find((e) => e.field === "filed")!.after).toMatchObject({ state: { state: "closed", closed_by: FILING_FLOOR_CLOSER } });
    expect(entries.filter((e) => e.field === "state")).toEqual([]);
    await reopenHeldFinding(BY_PLATFORM, t.id, "**Seen again by AFK-1, 15 Nov:** reopened into upkeep for the Delivery lead to score.", HELD_FINDING_CLOSERS);
    return t;
  }

  it("closes a todo the lead scores tier 6 or 7 with the floor's line, at any likelihood, while one an open todo needs and one reopened out of the floor stay open", async () => {
    const { product, tools, file } = await setUp();
    const polish = await file("A label reads oddly");
    const debt = await file("One module's debt");
    const needed = await file("A milestone's need");
    const milestone = await createTodo(product.id, "Milestone", { creator: "human", sessionId: null });
    await addTodoNeed(BY_PLATFORM, milestone.id, needed.id);
    const seen = await reopenedOutOfFloor(product.id, "A finding met again");
    const defect = await file("A defect");
    const out = JSON.parse(
      await call(tools, "order_upkeep", {
        order: [
          { ref: defect.ref, tier: 3, likelihood: "often", why: "seen twice" },
          { ref: polish.ref, tier: 6, likelihood: "certain", why: "every visitor sees it" },
          { ref: needed.ref, tier: 7, likelihood: "often", why: "the milestone waits on it" },
          { ref: seen.ref, tier: 6, likelihood: "often", why: "met again" },
        ],
        scored: [{ ref: debt.ref, tier: 7, likelihood: "rare" }],
      }),
    );
    expect(out.held.sort()).toEqual([polish.ref, debt.ref].sort());
    expect(out.ordered).toEqual([defect.ref, needed.ref, seen.ref]);
    for (const t of [polish, debt]) {
      const gone = (await getTodo(t.id))!;
      expect(gone).toMatchObject({ state: "closed", outcome: "wont_do", upkeepPosition: null });
      expect(gone.body).toMatch(/^\*\*Held below upkeep's filing floor, /);
      expect((await todoClosers([t.id])).get(t.id)).toBe(FILING_FLOOR_CLOSER);
    }
    expect((await getTodo(polish.id))!.body).toContain("the Delivery lead scored it tier 6, likelihood certain");
    expect((await getTodo(needed.id))!.state).toBe("open");
    expect((await getTodo(seen.id))!.state).toBe("open");
    // A re-find reopens it into upkeep, as for a finding held at filing, and the lead's next tier 6 score leaves it open.
    await reopenHeldFinding(BY_PLATFORM, polish.id, "**Seen again by AFK-2, 15 Nov:** reopened into upkeep for the Delivery lead to score.", HELD_FINDING_CLOSERS);
    await new Promise((r) => setTimeout(r, 5));
    const again = JSON.parse(await call(tools, "order_upkeep", { order: [{ ref: polish.ref, tier: 6, likelihood: "certain", why: "met again" }] }));
    expect(again.held).toBeUndefined();
    expect((await getTodo(polish.id))!.state).toBe("open");
  });

  it("holds once on the sweep what the lead scored before the wording, sparing one moved since its score or needed, and only where the floor reads every likelihood", async () => {
    const { product, file } = await setUp();
    const now = new Date();
    const scored = await file("Scored tier 6 often last week");
    const moved = await file("Edited since its score");
    const needed = await file("A need");
    const five = await file("Tier 5");
    const dependent = await createTodo(product.id, "Needs it", { creator: "human", sessionId: null });
    await addTodoNeed(BY_PLATFORM, dependent.id, needed.id);
    const old = await setUp(false);
    const elsewhere = await old.file("Tier 6 where the floor reads rare or unseen");
    const at = new Date(now.getTime() + 1_000).toISOString();
    await recordUpkeepScores(
      product.id,
      null,
      [
        ...[scored, moved, needed].map((t) => ({ todoId: t.id, tier: 6, likelihood: "often" as UpkeepLikelihood, belowFloorSince: null })),
        { todoId: five.id, tier: 5, likelihood: "certain" as UpkeepLikelihood, belowFloorSince: null },
      ],
      at,
    );
    await recordUpkeepScores(old.product.id, null, [{ todoId: elsewhere.id, tier: 6, likelihood: "often", belowFloorSince: null }], at);
    await new Promise((r) => setTimeout(r, 1_100));
    await appendTodoBody(BY_PLATFORM, moved.id, "Seen again by AFK-1, 15 Nov: on the Inbox too.");

    const held = await holdScoredUpkeep(new Date(now.getTime() + 2_000));
    expect(held).toContain(scored.ref);
    expect(held).not.toContain(elsewhere.ref);
    for (const t of [moved, needed, five]) expect((await getTodo(t.id))!.state).toBe("open");
    expect((await getTodo(elsewhere.id))!.state).toBe("open");
    expect((await getTodo(scored.id))!.body).toContain("the Delivery lead scored it tier 6, likelihood often");
    // A second tick finds nothing more on this product.
    expect(await holdScoredUpkeep(new Date(now.getTime() + 3_000), product.id)).toEqual([]);
  });
});

describe("work a person asked for (AFK-3596)", () => {
  it("marks a person's todo and an exploration's as asked for, and not a Do's, a role's, a part's or an unrecorded one", async () => {
    const product = await leadProduct();
    const exploration = await createSession("product", product.id, "Explore");
    const role = await createSession("product", product.id, "Delivery lead", "delivery_lead");
    const filer = await aDo(product.id);
    const explorations = await explorationsAmong([exploration.id, role.id, filer.id]);
    expect([...explorations.keys()]).toEqual([exploration.id]);
    expect(askedForOf({ creator: "human", creatorSessionId: null }, explorations)).toBe("person");
    expect(askedForOf({ creator: "agent", creatorSessionId: exploration.id }, explorations)).toBe("exploration");
    expect(askedForOf({ creator: "agent", creatorSessionId: filer.id }, explorations)).toBeNull();
    expect(askedForOf({ creator: "agent", creatorSessionId: role.id }, explorations)).toBeNull();
    expect(askedForOf({ creator: "agent", creatorSessionId: null }, explorations)).toBeNull();
    expect(askedForOf({ creator: null, creatorSessionId: exploration.id }, explorations)).toBeNull();
  });

  it("lists a person's lone todo and an exploration's under upkeep, marked person and exploration (AFK-3591, AFK-5668)", async () => {
    const product = await leadProduct();
    await accept(product.id);
    const lead = await createSession("product", product.id, "Delivery lead", "delivery_lead");
    const exploration = await createSession("product", product.id, "An exploration");
    const byPerson = await createTodo(product.id, "A person asked for it", BY_HUMAN);
    const byExploration = await createTodo(product.id, "An exploration filed it, on a person's yes", { creator: "agent", sessionId: exploration.id });
    const read = JSON.parse(await call(deliveryLeadTools(product.id, lead.id), "read_upkeep", {}));
    const marks = Object.fromEntries(read.upkeep.unordered.map((u: { ref: string; askedFor?: string }) => [u.ref, u.askedFor]));
    expect(marks).toEqual({ [byPerson.ref]: "person", [byExploration.ref]: "exploration" });
    expect((await readOrders()).byProduct.get(product.id)!.rowOf.get(byExploration.id)).toBe(UPKEEP);
  });

  it("leaves read_upkeep's Do-filed upkeep unmarked", async () => {
    const product = await leadProduct();
    await accept(product.id);
    const lead = await createSession("product", product.id, "Delivery lead", "delivery_lead");
    const filer = await aDo(product.id);
    const t = await createTodo(product.id, "A loose end", { creator: "agent", sessionId: filer.id });
    const read = JSON.parse(await call(deliveryLeadTools(product.id, lead.id), "read_upkeep", {}));
    const listed = read.upkeep.unordered.find((u: { ref: string }) => u.ref === t.ref);
    expect(listed).toBeDefined();
    expect(listed).not.toHaveProperty("askedFor");
  });

  it("lists each upkeep todo's kind and size in read_upkeep, and explains both (AFK-3406)", async () => {
    const product = await leadProduct();
    await accept(product.id);
    const lead = await createSession("product", product.id, "Delivery lead", "delivery_lead");
    const filer = await aDo(product.id);
    const sized = await createTodo(product.id, "A sized loose end", { creator: "agent", sessionId: filer.id });
    await setTodoReading(sized.id, { kind: "debt", size: "L", landsCode: true, reason: null, model: "sonnet" });
    const unread = await createTodo(product.id, "An unread loose end", { creator: "agent", sessionId: filer.id });
    const tools = deliveryLeadTools(product.id, lead.id);
    const read = JSON.parse(await call(tools, "read_upkeep", {}));
    const listed = (ref: string) => read.upkeep.unordered.find((u: { ref: string }) => u.ref === ref);
    expect(listed(sized.ref)).toMatchObject({ kind: "debt", size: "L" });
    expect(listed(unread.ref)).toMatchObject({ kind: null, size: null });
    const description = tools.find((t) => t.name === "read_upkeep")!.description;
    expect(description).toMatch(/`kind` is what afk reads it as/);
    expect(description).toMatch(/`size` is afk's estimate for the schedule, read from the text: S, M, L or XL, each roughly double the one before, never a budget or a time limit/);
  });

  it("tells each Delivery lead with an accepted standard once to file the amendment, whatever its answer", async () => {
    const a = await leadProduct();
    await accept(a.id);
    const b = await leadProduct();
    await acceptWeighing(b.id);
    const none = await leadProduct();
    const off = await setProductRole((await leadProduct()).id, "delivery_lead", false);
    await accept(off.id);
    const { w, told } = world();
    const askedFor = () => told.filter((t) => t.key === "asked_for_amendment");
    const now = new Date();
    for (const p of [a, b, none, off]) await tickProduct(p, now, w);
    expect(askedFor().map((t) => t.productId).sort()).toEqual([a.id, b.id].sort());
    expect(askedFor().every((t) => t.task === DELIVERY_LEAD_ASKED_FOR_TASK)).toBe(true);
    for (const p of [a, b, none, off]) await tickProduct(p, new Date(now.getTime() + DELIVERY_LEAD_DAY_MS), w);
    expect(askedFor()).toHaveLength(2);
    expect((await getDeliveryLeadState(a.id))!.askedForToldAt).not.toBeNull();
    await accept(none.id);
    await tickProduct(none, new Date(now.getTime() + 2 * DELIVERY_LEAD_DAY_MS), w);
    expect(askedFor().map((t) => t.productId)).toContain(none.id);
  });
});
