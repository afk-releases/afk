import { afterEach, describe, expect, it, vi } from "vitest";
import { draftAmendment, getAmendment } from "@/lib/store/bound/amendments";
import { addSlide, createDeck, getSlide, holdCurrentDeck } from "@/lib/store/bound/decks";
import { publishDesign } from "@/lib/store/bound/designs";
import { createDoc, getDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { getInboxPush, recordInboxArrival, recordInboxGone } from "@/lib/store/bound/inbox-pushes";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { showProposalOnSlide, setProposalArchitecture, createProposal, getProposal } from "@/lib/store/bound/proposals";
import { createSession } from "@/lib/store/bound/sessions";
import { roleWordsDue } from "@/lib/store/bound/do-messages";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type ProposalArchitecture } from "@/lib/domain/activity";
import { ARCHITECTURE_TITLE } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { settledRows } from "@/lib/inbox";
import { readHistory } from "@/lib/inbox-history";
import { stayRow } from "@/lib/inbox-push";
import { PERSON_HEADER } from "@/lib/sign-in";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";
import { readOrders } from "@/lib/order-read";
import { epicKey } from "@/lib/order";
import { recordProposalEpic } from "@/lib/proposals";
import { roleWakes } from "@/lib/role-wakes";
import { log } from "@/lib/log";
import { requestNote, withRequestNote, type RequestNote } from "@/lib/request-note";
import { POST as answer } from "./route";
import { POST as message } from "../messages/route";
import { GET as read } from "../route";

/**
 * A proposal's person-only presses in the Inbox (AFK-1951): Accept, Reject,
 * Redirect and the box's send each reach the product manager naming the
 * proposal, and each is refused to anything but a person.
 */

