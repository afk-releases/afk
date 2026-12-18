import { describe, expect, it, vi } from "vitest";

/**
 * Tidying a team's requests before a booked conversation (AFK-14298), on the
 * store: which teams the clock claims, and once; the tidy's refusals, each
 * writing nothing; and what each part writes: a merge moving the waiting
 * work, what we know and part answers onto the request kept and closing the
 * duplicate as merged, an answer found elsewhere recorded with where and
 * closing the request done, a rewrite with the old words in the todo's
 * history, and the order.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-tidy-"));
});

const { createClient } = await import("../store/bound/clients");
const { createProduct, getTodo } = await import("../store/bound/products");
const { createTodo, fileHold } = await import("../store/bound/todo-writes");
const { needsForTodos } = await import("../store/bound/needs");
const { createDoc } = await import("../store/bound/docs");
const { createTeam, getRequest, recordEvents, requestEvents, setTidier, teamConversations, updateTeam } = await import("../store/bound/teams");
const { todoHistoryPage } = await import("../store/bound/todo-history");
const { listDecisions } = await import("../store/bound/audit");
const { BY_HUMAN } = await import("../domain/todos");
const { answerRequest } = await import("./team-press");
const { briefCut, briefPayload } = await import("../team-brief");
const { signInPerson } = await import("../store/bound/people");
const { getTeam, setTeamHolder } = await import("../store/bound/teams");
const { requestFor, requestViewFor } = await import("./view");
import type { Sight } from "../sight";
const { tidyRequests, tidyRequestsFor } = await import("./tidy");
const { startDueTidies, TIDY_AHEAD_MS } = await import("./tidy-wake");
const { readTeamRequestsFor } = await import("./tidy-read");
import type { TodoRequest } from "../domain/requests";
import type { TidyStart } from "./tidy-wake";

const tag = () => Math.random().toString(36).slice(2, 8);
const HOUR = 3_600_000;

/**
 * Acme: a shop and a billing product; Payments platform with four open
 * requests, two of which ask the same, one raised; and a refund policy
 * document that answers a third.
 */
async function board(o: { shared?: { line: string; source: string } } = {}) {
  const acme = await createClient(`Acme ${tag()}`);
  const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
  const billing = await createProduct(`Billing ${tag()}`, { clientId: acme.id });
  const team = await createTeam({ clientId: acme.id, name: `Payments platform ${tag()}`, people: [], holderPersonId: null, productIds: [], by: null });
  const refunds = await createTodo(shop.id, "Take refunds after 30 days as store credit", BY_HUMAN, "");
  const invoices = await createTodo(billing.id, "Split an invoice across two cards", BY_HUMAN, "");
  const file = async (productId: string, title: string, work: string, extra: Partial<TodoRequest> = {}) =>
    (
      await fileHold({
        productId,
        hold: "request",
        title,
        body: "",
        action: null,
        check: null,
        request: { teamId: team.id, kind: "know", need: title, why: "The work needs it.", known: [{ line: `known of ${title}`, source: "the API docs" }, ...(o.shared ? [o.shared] : [])], neededBy: null, about: null, linkedTodoId: null, closed: null, ...extra } satisfies TodoRequest,
        filedBy: { creator: "agent", sessionId: null },
        forTodos: [work],
      })
    ).hold;
  const split = await file(shop.id, "Can one refund be split across two cards?", refunds.ref);
  const splitToo = await file(billing.id, "Split payments across cards: supported?", invoices.ref);
  const window = await file(shop.id, "How long after a sale can a refund be made?", refunds.ref);
  const webhook = await file(shop.id, "Allow the shop's staging callback on the refund webhook", refunds.ref);
  const policy = await createDoc({ clientId: acme.id }, "Refund policy", "Refunds are made up to 90 days after a sale.");
  return { acme, shop, billing, team, refunds, invoices, split, splitToo, window, webhook, policy };
}

type Board = Awaited<ReturnType<typeof board>>;
const FOR = "2027-01-07T10:00:00.000Z";

/** Mark a request raised with the team at a meeting. */
async function raise(b: Board, requestId: string) {
  await recordEvents(b.team, [{ kind: "raise", requestId, at: new Date(Date.now() - 2 * HOUR).toISOString(), how: "email" }], null);
}

