import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The team's Inbox item (AFK-14296) on the store: the holder's presses
 * (raising, answering, correcting) and how each moves a request, the
 * conversation record they make, the daily check's stall lines, the item
 * the Inbox lists and who it reaches, and the brief cut for each reader.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-team-item-"));
});

const { createClient } = await import("../store/bound/clients");
const { createProduct } = await import("../store/bound/products");
const { createTodo, fileHold } = await import("../store/bound/todo-writes");
const { createTeam, getRequest, getTeam, teamConversations, teamStalls, requestEvents, setRequestLinked } = await import("../store/bound/teams");
const { listDecisions } = await import("../store/bound/audit");
const { signInPerson } = await import("../store/bound/people");
const { BY_HUMAN } = await import("../domain/todos");
const { answerRequest, raiseRequests, PressRefused } = await import("./team-press");
const { checkStalls } = await import("./stall-check");
const { readInbox } = await import("../inbox");
const { itemReaches, itemShows, reachFactsOf } = await import("../inbox-address");
const { briefCut, briefPayload } = await import("../team-brief");
const { inboxPushTick, WINDOW_MS } = await import("../inbox-push");
const { EVERYTHING } = await import("../sight");
import type { TodoRequest } from "../domain/requests";
import type { PlatformText } from "../platform-text";
import type { Sight } from "../sight";

const tag = () => Math.random().toString(36).slice(2, 8);
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/** What each Do was told, by the todo it is on. */
const told: { to: string; text: PlatformText }[] = [];
const tell = {
  doOnTodo: async (todoId: string, text: PlatformText) => {
    told.push({ to: todoId, text });
    return true;
  },
};

beforeEach(() => {
  told.length = 0;
});

/**
 * Acme: a shop and a site, a team Payments platform that Jo holds, and a
 * second team, Identity, nobody holds; two requests to Payments platform
 * on the shop's list, one needed by work on the site too, and one to
 * Identity.
 */
async function board() {
  const acme = await createClient(`Acme ${tag()}`);
  const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
  const site = await createProduct(`Site ${tag()}`, { clientId: acme.id });
  const jo = await signInPerson({ issuer: "https://idp.example", subject: `jo-${tag()}`, name: "Jo Bell" });
  const team = await createTeam({ clientId: acme.id, name: "Payments platform", people: [{ name: "Hannah Webb", role: "Product owner" }], holderPersonId: jo.id, productIds: [], by: null });
  const identity = await createTeam({ clientId: acme.id, name: "Identity", people: [], holderPersonId: null, productIds: [], by: null });
  const refunds = await createTodo(shop.id, "Take refunds after 30 days as store credit", BY_HUMAN, "");
  const banner = await createTodo(site.id, "Show the refund window on the site", BY_HUMAN, "");
  const file = async (title: string, teamId: string, forRefs: string[]) =>
    (
      await fileHold({
        productId: shop.id,
        hold: "request",
        title,
        body: "",
        action: null,
        check: null,
        request: { teamId, kind: "know", need: title, why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null } satisfies TodoRequest,
        filedBy: { creator: "agent", sessionId: null },
        forTodos: forRefs,
      })
    ).hold;
  const split = await file("Can one refund be split across two cards?", team.id, [refunds.ref, banner.ref]);
  const version = await file("Which refund API version stays after March?", team.id, [refunds.ref]);
  const sso = await file("Which group should shop staff sign in through?", identity.id, [refunds.ref]);
  return { acme, shop, site, jo, team, identity, refunds, banner, split, version, sso };
}