// The architect hears an answered Architecture change through a live or woken session, which these tests don't start.
// Its stand-in keeps the request note it ran under, and can be made never to end or to fail (AFK-7883).
const architectTold = vi.hoisted(() => ({ count: 0, notes: [] as (RequestNote | undefined)[], hang: false, fail: false }));
vi.mock(import("@/lib/sitting"), async (actual) => {
  const { requestNote } = await import("@/lib/request-note");
  return {
    ...(await actual()),
    tellOwnerOfAmendments: async () => {
      architectTold.count++;
      architectTold.notes.push(requestNote());
      if (architectTold.hang) await new Promise(() => {});
      if (architectTold.fail) throw new Error("the architect's session could not be woken");
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(architectTold, { count: 0, notes: [], hang: false, fail: false });
});

type Told = { productId: string; message: string; event: { type: string; payload: Record<string, unknown> }; label?: string; note: RequestNote | undefined };

/**
 * The product manager's ear: what each press told it, and the request note
 * it ran under, with no session started. `hang` never ends a tell, as a wake
 * behind adoption or another wake can outlast the door; `fail` throws.
 */
function listen(opts: { hang?: boolean; fail?: boolean } = {}) {
  const told: Told[] = [];
  vi.spyOn(roleWakes, "tell").mockImplementation(async (to, say, o) => {
    const said = (await say(null))!;
    told.push({ productId: to.roleOf.productId, message: said.message, event: said.event as never, label: o.wake?.label, note: requestNote() });
    if (opts.hang) await new Promise(() => {});
    if (opts.fail) throw new Error("the product manager's session could not be woken");
    return { dropped: "none live" };
  });
  return told;
}

/** Until what a press tells after its reply has been said. */
const heard = (list: unknown[], n = 1) => vi.waitFor(() => expect(list.length).toBeGreaterThanOrEqual(n));
const architectHeard = (n = 1) => vi.waitFor(() => expect(architectTold.count).toBe(n));

async function proposal() {
  const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
  const { design } = await publishDesign({
    owner: { productId: product.id },
    manifest: { title: "Account", boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] },
    files: [],
    note: "v1",
    sessionId: null,
  });
  const p = await createProposal({ productId: product.id, title: "Account", line: "A venue sees what it pays", points: [], designId: design.id, version: 1, sessionId: null });
  return { product, p };
}

function req(body: unknown, who: string | null): Request {
  return new Request("http://afk.test/x", {
    method: "POST",
    headers: { "content-type": "application/json", ...(who ? { [PERSON_HEADER]: who } : {}) },
    body: JSON.stringify(body),
  });
}

const params = (id: string, proposalId: string) => ({ params: Promise.resolve({ id, proposalId }) });

describe("a proposal's presses are a person's alone", () => {
  for (const who of ["runner:s1", "driver:tier.local", "mac:m1", "research:r1", null]) {
    it(`refuses Accept, Reject, Redirect and the box's send to ${who ?? "a call no proxy named"}`, async () => {
      const told = listen();
      const { product, p } = await proposal();
      for (const outcome of ["accepted", "rejected", "redirected"]) {
        const res = await answer(req({ outcome, note: "words" }, who), params(product.id, p.id));
        expect(res.status).toBe(403);
      }
      expect((await message(req({ body: "Why?" }, who), params(product.id, p.id))).status).toBe(403);
      expect(told).toEqual([]);
      expect((await getProposal(p.id))!.versions[0].answer).toBeNull();
    });
  }
});

describe("answering a proposal in the Inbox", () => {
  it("Redirect needs words, keeps it open and wakes the product manager with them, naming the proposal", async () => {
    const told = listen();
    const { product, p } = await proposal();
    expect((await answer(req({ outcome: "redirected" }, "loopback"), params(product.id, p.id))).status).toBe(400);
    // Words past the most afk keeps are refused in words, never cut (AFK-8984).
    const long = await answer(req({ outcome: "redirected", note: "w".repeat(NOTE_MAX + 1) }, "loopback"), params(product.id, p.id));
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: string }).error).toBe(tooLongWords(NOTE_MAX + 1, NOTE_MAX));
    const longMessage = await message(req({ body: "w".repeat(NOTE_MAX + 1) }, "loopback"), params(product.id, p.id));
    expect(longMessage.status).toBe(400);
    expect(((await longMessage.json()) as { error: string }).error).toBe(tooLongWords(NOTE_MAX + 1, NOTE_MAX));
    const res = await answer(req({ outcome: "redirected", note: "Show the card too" }, "loopback"), params(product.id, p.id));
    expect(res.status).toBe(200);
    expect((await getProposal(p.id))).toMatchObject({ state: "open", versions: [{ answer: "redirected", note: "Show the card too" }] });
    await heard(told);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ productId: product.id, label: "Proposal: Account", event: { type: "proposal_answered", payload: { proposalId: p.id, outcome: "redirected", note: "Show the card too" } } });
    expect(told[0].message).toContain(`id ${p.id}`);
    expect(told[0].message).toContain('"Show the card too"');
    expect(told[0].message).toContain("publish_design");
    // Answered once: a second press on the same version is a 409.
    expect((await answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id))).status).toBe(409);
  });

  it("Reject closes it, and with no words tells the product manager to ask why", async () => {
    const told = listen();
    const { product, p } = await proposal();
    expect((await answer(req({ outcome: "rejected" }, "loopback"), params(product.id, p.id))).status).toBe(200);
    expect((await getProposal(p.id))!.state).toBe("rejected");
    await heard(told);
    expect(told[0].message).toContain("never guess what fell short");
  });

  it("a message from the box reaches the product manager with the proposal named, and leaves it open", async () => {
    const told = listen();
    const { product, p } = await proposal();
    expect((await message(req({ body: "What about refunds?" }, "loopback"), params(product.id, p.id))).status).toBe(200);
    await heard(told);
    expect(told[0]).toMatchObject({ event: { type: "proposal_message", payload: { proposalId: p.id, body: "What about refunds?" } } });
    expect(told[0].message).toContain(`id ${p.id}`);
    expect(told[0].message).toContain("read_proposal");
    const after = (await getProposal(p.id))!;
    expect(after.state).toBe("open");
    expect(after.messages).toMatchObject([{ from: "person", body: "What about refunds?" }]);
  });

  it("refuses a proposal on another product", async () => {
    listen();
    const { p } = await proposal();
    const other = await createProduct(`other-${Math.random().toString(36).slice(2, 8)}`);
    expect((await answer(req({ outcome: "accepted" }, "loopback"), params(other.id, p.id))).status).toBe(404);
  });

  it("Accept wakes the product manager to file it, and its epic is placed at the end of the order with no deck held", async () => {
    const told = listen();
    const { product, p } = await proposal();
    expect((await answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id))).status).toBe(200);
    await heard(told);
    expect(told[0].message).toContain("create_epic");
    expect(told[0].message).toContain(`propose with proposal ${p.id} and epic`);
    // What the product manager then does: files the epic, and propose records it.
    const epic = await createEpic({ productId: product.id, title: "Account" });
    const todo = await createTodo(product.id, "the account page", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, todo.id, epic.id);
    expect(await recordProposalEpic((await getProposal(p.id))!, epic.ref)).toMatchObject({ epic: epic.ref, placed: true, at: "end" });
    expect((await getProposal(p.id))!.epicId).toBe(epic.id);
    const row = (await readOrders()).byProduct.get(product.id)!.rows.find((r) => r.key === epicKey(epic.id))!;
    expect(row.state).toBe("placed");
    // One proposal leads to one epic.
    const other = await createEpic({ productId: product.id, title: "Other" });
    await expect(recordProposalEpic((await getProposal(p.id))!, other.ref)).rejects.toThrow(/another epic/);
  });

  it("History says an accepted proposal was filed and placed once its epic is recorded, though its row was written at the press", async () => {
    listen();
    const { product, p } = await proposal();
    const key = `proposal:${p.id}`;
    await recordInboxArrival(key, null, new Date().toISOString());
    await answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id));
    // The push tick, as the Accept takes it out of Needs you: its row is written onto the stay then.
    const [item] = await settledRows([(await getInboxPush(key))!]);
    await recordInboxGone(key, new Date().toISOString(), stayRow(item));
    const historyRow = async () => (await readHistory(null, 50, new Set([product.id]))).items.find((i) => i.title === p.title)!;
    expect((await historyRow()).settled).toMatchObject({ how: "Accepted", then: ", being filed" });
    const epic = await createEpic({ productId: product.id, title: "Account" });
    const todo = await createTodo(product.id, "the account page", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, todo.id, epic.id);
    await recordProposalEpic((await getProposal(p.id))!, epic.ref);
    expect((await historyRow()).settled).toMatchObject({ how: "Accepted", then: ", filed and placed" });
  });

  it("places an accepted proposal's epic ahead of the row What to place next listed it before", async () => {
    listen();
    const { product, p } = await proposal();
    const epics = [];
    for (const title of ["One", "Two"]) {
      const e = await createEpic({ productId: product.id, title });
      const t = await createTodo(product.id, `${title} work`, BY_HUMAN);
      await setTodoEpic(BY_PLATFORM, t.id, e.id);
      epics.push(e);
    }
    const { placeEpic } = await import("@/lib/place");
    for (const e of epics) await placeEpic(BY_PLATFORM, product.id, e.id, "end");
    const { setProposalPlace } = await import("@/lib/store/bound/proposals");
    await setProposalPlace(p.id, 2);
    await answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id));
    const mine = await createEpic({ productId: product.id, title: "Account" });
    const t = await createTodo(product.id, "the account page", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, t.id, mine.id);
    const placed = await recordProposalEpic((await getProposal(p.id))!, mine.ref);
    expect(placed).toMatchObject({ epic: mine.ref, placed: true, at: "before" });
    const rows = (await readOrders()).byProduct.get(product.id)!.rows.filter((r) => r.state === "placed").map((r) => r.key);
    expect(rows).toEqual([epicKey(epics[0].id), epicKey(mine.id), epicKey(epics[1].id)]);
    const row = (await readOrders()).byProduct.get(product.id)!.rows.find((r) => r.key === epicKey(mine.id))!;
    expect(row.moved?.by).toBe("product_manager");
  });

  it("refuses to record an epic on a proposal nobody accepted", async () => {
    const { product, p } = await proposal();
    const epic = await createEpic({ productId: product.id, title: "Account" });
    await expect(recordProposalEpic(p, epic.ref)).rejects.toThrow(/not accepted/);
  });

  it("reads the pane: its versions' boards", async () => {
    const { product, p } = await proposal();
    const res = await read(new Request("http://afk.test/x"), params(product.id, p.id));
    const body = (await res.json()) as { proposal: { id: string }; boards: Record<string, { file: string }[]> };
    expect(body.proposal.id).toBe(p.id);
    expect(body.boards["1"].map((b) => b.file)).toEqual(["a.html"]);
  });
});

