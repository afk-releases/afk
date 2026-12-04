import { afterEach, describe, expect, it, vi } from "vitest";
import { roadmapReachedUser } from "@/lib/store/bound/decks";
import { publishDesign } from "@/lib/store/bound/designs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { currentPlaceNext, getPlaceNext, preparePlaceNext, requestPlaceNext } from "@/lib/store/bound/place-next";
import { createProduct, getTodo, listTodosForProduct, setProductRole } from "@/lib/store/bound/products";
import { createProposal, getProposal } from "@/lib/store/bound/proposals";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PLACE_NEXT_WARNING_DAYS, type PlaceNextMilestone, type PlaceNextRow } from "@/lib/domain/activity";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { PERSON_HEADER } from "@/lib/sign-in";
import { readOrders } from "@/lib/order-read";
import { epicKey, milestoneKey } from "@/lib/order";
import { addJourney, journeysOnProduct } from "@/lib/store/bound/journeys";
import { addTodoNeed, needsOf } from "@/lib/store/bound/needs";
import { decisionStanding, DECISION_WORDS, needTakingDecision } from "@/lib/order-testing";
import { roadmapPositions, setMilestone } from "@/lib/store/bound/roadmap";
import { connection } from "@/lib/store/bound/connection";
import { placeEpic } from "@/lib/place";
import { recordProposalEpic } from "@/lib/proposals";
import { roleWakes } from "@/lib/role-wakes";
import { readInbox, settledRows } from "@/lib/inbox";
import { sweepPlaceNext, withinWarning, type PlaceNextWorld } from "@/lib/place-next";
import { POST as answer } from "@/app/api/products/[id]/place-next/[placeNextId]/answer/route";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";
import { GET as read } from "@/app/api/products/[id]/place-next/[placeNextId]/route";
import { POST as answerProposal } from "@/app/api/products/[id]/proposals/[proposalId]/answer/route";

/**
 * What to place next (AFK-1952): the run-out sweep asks the product manager
 * for it once placed work runs out within the warning, Place in this order
 * places the ready rows in order, a waiting proposal takes its place on
 * Accept, Redirect reaches the product manager, and both presses are a
 * person's alone.
 */

afterEach(() => vi.restoreAllMocks());

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-10-28T09:00:00Z");

/** The product manager's ear: what it was told, with no session started. */
function listen() {
  const told: { productId: string; message: string; event: { type: string; payload: Record<string, unknown> }; label?: string; waitsForMoney?: boolean }[] = [];
  vi.spyOn(roleWakes, "tell").mockImplementation(async (to, say, opts) => {
    const said = (await say(null))!;
    told.push({ productId: to.roleOf.productId, message: said.message, event: said.event as never, label: opts.wake?.label, waitsForMoney: opts.wake?.waitsForMoney });
    return { dropped: "none live" };
  });
  return told;
}

async function product(pm = true) {
  const p = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
  if (pm) await setProductRole(p.id, "product_manager", true);
  return p;
}

/** An epic with one open todo on the product, so it has a row on its Roadmap. */
async function epic(productId: string, title: string) {
  const e = await createEpic({ productId, title });
  const t = await createTodo(productId, `${title} work`, BY_HUMAN);
  await setTodoEpic(BY_PLATFORM, t.id, e.id);
  return e;
}

async function proposal(productId: string, title: string) {
  const { design } = await publishDesign({
    owner: { productId },
    manifest: { title, boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] },
    files: [],
    note: "v1",
    sessionId: null,
  });
  return createProposal({ productId, title, line: `${title}'s line`, points: [], designId: design.id, version: 1, sessionId: null });
}

/** A world whose run-outs are scripted by product, money never tight, and asks recorded. */
function world(runOuts: Record<string, string | null>, opts: { money?: string | null; refused?: string } = {}) {
  const asked: { productId: string; message: string; type: string; payload: Record<string, unknown> }[] = [];
  const w: PlaceNextWorld = {
    orders: readOrders,
    runOut: async (order) => ({ at: runOuts[order.productId] ?? null, perDay: 150 }),
    moneyWait: async () => opts.money ?? null,
    ask: async (productId, message, event) => {
      asked.push({ productId, message, type: event.type, payload: event.payload });
      return opts.refused ? { refused: opts.refused } : {};
    },
  };
  return { w, asked };
}

