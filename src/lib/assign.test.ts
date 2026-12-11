// AFK-13841. Anyone who steers assigns: a question's or a stuck session's
// work changes owner, as Reassign did, and an approval or an ask records
// whose it is, reaching that person's own tab with a push while anyone in
// its group can still press it. Every route refuses a machine, and an
// assignee who can't act on the item; a press made on a stale read is
// refused with who made the change. The menu reads who can act, with what
// assigning them would hold (AFK-1053).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount, setAccountHolder } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { deferQuestion } from "./store/bound/deferred-questions";
import { draftAmendment } from "./store/bound/amendments";
import { setPool } from "./store/bound/pools";
import { createProduct, getTodo } from "./store/bound/products";
import { grantRole, removeRoleGrant } from "./store/bound/roles";
import { createSession, getSession } from "./store/bound/sessions";
import { createTodo, fileHold } from "./store/bound/todo-writes";
import { getInboxAssignment } from "./store/bound/inbox-assignments";
import { assignKeyOf, type InboxItem, type InboxItemBase } from "./domain/activity";
import type { Actor } from "./domain/jobs";
import type { AskWorking } from "./domain/todos";
import type { AssignMenu } from "./assign";
import { readInbox } from "./inbox";
import { placeOf } from "./inbox-address";
import { inboxPushTick } from "./inbox-push";
import { EVERYTHING } from "./sight";
import { cardVote } from "./approvals";
import { assignRefusal } from "./owners";
import { loadRoleWorld } from "./roles";
import { DELIVERY_TOOL } from "./transcript";
import { signInOnHub } from "./hub-sign-in";
import { PERSON_HEADER } from "./sign-in";
import { countStatements } from "./store/connection";

/** An item's tab and why for one reader (AFK-13843). */
const placeFor = (item: InboxItemBase, personId: string) => {
  const placed = placeOf(item, personId);
  return placed ? { tab: placed.place, why: placed.why } : null;
};

const pushed = vi.hoisted(() => [] as { to: readonly string[] | null; title: string; body: string; url: string }[]);
const pushing = vi.hoisted(() => ({ hang: false }));
vi.mock("./push", async (actual) => ({
  ...(await actual<typeof import("./push")>()),
  notifyInbox: async (push: { title: string; body: string; url: string }, to: readonly string[] | null) => {
    pushed.push({ to, title: push.title, body: push.body, url: push.url });
    // A push service that never answers (2.33).
    if (pushing.hang) await new Promise(() => {});
    return 1;
  },
}));

const todoRoute = await import("../app/api/todos/[id]/owner/route");
const sessionRoute = await import("../app/api/sessions/[id]/owner/route");
const itemRoute = await import("../app/api/inbox/assigned/route");

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
const WORKING: AskWorking = { wall: "physical", platform: "The spare iPhone", why: "a hand on the device", tried: "no route reaches a hand" };
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  pushed.length = 0;
  pushing.hang = false;
  iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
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