/**
 * What a press tells, it tells once the reply is on its way (AFK-7883):
 * telling the sender can wake its role's session, a wait past the door's
 * 15 s, and everything the press writes is written by then.
 */
describe("a press replies before its sender is told", () => {
  const DOOR_MS = 15_000;

  it("Accept, Reject, Redirect and a message each reply, written, however long telling the sender waits", async () => {
    const told = listen({ hang: true });
    for (const [outcome, note, state] of [
      ["accepted", null, "accepted"],
      ["rejected", "Not now", "rejected"],
      ["redirected", "Show the card too", "open"],
    ] as const) {
      const { product, p } = await proposal();
      const began = Date.now();
      const res = await answer(req({ outcome, note }, "loopback"), params(product.id, p.id));
      expect(Date.now() - began).toBeLessThan(DOOR_MS);
      expect(res.status).toBe(200);
      expect((await getProposal(p.id))!).toMatchObject({ state, versions: [{ answer: outcome }] });
    }
    const { product, p } = await proposal();
    const began = Date.now();
    const res = await message(req({ body: "What about refunds?" }, "loopback"), params(product.id, p.id));
    expect(Date.now() - began).toBeLessThan(DOOR_MS);
    expect(res.status).toBe(200);
    expect((await getProposal(p.id))!.messages).toMatchObject([{ from: "person", body: "What about refunds?" }]);
    // Each still reached the sender, whose tell never ends here.
    await heard(told, 4);
    expect(told.map((t) => t.event.type)).toEqual(["proposal_answered", "proposal_answered", "proposal_answered", "proposal_message"]);
  });

  it("replies the same where telling the sender fails, and logs it", async () => {
    const told = listen({ fail: true });
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    const { product, p } = await proposal();
    expect((await answer(req({ outcome: "rejected", note: "Not now" }, "loopback"), params(product.id, p.id))).status).toBe(200);
    expect((await getProposal(p.id))!.state).toBe("rejected");
    expect((await message(req({ body: "Why not?" }, "loopback"), params(product.id, p.id))).status).toBe(200);
    await heard(told, 2);
    await vi.waitFor(() => expect(errors.mock.calls.map(([module, line]) => `${module}: ${line}`)).toEqual([
      `proposals: the rejected answer on proposal ${p.id}, to its product_manager wasn't told: the product manager's session could not be woken`,
      `proposals: a message on proposal ${p.id}, to its product_manager wasn't told: the product manager's session could not be woken`,
    ]));
  });

  /* Verification standard 2.44: what goes on after the reply is the server's own work, never the person's request. */
  it("tells the sender outside the request's note", async () => {
    const told = listen();
    const { product, p } = await proposal();
    const note: RequestNote = { statements: 0, bytes: null, source: "person" };
    expect((await withRequestNote(note, () => answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id)))).status).toBe(200);
    expect((await withRequestNote(note, () => message(req({ body: "And refunds?" }, "loopback"), params(product.id, p.id)))).status).toBe(200);
    await heard(told, 2);
    expect(told.map((t) => t.note)).toEqual([undefined, undefined]);
  });
});