describe("raising a team's requests (AFK-14296)", () => {
  it("marks a batch raised with when and how, making a conversation at a meeting and none on Teams, and records each in Audit", async () => {
    const b = await board();
    expect(await raiseRequests(b.team.id, { requests: [b.split.id, b.version.id], at: ago(1), how: "teams" }, b.jo)).toEqual({ raised: [b.split.ref, b.version.ref] });
    await raiseRequests(b.team.id, { requests: [b.version.id], at: ago(0), how: "meeting" }, b.jo);
    const events = await requestEvents([b.split.id, b.version.id]);
    expect(events.get(b.split.id)!.raises.map((r) => [r.how, r.by?.name, r.conversationId !== null])).toEqual([["teams", "Jo Bell", false]]);
    expect(events.get(b.version.id)!.raises.map((r) => [r.how, r.conversationId !== null])).toEqual([
      ["teams", false],
      ["meeting", true],
    ]);
    // The meeting is the team's conversation, which gave the raise; Teams made none.
    const talks = await teamConversations(b.team.id, 20);
    expect(talks.map((c) => [c.how, c.recorded, c.by?.name, c.teams.map((t) => t.name), c.gave.map((g) => [g.kind, g.requestTitle])])).toEqual([
      ["meeting", "typed", "Jo Bell", ["Payments platform"], [["raise", "Which refund API version stays after March?"]]],
    ]);
    expect((await listDecisions({ productId: b.shop.id, kind: "request" })).map((d) => [d.personName, d.what.replace(/, \d{4}-\d\d-\d\d$/, "")])).toEqual(
      expect.arrayContaining([
        ["Jo Bell", `Raised ${b.split.ref} with Payments platform on Teams`],
        ["Jo Bell", `Raised ${b.version.ref} with Payments platform at a meeting`],
      ]),
    );
  });

  it("refuses a batch naming another team's request whole, a closed request, a later when and a how afk can't take", async () => {
    const b = await board();
    await expect(raiseRequests(b.team.id, { requests: [b.split.id, b.sso.id], at: ago(0), how: "teams" }, b.jo)).rejects.toThrow(`${b.sso.ref} isn't a request to Payments platform, so nothing was marked.`);
    expect((await requestEvents([b.split.id])).get(b.split.id)!.raises).toEqual([]);
    await expect(raiseRequests(b.team.id, { requests: [b.split.id], at: new Date(Date.now() + DAY).toISOString(), how: "teams" }, b.jo)).rejects.toThrow("When can't be later than now.");
    await expect(raiseRequests(b.team.id, { requests: [b.split.id], at: ago(0), how: "typed" }, b.jo)).rejects.toThrow("How is one of meeting, teams, email, call.");
    await answerRequest(b.team.id, { request: b.split.id, words: "Yes.", saidBy: "Hannah Webb", at: ago(0), how: "teams", fullness: "full" }, b.jo, tell);
    const closed = await raiseRequests(b.team.id, { requests: [b.split.id], at: ago(0), how: "teams" }, b.jo).catch((e) => e);
    expect([closed instanceof PressRefused, closed.status, closed.message]).toEqual([true, 409, `${b.split.ref} is closed, so it can't be raised. Nothing was marked.`]);
  });
});

