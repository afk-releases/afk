// A Guest's Inbox (AFK-14304, the Security standard's *Scopes* and *Routes*):
// a Guest reads their own items alone, each from the store: the item of a
// team they hold or belong to, an Ask assigned to them, and a question that
// names them. Nothing else at their client reaches them, and a question
// reads to them as its words and options alone.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, getClient, updateClient } from "./store/bound/clients";
import { createProduct } from "./store/bound/products";
import { deferQuestion } from "./store/bound/deferred-questions";
import { assignInboxItem } from "./store/bound/inbox-assignments";
import { grantRole, linkGuest } from "./store/bound/roles";
import { createSession } from "./store/bound/sessions";
import { createTeam } from "./store/bound/teams";
import { createTodo, fileHold } from "./store/bound/todo-writes";
import { BY_HUMAN, type AskWorking } from "./domain/todos";
import type { InboxItem } from "./domain/activity";
import type { Actor } from "./domain/jobs";
import { readInbox } from "./inbox";
import { itemReaches, itemShows, placeOf, reachFactsOf } from "./inbox-address";
import { loadRoleWorld, sightIn } from "./roles";
import { guestCut, GUEST_QUESTION_FROM, GUEST_QUESTION_WHY, reachesAsGuest } from "./guest-inbox";
import { makeRules } from "./redaction";
import { personNamed } from "./owners";
import { assignMenu, refusalFor } from "./assign";
import { signInOnHub } from "./hub-sign-in";
import { clientOfProduct, guestOwns, holdsTeam, homeOf, scopeOfThing } from "./scope-of";
import { decide } from "./route-manifest";
import { briefCut, briefPayload } from "./team-brief";
import { guestAsk } from "./guest-ask";
import { getTeam } from "./store/bound/teams";
import { recordInboxArrival, recordInboxGone } from "./store/bound/inbox-pushes";
import { readHistory } from "./inbox-history";
import { withKeptGuests } from "./inbox-push";

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
const WORKING: AskWorking = { wall: "physical", platform: "Acme's intranet", why: "a form only a named person submits", tried: "no route reaches the form" };
const tag = () => Math.random().toString(36).slice(2, 8);
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${tag()}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "ada" }]));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const person = async (subject: string, name: string): Promise<Actor> => {
  const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
  return { id: p.id, name: p.name };
};

/**
 * Acme Ltd with acme-shop: Sam its Admin; Maria a Guest who holds Brand and
 * content; Lucy a Guest who is one of its people; Dev a Guest at Acme
 * linked to no team; and a second team, Payments, nobody holds. Each team
 * has a request the shop's work waits on.
 */
