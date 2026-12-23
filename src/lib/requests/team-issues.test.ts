import { describe, expect, it, vi } from "vitest";

/**
 * A team's linked issues on its Inbox item (AFK-14305, part J of AFK-14150's
 * plan): the open linked issues on the unmanaged products a team runs are
 * requests raised through its tracker, so the item lists and counts them,
 * shows one a request raised once, as that request, and puts a No reply
 * line and a pause line where the issue sweep used to defer a question to
 * each owner of the waiting work.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-team-issues-"));
});

const { createClient } = await import("../store/bound/clients");
const { createProduct, patchTodoIssue } = await import("../store/bound/products");
const { createTodo, fileHold } = await import("../store/bound/todo-writes");
const { getTeam, setRequestLinked, teamOfProduct } = await import("../store/bound/teams");
const { addIssueReplies, setAgreementPaused } = await import("../store/bound/upstream");
const { signInPerson } = await import("../store/bound/people");
const { setTeamHolder } = await import("../store/bound/teams");
const { BY_HUMAN, BY_PLATFORM } = await import("../domain/todos");
const { readInbox } = await import("../inbox");
const { briefCut, briefPayload } = await import("../team-brief");
const { inboxPushTick, WINDOW_MS } = await import("../inbox-push");
const { EVERYTHING } = await import("../sight");
import type { TodoRequest } from "../domain/requests";
import type { LinkedIssue } from "../domain/todos";
import type { Sight } from "../sight";

const tag = () => Math.random().toString(36).slice(2, 8);
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/**
 * Acme: a shop afk runs, and payments-api, which Payments platform runs and
 * Jo holds. Two linked issues on payments-api, PAY-1 needed by work on the
 * shop and PAY-2, which raised a request to the team; and a linked issue
 * on the shop, which no team runs.
 */
async function board() {
  const acme = await createClient(`Acme ${tag()}`);
  const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
  const payments = await createProduct(`payments-api ${tag()}`, { clientId: acme.id, managed: false });
  const team = (await teamOfProduct(payments.id))!;
  const jo = await signInPerson({ issuer: "https://idp.example", subject: `jo-${tag()}`, name: "Jo Bell" });
  await setTeamHolder(team.id, jo.id);
  const refunds = await createTodo(shop.id, "Take refunds after 30 days as store credit", BY_HUMAN, "");
  const issue = (key: string, over: Partial<LinkedIssue> = {}): LinkedIssue => ({ key, url: `https://tracker.example/browse/${key}`, connectionId: "conn-1", tool: "jira", place: "tracker.example/PAY", restricted: false, forRef: null, ...over });
  const linked = async (productId: string, title: string, i: LinkedIssue, forTodos: string[] = []) =>
    (await fileHold({ productId, hold: "issue", title, body: "", action: null, check: null, issue: i, filedBy: BY_HUMAN, forTodos })).hold;
  const pay1 = await linked(payments.id, "Allow the staging callback URL", issue("PAY-1"), [refunds.ref]);
  const pay2 = await linked(payments.id, "Which refund API version stays?", issue("PAY-2"));
  const request = (
    await fileHold({
      productId: shop.id,
      hold: "request",
      title: "Which refund API version stays?",
      body: "",
      action: null,
      check: null,
      request: { teamId: team.id, kind: "know", need: "Which version stays", why: "The work needs it.", known: [], neededBy: null, about: payments.id, linkedTodoId: null, closed: null } satisfies TodoRequest,
      filedBy: { creator: "agent", sessionId: null },
      forTodos: [refunds.ref],
    })
  ).hold;
  await setRequestLinked(request.id, pay2.id);
  await linked(shop.id, "Not a team's", issue("SHOP-1"));
  return { acme, shop, payments, team, jo, refunds, pay1, pay2, request };
}

const itemOf = async (teamId: string) => (await readInbox()).items.find((i) => i.key === `team:${teamId}`);