/** A hub with a product: Ada an Admin at All clients from the chart, Pat its Admin, Sam and Jo its Members, Tom its Viewer, and Una with no role. */
async function hub() {
  const client = await createClient(`Acme ${Math.random().toString(36).slice(2)}`);
  const product = await createProduct(`Assigned ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  const [ada, pat, sam, jo, tom, una] = await Promise.all([
    person("ada", "Ada Okafor"),
    person("pat", "Pat Lee"),
    person("sam", "Sam Okafor"),
    person("jo", "Jo Bell"),
    person("tom", "Tom Reed"),
    person("una", "Una Fixture"),
  ]);
  const scope = { kind: "product" as const, id: product.id };
  const patAdmin = await grantRole({ personId: pat.id, scope, role: "admin", by: ada });
  await grantRole({ personId: sam.id, scope, role: "member", by: ada });
  await grantRole({ personId: jo.id, scope, role: "member", by: ada });
  await grantRole({ personId: tom.id, scope, role: "viewer", by: ada });
  return { client, product, scope, ada, pat, sam, jo, tom, una, patAdmin };
}

function req(method: string, who: string | null, body?: unknown, query = ""): Request {
  return new Request(`http://afk.test/x${query}`, {
    method,
    headers: { "content-type": "application/json", ...(who ? { [PERSON_HEADER]: who } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const as = (p: Actor) => `person:${p.id}`;
const params = (id: string) => ({ params: Promise.resolve({ id }) });

const itemOf = async (key: string): Promise<InboxItem> => {
  const item = (await readInbox()).items.find((i) => i.key === key);
  if (!item) throw new Error(`no Inbox item ${key}`);
  return item;
};

/** A Do's question on a todo Pat owns. */
async function owned(w: Awaited<ReturnType<typeof hub>>) {
  const todo = await createTodo(w.product.id, "Tips on the till", { creator: "human", person: w.pat });
  const session = await createSession("todo", todo.id, "Do", "do");
  await deferQuestion({ productId: w.product.id, todoId: todo.id, sessionId: session.id, question: "Preset a tip?", options: [{ label: "Yes" }, { label: "No" }] });
  return { todo, session, key: `questions:${todo.id}` };
}

async function ask(w: Awaited<ReturnType<typeof hub>>) {
  const filer = await createSession("product", w.product.id, "Ops manager", "ops_manager");
  const { hold } = await fileHold({
    productId: w.product.id,
    hold: "ask",
    title: "Make a capped key",
    body: "",
    action: null,
    steps: [{ text: "Make the key" }],
    check: null,
    working: WORKING,
    filedBy: { creator: "agent", sessionId: filer.id },
    forTodos: [],
  });
  return { hold, key: `ask:${hold.id}`, query: `?scope=product:${w.product.id}` };
}

describe("assigning a question's work (PATCH the owner routes, at steer)", () => {
  it("lets a Member take a question an Admin owns: the owner moves, and the question leaves the Admin's Inbox for theirs", async () => {
    const w = await hub();
    const { todo, key } = await owned(w);
    expect(placeFor(await itemOf(key), w.pat.id)?.tab).toBe("yours");
    const res = await todoRoute.PATCH(req("PATCH", as(w.sam), { personId: w.sam.id, from: w.pat.id }), params(todo.id));
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { owner: w.sam } });
    expect((await getTodo(todo.id))?.owner).toEqual(w.sam);
    const item = await itemOf(key);
    expect({ sam: placeFor(item, w.sam.id)?.tab, pat: placeFor(item, w.pat.id) }).toEqual({ sam: "yours", pat: null });
  });

  it("moves an exploration's own owner from its Details or a question's footer", async () => {
    const w = await hub();
    const session = await createSession("product", w.product.id, "An exploration");
    const res = await sessionRoute.PATCH(req("PATCH", as(w.jo), { personId: w.sam.id, from: null }), params(session.id));
    expect(await res.json()).toEqual({ owner: w.sam });
    expect((await getSession(session.id))?.owner).toEqual(w.sam);
  });

  for (const who of ["runner:s1", "driver:tier.local", "mac:m1", null]) {
    it(`refuses ${who ?? "a call no proxy named"} on every assign route, and writes nothing`, async () => {
      const w = await hub();
      const { todo, session } = await owned(w);
      const a = await ask(w);
      const answers = [
        await todoRoute.PATCH(req("PATCH", who, { personId: w.sam.id }), params(todo.id)),
        await sessionRoute.PATCH(req("PATCH", who, { personId: w.sam.id }), params(session.id)),
        await itemRoute.PATCH(req("PATCH", who, { key: a.key, personId: w.pat.id }, a.query)),
      ];
      expect(answers.map((r) => r.status)).toEqual([403, 403, 403]);
      expect((await answers[0].json()).error).toBe("Assigning work is a person's press alone, never a session's, a driver's or a machine's");
      expect((await getTodo(todo.id))?.owner).toEqual(w.pat);
      expect(await getInboxAssignment(a.key)).toBeNull();
    });
  }

  it("refuses an assignee who doesn't steer there, in words that say why", async () => {
    const w = await hub();
    const { todo } = await owned(w);
    const viewer = await todoRoute.PATCH(req("PATCH", as(w.sam), { personId: w.tom.id }), params(todo.id));
    const nobody = await todoRoute.PATCH(req("PATCH", as(w.sam), { personId: w.una.id }), params(todo.id));
    expect([viewer.status, (await viewer.json()).error, nobody.status, (await nobody.json()).error]).toEqual([
      400,
      `Tom Reed can only read ${w.product.name}`,
      400,
      `Una Fixture holds no role at ${w.product.name}`,
    ]);
    expect((await getTodo(todo.id))?.owner).toEqual(w.pat);
  });

  it("refuses a press made on a stale read, naming who changed it, and leaves the first one's", async () => {
    const w = await hub();
    const { todo, session } = await owned(w);
    await todoRoute.PATCH(req("PATCH", as(w.sam), { personId: w.jo.id, from: w.pat.id }), params(todo.id));
    const late = await todoRoute.PATCH(req("PATCH", as(w.ada), { personId: w.ada.id, from: w.pat.id }), params(todo.id));
    expect({ status: late.status, body: await late.json() }).toEqual({ status: 409, body: { error: "Sam Okafor has just assigned it to Jo Bell.", owner: w.jo } });
    // The Do's route reads the same todo, and its own taking reads as such.
    await sessionRoute.PATCH(req("PATCH", as(w.sam), { personId: w.sam.id, from: w.jo.id }), params(session.id));
    const after = await sessionRoute.PATCH(req("PATCH", as(w.jo), { personId: w.jo.id, from: w.jo.id }), params(session.id));
    expect(await after.json()).toEqual({ error: "Sam Okafor has just taken it.", owner: w.sam });
    expect((await getTodo(todo.id))?.owner).toEqual(w.sam);
  });

  it("names the last changer of an exploration's owner from its record", async () => {
    const w = await hub();
    const session = await createSession("product", w.product.id, "An exploration");
    await sessionRoute.PATCH(req("PATCH", as(w.pat), { personId: w.jo.id, from: null }), params(session.id));
    const late = await sessionRoute.PATCH(req("PATCH", as(w.sam), { personId: w.sam.id, from: null }), params(session.id));
    expect(await late.json()).toEqual({ error: "Pat Lee has just assigned it to Jo Bell.", owner: w.jo });
  });

  it("reads its menu in as many statements however many people can act (2.7)", async () => {
    const w = await hub();
    const { todo } = await owned(w);
    const menu = () => countStatements(async () => (await todoRoute.GET(req("GET", as(w.sam)), params(todo.id))).json(), { warm: true });
    await menu();
    const before = await menu();
    for (const n of [1, 2, 3, 4]) await grantRole({ personId: (await person(`m${n}`, `Member ${n}`)).id, scope: w.scope, role: "member", by: w.ada });
    await menu();
    const after = await menu();
    expect({ people: (after.value as AssignMenu).people.length, statements: after.count }).toEqual({ people: (before.value as AssignMenu).people.length + 4, statements: before.count });
  });

  it("lists who can answer it, by role, and what assigning each would hold where a subscription runs its work (AFK-1053)", async () => {
    const w = await hub();
    const { todo } = await owned(w);
    const n = Math.random().toString(36).slice(2);
    const max = await createAccount(`Pat's Max ${n}`, `/tokens/max-${n}`, { provider: "subscription" });
    await setAccountHolder(max.id, w.pat);
    await setPool({ kind: "client", id: w.client.id }, [{ accountId: max.id }]);
    const menu = (await (await todoRoute.GET(req("GET", as(w.sam)), params(todo.id))).json()) as AssignMenu;
    const hold = `Its session would wait: Pat's Max ${n} is Pat Lee's subscription`;
    // An exploration's own session is judged by its own spawn, on the same pool.
    const exploration = await createSession("product", w.product.id, "An exploration");
    await sessionRoute.PATCH(req("PATCH", as(w.pat), { personId: w.pat.id }), params(exploration.id));
    const its = (await (await sessionRoute.GET(req("GET", as(w.sam)), params(exploration.id))).json()) as AssignMenu;
    expect(its.people.map((p) => [p.name, p.holds ?? null])).toEqual([["Ada Okafor", hold], ["Jo Bell", hold], ["Pat Lee", null], ["Sam Okafor", hold]]);
    expect(menu).toEqual({
      current: w.pat,
      heading: "People who can answer it",
      people: [
        { id: w.ada.id, name: "Ada Okafor", role: "Admin at All clients", holds: hold },
        { id: w.jo.id, name: "Jo Bell", role: `Member at ${w.product.name}`, holds: hold },
        { id: w.pat.id, name: "Pat Lee", role: `Admin at ${w.product.name}` },
        { id: w.sam.id, name: "Sam Okafor", role: `Member at ${w.product.name}`, holds: hold },
      ],
    });
  });
});

describe("assigning an ask (PATCH /api/inbox/assigned)", () => {
  it("records whose it is: their own tab, a push to them alone, and named on everyone else's", async () => {
    const w = await hub();
    const a = await ask(w);
    const res = await itemRoute.PATCH(req("PATCH", as(w.sam), { key: a.key, personId: w.pat.id, from: null }, a.query));
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { assigned: w.pat } });
    const item = await itemOf(a.key);
    expect({ pat: placeFor(item, w.pat.id), ada: placeFor(item, w.ada.id), key: assignKeyOf(item, item.to?.kind) }).toEqual({
      pat: { tab: "yours", why: "Assigned to you by Sam Okafor" },
      ada: { tab: "others", why: "Assigned to Pat Lee by Sam Okafor" },
      key: a.key,
    });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed).toEqual([{ to: [w.pat.id], title: "Sam Okafor assigned you this", body: "Make a capped key", url: `/inbox?item=${encodeURIComponent(a.key)}` }]);
  });

  it("answers at once while the assignee's push hangs, the push started behind it (2.33)", async () => {
    const w = await hub();
    const a = await ask(w);
    pushing.hang = true;
    const res = await itemRoute.PATCH(req("PATCH", as(w.sam), { key: a.key, personId: w.pat.id, from: null }, a.query));
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { assigned: w.pat } });
    await vi.waitFor(() => expect(pushed.map((p) => p.to)).toEqual([[w.pat.id]]));
  });

  it("lists the Admins who can do it, and refuses a Member, who can't", async () => {
    const w = await hub();
    const a = await ask(w);
    const menu = (await (await itemRoute.GET(req("GET", as(w.jo), undefined, `${a.query}&key=${a.key}`))).json()) as AssignMenu;
    expect({ heading: menu.heading, people: menu.people.map((p) => p.name), current: menu.current }).toEqual({ heading: "Admins who can do it", people: ["Ada Okafor", "Pat Lee"], current: null });
    const res = await itemRoute.PATCH(req("PATCH", as(w.pat), { key: a.key, personId: w.jo.id }, a.query));
    expect({ status: res.status, error: (await res.json()).error }).toEqual({ status: 400, error: `Jo Bell isn't an Admin of ${w.product.name}` });
  });

  it("waits on the Admins again once its assignee is no Admin there any more", async () => {
    const w = await hub();
    const a = await ask(w);
    await itemRoute.PATCH(req("PATCH", as(w.sam), { key: a.key, personId: w.pat.id, from: null }, a.query));
    await removeRoleGrant(w.patAdmin.id, w.ada);
    const item = await itemOf(a.key);
    expect({ assigned: item.to?.assigned, ada: placeFor(item, w.ada.id) }).toEqual({ assigned: undefined, ada: { tab: "yours", why: `Waiting on you · only an Admin of ${w.product.name} can do it` } });
  });

  it("pushes nobody where someone assigns it to themselves, and goes back to the group on Nobody", async () => {
    const w = await hub();
    const a = await ask(w);
    await itemRoute.PATCH(req("PATCH", as(w.pat), { key: a.key, personId: w.pat.id, from: null }, a.query));
    expect(pushed).toEqual([]);
    expect(placeFor(await itemOf(a.key), w.pat.id)?.why).toBe("Assigned to you");
    const back = await itemRoute.PATCH(req("PATCH", as(w.sam), { key: a.key, personId: null, from: w.pat.id }, a.query));
    expect(await back.json()).toEqual({ assigned: null });
    expect(placeFor(await itemOf(a.key), w.pat.id)).toEqual({ tab: "unclaimed", why: `Waiting on Admins of ${w.product.name}: you, Ada Okafor` });
  });

  it("settles with its item: the push tick drops it once the item has left, past a settled read's age", async () => {
    const w = await hub();
    const a = await ask(w);
    await itemRoute.PATCH(req("PATCH", as(w.sam), { key: a.key, personId: w.pat.id, from: null }, a.query));
    const at = Date.parse((await getInboxAssignment(a.key))!.at);
    const tick = (ms: number, items: InboxItem[]) =>
      inboxPushTick({ read: async () => ({ items }), watched: () => false, notify: async () => 0, sightOf: async () => EVERYTHING, close: async () => {} }, new Date(at + ms));
    const open = (await readInbox()).items;
    // A shared read stands at most 10 s, and a sweep comes every 30 s: past 40 s, a read that lacks the item is no read from before it.
    await tick(41_000, open);
    expect(await getInboxAssignment(a.key)).toMatchObject({ person: w.pat });
    await tick(39_000, []);
    expect(await getInboxAssignment(a.key)).toMatchObject({ person: w.pat });
    await tick(41_000, []);
    expect(await getInboxAssignment(a.key)).toBeNull();
  });

  it("refuses a press on a stale read with who has it, and an item at another scope or since gone", async () => {
    const w = await hub();
    const a = await ask(w);
    await itemRoute.PATCH(req("PATCH", as(w.sam), { key: a.key, personId: w.pat.id, from: null }, a.query));
    const late = await itemRoute.PATCH(req("PATCH", as(w.jo), { key: a.key, personId: w.ada.id, from: null }, a.query));
    expect({ status: late.status, body: await late.json() }).toEqual({ status: 409, body: { error: "Sam Okafor has just assigned it to Pat Lee.", assigned: w.pat } });
    const elsewhere = await itemRoute.PATCH(req("PATCH", as(w.jo), { key: a.key, personId: w.ada.id }, "?scope=all"));
    const gone = await itemRoute.PATCH(req("PATCH", as(w.jo), { key: "ask:none", personId: w.ada.id }, a.query));
    expect([elsewhere.status, gone.status]).toEqual([404, 404]);
  });
});