describe("answering a team's requests (AFK-14296)", () => {
  it("closes a request done on an answer in full, and each answer is a conversation of its source, joined on the same day", async () => {
    const b = await board();
    const at = ago(0);
    expect(await answerRequest(b.team.id, { request: b.split.id, words: "Yes, up to two cards per refund.", saidBy: "Hannah Webb", at, how: "teams", fullness: "full" }, b.jo, tell)).toEqual({ answered: b.split.ref, state: "closed" });
    await answerRequest(b.team.id, { request: b.version.id, words: "We'll know by Friday.", saidBy: "Hannah Webb", at, how: "teams", fullness: "part" }, b.jo, tell);
    expect([(await getRequest(b.split.id))!.state, (await getRequest(b.split.id))!.request.closed?.how, (await getRequest(b.version.id))!.state]).toEqual(["closed", "answered", "open"]);
    const talks = await teamConversations(b.team.id, 20);
    expect(talks.map((c) => [c.how, c.gave.map((g) => [g.kind, g.words, g.saidBy])])).toEqual([
      [
        "teams",
        [
          ["answer", "Yes, up to two cards per refund.", "Hannah Webb"],
          ["answer", "We'll know by Friday.", "Hannah Webb"],
        ],
      ],
    ]);
    expect(told).toEqual([]);
  });

  it("closes a request won't do on a no, telling the Do on each waiting work why", async () => {
    const b = await board();
    await answerRequest(b.team.id, { request: b.split.id, words: "One card per refund; split it on your side.", saidBy: "Hannah Webb", at: ago(0), how: "call", fullness: "no" }, b.jo, tell);
    const r = (await getRequest(b.split.id))!;
    expect([r.state, r.request.closed?.how, r.request.closed?.reason]).toEqual(["closed", "no", "Hannah Webb, on a call: One card per refund; split it on your side."]);
    expect(told.map((t) => t.to).sort()).toEqual([b.refunds.id, b.banner.id].sort());
  });

  it("moves the request with a correction, keeping the first answer, and refuses a correction of another request's answer", async () => {
    const b = await board();
    await answerRequest(b.team.id, { request: b.split.id, words: "Yes.", saidBy: "Hannah Webb", at: ago(1), how: "teams", fullness: "full" }, b.jo, tell);
    const first = (await requestEvents([b.split.id])).get(b.split.id)!.answers[0];
    // Corrected to in part: it reopens.
    await answerRequest(b.team.id, { request: b.split.id, words: "Yes, but only up to two cards.", saidBy: "Hannah Webb", at: ago(1), how: "teams", fullness: "part", corrects: first.id }, b.jo, tell);
    expect((await getRequest(b.split.id))!.state).toBe("open");
    const second = (await requestEvents([b.split.id])).get(b.split.id)!.answers[1];
    // Corrected again, to a no: it closes won't do, and the waiting Dos hear it.
    await answerRequest(b.team.id, { request: b.split.id, words: "No.", saidBy: "Dev Patel", at: ago(1), how: "teams", fullness: "no", corrects: second.id }, b.jo, tell);
    const r = (await getRequest(b.split.id))!;
    expect([r.state, r.request.closed?.how, told.length]).toEqual(["closed", "no", 2]);
    expect((await requestEvents([b.split.id])).get(b.split.id)!.answers.map((a) => [a.words, a.corrects])).toEqual([
      ["Yes.", null],
      ["Yes, but only up to two cards.", first.id],
      ["No.", second.id],
    ]);
    await expect(answerRequest(b.team.id, { request: b.split.id, words: "x", saidBy: "x", at: ago(0), how: "teams", fullness: "full", corrects: first.id }, b.jo, tell)).rejects.toThrow("That answer has been corrected already: correct the newer one.");
    await expect(answerRequest(b.team.id, { request: b.version.id, words: "x", saidBy: "x", at: ago(0), how: "teams", fullness: "full", corrects: first.id }, b.jo, tell)).rejects.toThrow(`That answer isn't one of ${b.version.ref}'s.`);
    // A new answer on a closed request is refused: its answer is corrected instead.
    await expect(answerRequest(b.team.id, { request: b.split.id, words: "x", saidBy: "x", at: ago(0), how: "teams", fullness: "full" }, b.jo, tell)).rejects.toThrow(`${b.split.ref} is closed: correct its answer rather than adding one.`);
  });

  it("refuses an answer to another team's request, and a full answer or a no on a request raised in a tracker", async () => {
    const b = await board();
    await expect(answerRequest(b.team.id, { request: b.sso.id, words: "x", saidBy: "x", at: ago(0), how: "teams", fullness: "part" }, b.jo, tell)).rejects.toThrow(`${b.sso.ref} isn't a request to Payments platform`);
    await setRequestLinked(b.version.id, "no-such-linked-todo");
    for (const fullness of ["full", "no"]) {
      await expect(answerRequest(b.team.id, { request: b.version.id, words: "x", saidBy: "x", at: ago(0), how: "teams", fullness }, b.jo, tell)).rejects.toThrow(`${b.version.ref} was raised in the team's tracker, and closes when the issue there does`);
    }
    expect(await answerRequest(b.team.id, { request: b.version.id, words: "Soon.", saidBy: "Dev Patel", at: ago(0), how: "teams", fullness: "part" }, b.jo, tell)).toEqual({ answered: b.version.ref, state: "open" });
  });
});