async function acme() {
  const client = await createClient(`Acme ${tag()}`);
  const shop = await createProduct(`acme-shop-${tag()}`, { clientId: client.id });
  const [ada, sam, maria, lucy, dev] = await Promise.all([person("ada", "Ada Okafor"), person("sam", "Sam Okafor"), person("maria", "Maria Costa"), person("lucy", "Lucy Green"), person("dev", "Dev Patel")]);
  const atClient = { kind: "client" as const, id: client.id };
  await grantRole({ personId: sam.id, scope: atClient, role: "admin", by: ada });
  for (const p of [maria, lucy, dev]) await grantRole({ personId: p.id, scope: atClient, role: "guest", by: sam });
  const brand = await createTeam({ clientId: client.id, name: "Brand and content", people: [{ name: "Lucy Green", role: "Content lead" }], holderPersonId: maria.id, productIds: [], by: sam });
  const payments = await createTeam({ clientId: client.id, name: "Payments", people: [], holderPersonId: null, productIds: [], by: sam });
  await linkGuest({ teamId: brand.id, personId: lucy.id, rowName: "Lucy Green", by: sam });
  const work = await createTodo(shop.id, "Show VAT on the basket page", BY_HUMAN, "");
  const request = (teamId: string, title: string) =>
    fileHold({
      productId: shop.id,
      hold: "request",
      title,
      body: "",
      action: null,
      check: null,
      request: { teamId, kind: "have_done", need: title, why: "The basket waits on it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null },
      filedBy: { creator: "agent", sessionId: null },
      forTodos: [work.ref],
    });
  await request(brand.id, "Approve the wording of the VAT line");
  await request(payments.id, "Which refund API version stays supported?");
  return { client, shop, ada, sam, maria, lucy, dev, brand, payments, work };
}

const itemOf = async (key: string): Promise<InboxItem> => {
  const item = (await readInbox()).items.find((i) => i.key === key);
  if (!item) throw new Error(`no Inbox item ${key}`);
  return item;
};

describe("a Guest's own items (AFK-14304)", () => {
  it("reaches the holder of a team and its people who hold Guest, each in Yours, and no other Guest", async () => {
    const b = await acme();
    const world = await loadRoleWorld();
    const item = await itemOf(`team:${b.brand.id}`);
    expect(item.to?.kind).toBe("holder");
    expect([...(item.to?.guests ?? [])].sort()).toEqual([b.maria.id, b.lucy.id].sort());
    expect(item.to?.members).toEqual([b.lucy.id]);
    for (const p of [b.maria, b.lucy]) expect(itemReaches(reachFactsOf(item), p.id, sightIn(world, p.id))).toBe(true);
    expect(placeOf(item, b.maria.id)).toMatchObject({ place: "yours", why: "Waiting on you · you hold this relationship" });
    expect(placeOf(item, b.lucy.id)).toMatchObject({ place: "yours", why: "One of Brand and content's people · it waits on Maria Costa" });
    // Dev, a Guest at Acme in no team, reads neither team's item; Payments' waits on Acme's Admins, Sam among them.
    const payments = await itemOf(`team:${b.payments.id}`);
    for (const it of [item, payments]) expect(itemShows(reachFactsOf(it), b.dev.id, sightIn(world, b.dev.id))).toBe(false);
    expect(itemShows(reachFactsOf(payments), b.maria.id, sightIn(world, b.maria.id))).toBe(false);
    expect(payments.to?.people).toContain(b.sam.id);
  });

  it("reaches the Guest an Ask is assigned to, beside its Admins, and no Guest it isn't", async () => {
    const b = await acme();
    const filer = await createSession("product", b.shop.id, "Ops manager", "ops_manager");
    const { hold } = await fileHold({
      productId: b.shop.id,
      hold: "ask",
      title: "Submit the brand team's content request form",
      body: "",
      action: null,
      steps: [{ text: "Open the form" }],
      check: null,
      working: WORKING,
      filedBy: { creator: "agent", sessionId: filer.id },
      forTodos: [b.work.ref],
    });
    const key = `ask:${hold.id}`;
    // Assign… lists the client's Guests beside its Admins, and refuses a Guest of another client.
    const on = { kind: "admins" as const, scope: { kind: "product" as const, id: b.shop.id }, guests: true as const };
    const menu = await assignMenu(on, null);
    expect(menu.people.map((p) => [p.name, p.role])).toEqual(expect.arrayContaining([["Maria Costa", `Guest at ${b.client.name}`], ["Sam Okafor", `Admin at ${b.client.name}`]]));
    expect(await refusalFor(b.maria, on)).toBeNull();
    expect(await refusalFor(b.maria, { kind: "admins", scope: on.scope })).not.toBeNull();
    const world = await loadRoleWorld();
    expect(itemShows(reachFactsOf(await itemOf(key)), b.maria.id, sightIn(world, b.maria.id))).toBe(false);
    await assignInboxItem(key, { person: b.maria, by: b.sam, at: new Date().toISOString() });
    const item = await itemOf(key);
    expect(item.to?.assigned?.person).toEqual(b.maria);
    expect(item.to?.guests).toEqual([b.maria.id]);
    expect(item.to?.guestClient).toBe(b.client.id);
    expect(item.to?.people).toEqual(expect.arrayContaining([b.sam.id, b.maria.id]));
    expect(itemReaches(reachFactsOf(item), b.maria.id, sightIn(world, b.maria.id))).toBe(true);
    expect(placeOf(item, b.maria.id)).toMatchObject({ place: "yours", why: "Assigned to you by Sam Okafor" });
    expect(itemShows(reachFactsOf(item), b.dev.id, sightIn(world, b.dev.id))).toBe(false);
  });

  it("lets a session name a Guest in `to`, and reaches them with the question's words and options alone, redacted", async () => {
    const b = await acme();
    expect(await personNamed("Maria Costa", { kind: "product", id: b.shop.id })).toEqual({ person: b.maria });
    const session = await createSession("product", b.shop.id, "Weigh the VAT line");
    await deferQuestion({
      productId: b.shop.id,
      todoId: null,
      sessionId: session.id,
      question: "Does Brand and content approve this line? Its key is sk-ant-api03-SECRETSECRETSECRETSECRETSECRET",
      options: [{ label: "Yes" }, { label: "No" }],
      toPerson: b.maria,
    });
    const item = (await readInbox()).items.find((i) => i.kind === "question" && i.question?.toPerson?.id === b.maria.id)!;
    expect(item.to).toMatchObject({ kind: "named", guests: [b.maria.id], guestClient: b.client.id });
    const world = await loadRoleWorld();
    expect(itemReaches(reachFactsOf(item), b.maria.id, sightIn(world, b.maria.id))).toBe(true);
    expect(reachesAsGuest(item, b.maria.id)).toBe(true);
    const cut = guestCut(item, makeRules([["sk-ant-api03-SECRETSECRETSECRETSECRETSECRET", "test key"]]));
    expect(cut).toMatchObject({ ref: null, product: null, from: { lead: GUEST_QUESTION_FROM, trail: null }, question: { sessionId: "", sessionHref: null, todoId: null } });
    expect(cut.session).toBeUndefined();
    expect(cut.to).toMatchObject({ owner: null, who: [] });
    // Its place's why, worded before the cut, names whose work asks: the cut words it afresh.
    const placed = { ...item, why: "Waiting on you · from Sam Okafor's ACME-5" };
    expect(guestCut(placed, makeRules([])).why).toBe(GUEST_QUESTION_WHY);
    expect(cut.question?.question).not.toContain("SECRETSECRET");
    expect(cut.question?.options.map((o) => o.label)).toEqual(["Yes", "No"]);
    // Dev, a Guest whom it doesn't name, is never reached.
    expect(itemShows(reachFactsOf(item), b.dev.id, sightIn(world, b.dev.id))).toBe(false);
  });
});

describe("a Guest's History (AFK-14304)", () => {
  it("lists a stay that reached a Guest at the client they reached it at, and to nobody else it didn't reach", async () => {
    const b = await acme();
    const key = `ask:history-${tag()}`;
    const row = JSON.stringify({ kind: "ask", ref: "ACME-7", title: "Submit the form", product: { id: b.shop.id, name: b.shop.name }, from: { lead: "ops manager", trail: null }, subject: "Submit the form", snippet: "", count: 1, settled: { how: "Done by you", at: null, then: "" } });
    const kept = JSON.stringify({ ...JSON.parse(row), guests: [b.maria.id], guestClient: b.client.id });
    await recordInboxArrival(key, null, new Date(Date.now() - 60_000).toISOString(), null, kept);
    // What settles it reads no address: the Guests its stay kept are put back on the row it leaves with.
    const gone = withKeptGuests(row, kept);
    expect(JSON.parse(gone)).toMatchObject({ guests: [b.maria.id], guestClient: b.client.id });
    expect(withKeptGuests(row, undefined)).toBe(row);
    await recordInboxGone(key, new Date().toISOString(), gone);
    const world = await loadRoleWorld();
    const listed = async (p: Actor, client: string) => (await readHistory(null, 50, new Set(), { sight: sightIn(world, p.id), personId: p.id }, client)).items.some((i) => i.title === "Submit the form" && i.ref === "ACME-7");
    expect([await listed(b.maria, b.client.id), await listed(b.dev, b.client.id), await listed(b.maria, "another-client")]).toEqual([true, false, false]);
    // She reads it cut as her Inbox cut it: its From names its product, never who filed it.
    const hers = (await readHistory(null, 50, new Set(), { sight: sightIn(world, b.maria.id), personId: b.maria.id }, b.client.id)).items.find((i) => i.ref === "ACME-7")!;
    expect(hers.from).toEqual({ lead: b.shop.name, trail: null });
  });
});

describe("a Guest who also holds a role under the client (AFK-14304, the Security standard's *Who is let in*)", () => {
  /** The gate's decision for a person, with the lookups the proxy hands it, all read from the store. */
  const gate = async (method: string, path: string, personId: string) =>
    (
      await decide(method, new URL(`http://afk.test${path}`), sightIn(await loadRoleWorld(), personId), {
        scopeOf: scopeOfThing,
        home: homeOf,
        clientOf: clientOfProduct,
        holds: (teamId) => holdsTeam(teamId, personId),
        guestOwns: (kind, key) => guestOwns(kind, key, personId),
      })
    ).ok === true;

  it("is decided by that role alone on a team's item: one of its people who is also a Viewer edits none of it", async () => {
    const b = await acme();
    const presses = async () => [await gate("PATCH", `/api/teams/${b.brand.id}`, b.lucy.id), await gate("POST", `/api/teams/${b.brand.id}/raises`, b.lucy.id), await gate("POST", `/api/teams/${b.brand.id}/answers`, b.lucy.id)];
    // As a Guest alone, the gate lets her through to the handlers, which hold her to answers typed in afk.
    expect(await presses()).toEqual([true, true, true]);
    await grantRole({ personId: b.lucy.id, scope: { kind: "product", id: b.shop.id }, role: "viewer", by: b.sam });
    expect(await guestOwns("team", b.brand.id, b.lucy.id)).toBe(false);
    expect(await presses()).toEqual([false, false, false]);
  });

  it("is decided by that role alone on an Ask assigned while they were Guest alone: a Viewer of its product presses nothing on it", async () => {
    const b = await acme();
    const filer = await createSession("product", b.shop.id, "Ops manager", "ops_manager");
    const { hold } = await fileHold({ productId: b.shop.id, hold: "ask", title: "Submit the form", body: "", action: null, steps: [{ text: "Submit it" }], check: null, working: WORKING, filedBy: { creator: "agent", sessionId: filer.id }, forTodos: [] });
    await assignInboxItem(`ask:${hold.id}`, { person: b.maria, by: b.sam, at: new Date().toISOString() });
    expect(await gate("PATCH", `/api/todos/${hold.id}`, b.maria.id)).toBe(true);
    await grantRole({ personId: b.maria.id, scope: { kind: "product", id: b.shop.id }, role: "viewer", by: b.sam });
    expect([await guestOwns("todo", hold.id, b.maria.id), await gate("PATCH", `/api/todos/${hold.id}`, b.maria.id), await gate("POST", `/api/todos/${hold.id}/send-back`, b.maria.id)]).toEqual([false, false, false]);
  });
});

describe("what the gate reads as a Guest's own item (AFK-14304)", () => {
  it("is a team they hold or belong to, an open Ask assigned to them and a question that names them, and nothing else", async () => {
    const b = await acme();
    expect([await guestOwns("team", b.brand.id, b.maria.id), await guestOwns("team", b.brand.id, b.lucy.id), await guestOwns("team", b.payments.id, b.maria.id), await guestOwns("team", b.brand.id, b.dev.id)]).toEqual([true, true, false, false]);
    const filer = await createSession("product", b.shop.id, "Ops manager", "ops_manager");
    const { hold } = await fileHold({ productId: b.shop.id, hold: "ask", title: "Submit the form", body: "", action: null, steps: [{ text: "Submit it" }], check: null, working: WORKING, filedBy: { creator: "agent", sessionId: filer.id }, forTodos: [] });
    expect(await guestOwns("todo", hold.id, b.maria.id)).toBe(false);
    await assignInboxItem(`ask:${hold.id}`, { person: b.maria, by: b.sam, at: new Date().toISOString() });
    expect([await guestOwns("todo", hold.id, b.maria.id), await guestOwns("todo", hold.id, b.dev.id), await guestOwns("todo", b.work.id, b.maria.id)]).toEqual([true, false, false]);
    const ask = (extra: Record<string, unknown>) => deferQuestion({ productId: b.shop.id, todoId: null, sessionId: filer.id, question: "Bold?", options: [{ label: "Yes" }, { label: "No" }], toPerson: b.maria, ...extra });
    const plain = await ask({});
    const handed = await ask({ hand: { wall: "physical", why: "a hand", tried: "nothing reaches it" } });
    const command = await ask({ command: { title: "List it", why: "to see", command: "ls", productId: b.shop.id, ref: null } });
    const card = await ask({ card: { tool: "mcp__harness__deliver", proposal: { target: "hub" } } });
    const toDev = await deferQuestion({ productId: b.shop.id, todoId: null, sessionId: filer.id, question: "Bold?", options: [{ label: "Yes" }, { label: "No" }], toPerson: b.dev });
    const owns = async (q: { id: string }) => guestOwns("question", q.id, b.maria.id);
    expect([await owns(plain), await owns(handed), await owns(command), await owns(card), await owns(toDev)]).toEqual([true, false, false, false, false]);
    expect(await guestOwns("session", filer.id, b.maria.id)).toBe(false);
  });
});

describe("what a Guest reads of waiting work (AFK-14304, AFK-14302's bounds)", () => {
  it("gives a team's people who hold Guest the waiting work by title and product, as its holder reads it, and no one else", async () => {
    const b = await acme();
    const whole = await briefPayload((await getTeam(b.brand.id))!, (await getClient(b.client.id))!);
    const world = await loadRoleWorld();
    const unblocks = (p: Actor) => briefCut(whole, sightIn(world, p.id), p.id).requests.flatMap((r) => [...r.unblocks, ...(r.hidden ? [`${r.hidden} hidden`] : [])]);
    expect(unblocks(b.lucy)).toEqual([{ ref: null, title: "Show VAT on the basket page", product: b.shop.name }]);
    expect(briefCut(whole, sightIn(world, b.lucy.id), b.lucy.id).answersTyped).toBe(true);
    expect(unblocks(b.dev)).toEqual(["1 hidden"]);
    // Kept apart, nobody reads a title they can't open.
    expect(briefCut({ ...whole, apart: true }, sightIn(world, b.lucy.id), b.lucy.id).requests.flatMap((r) => r.unblocks)).toEqual([]);
  });

  it("sends the filings afk hasn't read to the team's Guest holder and its Admin, and none to one of its people who holds Guest (AFK-14460)", async () => {
    const b = await acme();
    const row = { id: "k1", at: new Date().toISOString(), how: "meeting" as const, title: "Brand review", read: "not_read" as const };
    const whole = { ...(await briefPayload((await getTeam(b.brand.id))!, (await getClient(b.client.id))!)), unread: [row] };
    const world = await loadRoleWorld();
    const unread = (p: Actor) => briefCut(whole, sightIn(world, p.id), p.id).unread;
    expect([unread(b.maria), unread(b.sam), unread(b.lucy)]).toEqual([[row], [row], []]);
  });

  it("counts an Ask naming the team for its Guests, holder and people alike, and sends them nothing of it (AFK-14303's Asks)", async () => {
    const b = await acme();
    const filer = await createSession("product", b.shop.id, "Ops manager", "ops_manager");
    const { hold } = await fileHold({ productId: b.shop.id, hold: "ask", title: "Submit the brand team's form", body: "", action: null, steps: [{ text: "Open it" }, { text: "Submit it" }], check: null, working: WORKING, askTeamId: b.brand.id, filedBy: { creator: "agent", sessionId: filer.id }, forTodos: [b.work.ref] });
    const whole = await briefPayload((await getTeam(b.brand.id))!, (await getClient(b.client.id))!);
    expect(whole.asks.map((a) => a.ref)).toEqual([hold.ref]);
    const world = await loadRoleWorld();
    for (const p of [b.maria, b.lucy]) {
      const brief = briefCut(whole, sightIn(world, p.id), p.id);
      expect([brief.asks, brief.hiddenRequests]).toEqual([[], 1]);
      const sent = JSON.stringify(brief);
      expect([sent.includes(hold.ref), sent.includes(hold.id)]).toEqual([false, false]);
    }
    // Sam, its client's Admin, reads it as AFK-14303 drew it.
    expect(briefCut(whole, sightIn(world, b.sam.id), b.sam.id).asks.map((a) => a.ref)).toEqual([hold.ref]);
  });

  it("shows an Ask's Guest only the work on its own client's products, and none where the client keeps them apart", async () => {
    const b = await acme();
    const other = await createProduct(`globex-site-${tag()}`, { clientId: (await createClient(`Globex ${tag()}`)).id });
    const theirs = await createTodo(other.id, "Globex's own work", BY_HUMAN, "");
    const filer = await createSession("product", b.shop.id, "Ops manager", "ops_manager");
    const { hold } = await fileHold({ productId: b.shop.id, hold: "ask", title: "Submit the form", body: "", action: null, steps: [{ text: "Submit it" }], check: null, working: WORKING, filedBy: { creator: "agent", sessionId: filer.id }, forTodos: [b.work.ref, theirs.ref] });
    const read = (await guestAsk(hold.id))!;
    expect([read.unblocks, read.hidden]).toEqual([[{ title: "Show VAT on the basket page", product: b.shop.name }], 1]);
    await updateClient(b.client.id, { productsApart: true });
    const apart = (await guestAsk(hold.id))!;
    expect([apart.unblocks, apart.hidden]).toEqual([[], 2]);
  });
});