describe("a team's linked issues on its Inbox item (AFK-14305)", () => {
  it("counts each open linked issue as an open request, shows one a request raised once, and lists at the product it is on", async () => {
    const b = await board();
    const item = (await itemOf(b.team.id))!;
    expect(item.subject).toBe("2 open requests");
    expect(item.snippet).toBe("1 todo waiting · oldest 0 days · no conversation yet");
    expect(item.team!.places.sort()).toEqual([b.shop.id, b.payments.id].sort());
    const brief = await briefPayload((await getTeam(b.team.id))!, { id: b.acme.id, slug: "acme", name: "Acme", productsApart: false });
    expect(brief.requests.map((r) => r.id)).toEqual([b.request.id]);
    expect(brief.issues.map((i) => [i.ref, i.key, i.tool, i.silence])).toEqual([[b.pay1.ref, "PAY-1", "Jira", null]]);
  });

  it("gives a team with only linked issues an item, which leaves once they close", async () => {
    const acme = await createClient(`Acme ${tag()}`);
    const billing = await createProduct(`billing ${tag()}`, { clientId: acme.id, managed: false });
    const team = (await teamOfProduct(billing.id))!;
    expect(await itemOf(team.id)).toBeUndefined();
    const one = (await fileHold({ productId: billing.id, hold: "issue", title: "Expose the invoice total", body: "", action: null, check: null, issue: { key: "BIL-7", url: "https://tracker.example/BIL-7", connectionId: "c", tool: "jira", place: "tracker.example/BIL", restricted: true, forRef: null }, filedBy: BY_HUMAN, forTodos: [] })).hold;
    const item = (await itemOf(team.id))!;
    expect([item.subject, item.to?.kind, item.team!.news]).toEqual(["1 open request", "admins", "a new issue in their Jira"]);
    // A restricted issue keeps its page with those it names.
    const brief = await briefPayload((await getTeam(team.id))!, { id: acme.id, slug: "acme", name: "Acme", productsApart: false });
    expect(brief.issues.map((i) => [i.key, i.url, i.restricted])).toEqual([["BIL-7", null, true]]);
    const { setTodoState } = await import("../store/bound/todo-writes");
    await setTodoState(BY_PLATFORM, one.id, "closed", "done");
    expect(await itemOf(team.id)).toBeUndefined();
  });

  it("puts a No reply line on the issue's row once afk's follow-up drew none, pushes it once, and a reply takes it away without moving the item", async () => {
    const b = await board();
    const sent: { title: string; body: string }[] = [];
    const items = async () => ({ items: (await readInbox()).items.filter((i) => i.key === `team:${b.team.id}`).map((i) => ({ ...i, to: { ...i.to!, people: [b.jo.id] } })) });
    const w = { read: items, watched: () => false, notify: async (push: { title: string; body: string }) => (sent.push({ title: push.title, body: push.body }), 1), sightOf: async () => EVERYTHING, close: async () => {} };
    let t = Date.now();
    const tick = async () => {
      t += WINDOW_MS + 1000;
      await inboxPushTick(w, new Date(t));
    };
    await inboxPushTick({ ...w, read: async () => ({ items: [] }) }, new Date(t));
    await tick();
    await tick();
    expect(sent).toHaveLength(1);
    // Followed up once, with as many days again still to run: no line yet.
    await patchTodoIssue(b.pay1.id, { nudgedAt: ago(1) });
    const client = { id: b.acme.id, slug: "acme", name: "Acme", productsApart: false };
    expect((await briefPayload((await getTeam(b.team.id))!, client)).issues[0].silence).toBeNull();
    // As the sweep leaves it 28 days on: one follow-up, no reply since, and the owner's stamp.
    await patchTodoIssue(b.pay1.id, { nudgedAt: ago(14), ownerToldAt: new Date().toISOString() });
    const before = (await itemOf(b.team.id))!.at;
    await tick();
    await tick();
    await tick();
    expect(sent.slice(1)).toEqual([{ title: b.team.name, body: `${b.team.name}: PAY-1 had no reply since afk followed up` }]);
    const whole = await briefPayload((await getTeam(b.team.id))!, { id: b.acme.id, slug: "acme", name: "Acme", productsApart: false });
    expect(whole.issues[0].silence).toMatch(/^No reply in \d+ days since afk followed up once, so afk says nothing more there$/);
    // A second read pushes nothing more.
    await tick();
    await tick();
    expect(sent).toHaveLength(2);
    // The team replies: the line goes, and the item keeps its time.
    await addIssueReplies(b.pay1.id, [{ author: "Dev Patel", body: "Looking now.", at: new Date().toISOString(), byAfk: false, forRef: null }]);
    const after = await briefPayload((await getTeam(b.team.id))!, { id: b.acme.id, slug: "acme", name: "Acme", productsApart: false });
    expect([after.issues[0].silence, after.issues[0].lastReplyAt !== null]).toEqual([null, true]);
    expect((await itemOf(b.team.id))!.at).toBe(before);
    await tick();
    await tick();
    expect(sent).toHaveLength(2);
  });

  it("puts a pause line on the team while it pauses afk, pushed once, and takes it away on resuming", async () => {
    const b = await board();
    const at = new Date().toISOString();
    await setAgreementPaused(b.payments.id, at);
    const item = (await itemOf(b.team.id))!;
    expect([item.at, item.team!.news]).toEqual([at, "paused afk"]);
    const client = { id: b.acme.id, slug: "acme", name: "Acme", productsApart: false };
    const paused = await briefPayload((await getTeam(b.team.id))!, client);
    expect(paused.stalls.map((s) => s.key)).toEqual([`paused:${b.payments.id}`]);
    expect(paused.stalls[0].words).toMatch(new RegExp(`^Paused afk on ${b.payments.name} on \\d+ \\w+: afk files, comments and writes nothing in their tools until they take the stop label off$`));
    await setAgreementPaused(b.payments.id, null);
    expect((await briefPayload((await getTeam(b.team.id))!, client)).stalls).toEqual([]);
  });

  it("cuts a linked issue's waiting work as a request's, and counts one on a product the reader can't open", async () => {
    const b = await board();
    const whole = await briefPayload((await getTeam(b.team.id))!, { id: b.acme.id, slug: "acme", name: "Acme", productsApart: false });
    const paymentsOnly: Sight = { all: null, clients: {}, products: { [b.payments.id]: "member" } };
    const holder = briefCut(whole, paymentsOnly, b.jo.id).issues[0];
    expect([holder.opens, holder.unblocks, holder.hidden]).toEqual([true, [{ ref: null, title: b.refunds.title, product: b.shop.name }], 0]);
    const other = briefCut(whole, paymentsOnly, "someone-else").issues[0];
    expect([other.unblocks, other.hidden]).toEqual([[], 1]);
    // Its key, state and replies are the unmanaged product's: a reader of the shop alone, its holder too, has it counted.
    const shopOnly = briefCut(whole, { all: null, clients: {}, products: { [b.shop.id]: "member" } }, b.jo.id);
    expect([shopOnly.issues.length, shopOnly.requests.length, shopOnly.hiddenRequests]).toEqual([0, 1, 1]);
    expect(JSON.stringify(shopOnly)).not.toContain(b.pay1.ref);
  });
});