/**
 * A proposal that changes the product's shape carries the architect's
 * Architecture change (AFK-2432): Accept accepts both in one press, Reject
 * declines it with the proposal, and the pane reads it before and after.
 */
describe("a proposal carrying its architecture", () => {
  const ACCEPTED = 'C4Context\n  Person(staff, "Staff")\n  System(shop, "Shop")\n';
  const ADDED = 'C4Context\n  Person(staff, "Staff")\n  Person(guest, "Guest")\n  System(shop, "Shop")\n';

  async function carrying(opts: { architectOn?: boolean } = {}) {
    const { product, p } = await proposal();
    await setProductRole(product.id, "architect", opts.architectOn ?? true);
    const architect = await createSession("product", product.id, "Architect", "architect");
    const doc = await createDoc({ productId: product.id, roleJob: "architect" }, ARCHITECTURE_TITLE, ACCEPTED);
    await setDocAccepted(doc.id, true);
    const trust = await createTodo(product.id, "Guests order from their phones", BY_HUMAN, "A guest is a new person in the context.");
    const amendment = await draftAmendment({
      productId: product.id,
      trustTodoId: trust.id,
      sessionId: architect.id,
      oldString: '  Person(staff, "Staff")\n',
      newString: '  Person(staff, "Staff")\n  Person(guest, "Guest")\n',
      replaceAll: false,
      document: "architect",
    });
    await setProposalArchitecture(p.id, trust.id);
    return { product, p, doc, trust, amendment };
  }

  const pane = async (productId: string, id: string) =>
    ((await (await read(new Request("http://afk.test/x"), params(productId, id))).json()) as { architecture: ProposalArchitecture | null }).architecture;

  it("reads its Architecture change before and after on the pane, and none where the architect is off or it carries none", async () => {
    listen();
    const { product, p, trust } = await carrying();
    expect(await pane(product.id, p.id)).toEqual({ trust: { ref: trust.ref, title: trust.title }, state: "pending", views: { before: ACCEPTED, after: ADDED } });
    const off = await carrying({ architectOn: false });
    expect(await pane(off.product.id, off.p.id)).toBeNull();
    const plain = await proposal();
    expect(await pane(plain.product.id, plain.p.id)).toBeNull();
  });

  it("Accept writes its architecture and accepts the proposal in one press, and the architect hears it", async () => {
    const told = listen();
    const { product, p, doc, amendment } = await carrying();
    expect((await answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id))).status).toBe(200);
    expect((await getProposal(p.id))!.state).toBe("accepted");
    expect((await getAmendment(amendment.id))!.outcome).toBe("accepted");
    expect((await getDoc(doc.id))!.content).toBe(ADDED);
    await architectHeard();
    await heard(told);
    expect(told[0].message).toContain("create_epic");
    // Settled, the pane still draws what was accepted with it.
    expect(await pane(product.id, p.id)).toMatchObject({ state: "accepted", views: { before: ACCEPTED, after: ADDED } });
  });

  it("Reject declines its architecture with it, leaving the Architecture unchanged", async () => {
    listen();
    const { product, p, doc, amendment } = await carrying();
    expect((await answer(req({ outcome: "rejected", note: "Not this year" }, "loopback"), params(product.id, p.id))).status).toBe(200);
    expect((await getProposal(p.id))!.state).toBe("rejected");
    expect(await getAmendment(amendment.id)).toMatchObject({ outcome: "rejected", note: 'Its proposal, "Account", was rejected: Not this year' });
    expect((await getDoc(doc.id))!.content).toBe(ACCEPTED);
    await architectHeard();
  });

  it("isn't accepted where its architecture can't be written, and the architect is told to redraw it", async () => {
    listen();
    const { product, p, doc } = await carrying();
    // The Architecture moved under the change since it was drafted.
    const { updateDoc } = await import("@/lib/store/bound/docs");
    await updateDoc(doc.id, { content: 'C4Context\n  Person(staff, "Staff members")\n  System(shop, "Shop")\n' });
    await setDocAccepted(doc.id, true);
    const res = await answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/Its architecture wasn't written/);
    expect((await getProposal(p.id))!.state).toBe("open");
    await architectHeard();
    // The Accept was put back, so its sender owes nothing for a sweep to say (AFK-8419).
    const far = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    expect((await roleWordsDue(far, far)).filter((w) => w.productId === product.id)).toEqual([]);
  });

  it("Accept and Reject reply, the architecture written or declined, however long telling the architect and the sender waits (AFK-7883)", async () => {
    listen({ hang: true });
    architectTold.hang = true;
    for (const [outcome, state] of [
      ["accepted", "accepted"],
      ["rejected", "rejected"],
    ] as const) {
      const { product, p, amendment } = await carrying();
      const began = Date.now();
      const res = await answer(req({ outcome, note: "Not this year" }, "loopback"), params(product.id, p.id));
      expect(Date.now() - began).toBeLessThan(15_000);
      expect(res.status).toBe(200);
      expect((await getProposal(p.id))!.state).toBe(state);
      expect((await getAmendment(amendment.id))!.outcome).toBe(state);
    }
    await architectHeard(2);
  });

  it("tells the architect after a refused write's reply, outside the request's note, and the sender nothing (AFK-7883)", async () => {
    const told = listen();
    const { product, p, doc } = await carrying();
    const { updateDoc } = await import("@/lib/store/bound/docs");
    await updateDoc(doc.id, { content: 'C4Context\n  Person(staff, "Staff members")\n  System(shop, "Shop")\n' });
    await setDocAccepted(doc.id, true);
    architectTold.hang = true;
    const note: RequestNote = { statements: 0, bytes: null, source: "person" };
    const res = await withRequestNote(note, () => answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id)));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/The architect is told and redraws it/);
    await architectHeard();
    expect(architectTold.notes).toEqual([undefined]);
    expect(told).toEqual([]);
  });

  it("tells the architect, then the sender, outside the request's note, and logs an architect's tell that fails (AFK-7883)", async () => {
    const told = listen();
    architectTold.fail = true;
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    const { product, p } = await carrying();
    const note: RequestNote = { statements: 0, bytes: null, source: "person" };
    expect((await withRequestNote(note, () => answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id)))).status).toBe(200);
    await heard(told);
    expect(architectTold.notes).toEqual([undefined]);
    expect(told.map((t) => t.note)).toEqual([undefined]);
    expect(errors.mock.calls.map(([, line]) => line)).toEqual([`the Architecture change on proposal ${p.id}, to the architect wasn't told: the architect's session could not be woken`]);
  });
});