describe("two presses on one request at once (AFK-14296)", () => {
  it("takes one of two corrections of one answer, and one of two answers to an open request, refusing the other", async () => {
    const b = await board();
    await answerRequest(b.team.id, { request: b.split.id, words: "Yes.", saidBy: "Hannah Webb", at: ago(0), how: "teams", fullness: "full" }, b.jo, tell);
    const first = (await requestEvents([b.split.id])).get(b.split.id)!.answers[0];
    const correct = (words: string, fullness: string) => answerRequest(b.team.id, { request: b.split.id, words, saidBy: "Hannah Webb", at: ago(0), how: "teams", fullness, corrects: first.id }, b.jo, tell);
    const corrections = await Promise.allSettled([correct("Part.", "part"), correct("No.", "no")]);
    expect(corrections.map((c) => c.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refusal = corrections.find((c) => c.status === "rejected") as PromiseRejectedResult;
    expect([refusal.reason.status, refusal.reason.message]).toEqual([409, "That answer has been corrected already: correct the newer one."]);
    expect((await requestEvents([b.split.id])).get(b.split.id)!.answers.filter((a) => a.corrects === first.id)).toHaveLength(1);
    // A full answer and a no at once on an open request: one stands, and the request is as that one left it.
    const answer = (words: string, fullness: string) => answerRequest(b.team.id, { request: b.version.id, words, saidBy: "Dev Patel", at: ago(0), how: "teams", fullness }, b.jo, tell);
    told.length = 0;
    const answers = await Promise.allSettled([answer("v2 stays.", "full"), answer("No.", "no")]);
    expect(answers.map((a) => a.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(((answers.find((a) => a.status === "rejected") as PromiseRejectedResult).reason as { status: number }).status).toBe(409);
    const standing = (await requestEvents([b.version.id])).get(b.version.id)!.answers;
    expect(standing).toHaveLength(1);
    const r = (await getRequest(b.version.id))!;
    expect([r.state, r.request.closed?.how]).toEqual(["closed", standing[0].fullness === "full" ? "answered" : "no"]);
    expect(told.length).toBe(standing[0].fullness === "no" ? 1 : 0);
  });
});

describe("the daily check (AFK-14296)", () => {
  it("puts each stall line at the fixed figures once, and a press takes away only the lines it ends", async () => {
    const b = await board();
    const now = Date.now();
    const at = (days: number) => new Date(now + days * DAY);
    // Two days in: nothing yet but the kick-off, since nobody has met either team.
    await checkStalls(at(2));
    expect([...((await teamStalls([b.team.id])).get(b.team.id) ?? [])].map((s) => s.key)).toEqual(["kickoff"]);
    // Three days in, neither request raised.
    await checkStalls(at(3));
    const keys = async () => ((await teamStalls([b.team.id])).get(b.team.id) ?? []).map((s) => s.key).sort();
    expect(await keys()).toEqual(["kickoff", `not_raised:${b.split.id}`, `not_raised:${b.version.id}`].sort());
    const since = (await teamStalls([b.team.id])).get(b.team.id)!.map((s) => s.since);
    // Again the same day: nothing new, and each line keeps its since.
    expect(await checkStalls(at(3))).toBe(0);
    expect((await teamStalls([b.team.id])).get(b.team.id)!.map((s) => s.since)).toEqual(since);
    // A raise at a meeting ends the split's line and the kick-off, and adds none.
    await raiseRequests(b.team.id, { requests: [b.split.id], at: new Date(now).toISOString(), how: "meeting" }, b.jo);
    expect(await keys()).toEqual([`not_raised:${b.version.id}`]);
    // A week after that raise with no answer, and 14 days with no conversation: two more lines.
    await checkStalls(at(14));
    expect(await keys()).toEqual([`not_raised:${b.version.id}`, "quiet", `unanswered:${b.split.id}`].sort());
  });
});

describe("a raised request's stall line (AFK-14296)", () => {
  it("fires 7 days after the latest raise, and counts its words from the first", async () => {
    const b = await board();
    await raiseRequests(b.team.id, { requests: [b.split.id], at: ago(10), how: "teams" }, b.jo);
    await raiseRequests(b.team.id, { requests: [b.split.id], at: ago(3), how: "email" }, b.jo);
    await checkStalls(new Date());
    expect(((await teamStalls([b.team.id])).get(b.team.id) ?? []).some((s) => s.key === `unanswered:${b.split.id}`)).toBe(false);
    await checkStalls(new Date(Date.now() + 4 * DAY + 60_000));
    expect(((await teamStalls([b.team.id])).get(b.team.id) ?? []).some((s) => s.key === `unanswered:${b.split.id}`)).toBe(true);
    const { requestStallWords } = await import("./position");
    const events = (await requestEvents([b.split.id])).get(b.split.id)!;
    const last = new Date(Date.now() - 3 * DAY).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    expect(requestStallWords("unanswered", { id: b.split.id, createdAt: ago(10), events }, new Date())).toBe(`Raised 10 days ago, last on ${last}, no answer`);
  });
});

describe("the team's Inbox item (AFK-14296)", () => {
  it("lists one item for each team with an open request, addressed to its holder or its client's Admins, at the products its requests are about", async () => {
    const b = await board();
    const items = (await readInbox()).items.filter((i) => i.kind === "team" && i.client?.id === b.acme.id);
    const pay = items.find((i) => i.team?.id === b.team.id)!;
    // Off a hub a holder's item reaches the Admins (AFK-8032); its address is the holder's.
    expect(pay).toMatchObject({ key: `team:${b.team.id}`, title: "Payments platform", product: null, subject: "2 open requests", to: { kind: "holder", account: "this relationship" } });
    expect(pay.team!.holder).toEqual({ id: b.jo.id, name: "Jo Bell" });
    expect(pay.snippet).toBe("2 todos waiting · oldest 0 days · no conversation yet");
    expect(pay.team!.places.sort()).toEqual([b.shop.id, b.site.id].sort());
    expect(pay.team!.news).toBe("a new request");
    const id = items.find((i) => i.team?.id === b.identity.id)!;
    expect(id.to?.kind).toBe("admins");
    // A raise or an answer leaves its time; a new stall line moves it.
    const before = pay.at;
    await raiseRequests(b.team.id, { requests: [b.split.id], at: ago(0), how: "teams" }, b.jo);
    await answerRequest(b.team.id, { request: b.version.id, words: "Soon.", saidBy: "Dev Patel", at: ago(0), how: "teams", fullness: "part" }, b.jo, tell);
    const again = (await readInbox()).items.find((i) => i.key === pay.key)!;
    expect(again.at).toBe(before);
    expect(again.snippet).toBe("2 todos waiting · oldest 0 days · last conversation " + new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short" }));
    await checkStalls(new Date(Date.now() + 8 * DAY));
    const stalled = (await readInbox()).items.find((i) => i.key === pay.key)!;
    expect(stalled.at > before).toBe(true);
    // The item leaves once nothing is open.
    await answerRequest(b.team.id, { request: b.split.id, words: "Yes.", saidBy: "Hannah Webb", at: ago(0), how: "teams", fullness: "full" }, b.jo, tell);
    await answerRequest(b.team.id, { request: b.version.id, words: "v2 stays.", saidBy: "Dev Patel", at: ago(0), how: "teams", fullness: "full", corrects: (await requestEvents([b.version.id])).get(b.version.id)!.answers[0].id }, b.jo, tell);
    expect((await readInbox()).items.some((i) => i.key === pay.key)).toBe(false);
  });

  it("reaches a holder whose only role is at one of the client's products, and anyone who reads the team, but nothing else of the client's", async () => {
    const b = await board();
    const listed = (await readInbox()).items.find((i) => i.key === `team:${b.team.id}`)!;
    // As a hub addresses it: to Jo alone.
    const pay = { ...listed, to: { ...listed.to!, people: [b.jo.id] } };
    const productOnly: Sight = { all: null, clients: {}, products: { [b.site.id]: "member" } };
    const elsewhere: Sight = { all: null, clients: {}, products: { "another-clients-product": "member" } };
    expect([itemReaches(reachFactsOf(pay), b.jo.id, productOnly), itemShows(reachFactsOf(pay), "someone-else", productOnly), itemShows(reachFactsOf(pay), b.jo.id, elsewhere)]).toEqual([true, true, false]);
    // Another item the client owns still reaches no product-only reader.
    expect(itemShows({ kind: "stuck", owner: { kind: "client", id: b.acme.id }, people: [b.jo.id] }, b.jo.id, productOnly)).toBe(false);
  });
});

describe("the team's item's pushes (AFK-14296)", () => {
  it("pushes a new request and a new stall line once each, and nothing for a raise or an answer", async () => {
    const b = await board();
    const sent: { title: string; body: string }[] = [];
    // As a hub addresses it: to Jo alone.
    const items = async () => ({ items: (await readInbox()).items.filter((i) => i.key === `team:${b.team.id}`).map((i) => ({ ...i, to: { ...i.to!, people: [b.jo.id] } })) });
    const w = { read: items, watched: () => false, notify: async (push: { title: string; body: string }) => (sent.push({ title: push.title, body: push.body }), 1), sightOf: async () => EVERYTHING, close: async () => {} };
    let t = Date.now();
    const tick = async () => {
      t += WINDOW_MS + 1000;
      await inboxPushTick(w, new Date(t));
    };
    // A board's first tick takes what stands as seen: start the record before the item.
    await inboxPushTick({ ...w, read: async () => ({ items: [] }) }, new Date(t));
    await tick();
    await tick();
    expect(sent).toEqual([{ title: "Payments platform", body: "Payments platform: a new request" }]);
    // A raise and a partial answer change the brief in place and push nobody.
    await raiseRequests(b.team.id, { requests: [b.split.id], at: ago(8), how: "teams" }, b.jo);
    await answerRequest(b.team.id, { request: b.version.id, words: "Soon.", saidBy: "Dev Patel", at: ago(9), how: "teams", fullness: "part" }, b.jo, tell);
    await tick();
    await tick();
    expect(sent).toHaveLength(1);
    // The check's new line on the raised request pushes once, saying so.
    await checkStalls(new Date());
    await tick();
    await tick();
    await tick();
    expect(sent.slice(1)).toEqual([{ title: "Payments platform", body: "Payments platform: raised 8 days ago, no answer" }]);
  });
});

describe("the brief (AFK-14296)", () => {
  it("shows the holder work they can't open by title and product alone, counts it for anyone else, and counts requests on products a client keeps apart", async () => {
    const b = await board();
    const client = { id: b.acme.id, slug: "acme", name: "Acme", productsApart: false };
    const whole = await briefPayload((await getTeam(b.team.id))!, client);
    const shopOnly: Sight = { all: null, clients: {}, products: { [b.shop.id]: "member" } };
    const holder = briefCut(whole, shopOnly, b.jo.id);
    const split = holder.requests.find((r) => r.id === b.split.id)!;
    expect([holder.presses, holder.holds]).toEqual([true, true]);
    expect(split.unblocks.map((w) => [w.ref, w.title, w.product])).toEqual(
      expect.arrayContaining([
        [b.refunds.ref, b.refunds.title, b.shop.name],
        [null, b.banner.title, b.site.name],
      ]),
    );
    const other = briefCut(whole, shopOnly, "someone-else");
    const theirs = other.requests.find((r) => r.id === b.split.id)!;
    expect([other.presses, theirs.unblocks.map((w) => w.ref), theirs.hidden]).toEqual([false, [b.refunds.ref], 1]);
    // An Admin presses only while nobody holds the team.
    const admin: Sight = { all: null, clients: { [b.acme.id]: "admin" }, products: {} };
    expect(briefCut(whole, admin, "an-admin").presses).toBe(false);
    // A request raised in a tracker names its issue, read for every such request at once.
    const issue = { key: "PAY-1482", url: "https://tracker.example/PAY-1482", connectionId: "conn-1", tool: "jira", place: "tracker.example/PAY", restricted: false, forRef: null };
    const linked = (await fileHold({ productId: b.shop.id, hold: "issue", title: "Allow the staging callback URL", body: "", action: null, check: null, issue, filedBy: BY_HUMAN, forTodos: [] })).hold;
    await setRequestLinked(b.version.id, linked.id);
    const tracked = await briefPayload((await getTeam(b.team.id))!, client);
    expect(tracked.requests.map((r) => [r.id === b.version.id, r.tracker])).toEqual(expect.arrayContaining([[true, { key: "PAY-1482", tool: "jira" }], [false, null]]));
    // Kept apart: the holder reads no title they can't open, and a request on a product they can't open is counted.
    const apart = briefCut({ ...whole, apart: true }, { all: null, clients: {}, products: { [b.site.id]: "member" } }, b.jo.id);
    expect([apart.requests.length, apart.hiddenRequests]).toEqual([0, 2]);
  });
});

describe("a team's stall lines once nothing is open (AFK-14296)", () => {
  it("takes every line away, the kick-off's included, when the last open request closes", async () => {
    const b = await board();
    await checkStalls(new Date(Date.now() + 4 * DAY));
    expect(((await teamStalls([b.identity.id])).get(b.identity.id) ?? []).map((s) => s.key).sort()).toEqual(["kickoff", `not_raised:${b.sso.id}`].sort());
    await answerRequest(b.identity.id, { request: b.sso.id, words: "The staff group.", saidBy: "Tom Reid", at: ago(0), how: "email", fullness: "full" }, null, tell);
    expect((await teamStalls([b.identity.id])).get(b.identity.id) ?? []).toEqual([]);
  });
});