function req(body: unknown, who: string | null): Request {
  return new Request("http://afk.test/x", {
    method: "POST",
    headers: { "content-type": "application/json", ...(who ? { [PERSON_HEADER]: who } : {}) },
    body: JSON.stringify(body),
  });
}

const params = (id: string, placeNextId: string) => ({ params: Promise.resolve({ id, placeNextId }) });

/** A product with one epic placed, and What to place next prepared over these rows. */
async function prepared(rows: (productId: string) => Promise<PlaceNextRow[]>) {
  const p = await product();
  const first = await epic(p.id, "Placed now");
  await placeEpic(BY_PLATFORM, p.id, first.id, "end");
  const asked = (await requestPlaceNext(p.id, new Date(NOW.getTime() + 5 * DAY).toISOString(), 150))!;
  const list = await rows(p.id);
  const open = (await preparePlaceNext(asked.id, { rows: list, runOutAt: asked.runOutAt, perDay: 150, sessionId: null }))!;
  return { p, first, open };
}

describe("the run-out sweep", () => {
  it("is due within the warning, and not before", () => {
    expect(withinWarning(new Date(NOW.getTime() + (PLACE_NEXT_WARNING_DAYS - 1) * DAY).toISOString(), NOW.getTime())).toBe(true);
    expect(withinWarning(new Date(NOW.getTime() + (PLACE_NEXT_WARNING_DAYS + 1) * DAY).toISOString(), NOW.getTime())).toBe(false);
    // A product with no pace yet, or nothing placed, has no run-out, so no warning.
    expect(withinWarning(null, NOW.getTime())).toBe(false);
  });

  it("asks the product manager once for a product whose placed work runs out within the warning", async () => {
    const p = await product();
    const { w, asked } = world({ [p.id]: new Date(NOW.getTime() + 3 * DAY).toISOString() });
    const first = await sweepPlaceNext(NOW, w);
    expect(first.asked).toContain(p.id);
    expect(asked.filter((a) => a.productId === p.id)).toHaveLength(1);
    expect(asked.find((a) => a.productId === p.id)!.message).toContain("place_next");
    // Readiness is predicted as it is prepared, before the rows (AFK-527's rule, re-keyed here).
    expect(asked.find((a) => a.productId === p.id)!.message).toContain("call check_readiness with those epics' open todos");
    expect(await currentPlaceNext(p.id)).toMatchObject({ state: "preparing" });
    // Asked for already: no second ask while it is preparing, nor once it is open.
    await sweepPlaceNext(new Date(NOW.getTime() + 60_000), w);
    expect(asked.filter((a) => a.productId === p.id)).toHaveLength(1);
    // Never prepared, it is asked again after a day.
    await sweepPlaceNext(new Date(NOW.getTime() + DAY + 60_000), w);
    expect(asked.filter((a) => a.productId === p.id)).toHaveLength(2);
  });

  it("asks nothing for a product with no run-out, one further off than the warning, or no product manager", async () => {
    const none = await product();
    const far = await product();
    const off = await product(false);
    const { w, asked } = world({
      [none.id]: null,
      [far.id]: new Date(NOW.getTime() + 30 * DAY).toISOString(),
      [off.id]: new Date(NOW.getTime() + DAY).toISOString(),
    });
    await sweepPlaceNext(NOW, w);
    expect(asked.map((a) => a.productId)).not.toEqual(expect.arrayContaining([none.id]));
    expect(asked.map((a) => a.productId)).not.toContain(far.id);
    expect(asked.map((a) => a.productId)).not.toContain(off.id);
    expect(await currentPlaceNext(none.id)).toBeNull();
  });

  it("waits while money is tight, and puts back one nobody could be woken to prepare", async () => {
    const p = await product();
    const due = { [p.id]: new Date(NOW.getTime() + DAY).toISOString() };
    const money = world(due, { money: "the last 7 days spent $1,050, a week at $150 a day" });
    const r = await sweepPlaceNext(NOW, money.w);
    expect(r.skipped).toContainEqual({ productId: p.id, why: "the last 7 days spent $1,050, a week at $150 a day" });
    expect(money.asked.filter((a) => a.productId === p.id)).toEqual([]);
    expect(await currentPlaceNext(p.id)).toBeNull();
    const refused = world(due, { refused: "paused" });
    await sweepPlaceNext(NOW, refused.w);
    expect(await currentPlaceNext(p.id)).toBeNull();
    // The next tick asks again.
    const fine = world(due);
    await sweepPlaceNext(NOW, fine.w);
    expect(fine.asked.filter((a) => a.productId === p.id)).toHaveLength(1);
  });
});