describe("the tidy's clock (AFK-14298)", () => {
  /** A starter that keeps what it was asked to start, naming each the team's tidier as `startTidier` does. */
  function starter(name: (t: TidyStart) => Promise<boolean> = async () => true) {
    const started: TidyStart[] = [];
    return {
      started,
      start: async (t: TidyStart) => {
        if (!(await name(t))) return null;
        started.push(t);
        const session = `tidier-${tag()}`;
        await setTidier(t.teamId, session, t.for);
        return session;
      },
    };
  }
  const now = new Date("2027-01-06T12:00:00.000Z");

  it("claims a team whose next conversation is within a day, once, and again once the date moves", async () => {
    const b = await board();
    await updateTeam(b.team.id, { nextConversationAt: new Date(now.getTime() + 20 * HOUR).toISOString() });
    const first = starter();
    await startDueTidies(first.start, now);
    expect(first.started.filter((t) => t.teamId === b.team.id)).toEqual([{ teamId: b.team.id, clientId: b.acme.id, team: b.team.name, for: "2027-01-07T08:00:00.000Z" }]);
    const again = starter();
    await startDueTidies(again.start, new Date(now.getTime() + 15 * 60_000));
    expect(again.started.filter((t) => t.teamId === b.team.id)).toEqual([]);
    await updateTeam(b.team.id, { nextConversationAt: new Date(now.getTime() + 22 * HOUR).toISOString() });
    const moved = starter();
    await startDueTidies(moved.start, now);
    expect(moved.started.filter((t) => t.teamId === b.team.id).map((t) => t.for)).toEqual(["2027-01-07T10:00:00.000Z"]);
  });

  it("leaves a conversation more than a day ahead, one already past, and a team with no open request", async () => {
    const ahead = await board();
    await updateTeam(ahead.team.id, { nextConversationAt: new Date(now.getTime() + TIDY_AHEAD_MS + HOUR).toISOString() });
    const past = await board();
    await updateTeam(past.team.id, { nextConversationAt: new Date(now.getTime() - HOUR).toISOString() });
    const acme = await createClient(`Quiet ${tag()}`);
    const quiet = await createTeam({ clientId: acme.id, name: "Quiet", people: [], holderPersonId: null, productIds: [], by: null });
    await updateTeam(quiet.id, { nextConversationAt: new Date(now.getTime() + HOUR).toISOString() });
    const s = starter();
    await startDueTidies(s.start, now);
    expect(s.started.map((t) => t.teamId)).not.toContain(ahead.team.id);
    expect(s.started.map((t) => t.teamId)).not.toContain(past.team.id);
    expect(s.started.map((t) => t.teamId)).not.toContain(quiet.id);
  });

  it("gives a claim back where its start comes to nothing or throws, so the next tick claims it again", async () => {
    const b = await board();
    await updateTeam(b.team.id, { nextConversationAt: new Date(now.getTime() + HOUR).toISOString() });
    await startDueTidies(starter(async (t) => t.teamId !== b.team.id).start, now);
    await startDueTidies(async (t) => (t.teamId === b.team.id ? Promise.reject(new Error("no room")) : null), now);
    const s = starter();
    await startDueTidies(s.start, now);
    expect(s.started.map((t) => t.teamId)).toContain(b.team.id);
  });
});