describe("who can act on a held setting", () => {
  it("is its Guardrail approvers but whoever asked for it", async () => {
    const w = await hub();
    for (const p of [w.sam, w.jo]) await grantRole({ personId: p.id, scope: w.scope, role: "guardrail", by: w.ada });
    const world = await loadRoleWorld();
    const on = { kind: "group" as const, group: "guardrail" as const, scope: w.scope, asker: w.sam.id };
    expect([w.sam, w.jo, w.tom].map((p) => assignRefusal(world, p, on, "shop"))).toEqual(["Sam Okafor asked for it, so can't approve it", null, "Tom Reed isn't a Guardrail approver at shop"]);
  });
});

describe("assigning an Ops policy amendment", () => {
  it("assigns it to a Policy approver who is an Admin there, whose Accept it needs, and refuses one who is a Member", async () => {
    const w = await hub();
    for (const p of [w.jo, w.pat]) await grantRole({ personId: p.id, scope: w.scope, role: "policy", by: w.ada });
    const filer = await createSession("product", w.product.id, "Ops manager", "ops_manager");
    const { hold } = await fileHold({ productId: w.product.id, hold: "trust", title: "Let sessions read stg's events", body: "", action: null, check: null, filedBy: { creator: "agent", sessionId: filer.id }, forTodos: [] });
    const a = await draftAmendment({ productId: w.product.id, trustTodoId: hold.id, sessionId: filer.id, oldString: "## Allowed\n", newString: "## Allowed\n\nOn stg: kubectl get events.\n", replaceAll: false });
    const key = `amendment:${a.id}`;
    const query = `?scope=product:${w.product.id}`;
    const menu = (await (await itemRoute.GET(req("GET", as(w.jo), undefined, `${query}&key=${key}`))).json()) as AssignMenu;
    expect(menu.people.map((p) => [p.name, p.role])).toEqual([["Pat Lee", `Policy approver at ${w.product.name}`]]);
    const refused = await itemRoute.PATCH(req("PATCH", as(w.pat), { key, personId: w.jo.id }, query));
    expect((await refused.json()).error).toBe(`Jo Bell isn't an Admin of ${w.product.name}`);
    const res = await itemRoute.PATCH(req("PATCH", as(w.jo), { key, personId: w.pat.id, from: null }, query));
    expect(await res.json()).toEqual({ assigned: w.pat });
    const item = await itemOf(key);
    expect({ pat: placeFor(item, w.pat.id), jo: placeFor(item, w.jo.id) }).toEqual({
      pat: { tab: "yours", why: "Assigned to you by Jo Bell" },
      jo: { tab: "others", why: "Assigned to Pat Lee by you" },
    });
    // Pat stays a Policy approver but is no Admin: the amendment waits on its approvers again.
    await removeRoleGrant(w.patAdmin.id, w.ada);
    expect((await itemOf(key)).to?.assigned).toBeUndefined();
  });
});