describe("Proof session's Redirect (AFK-9887)", () => {
  it("is told to the product manager as Proof session's, and again as its own when nobody redrew it", async () => {
    const told = listen();
    const { p, open } = await prepared(async (id) => [{ epicId: (await epic(id, "Next")).id, proposalId: null, milestone: "M1", line: "N." }]);
    const { signInPerson } = await import("@/lib/store/bound/people");
    const { PROOF_SESSION_ISSUER, PROOF_SESSION_NAME, PROOF_SESSION_SUBJECT, PRESSED_BY_HEADER } = await import("@/lib/proof-session");
    const proof = await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
    const pressed = new Request("http://afk.test/x", {
      method: "POST",
      headers: { [PERSON_HEADER]: `person:${proof.id}`, [PRESSED_BY_HEADER]: "AFK-4242", "content-type": "application/json" },
      body: JSON.stringify({ outcome: "redirected", note: "Put the till first" }),
    });
    expect((await answer(pressed, params(p.id, open.id))).status).toBe(200);
    const first = told.filter((t) => t.productId === p.id && t.event.type === "place_next_redirected");
    expect(first).toHaveLength(1);
    expect(first[0].message).toContain(`${PROOF_SESSION_NAME}, the fixture identity`);
    expect(first[0].message).not.toContain("The user ");
    expect(first[0].message).not.toContain("AFK-4242");
    expect(first[0].event.payload).toMatchObject({ pressedBy: "AFK-4242" });

    const redirectedAt = Date.parse((await getPlaceNext(open.id))!.redirects[0].at);
    const { w, asked } = world({});
    await sweepPlaceNext(new Date(redirectedAt + DAY + 60_000), w);
    const again = asked.filter((a) => a.productId === p.id);
    expect(again).toHaveLength(1);
    expect(again[0].message).toContain(`${PROOF_SESSION_NAME}, the fixture identity`);
    expect(again[0].message).not.toContain("The user ");
    // Drawn as its own on the transcript, with no ref the sweep doesn't hold.
    expect(again[0]).toMatchObject({ type: "place_next_redirected", payload: { proofSession: true } });
    expect(again[0].payload).not.toHaveProperty("pressedBy");
  });
});

describe("a Redirect nobody redrew", () => {
  it("is told to the product manager again after a day, and not before", async () => {
    listen();
    const { p, open } = await prepared(async (id) => [{ epicId: (await epic(id, "Next")).id, proposalId: null, milestone: "M1", line: "N." }]);
    await answer(req({ outcome: "redirected", note: "Put the till first" }, "loopback"), params(p.id, open.id));
    const redirectedAt = Date.parse((await getPlaceNext(open.id))!.redirects[0].at);
    const { w, asked } = world({});
    await sweepPlaceNext(new Date(redirectedAt + 60_000), w);
    expect(asked.filter((a) => a.productId === p.id)).toEqual([]);
    await sweepPlaceNext(new Date(redirectedAt + DAY + 60_000), w);
    const again = asked.filter((a) => a.productId === p.id);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ type: "place_next_redirected" });
    expect(again[0].message).toContain('"Put the till first"');
    // Told again, it waits another day before the next.
    await sweepPlaceNext(new Date(redirectedAt + DAY + 120_000), w);
    expect(asked.filter((a) => a.productId === p.id)).toHaveLength(1);
  });
});