describe("tidying a team's requests (AFK-14298)", () => {
  it("merges a duplicate into the one kept: the waiting work, what we know and a part answer move onto it, and the duplicate closes as merged", async () => {
    const b = await board({ shared: { line: "Their refund call takes one card", source: "the API docs" } });
    await recordEvents(b.team, [{ kind: "answer", requestId: b.splitToo.id, at: new Date(Date.now() - HOUR).toISOString(), how: "teams", words: "Two cards at most", saidBy: "Dev Patel", fullness: "part", corrects: null }], null);
    const done = await tidyRequests(b.team.id, FOR, { merges: [{ keep: b.split.ref, merge: [b.splitToo.ref] }] });
    expect(done.merged).toEqual([{ ref: b.splitToo.ref, into: b.split.ref }]);
    const needs = await needsForTodos([b.split.id, b.splitToo.id]);
    expect(needs.get(b.split.id)!.neededBy.map((w) => w.ref).sort()).toEqual([b.invoices.ref, b.refunds.ref].sort());
    expect(needs.get(b.splitToo.id)?.neededBy ?? []).toEqual([]);
    const kept = (await getRequest(b.split.id))!;
    expect(kept.state).toBe("open");
    expect(kept.request.mergedFrom).toEqual([{ id: b.splitToo.id, ref: b.splitToo.ref, productId: b.billing.id }]);
    // The line both hold is kept once.
    expect(kept.request.known).toEqual([
      { line: `known of ${b.split.title}`, source: "the API docs" },
      { line: "Their refund call takes one card", source: "the API docs" },
      { line: `known of ${b.splitToo.title}`, source: "the API docs" },
      { line: 'Answered in part: "Two cards at most"', source: expect.stringMatching(/^Answered in part \d+ \w+ on Teams, by Dev Patel$/) },
    ]);
    const dup = (await getRequest(b.splitToo.id))!;
    expect(dup.state).toBe("closed");
    expect((await getTodo(b.splitToo.id))!.outcome).toBe("wont_do");
    expect(dup.request.closed).toMatchObject({ how: "merged", reason: "Merged into a request asking the same", into: { id: b.split.id, ref: b.split.ref, productId: b.shop.id }, tidiedFor: FOR });
    // Each product's Audit names its own request alone, the other product's being one a reader there may not see.
    const audit = async (productId: string) => (await listDecisions({ productId })).map((d) => d.what).filter((w) => w.startsWith("Merged"));
    expect([await audit(b.shop.id), await audit(b.billing.id)]).toEqual([
      ["Merged a request asking the same into " + b.split.ref + ", tidying for the 7 Jan conversation"],
      ["Merged " + b.splitToo.ref + " into a request asking the same, tidying for the 7 Jan conversation"],
    ]);
  });

  it("names both requests in one Audit row where a merge stays on one product", async () => {
    const b = await board();
    await tidyRequests(b.team.id, FOR, { merges: [{ keep: b.split.ref, merge: [b.window.ref] }] });
    const rows = (await listDecisions({ productId: b.shop.id })).map((d) => d.what).filter((w) => w.startsWith("Merged"));
    expect(rows).toEqual([`Merged ${b.window.ref} into ${b.split.ref}, tidying for the 7 Jan conversation`]);
  });

  it("closes a request a document answers, recording the words with where, in no conversation, and closing it done", async () => {
    const b = await board();
    const done = await tidyRequests(b.team.id, FOR, { answered: [{ request: b.window.ref, where: b.policy.id, words: "Refunds are made up to 90 days after a sale." }] });
    expect(done.closed).toEqual([{ ref: b.window.ref, where: "the document Refund policy" }]);
    const closed = (await getRequest(b.window.id))!;
    expect(closed.state).toBe("closed");
    expect((await getTodo(b.window.id))!.outcome).toBe("done");
    expect(closed.request.closed).toMatchObject({ how: "answered", reason: "Answered elsewhere: Refunds are made up to 90 days after a sale." });
    const [answer] = (await requestEvents([b.window.id])).get(b.window.id)!.answers;
    expect(answer).toMatchObject({ how: "elsewhere", fullness: "full", words: "Refunds are made up to 90 days after a sale.", saidBy: "afk", conversationId: null, by: null, source: { kind: "doc", docId: b.policy.id, title: "Refund policy", clientId: b.acme.id, productId: null, tidiedFor: FOR } });
    expect(await teamConversations(b.team.id, 10)).toEqual([]);
  });

  it("closes a request another request's answer answers, naming that request", async () => {
    const b = await board();
    await recordEvents(b.team, [{ kind: "answer", requestId: b.webhook.id, at: new Date(Date.now() - HOUR).toISOString(), how: "meeting", words: "Done on Monday", saidBy: "Dev Patel", fullness: "full", corrects: null }], null);
    await tidyRequests(b.team.id, FOR, { answered: [{ request: b.window.ref, where: b.webhook.ref, words: "Done on Monday" }] });
    const [answer] = (await requestEvents([b.window.id])).get(b.window.id)!.answers;
    expect(answer.source).toEqual({ kind: "todo", todoId: b.webhook.id, ref: b.webhook.ref, productId: b.shop.id, productName: b.shop.name, tidiedFor: FOR });
  });

  it("rewrites a request's title and need, keeping the old words in its todo's history, and orders what is left", async () => {
    const b = await board();
    await tidyRequests(b.team.id, FOR, {
      rewrites: [{ request: b.webhook.ref, title: "Let our test shop receive refund notifications", need: "We need our test shop's address allowed to receive your refund notifications, so we can test refunds before they go live." }],
      order: [b.webhook.ref, b.window.ref, b.split.ref, b.splitToo.ref],
    });
    const todo = (await getTodo(b.webhook.id))!;
    expect(todo.title).toBe("Let our test shop receive refund notifications");
    expect(todo.body).toContain("**What we need:** We need our test shop's address allowed");
    expect((await getRequest(b.webhook.id))!.request.need).toBe("We need our test shop's address allowed to receive your refund notifications, so we can test refunds before they go live.");
    const history = await todoHistoryPage(b.webhook.id, 1);
    expect(history.entries.some((e) => e.field === "title")).toBe(true);
    const ranks = await Promise.all([b.webhook, b.window, b.split, b.splitToo].map(async (r) => (await getRequest(r.id))!.request.tidy));
    expect(ranks).toEqual([1, 2, 3, 4].map((rank) => ({ rank, for: FOR })));
  });

  it("refuses a tidy whole, writing nothing, where any part is wrong", async () => {
    const b = await board();
    await raise(b, b.splitToo.id);
    const other = await board();
    const refused = async (gave: Parameters<typeof tidyRequests>[2], words: RegExp) => {
      await expect(tidyRequests(b.team.id, FOR, { rewrites: [{ request: b.webhook.ref, title: "Rewritten", need: "Rewritten" }], ...gave })).rejects.toThrow(words);
      expect((await getTodo(b.webhook.id))!.title).not.toBe("Rewritten");
    };
    await refused({ merges: [{ keep: b.split.ref, merge: [b.splitToo.ref] }] }, new RegExp(`${b.splitToo.ref} has been raised .* keep ${b.splitToo.ref}, the one furthest along`));
    await refused({ merges: [{ keep: b.split.ref, merge: [other.split.ref] }] }, /isn't an open request of .*read_team_requests lists/);
    await refused({ answered: [{ request: b.window.ref, where: other.policy.id, words: "90 days" }] }, /isn't a document of this client or its products/);
    await refused({ answered: [{ request: b.window.ref, where: "not-a-ref", words: "90 days" }] }, /neither a document's id nor a request of this client/);
    await refused({ answered: [{ request: b.window.ref, where: b.policy.id, words: "90" }], merges: [{ keep: b.webhook.ref, merge: [b.window.ref] }] }, /named twice among what the tidy merges and closes/);
    await refused({ order: [b.split.ref] }, /The order leaves out/);
    await refused({ answered: [{ request: b.window.ref, where: b.policy.id, words: "90" }], order: [b.window.ref, b.split.ref, b.splitToo.ref, b.webhook.ref] }, /merged or closed by this tidy, so it has no place in the order/);
    expect((await getRequest(b.window.id))!.state).toBe("open");
    expect((await getRequest(b.split.id))!.state).toBe("open");
  });

  it("refuses to merge, close or rewrite a request raised in their tracker", async () => {
    const b = await board();
    const linked = await createTodo(b.shop.id, "An issue in their tracker", BY_HUMAN, "");
    const tracked = (
      await fileHold({
        productId: b.shop.id,
        hold: "request",
        title: "Tracked",
        body: "",
        action: null,
        check: null,
        request: { teamId: b.team.id, kind: "know", need: "Tracked", why: "Why", known: [], neededBy: null, about: null, linkedTodoId: linked.id, closed: null },
        filedBy: { creator: "agent", sessionId: null },
        forTodos: [b.refunds.ref],
      })
    ).hold;
    await expect(tidyRequests(b.team.id, FOR, { merges: [{ keep: b.split.ref, merge: [tracked.ref] }] })).rejects.toThrow(/raised in their tracker, so it closes only with its issue there/);
    await expect(tidyRequests(b.team.id, FOR, { rewrites: [{ request: tracked.ref, title: "x", need: "y" }] })).rejects.toThrow(/raised in their tracker/);
  });
});

describe("the tidying session's tools (AFK-14298)", () => {
  it("reads the team's open requests with what they unblock, and the client's answered ones, to the session it was started on alone", async () => {
    const b = await board();
    await answerRequest(b.team.id, { request: b.webhook.id, words: "Done on Monday", saidBy: "Dev Patel", at: new Date(Date.now() - HOUR).toISOString(), how: "meeting", fullness: "full" }, null, { doOnTodo: async () => false });
    await updateTeam(b.team.id, { nextConversationAt: FOR });
    const session = `session-${tag()}`;
    await startDueTidies(async (t) => (t.teamId === b.team.id && (await setTidier(t.teamId, session, t.for)) ? session : null), new Date(Date.parse(FOR) - HOUR));
    const text = await readTeamRequestsFor(session);
    expect(text).toContain(`${b.team.name}, tidying for the 7 Jan conversation. Its 3 open requests, on every product of its client:`);
    expect(text).toContain(`- ${b.split.ref} on ${b.shop.name}, to know, not raised`);
    expect(text).toContain(`  - Unblocks: ${b.refunds.ref}, ${b.refunds.title} (${b.shop.name})`);
    expect(text).toContain(`- ${b.webhook.ref} to ${b.team.name}, on ${b.shop.name}: ${b.webhook.title}`);
    expect(text).toContain('  - "Done on Monday"');
    expect(await readTeamRequestsFor("no-such-session")).toBe("This session tidies no team's requests: there is nothing for it to do. End your turn.");
    expect(await tidyRequestsFor(session, { order: [b.split.ref] })).toMatch(/^Nothing was tidied: The order leaves out .* Put it right and call tidy_requests again\.$/);
    expect(await tidyRequestsFor(session, { order: [b.window.ref, b.split.ref, b.splitToo.ref] })).toBe("Tidied: ordered 3 requests. End your turn.");
  });
});

describe("what a tidy shows on the team's item and a request's page (AFK-14298)", () => {
  /** A board tidied for FOR: the billing duplicate merged, the window answered by the policy, the rest ordered webhook first; Jo, at the shop alone, holds the team. */
  async function tidied() {
    const b = await board();
    const jo = await signInPerson({ issuer: "https://idp.example", subject: `jo-${tag()}`, name: "Jo Bell" });
    await setTeamHolder(b.team.id, jo.id);
    await updateTeam(b.team.id, { nextConversationAt: FOR });
    await tidyRequests(b.team.id, FOR, {
      merges: [{ keep: b.split.ref, merge: [b.splitToo.ref] }],
      answered: [{ request: b.window.ref, where: b.policy.id, words: "Refunds are made up to 90 days after a sale." }],
      order: [b.webhook.ref, b.split.ref],
    });
    const client = { id: b.acme.id, slug: "acme", name: "Acme", productsApart: false };
    return { ...b, jo, client };
  }
  const before = new Date(Date.parse(FOR) - HOUR);
  const shopOnly = (b: Board): Sight => ({ all: null, clients: {}, products: { [b.shop.id]: "member" } });

  it("lists the open requests in the tidy's order while the date holds, a later request after it, and needed soonest first once the date moves or its day ends", async () => {
    const b = await tidied();
    const whole = await briefPayload((await getTeam(b.team.id))!, b.client, before);
    expect(whole.requests.map((r) => r.ref)).toEqual([b.webhook.ref, b.split.ref]);
    expect(whole.order).toEqual({ for: FOR, later: false });
    const later = (await fileHold({ productId: b.shop.id, hold: "request", title: "Later", body: "", action: null, check: null, request: { teamId: b.team.id, kind: "know", need: "Later", why: "Why", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null }, filedBy: { creator: "agent", sessionId: null }, forTodos: [b.refunds.ref] })).hold;
    const withLater = await briefPayload((await getTeam(b.team.id))!, b.client, before);
    expect(withLater.requests.map((r) => r.ref)).toEqual([b.webhook.ref, b.split.ref, later.ref]);
    expect(withLater.order).toEqual({ for: FOR, later: true });
    expect((await briefPayload((await getTeam(b.team.id))!, b.client, new Date("2027-01-08T00:00:00.000Z"))).order).toBeNull();
    await updateTeam(b.team.id, { nextConversationAt: "2027-01-09T10:00:00.000Z" });
    const moved = await briefPayload((await getTeam(b.team.id))!, b.client, before);
    expect([moved.order, moved.requests.map((r) => r.ref)]).toEqual([null, [b.split.ref, b.webhook.ref, later.ref]]);
  });

  it("names what was merged by ref where the reader opens its product, by product alone to the holder, and counts it for anyone else", async () => {
    const b = await tidied();
    const whole = await briefPayload((await getTeam(b.team.id))!, b.client, before);
    const merged = (sight: Sight, person: string) => briefCut(whole, sight, person).requests.find((r) => r.id === b.split.id)!.merged;
    expect(merged({ all: null, clients: {}, products: { [b.shop.id]: "member", [b.billing.id]: "member" } }, "a-member")).toEqual({ named: [{ ref: b.splitToo.ref, productName: b.billing.name }], hidden: 0 });
    expect(merged(shopOnly(b), b.jo.id)).toEqual({ named: [{ ref: null, productName: b.billing.name }], hidden: 0 });
    expect(merged(shopOnly(b), "someone-else")).toEqual({ named: [], hidden: 1 });
    expect(briefCut({ ...whole, apart: true }, shopOnly(b), b.jo.id).requests.find((r) => r.id === b.split.id)!.merged).toEqual({ named: [], hidden: 1 });
  });

  it("lists the request answered elsewhere under Answered, naming the document only to a reader who opens it", async () => {
    const b = await tidied();
    const whole = await briefPayload((await getTeam(b.team.id))!, b.client, before);
    const source = (sight: Sight) => briefCut(whole, sight, b.jo.id).answered.find((r) => r.id === b.window.id)!.events.answers[0].source;
    expect(source({ all: null, clients: { [b.acme.id]: "viewer" }, products: {} })).toMatchObject({ kind: "doc", docId: b.policy.id, title: "Refund policy" });
    expect(source(shopOnly(b))).toMatchObject({ kind: "doc", docId: null, title: null });
    expect(whole.answered.map((r) => r.id)).not.toContain(b.splitToo.id);
  });

  it("names on a merged request's page the request it went into, cut for the reader", async () => {
    const b = await tidied();
    const view = (await requestViewFor({ id: b.splitToo.id, productId: b.billing.id, hold: "request" }))!;
    expect(view.mergedInto).toEqual({ ref: b.split.ref, productId: b.shop.id, productName: b.shop.name });
    const billingOnly: Sight = { all: null, clients: {}, products: { [b.billing.id]: "member" } };
    expect(requestFor(view, b.jo.id, billingOnly).mergedInto).toEqual({ ref: null, productName: b.shop.name });
    expect(requestFor(view, "someone-else", billingOnly).mergedInto).toBeNull();
    expect(requestFor(view, "someone-else", shopOnly(b)).mergedInto).toEqual({ ref: b.split.ref, productName: b.shop.name });
    const kept = (await requestViewFor({ id: b.split.id, productId: b.shop.id, hold: "request" }))!;
    expect(requestFor(kept, "someone-else", shopOnly(b)).mergedFrom).toEqual({ named: [], hidden: 1 });
  });

  it("sends a reader who can't see the kept request's product or the document none of their refs, ids or titles, anywhere in the brief or the page", async () => {
    const b = await tidied();
    const billingOnly: Sight = { all: null, clients: {}, products: { [b.billing.id]: "member" } };
    const hidden = (payload: unknown, of: string[]) => of.filter((x) => JSON.stringify(payload).includes(x));
    const merged = (await requestViewFor({ id: b.splitToo.id, productId: b.billing.id, hold: "request" }))!;
    expect(hidden(requestFor(merged, "someone-else", billingOnly), [b.split.ref, b.split.id])).toEqual([]);
    const answered = (await requestViewFor({ id: b.window.id, productId: b.shop.id, hold: "request" }))!;
    expect(hidden(requestFor(answered, "someone-else", shopOnly(b)), [b.policy.id, "Refund policy"])).toEqual([]);
    const whole = await briefPayload((await getTeam(b.team.id))!, b.client, before);
    expect(hidden(briefCut(whole, shopOnly(b), "someone-else"), [b.policy.id, "Refund policy", b.splitToo.ref, b.splitToo.id])).toEqual([]);
  });
});