describe("assigning an approval card", () => {
  const DELIVERY = { kind: "delivery", target: "prd", version: "abc1234", productName: "p" };

  it("assigns it within its group alone, and anyone in the group can still approve it", async () => {
    const w = await hub();
    for (const p of [w.jo, w.pat]) await grantRole({ personId: p.id, scope: w.scope, role: "production", by: w.ada });
    const todo = await createTodo(w.product.id, "Ship to prd", { creator: "human", person: w.sam });
    const session = await createSession("todo", todo.id, "Do", "do");
    const q = await deferQuestion({
      productId: w.product.id,
      todoId: todo.id,
      sessionId: session.id,
      question: "Deliver abc1234 to prd on p",
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: DELIVERY_TOOL, proposal: DELIVERY },
    });
    const key = `card:${q.id}`;
    const query = `?scope=product:${w.product.id}`;
    const refused = await itemRoute.PATCH(req("PATCH", as(w.jo), { key, personId: w.sam.id }, query));
    expect((await refused.json()).error).toBe(`Sam Okafor isn't a Production approver at ${w.product.name}`);
    await itemRoute.PATCH(req("PATCH", as(w.sam), { key, personId: w.jo.id, from: null }, query));
    const item = await itemOf(`questions:${todo.id}`);
    expect({ jo: placeFor(item, w.jo.id), pat: placeFor(item, w.pat.id) }).toEqual({
      jo: { tab: "yours", why: "Assigned to you by Sam Okafor" },
      pat: { tab: "others", why: "Assigned to Jo Bell by Sam Okafor" },
    });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed.map((p) => [p.to, p.url])).toEqual([[[w.jo.id], `/inbox?item=${encodeURIComponent(`questions:${todo.id}`)}`]]);
    const verdict = await cardVote({ key, tool: DELIVERY_TOOL, proposal: DELIVERY, productId: w.product.id, on: todo.ref, person: w.pat, approve: true });
    expect(verdict?.kind).not.toBe("refused");
  });
});