describe("What to place next in the Inbox", () => {
  it("is one item once prepared, refreshed in place, and leaves Needs you while a redirect is redrawn", async () => {
    const told = listen();
    const { p, open } = await prepared(async (id) => [{ epicId: (await epic(id, "Next")).id, proposalId: null, milestone: "M1", line: "The next thing." }]);
    const items = (await readInbox()).items.filter((i) => i.key === `place_next:${open.id}`);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "place_next", subject: "What to place next", from: { lead: `${p.name} product manager` }, placeNext: { rows: 1 } });
    expect(items[0].snippet).toMatch(/^Placed work runs out around \d+ \w{3}$/);

    expect((await answer(req({ outcome: "redirected" }, "loopback"), params(p.id, open.id))).status).toBe(400);
    // Words past the most afk keeps are refused in words, never cut (AFK-8984).
    const long = await answer(req({ outcome: "redirected", note: "w".repeat(NOTE_MAX + 1) }, "loopback"), params(p.id, open.id));
    expect(((await long.json()) as { error: string }).error).toBe(tooLongWords(NOTE_MAX + 1, NOTE_MAX));
    expect((await answer(req({ outcome: "redirected", note: "Put the till first" }, "loopback"), params(p.id, open.id))).status).toBe(200);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ productId: p.id, label: "What to place next", waitsForMoney: false, event: { type: "place_next_redirected", payload: { placeNextId: open.id, note: "Put the till first" } } });
    expect(told[0].message).toContain("edit_doc");
    expect(told[0].message).toContain('"Put the till first"');
    expect((await readInbox()).items.some((i) => i.key === `place_next:${open.id}`)).toBe(false);
    // The same version redirected again is a 409; prepared again, it is back.
    expect((await answer(req({ outcome: "redirected", note: "Again" }, "loopback"), params(p.id, open.id))).status).toBe(409);
    await preparePlaceNext(open.id, { rows: open.rows, runOutAt: open.runOutAt, perDay: 150, sessionId: null });
    expect((await readInbox()).items.find((i) => i.key === `place_next:${open.id}`)?.placeNext?.version).toBe(2);
  });

  it("refuses Place in this order and Redirect to anything but a person", async () => {
    const told = listen();
    const { p, open } = await prepared(async (id) => [{ epicId: (await epic(id, "Next")).id, proposalId: null, milestone: "M1", line: "The next thing." }]);
    for (const who of ["runner:s1", "driver:tier.local", "mac:m1", "research:r1", null]) {
      for (const outcome of ["placed", "redirected"]) {
        expect((await answer(req({ outcome, note: "words" }, who), params(p.id, open.id))).status).toBe(403);
      }
    }
    expect(told).toEqual([]);
    expect((await getPlaceNext(open.id))!.state).toBe("open");
  });

  it("Place in this order places the ready rows in order, and a proposal accepted later takes its place among them", async () => {
    listen();
    let waiting = "";
    let ready: { id: string; ref: string }[] = [];
    const { p, first, open } = await prepared(async (id) => {
      const a = await epic(id, "Ready A");
      const b = await epic(id, "Ready B");
      ready = [a, b];
      waiting = (await proposal(id, "Account")).id;
      return [
        { epicId: a.id, proposalId: null, milestone: "M1", line: "A." },
        { epicId: null, proposalId: waiting, milestone: "M2", line: "The account page." },
        { epicId: b.id, proposalId: null, milestone: "M2", line: "B." },
      ];
    });
    expect(await roadmapReachedUser(p.id)).toBe(false);
    const pane = (await (await read(new Request("http://afk.test/x"), params(p.id, open.id))).json()) as { rows: { status: string }[] };
    expect(pane.rows.map((r) => r.status)).toEqual(["ready", "waits", "ready"]);

    const res = await answer(req({ outcome: "placed" }, "loopback"), params(p.id, open.id));
    expect(res.status).toBe(200);
    const placedKeys = async () => (await readOrders()).byProduct.get(p.id)!.rows.filter((r) => r.state === "placed").map((r) => r.key);
    expect(await placedKeys()).toEqual([epicKey(first.id), epicKey(ready[0].id), epicKey(ready[1].id)]);
    const settled = (await getPlaceNext(open.id))!;
    expect(settled).toMatchObject({ state: "placed", placed: [ready[0].ref, ready[1].ref], waiting: ["Account"] });
    // The rows read as the product manager's placing.
    const row = (await readOrders()).byProduct.get(p.id)!.rows.find((r) => r.key === epicKey(ready[0].id))!;
    expect(row.moved?.by).toBe("product_manager");
    // An accepted What to place next opens place_epic's gate.
    expect(await roadmapReachedUser(p.id)).toBe(true);
    // Settled once.
    expect((await answer(req({ outcome: "placed" }, "loopback"), params(p.id, open.id))).status).toBe(409);

    // The waiting proposal is accepted later: its epic goes ahead of B, the next listed row in the order.
    expect((await answerProposal(req({ outcome: "accepted" }, "loopback"), { params: Promise.resolve({ id: p.id, proposalId: waiting }) })).status).toBe(200);
    const account = await epic(p.id, "Account");
    expect(await recordProposalEpic((await getProposal(waiting))!, account.ref)).toMatchObject({ placed: true, at: "before" });
    expect(await placedKeys()).toEqual([epicKey(first.id), epicKey(ready[0].id), epicKey(account.id), epicKey(ready[1].id)]);
  });

  it("leaves a row already placed where a person put it", async () => {
    listen();
    let a = { id: "" };
    const { p, first, open } = await prepared(async (id) => {
      a = await epic(id, "Dragged");
      return [{ epicId: a.id, proposalId: null, milestone: "M1", line: "A." }];
    });
    await placeEpic(BY_PLATFORM, p.id, a.id, "front");
    await answer(req({ outcome: "placed" }, "loopback"), params(p.id, open.id));
    const keys = (await readOrders()).byProduct.get(p.id)!.rows.filter((r) => r.state === "placed").map((r) => r.key);
    expect(keys).toEqual([epicKey(a.id), epicKey(first.id)]);
    expect((await getPlaceNext(open.id))!.placed).toEqual([]);
  });

  it("History keeps a settled one, saying what was placed and what waits", async () => {
    listen();
    const { p, open } = await prepared(async (id) => [
      { epicId: (await epic(id, "Next")).id, proposalId: null, milestone: "M1", line: "N." },
      { epicId: null, proposalId: (await proposal(id, "Till")).id, milestone: "M2", line: "T." },
    ]);
    await answer(req({ outcome: "placed" }, "loopback"), params(p.id, open.id));
    const at = new Date().toISOString();
    const [row] = await settledRows([{ key: `place_next:${open.id}`, arrivedAt: at, openedAt: null, goneAt: at } as never]);
    expect(row.settled).toMatchObject({ how: "Placed" });
    expect(row.settled!.then).toMatch(/^: [A-Z]+-\d+ placed; 1 is placed once you accept the proposal$/);
  });
});