/* AFK-1955: a kick-off shows the first milestone's proposals on the stage
   too, and an answer in the Inbox is written on the open kick-off's slide,
   so the stage does not ask it again. */
describe("answering a proposal a kick-off shows", () => {
  it("answers the open kick-off's slide showing it, in the Inbox's words", async () => {
    listen();
    const { product, p } = await proposal();
    const deck = await createDeck(product.id);
    const slide = await addSlide(deck.id, { kind: "proposal", title: p.title, line: p.line });
    await addSlide(deck.id, { kind: "note", title: "Close", line: "Nothing is placed until you finish" });
    await showProposalOnSlide(p.id, slide.id);
    expect((await answer(req({ outcome: "rejected", note: "Not this year" }, "loopback"), params(product.id, p.id))).status).toBe(200);
    expect(await getSlide(slide.id)).toMatchObject({ outcome: "rejected", note: "Not this year" });
  });

  it("leaves a past kick-off's slide alone: it is that sitting's record", async () => {
    listen();
    const { product, p } = await proposal();
    const deck = await createDeck(product.id);
    const slide = await addSlide(deck.id, { kind: "proposal", title: p.title, line: p.line });
    await showProposalOnSlide(p.id, slide.id);
    await holdCurrentDeck(product.id);
    expect((await answer(req({ outcome: "accepted" }, "loopback"), params(product.id, p.id))).status).toBe(200);
    expect((await getSlide(slide.id))!.outcome).toBeNull();
  });
});