/** What each of these journeys records of the yes that wrote it: the item and the person. */
async function rawJourneyYes(refs: string[]) {
  const rows = (await connection.db
    .prepare("SELECT ref, place_next_id, yes_person_name FROM journeys WHERE ref IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
    .all(JSON.stringify(refs))) as { ref: string; place_next_id: string; yes_person_name: string }[];
  return refs.map((ref) => rows.find((r) => r.ref === ref));
}

/** An open milestone on the product, waiting for work. */
async function milestone(productId: string, title: string) {
  const m = await createTodo(productId, title, BY_HUMAN, "What it delivers.");
  await setMilestone(BY_PLATFORM, m.id, true);
  return m;
}

const ADDED: PlaceNextMilestone = {
  todoId: null,
  ref: null,
  title: "Venues sell passes",
  delivers: "Second, after Sign-in: a venue sets its prices and sells a pass alone.",
  doneWhen: ["A venue sells a pass with nobody's help.", "A guest buys one."],
  journeys: [
    { title: "A venue owner sets prices", roles: ["Venue owner"], why: "A pass is how most venues sell." },
    { title: "A guest buys a pass", roles: ["Guest", "Venue owner"], why: "It fills a class." },
  ],
  roadmapPosition: 2,
};

describe("Place in this order with the milestones it adds or changes (AFK-12526)", () => {
  const placedKeys = async (productId: string) => (await readOrders()).byProduct.get(productId)!.rows.filter((r) => r.state === "placed").map((r) => r.key);
  const milestoneOf = async (productId: string, title: string) => (await listTodosForProduct(productId)).find((t) => t.title === title && t.milestoneAt !== null);

  it("files the added milestone, rewrites the changed one, adds and rewrites their journeys, and puts each ready epic into its milestone, placing each just ahead of the next", async () => {
    listen();
    const { signInPerson } = await import("@/lib/store/bound/people");
    const sam = await signInPerson({ issuer: "test", subject: `sam-${Math.random()}`, name: "Sam Okafor" });
    let refs = { a: "", b: "", signIn: "", door: "", kept: "", changed: "" };
    let ids = { a: "", b: "", signIn: "", door: "" };
    const { p, first, open } = await prepared(async (id) => {
      const a = await epic(id, "Ready A");
      const b = await epic(id, "Ready B");
      const signIn = await milestone(id, "Sign-in");
      const door = await milestone(id, "Payments at the door");
      const kept = await addJourney({ productId: id, title: "A walk-in pays at the desk", roles: ["Front desk"], why: "No second till." });
      const changed = await addJourney({ productId: id, title: "A guest pays at the door", roles: ["Guest"], why: "Cash." });
      refs = { a: a.ref, b: b.ref, signIn: signIn.ref, door: door.ref, kept: kept.ref, changed: changed.ref };
      ids = { a: a.id, b: b.id, signIn: signIn.id, door: door.id };
      return [
        { epicId: a.id, proposalId: null, milestone: "Sign-in", milestoneId: signIn.id, addsMilestone: false, line: "A." },
        { epicId: b.id, proposalId: null, milestone: ADDED.title, milestoneId: null, addsMilestone: true, line: "B." },
      ];
    });
    const changedDoor: PlaceNextMilestone = {
      todoId: ids.door,
      ref: refs.door,
      title: "Card payments at the desk",
      delivers: "Passes move out, so this is card payments at the desk alone.",
      doneWhen: ["A walk-in pays by card."],
      journeys: [
        { ref: refs.kept, title: "A walk-in pays at the desk", roles: ["Front desk"], why: "No second till." },
        { ref: refs.changed, title: "A guest pays at the door by card", roles: ["Guest"], why: "No cash.", changed: true },
      ],
      roadmapPosition: 3,
    };
    await preparePlaceNext(open.id, { rows: open.rows, milestones: [ADDED, changedDoor], runOutAt: open.runOutAt, perDay: 150, sessionId: "pm-session" });

    expect((await answer(req({ outcome: "placed" }, `person:${sam.id}`), params(p.id, open.id))).status).toBe(200);
    const filed = (await milestoneOf(p.id, ADDED.title))!;
    expect((await getTodo(filed.id))!.body).toBe(`${ADDED.delivers}\n\nAdded from What to place next on Sam Okafor's Place in this order. Once its work is done, its Do walks its done-when and its journeys on what is live and puts each to the person.`);
    const journeys = await journeysOnProduct(p.id);
    const added = journeys.filter((j) => ADDED.journeys.some((g) => g.title === j.title));
    expect(added.map((j) => [j.title, j.state, j.creatorSessionId])).toEqual([
      ["A venue owner sets prices", "being_built", "pm-session"],
      ["A guest buys a pass", "being_built", "pm-session"],
    ]);
    expect((await getTodo(filed.id))!.acceptance).toBe(`1. A venue sells a pass with nobody's help.\n2. A guest buys one.\nJourney: ${added.map((j) => j.ref).join(", ")}`);
    expect((await roadmapPositions(p.id)).get(filed.id)).toBe(2);
    // The changed one: its title, criteria naming every journey its part names, and a dated line on what it now delivers.
    const door = (await getTodo(ids.door))!;
    expect({ title: door.title, acceptance: door.acceptance, dated: door.body.includes("on Sam Okafor's Place in this order: Passes move out, so this is card payments at the desk alone.") }).toEqual({
      title: "Card payments at the desk",
      acceptance: `1. A walk-in pays by card.\nJourney: ${refs.kept}, ${refs.changed}`,
      dated: true,
    });
    expect(journeys.find((j) => j.ref === refs.changed)!.title).toBe("A guest pays at the door by card");
    // Each journey written records the item and the person's yes.
    const { getJourney } = await import("@/lib/store/bound/journeys");
    expect(await rawJourneyYes([...added.map((j) => j.ref), refs.changed])).toEqual([...added.map((j) => j.ref), refs.changed].map((ref) => ({ ref, place_next_id: open.id, yes_person_name: "Sam Okafor" })));
    expect((await getJourney(refs.kept))!.title).toBe("A walk-in pays at the desk");
    // Each epic in its milestone, each milestone placed just ahead of the next listed one, the first after what was placed.
    expect(await placedKeys(p.id)).toEqual([epicKey(first.id), milestoneKey(ids.signIn), milestoneKey(filed.id)]);
    const settled = (await getPlaceNext(open.id))!;
    expect(settled).toMatchObject({
      state: "placed",
      placed: [refs.a, refs.b],
      applied: {
        milestones: [{ ref: filed.ref, title: ADDED.title, added: true }, { ref: refs.door, title: "Card payments at the desk", added: false }],
        journeysAdded: added.map((j) => j.ref),
        journeysRewritten: [refs.changed],
        leftOut: [],
        milestoneOf: { [ADDED.title]: filed.id },
      },
    });
    // History says what was placed, added and changed.
    const at = new Date().toISOString();
    const [row] = await settledRows([{ key: `place_next:${open.id}`, arrivedAt: at, openedAt: null, goneAt: at } as never]);
    expect(row.settled).toMatchObject({ how: "Placed", by: { name: "Sam Okafor" } });
    expect(row.settled!.then).toBe(`: ${refs.a} and ${refs.b} placed, ${ADDED.title} and Card payments at the desk added or changed, 2 journeys added`);
    // Settled once: a second press files nothing again.
    expect((await answer(req({ outcome: "placed" }, `person:${sam.id}`), params(p.id, open.id))).status).toBe(409);
    expect((await listTodosForProduct(p.id)).filter((t) => t.title === ADDED.title)).toHaveLength(1);
    expect((await journeysOnProduct(p.id)).length).toBe(journeys.length);
  });

  it("leaves out an added milestone Plan now holds under its title and a journey whose title the product holds, with a line, and files no second one", async () => {
    listen();
    let b = { id: "", ref: "" };
    const { p, open } = await prepared(async (id) => {
      b = await epic(id, "Ready B");
      return [{ epicId: b.id, proposalId: null, milestone: ADDED.title, milestoneId: null, addsMilestone: true, line: "B." }];
    });
    const other: PlaceNextMilestone = { ...ADDED, title: "Instructors run their day", journeys: [{ title: "An instructor checks in", roles: ["Instructor"], why: "The register." }] };
    await preparePlaceNext(open.id, {
      rows: [...open.rows, { epicId: (await epic(p.id, "Ready C")).id, proposalId: null, milestone: other.title, milestoneId: null, addsMilestone: true, line: "C." }],
      milestones: [ADDED, other],
      runOutAt: open.runOutAt,
      perDay: 150,
      sessionId: null,
    });
    // A kick-off filed one of the same title meanwhile, and a journey of the other's title.
    const held = await milestone(p.id, "venues sell passes");
    const heldJourney = await addJourney({ productId: p.id, title: "An instructor checks in", roles: ["Instructor"], why: "Held." });
    const pane = (await (await read(new Request("http://afk.test/x"), params(p.id, open.id))).json()) as { held: unknown };
    expect(pane.held).toEqual({ milestones: [{ title: ADDED.title, ref: held.ref }], journeys: [{ title: "An instructor checks in", ref: heldJourney.ref }] });

    expect((await answer(req({ outcome: "placed" }, "loopback"), params(p.id, open.id))).status).toBe(200);
    expect((await listTodosForProduct(p.id)).filter((t) => t.milestoneAt !== null && /venues sell passes/i.test(t.title))).toHaveLength(1);
    expect((await journeysOnProduct(p.id)).filter((j) => j.title === "An instructor checks in")).toHaveLength(1);
    const settled = (await getPlaceNext(open.id))!;
    expect(settled.applied!.leftOut).toEqual([
      `The milestone "${ADDED.title}" is on Plan already as ${held.ref}, so it is not added again, and its work goes into ${held.ref}.`,
      `The journey "An instructor checks in" is on Journeys already as ${heldJourney.ref}, so it is named, not added again.`,
    ]);
    const instructors = (await milestoneOf(p.id, other.title))!;
    expect((await getTodo(instructors.id))!.acceptance).toContain(`Journey: ${heldJourney.ref}`);
    // B's epic went into the one Plan held, which joined Plan.
    expect(await placedKeys(p.id)).toContain(milestoneKey(held.id));
    expect((await needsOf(held.id)).needs.length).toBeGreaterThan(0);
  });

  it("puts the epic of a proposal accepted later into the milestone its row names", async () => {
    listen();
    let waiting = "";
    const { p, open } = await prepared(async (id) => {
      waiting = (await proposal(id, "Account")).id;
      return [{ epicId: null, proposalId: waiting, milestone: ADDED.title, milestoneId: null, addsMilestone: true, line: "The account page." }];
    });
    await preparePlaceNext(open.id, { rows: open.rows, milestones: [ADDED], runOutAt: open.runOutAt, perDay: 150, sessionId: null });
    expect((await answer(req({ outcome: "placed" }, "loopback"), params(p.id, open.id))).status).toBe(200);
    const filed = (await milestoneOf(p.id, ADDED.title))!;
    // Added, it waits for work off Plan until the proposal's epic comes.
    expect(await placedKeys(p.id)).not.toContain(milestoneKey(filed.id));
    expect((await answerProposal(req({ outcome: "accepted" }, "loopback"), { params: Promise.resolve({ id: p.id, proposalId: waiting }) })).status).toBe(200);
    const account = await epic(p.id, "Account");
    expect(await recordProposalEpic((await getProposal(waiting))!, account.ref)).toMatchObject({ placed: true });
    expect(await placedKeys(p.id)).toContain(milestoneKey(filed.id));
    expect((await needsOf(filed.id)).needs.map((n) => n.ref)).toEqual((await listTodosForProduct(p.id)).filter((t) => t.epicId === account.id).map((t) => t.ref));
  });

  it("stays refused to a session's token", async () => {
    listen();
    const { p, open } = await prepared(async (id) => [{ epicId: (await epic(id, "Next")).id, proposalId: null, milestone: ADDED.title, milestoneId: null, addsMilestone: true, line: "N." }]);
    await preparePlaceNext(open.id, { rows: open.rows, milestones: [ADDED], runOutAt: open.runOutAt, perDay: 150, sessionId: null });
    expect((await answer(req({ outcome: "placed" }, "runner:s1"), params(p.id, open.id))).status).toBe(403);
    expect(await milestoneOf(p.id, ADDED.title)).toBeUndefined();
    expect((await getPlaceNext(open.id))!.state).toBe("open");
  });
});

/* AFK-12885: Place in this order and a proposal's Accept place behind a need that takes a decision, as every Place does. */
describe("Place in this order and a proposal's Accept behind a need that takes a decision", () => {
  async function gatedEpic(productId: string, title: string, needId: string) {
    const e = await createEpic({ productId, title });
    const t = await createTodo(productId, `${title} work`, BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, t.id, e.id);
    await addTodoNeed(BY_PLATFORM, t.id, needId);
    return e;
  }

  it.each(DECISION_WORDS)("places each epic whose work needs a todo that is %s, and leaves that need as it was", async (why) => {
    listen();
    let gated = { id: "", ref: "" };
    let need = { id: "", ref: "" };
    let waiting = "";
    const { p, first, open } = await prepared(async (id) => {
      need = await needTakingDecision(id, why);
      gated = await gatedEpic(id, "Gated", need.id);
      waiting = (await proposal(id, "Account")).id;
      return [
        { epicId: gated.id, proposalId: null, milestone: "M1", line: "Gated." },
        { epicId: null, proposalId: waiting, milestone: "M2", line: "The account page." },
      ];
    });
    const before = await decisionStanding(need.id);

    expect((await answer(req({ outcome: "placed" }, "loopback"), params(p.id, open.id))).status).toBe(200);
    expect((await getPlaceNext(open.id))!).toMatchObject({ state: "placed", placed: [gated.ref] });
    const placedKeys = async () => (await readOrders()).byProduct.get(p.id)!.rows.filter((r) => r.state === "placed").map((r) => r.key);
    expect(await placedKeys()).toEqual([epicKey(first.id), epicKey(gated.id)]);

    expect((await answerProposal(req({ outcome: "accepted" }, "loopback"), { params: Promise.resolve({ id: p.id, proposalId: waiting }) })).status).toBe(200);
    const account = await gatedEpic(p.id, "Account", need.id);
    expect(await recordProposalEpic((await getProposal(waiting))!, account.ref)).toMatchObject({ placed: true });
    expect(await placedKeys()).toEqual([epicKey(first.id), epicKey(gated.id), epicKey(account.id)]);
    expect(await decisionStanding(need.id)).toEqual(before);
  });
});
