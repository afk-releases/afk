// AFK-1040, P5 of the multi-user plan. The Inbox addresses people: a Do's
// question goes to its todo's owner alone; unowned work waits in Unclaimed
// for everyone who steers at its scope, and the first to answer owns it; an
// ask goes to the scope's Admins; a reassignment moves it. Anyone else who
// reads its scope finds it in Others' (AFK-13843). A Mac's one person is
// every item's only addressee, so a Mac's Inbox is all Yours.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount } from "./store/bound/accounts";
import { answerDeferredQuestion, deferQuestion } from "./store/bound/deferred-questions";
import { createProduct, setProductRole } from "./store/bound/products";
import { grantRole } from "./store/bound/roles";
import { createSession, getSession, setSessionOwner } from "./store/bound/sessions";
import { storedAsks, storedCardCountsAmong } from "./deferred-questions";
import { liveStatus } from "./live-status";
import { explorationsPage, sessionRow } from "./explorations";
import { createTodo, fileHold } from "./store/bound/todo-writes";
import type { InboxItem, InboxItemBase } from "./domain/activity";
import type { Actor } from "./domain/jobs";
import type { AskWorking } from "./domain/todos";
import { readInbox } from "./inbox";
import { addressed, addressOf, countedKeys, inboxFor, itemReaches, itemShows, nobodyToAnswer, placeOf, type ReachFacts } from "./inbox-address";
import { inboxItemAt } from "./scope";
import { loadRoleWorld } from "./roles";
import type { Sight } from "./sight";
import { cardVote } from "./approvals";
import { formatCardStored } from "./stored-card";
import { DELIVERY_TOOL } from "./transcript";
import { setOwnerOfTodo, takeUnowned, answerRefusal, askedRefusal, askeeOf, personNamed } from "./owners";
import { signInOnHub } from "./hub-sign-in";

const g = globalThis as unknown as { __afkMacPerson?: unknown; __afkSignIns?: Map<string, unknown> };
const WORKING: AskWorking = { wall: "physical", platform: "The spare iPhone", why: "a hand on the device", tried: "no route reaches a hand" };

let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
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

/** A hub with a product, Ada an Admin at All clients from the chart, Pat its Admin, Sam and Jo its Members and Tom its Viewer. */
async function hub() {
  const product = await createProduct(`Addressed ${Math.random().toString(36).slice(2)}`);
  const [ada, pat, sam, jo, tom] = await Promise.all([
    person("ada", "Ada Okafor"),
    person("pat", "Pat Lee"),
    person("sam", "Sam Okafor"),
    person("jo", "Jo Bell"),
    person("tom", "Tom Reed"),
  ]);
  const scope = { kind: "product" as const, id: product.id };
  await grantRole({ personId: pat.id, scope, role: "admin", by: ada });
  await grantRole({ personId: sam.id, scope, role: "member", by: ada });
  await grantRole({ personId: jo.id, scope, role: "member", by: ada });
  await grantRole({ personId: tom.id, scope, role: "viewer", by: ada });
  return { product, ada, pat, sam, jo, tom };
}

const itemOf = async (key: string): Promise<InboxItem> => {
  const item = (await readInbox()).items.find((i) => i.key === key);
  if (!item) throw new Error(`no Inbox item ${key}`);
  return item;
};

/** An item's tab and why for one reader, `seen` where they read it only at its scope (AFK-13843). */
const placeFor = (item: InboxItemBase, personId: string, seen = false) => {
  const placed = placeOf(item, personId, seen);
  return placed ? { tab: placed.place, why: placed.why } : null;
};

const tabOf = async (key: string, p: Actor) => placeFor(await itemOf(key), p.id)?.tab ?? null;

describe("who an Inbox item is addressed to", () => {
  it("puts a Do's question in its todo's owner's Yours, and in Others' for anyone else who reads it", async () => {
    const { product, ada, pat, sam, jo, tom } = await hub();
    const todo = await createTodo(product.id, "Tips on the till", { creator: "human", person: sam });
    expect(todo.owner).toEqual(sam);
    const session = await createSession("todo", todo.id, "Do", "do");
    await deferQuestion({ productId: product.id, todoId: todo.id, sessionId: session.id, question: "Preset a tip?", options: [{ label: "Yes" }, { label: "No" }] });
    const key = `questions:${todo.id}`;
    const item = await itemOf(key);
    expect(item.to?.kind).toBe("owner");
    expect(item.to?.people).toEqual([sam.id]);
    expect(placeFor(item, sam.id)).toEqual({ tab: "yours", why: `Waiting on you · you own ${todo.ref}` });
    for (const other of [ada, pat, jo, tom]) expect(placeFor(item, other.id)).toBeNull();
    // Read at its scope, it is in Others', naming whose it is, and read-only.
    for (const other of [ada, pat, jo, tom]) expect(placeFor(item, other.id, true)).toEqual({ tab: "others", why: `Waiting on Sam Okafor · owns ${todo.ref}` });
    expect(placeOf(item, jo.id, true)?.onlyReads).toBe(true);
    // The badge counts Yours and Unclaimed, never Others'.
    const forSam = inboxFor({ items: [item] }, sam.id, new Map());
    expect(countedKeys(forSam)).toEqual([key]);
    const forJo = inboxFor({ items: [item] }, jo.id, new Map(), () => true);
    expect(forJo.items.map((i) => i.place)).toEqual(["others"]);
    expect(countedKeys(forJo)).toEqual([]);
  });

  it("puts an unowned role finding in every steerer's Unclaimed, naming them, and the first to answer owns it", async () => {
    const { product, ada, pat, sam, jo, tom } = await hub();
    await setProductRole(product.id, "security_lead", true);
    const role = await createSession("product", product.id, "Security lead", "security_lead");
    expect(role.owner).toBeNull();
    await deferQuestion({ productId: product.id, todoId: null, sessionId: role.id, question: "Rotate the key?", options: [{ label: "Yes" }, { label: "No" }] });
    const key = `questions:${role.id}`;
    const item = await itemOf(key);
    expect(item.to).toMatchObject({ kind: "steer", unowned: true });
    for (const steerer of [ada, pat, sam, jo]) {
      const placed = placeFor(item, steerer.id)!;
      expect(placed.tab).toBe("unclaimed");
      expect(placed.why).toMatch(new RegExp(`^Waiting on anyone who steers ${product.name}: .* · the first to answer owns it$`));
      expect(placed.why).toContain("you");
      for (const other of [ada, pat, sam, jo].filter((p) => p !== steerer)) expect(placed.why).toContain(other.name);
    }
    // A Viewer reads, and isn't asked: it is in their Others'.
    expect(placeFor(item, tom.id)).toBeNull();
    expect(placeFor(item, tom.id, true)?.tab).toBe("others");

    await takeUnowned(role.id, jo);
    await takeUnowned(role.id, sam);
    const taken = await itemOf(key);
    expect(taken.to?.people).toEqual([jo.id]);
    expect(await tabOf(key, jo)).toBe("yours");
    expect(await tabOf(key, sam)).toBeNull();
  });

  it("puts a device check, a journey, a still and a let-through before everyone who steers, as nobody's to take (AFK-13836)", async () => {
    const { product, ada, pat, sam, jo, tom } = await hub();
    const world = await loadRoleWorld();
    for (const kind of ["by_eye", "journey", "still", "let_through"] as const) {
      const item = { key: `${kind}:x`, kind, product: { id: product.id, name: "acme" } } as unknown as InboxItem;
      item.to = addressed(item, addressOf(item, { owner: null }), world);
      expect(item.to).toMatchObject({ kind: "steer", unowned: false });
      for (const steerer of [ada, pat, sam, jo]) expect(placeFor(item, steerer.id)).toEqual({ tab: "unclaimed", why: "Waiting on anyone who steers acme" });
      expect(placeFor(item, tom.id)).toBeNull();
      // Alone, its one steerer reads it as theirs, never as unowned work.
      expect(placeFor({ ...item, to: { ...item.to, people: [sam.id] } }, sam.id)).toEqual({ tab: "yours", why: "Waiting on you · only you steer acme" });
    }
    // A stuck session nobody owns is still taken by its first answer.
    const stuck = { key: "stuck:x", kind: "stuck", product: { id: product.id, name: "acme" } } as unknown as InboxItem;
    stuck.to = addressed(stuck, addressOf(stuck, { owner: null }), world);
    expect(placeFor(stuck, sam.id)).toEqual({ tab: "unclaimed", why: "Waiting on anyone who steers acme · the first to answer owns it" });
  });

  it("puts a cell's start alert before the Admins at All clients, and nobody who holds a role only on a client's product (AFK-4410)", async () => {
    const { ada, pat, sam, tom } = await hub();
    const watch = await import("./cells/start-watch");
    const now = Date.now();
    watch.resetStartWatchForTests(now - 60 * 60_000);
    try {
      watch.startFailed("cell-addressed", "acme", "s1", "hello", null, now - 2 * 60_000);
      watch.startFailed("cell-addressed", "acme", "s2", "pod", null, now - 60_000);
      watch.watchCellStarts([{ id: "cell-addressed", name: "acme", pause: null }], now);
      const item = await itemOf("alert:cell-start:cell-addressed");
      expect(item.to).toMatchObject({ kind: "admins", scope: "All clients" });
      expect(item.to?.people).toEqual([ada.id]);
      expect(placeFor(item, ada.id)).toEqual({ tab: "yours", why: "Waiting on you · only an Admin of All clients can do it" });
      for (const other of [pat, sam, tom]) expect(placeFor(item, other.id)).toBeNull();
    } finally {
      watch.resetStartWatchForTests();
    }
  });

  it("puts an ask in every Admin's Inbox, and only theirs", async () => {
    const { product, ada, pat, sam, jo } = await hub();
    const work = await createTodo(product.id, "Ship the till", { creator: "human", person: sam });
    const filer = await createSession("product", product.id, "Ops manager", "ops_manager");
    const { hold } = await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Make a capped key",
      body: "",
      action: null,
      steps: [{ text: "Make the key" }],
      check: null,
      working: WORKING,
      filedBy: { creator: "agent", sessionId: filer.id },
      forTodos: [work.ref],
    });
    const item = await itemOf(`ask:${hold.id}`);
    expect(item.to?.kind).toBe("admins");
    expect(await tabOf(item.key, ada)).toBe("unclaimed");
    expect(await tabOf(item.key, pat)).toBe("unclaimed");
    expect(placeFor(item, pat.id)?.why).toMatch(new RegExp(`^Waiting on Admins of ${product.name}: `));
    expect(placeFor(item, pat.id)?.why).toContain(ada.name);
    expect(await tabOf(item.key, sam)).toBeNull();
    expect(await tabOf(item.key, jo)).toBeNull();
  });

  it("moves a question when its todo is reassigned", async () => {
    const { product, ada, sam, jo } = await hub();
    const todo = await createTodo(product.id, "Receipts", { creator: "human", person: sam });
    const session = await createSession("todo", todo.id, "Do", "do");
    await deferQuestion({ productId: product.id, todoId: todo.id, sessionId: session.id, question: "Footer?", options: [{ label: "Yes" }, { label: "No" }] });
    const key = `questions:${todo.id}`;
    expect(await tabOf(key, sam)).toBe("yours");
    await setOwnerOfTodo(todo.id, jo, { how: "reassigned", by: ada });
    expect(await tabOf(key, jo)).toBe("yours");
    expect(await tabOf(key, sam)).toBeNull();
  });

  it("names what a Member files from a Do as its todo owner's", async () => {
    const { product, sam } = await hub();
    const todo = await createTodo(product.id, "Parent", { creator: "human", person: sam });
    const session = await createSession("todo", todo.id, "Do", "do");
    const filed = await createTodo(product.id, "Loose end", { creator: "agent", sessionId: session.id });
    expect(filed.owner).toEqual(sam);
    const role = await createSession("product", product.id, "Security lead", "security_lead");
    expect((await createTodo(product.id, "Finding", { creator: "agent", sessionId: role.id })).owner).toBeNull();
  });
});

describe("a card addressed to a group nobody holds (AFK-2912)", () => {
  const DELIVERY = { kind: "delivery", target: "prd", version: "abc1234", productName: "p" };

  async function storedDelivery(productId: string, sam: Actor) {
    const todo = await createTodo(productId, "Ship to prd", { creator: "human", person: sam });
    const session = await createSession("todo", todo.id, "Do", "do");
    const q = await deferQuestion({
      productId,
      todoId: todo.id,
      sessionId: session.id,
      question: "Deliver abc1234 to prd on p",
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: DELIVERY_TOOL, proposal: DELIVERY },
    });
    return { todo, q, key: `questions:${todo.id}` };
  }

  it("says so to the storing call, and shows the card to the product's Admins, flagged, who still may not answer it", async () => {
    const { product, ada, pat, sam, jo, tom } = await hub();
    const { todo, q, key } = await storedDelivery(product.id, sam);

    const nobody = await nobodyToAnswer(product.id, DELIVERY_TOOL, DELIVERY);
    expect(nobody).toBe(
      `Nobody holds Production approver at ${product.name}, so nobody can answer this card yet. It shows in the Inbox of ${product.name}'s Admins, flagged so, until somebody is made Production approver on People. Say so to whoever is waiting on it, rather than waiting unseen.`,
    );
    expect(JSON.parse(formatCardStored(q.id, "Deliver abc1234 to prd on p", true, false, nobody))).toMatchObject({ stored: true, id: q.id, nobody });

    const item = await itemOf(key);
    expect(item.to).toMatchObject({ kind: "group", group: "production", unheld: true });
    expect([...item.to!.people].sort()).toEqual([ada.id, pat.id].sort());
    for (const admin of [ada, pat]) {
      const placed = placeFor(item, admin.id)!;
      expect(placed.tab).toBe("unclaimed");
      expect(placed.why.startsWith(`No Production approver at ${product.name} · add one on People · `)).toBe(true);
    }
    for (const other of [sam, jo, tom]) expect(placeFor(item, other.id)).toBeNull();

    // Seeing it is not answering it: the gate still takes only the group.
    const verdict = await cardVote({ key: `card:${q.id}`, tool: DELIVERY_TOOL, proposal: DELIVERY, productId: product.id, on: todo.ref, person: pat, approve: true });
    expect(verdict?.kind).toBe("refused");
  });

  it("warns nobody, and goes to the group alone, once the group has a member", async () => {
    const { product, ada, pat, sam } = await hub();
    await grantRole({ personId: sam.id, scope: { kind: "product", id: product.id }, role: "production", by: ada });
    const { key } = await storedDelivery(product.id, sam);

    expect(await nobodyToAnswer(product.id, DELIVERY_TOOL, DELIVERY)).toBeNull();
    const item = await itemOf(key);
    expect(item.to?.unheld).toBeUndefined();
    expect(item.to?.people).toEqual([sam.id]);
    expect(placeFor(item, sam.id)).toEqual({ tab: "yours", why: `Waiting on you · you are ${product.name}'s only Production approver` });
    expect(placeFor(item, pat.id)).toBeNull();
  });

  it("warns nothing for a card no group waits on", async () => {
    const { product } = await hub();
    expect(await nobodyToAnswer(product.id, "Bash", { command: "ls" })).toBeNull();
  });
});

describe("who may answer (ADR 0005 as AFK-1040 amends it)", () => {
  const sam = { id: "p-sam", name: "Sam Okafor" };
  const jo = { id: "p-jo", name: "Jo Bell" };

  it("lets the owner answer, and anyone while it is unowned", () => {
    expect(answerRefusal(sam, sam, "SHOP-1")).toBeNull();
    expect(answerRefusal(null, jo, "SHOP-1")).toBeNull();
  });

  it("refuses anyone else, naming who may", () => {
    expect(answerRefusal(sam, jo, "SHOP-951")).toBe("Only Sam Okafor, who owns SHOP-951, can answer it.");
  });
});

/*
 * AFK-13842: a question may name the person it is for, who answers it
 * beside the owner; a live question naming nobody is answered by anyone in
 * the turn. Neither answer is the owner's, so neither takes the work.
 */
describe("who may answer a question that names its person, or is asked in a turn (AFK-13842)", () => {
  const sam = { id: "p-sam", name: "Sam Okafor" };
  const jo = { id: "p-jo", name: "Jo Bell" };
  const bo = { id: "p-bo", name: "Bo Lind" };
  const named = (live: boolean, inTurn = false) => ({ to: jo, live, inTurn });

  it("lets the person it names answer, live or stored, and its owner always", () => {
    for (const live of [true, false]) {
      expect(askedRefusal(sam, jo, "SHOP-1", named(live))).toBeNull();
      // The owner's rule lets its owner through before whom it asks is read.
      expect(answerRefusal(sam, sam, "SHOP-1")).toBeNull();
    }
  });

  it("refuses anyone else a named question, in the turn or not, naming the person it asks and its owner", () => {
    for (const inTurn of [true, false]) {
      expect(askedRefusal(sam, bo, "SHOP-1", named(true, inTurn))).toBe("Only Jo Bell, whom it asks, or Sam Okafor, who owns SHOP-1, can answer it.");
    }
  });

  it("lets anyone in the turn answer a live question naming nobody, and nobody outside it", () => {
    expect(askedRefusal(sam, bo, "SHOP-1", { to: null, live: true, inTurn: true })).toBeNull();
    expect(askedRefusal(sam, bo, "SHOP-1", { to: null, live: true, inTurn: false })).toBe("Only Sam Okafor, who owns SHOP-1, or someone in its turn, can answer it.");
  });

  it("keeps a stored question naming nobody its owner's, whoever was in the turn", () => {
    expect(askedRefusal(sam, bo, "SHOP-1", { to: null, live: false, inTurn: true })).toBe("Only Sam Okafor, who owns SHOP-1, can answer it.");
  });

  it("reads one person from a batch, or nobody", () => {
    expect(askeeOf([{}, {}])).toBeNull();
    expect(askeeOf([{ toPerson: jo }, { toPerson: jo }])).toEqual(jo);
  });
});

describe("the person ask_questions' `to` names (AFK-13842)", () => {
  it("finds a person who steers at the scope by their name, whatever its case, or by their id", async () => {
    const { product, jo, pat } = await hub();
    const scope = { kind: "product" as const, id: product.id };
    expect(await personNamed("Jo Bell", scope)).toEqual({ person: jo });
    expect(await personNamed("  jo bell ", scope)).toEqual({ person: jo });
    expect(await personNamed(pat.id, scope)).toEqual({ person: pat });
  });

  it("refuses a Viewer, who can't answer, and a name nobody here goes by, naming who steers", async () => {
    const { product } = await hub();
    const scope = { kind: "product" as const, id: product.id };
    const viewer = await personNamed("Tom Reed", scope);
    expect(viewer).toEqual({ error: expect.stringMatching(/^Tom Reed doesn't steer here, so couldn't answer it\. The people who steer here are .*Jo Bell.*\. Name one of them in `to`, or leave it out to ask your work's owner\.$/) });
    expect("error" in viewer && viewer.error).not.toContain("Tom Reed,");
    const nobody = await personNamed("Ann Nobody", scope);
    expect(nobody).toEqual({ error: expect.stringMatching(/^Nobody called Ann Nobody is known here\. The people who steer here are .*Sam Okafor.*\. Name one of them in `to`, as the briefing's Who's who gives them, or leave it out to ask your work's owner\.$/) });
  });

  it("refuses a name two people who steer here share", async () => {
    const { product, ada } = await hub();
    const scope = { kind: "product" as const, id: product.id };
    const twin = await person(`jo-twin-${Math.random()}`, "Jo Bell");
    await grantRole({ personId: twin.id, scope, role: "member", by: ada });
    expect(await personNamed("Jo Bell", scope)).toEqual({ error: expect.stringMatching(/^2 people who steer here are called Jo Bell, so `to` can't tell them apart/) });
  });
});

describe("a stored question that names its person (AFK-13842)", () => {
  it("is in that person's Yours, said to be from the owner's work, and in Others' for anyone else who reads it (AFK-13843)", async () => {
    const { product, ada, pat, sam, jo, tom } = await hub();
    const todo = await createTodo(product.id, "Tips on the till", { creator: "human", person: sam });
    const session = await createSession("todo", todo.id, "Do", "do");
    await deferQuestion({ productId: product.id, todoId: todo.id, sessionId: session.id, question: "Preset a tip?", options: [{ label: "Yes" }, { label: "No" }], toPerson: jo });
    const item = await itemOf(`questions:${todo.id}`);
    expect(item.to).toMatchObject({ kind: "named", to: jo, owner: sam, people: [jo.id], unowned: false });
    expect(placeFor(item, jo.id)).toEqual({ tab: "yours", why: `Waiting on you · from Sam Okafor's ${todo.ref}` });
    for (const other of [ada, pat, sam, tom]) expect(placeFor(item, other.id)).toBeNull();
    expect(placeFor(item, sam.id, true)).toEqual({ tab: "others", why: `Asked of Jo Bell · Sam Okafor owns ${todo.ref}` });
  });

  it("says so on unowned work too", async () => {
    const { product, jo } = await hub();
    const role = await createSession("product", product.id, "Security lead", "security_lead");
    await deferQuestion({ productId: product.id, todoId: null, sessionId: role.id, question: "Rotate the key?", options: [{ label: "Yes" }, { label: "No" }], toPerson: jo });
    const item = await itemOf(`questions:${role.id}`);
    expect(item.to).toMatchObject({ kind: "named", owner: null, people: [jo.id] });
    expect(placeFor(item, jo.id)?.why).toMatch(/^Waiting on you · .+ asks you$/);
  });

  it("goes to its work's owner where the person it names no longer steers there", async () => {
    const { product, sam, tom } = await hub();
    const todo = await createTodo(product.id, "Tips on the till", { creator: "human", person: sam });
    const session = await createSession("todo", todo.id, "Do", "do");
    await deferQuestion({ productId: product.id, todoId: todo.id, sessionId: session.id, question: "Preset a tip?", options: [{ label: "Yes" }, { label: "No" }], toPerson: tom });
    const item = await itemOf(`questions:${todo.id}`);
    expect(item.to).toMatchObject({ kind: "owner", owner: sam, people: [sam.id] });
    expect(placeFor(item, tom.id)).toBeNull();
  });
});

/* AFK-8032: a sign-in Identity Center ended is its holder's alone to mend, so its item goes to them and nobody else,
   not even the Admins at All clients a renewal's defect goes to; on a Mac, to its one person. */
describe("an ended Kiro sign-in's item", () => {
  async function ended(holder: Actor) {
    const n = Math.random().toString(36).slice(2);
    const mark = { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Seat", by: holder.id, at: "2026-11-23T09:00:00.000Z" };
    const account = await createAccount(`Ended ${n}`, `/nowhere/ended-${n}`, {
      provider: "kiro",
      providerSettings: { region: "eu-central-1", signIn: { ...mark, endedAt: "2026-11-23T10:00:00.000Z" } },
      holder,
    });
    return await itemOf(`alert:credential:${account.id}`);
  }

  it("is in Yours for its holder alone, because they hold the account", async () => {
    const { ada, pat } = await hub();
    const item = await ended(pat);
    expect(item.to).toMatchObject({ kind: "holder", people: [pat.id] });
    expect(placeFor(item, pat.id)).toEqual({ tab: "yours", why: `Waiting on you · you hold ${item.credential!.accountName}` });
    expect(placeFor(item, ada.id)).toBeNull();
  });

  it("goes to a Mac's one person, whoever its record names", async () => {
    vi.stubEnv("AFK_HUB", "");
    delete g.__afkMacPerson;
    const { macPerson } = await import("./people");
    const me = await macPerson();
    const item = await ended({ id: `someone-${Math.random()}`, name: "Someone" });
    expect(item.to?.people).toEqual([me.id]);
    expect(placeFor(item, me.id)?.tab).toBe("yours");
  });
});

describe("a Mac's Inbox", () => {
  it("is all Yours: its one person is every item's only addressee", async () => {
    vi.stubEnv("AFK_HUB", "");
    delete g.__afkMacPerson;
    const { macPerson } = await import("./people");
    const me = await macPerson();
    const product = await createProduct(`Mac ${Math.random().toString(36).slice(2)}`);
    const role = await createSession("product", product.id, "Security lead", "security_lead");
    await deferQuestion({ productId: product.id, todoId: null, sessionId: role.id, question: "Rotate?", options: [{ label: "Yes" }, { label: "No" }] });
    const item = await itemOf(`questions:${role.id}`);
    expect(item.to?.people).toEqual([me.id]);
    expect(placeFor(item, me.id)?.tab).toBe("yours");
  });
});

/*
 * AFK-2031: one rule decides whether an Inbox item reaches a reader, for the
 * list, the badge, Overview's Needs you, the pushes and History. Its readers:
 * an owner at a client, a Viewer there, a person on one of its products
 * alone, another client's Admin, a reader at All clients, and a Guardrail
 * approver holding no role at the held setting's scope.
 */
describe("whether an Inbox item reaches a reader (itemReaches)", () => {
  const sights: Record<string, Sight> = {
    owner: { all: null, clients: { acme: "member" }, products: {} },
    viewer: { all: null, clients: { acme: "viewer" }, products: {} },
    productOnly: { all: null, clients: {}, products: { till: "member" } },
    otherAdmin: { all: null, clients: { globex: "admin" }, products: {} },
    atAll: { all: "viewer", clients: {}, products: {} },
    approver: { all: null, clients: {}, products: {} },
  };
  const atClient = { kind: "client" as const, id: "acme" };
  const readers = Object.keys(sights);
  const rows: [string, ReachFacts, string[]][] = [
    // Defect 1: a client-level session's stuck row, addressed to its owner.
    ["a client session's stuck row, to its owner", { kind: "stuck", owner: atClient, people: ["owner"] }, ["owner"]],
    ["a client session's unowned stuck row, to its steerers", { kind: "stuck", owner: atClient, people: ["owner", "otherAdmin"] }, ["owner"]],
    // History keeps no addressees but a held setting's: whoever reads its scope.
    ["a client session's stay, with no addressees kept", { kind: "stuck", owner: atClient, people: null }, ["owner", "viewer", "atAll"]],
    ["a product's question, to its owner", { kind: "question", owner: { kind: "product", id: "till" }, people: ["productOnly", "atAll"] }, ["productOnly", "atAll"]],
    ["an item nothing owns, with no addressees kept", { kind: "alert", owner: null, people: null }, ["atAll"]],
    // A held setting reaches its Guardrail approvers whatever role they hold at its scope (ADR 0079).
    ["a held setting at a client, to an approver with no role there", { kind: "held", owner: atClient, people: ["approver"] }, ["approver"]],
    ["a held setting's stay from before its addressees were kept", { kind: "held", owner: atClient, people: null }, ["atAll"]],
  ];
  for (const [what, item, reached] of rows) {
    it(`reaches ${reached.join(", ")} alone: ${what}`, () => {
      for (const r of readers) expect(itemReaches(item, r, sights[r]), r).toBe(reached.includes(r));
    });
  }

  // AFK-14294 (the Security standard's *Scopes*, AFK-14291's criterion 5): the client's Inbox opens to a role at its products alone.
  it("lists a reader whose roles are only at a client's products none of the client's own items there, and their product's", () => {
    const reader = sights.productOnly;
    const own: [string, ReachFacts][] = [
      ["a client session's stuck row naming them", { kind: "stuck", owner: atClient, people: ["productOnly"] }],
      ["a client session's question to its steerers", { kind: "question", owner: atClient, people: ["owner"] }],
      ["a client's stay with no addressees kept", { kind: "stuck", owner: atClient, people: null }],
      ["a held setting at the client", { kind: "held", owner: atClient, people: null }],
    ];
    for (const [what, item] of own) expect([what, itemShows(item, "productOnly", reader)]).toEqual([what, false]);
    // Their own product's item shows, and lists at the client, scoped to the products they hold.
    expect(itemShows({ kind: "question", owner: { kind: "product", id: "till" }, people: ["productOnly"] }, "productOnly", reader)).toBe(true);
    expect(inboxItemAt("till", null, new Set(["till"]), "acme")).toBe(true);
    // Another product of the client, which they don't hold, shows them nothing either.
    expect(itemShows({ kind: "question", owner: { kind: "product", id: "web" }, people: null }, "productOnly", reader)).toBe(false);
  });

  // AFK-14296: a team's item is the one thing the client owns that a holder with a role only at its products finds there.
  it("lists a holder whose role is only at a client's product their team's item, beside none of the client's other own items", () => {
    const reader = sights.productOnly;
    const items: [string, ReachFacts, readonly string[]][] = [
      ["their team's item", { kind: "team", owner: atClient, people: ["productOnly"], under: ["till", "web"] }, ["till"]],
      ["another team's item, read in Others'", { kind: "team", owner: atClient, people: ["owner"], under: ["till", "web"] }, ["web"]],
      ["a client session's stuck row naming them", { kind: "stuck", owner: atClient, people: ["productOnly"] }, []],
    ];
    const listed = items.filter(([, facts, places]) => itemShows(facts, "productOnly", reader) && inboxItemAt(null, "acme", new Set(["till"]), "acme", places)).map(([what]) => what);
    expect(listed).toEqual(["their team's item", "another team's item, read in Others'"]);
    // Only their own team's counts for them; the other waits on its holder.
    expect(items.map(([, facts]) => itemReaches(facts, "productOnly", reader))).toEqual([true, false, false]);
    // A team of a client none of whose products they hold reaches them not at all.
    expect(itemShows({ kind: "team", owner: { kind: "client", id: "globex" }, people: ["productOnly"], under: ["g1"] }, "productOnly", reader)).toBe(false);
  });

  it("reaches nobody signed in as no person where it is addressed", () => {
    expect(itemReaches({ kind: "stuck", owner: atClient, people: ["owner"] }, null, sights.atAll)).toBe(false);
    expect(itemReaches({ kind: "held", owner: null, people: ["approver"] }, null, sights.atAll)).toBe(false);
  });
});

/* AFK-13950: a session's rows say whom it waits on, the person its oldest
   stored question naming anyone is for, so the header, Details, Explorations
   and Activity name them in its owner's place. */
describe("whom a session's rows say it waits on", () => {
  async function asking() {
    const { product, ada, pat, sam, jo, tom } = await hub();
    const session = await createSession("product", product.id, "Weigh the tips");
    await setSessionOwner(session.id, sam);
    const ask = (question: string, toPerson?: Actor) =>
      deferQuestion({ productId: product.id, todoId: null, sessionId: session.id, question, options: [{ label: "Yes" }, { label: "No" }], ...(toPerson ? { toPerson } : {}) });
    return { product, session, ask, ada, pat, sam, jo, tom };
  }
  const askeeOfRow = async (id: string) => (await liveStatus.withLiveStatus([(await getSession(id))!]))[0]!.askee;

  it("is the person its oldest question naming anyone is for, past an older one naming nobody", async () => {
    const { session, ask, jo, pat } = await asking();
    await ask("Preset a tip?");
    expect(await askeeOfRow(session.id)).toBeNull();
    await ask("Round the tip?", jo);
    await ask("Show the tip?", pat);
    expect(await askeeOfRow(session.id)).toEqual(jo);
    expect((await storedAsks()).askees.get(session.id)).toEqual(jo);
    const among = await storedCardCountsAmong(new Set([session.id]));
    expect({ asks: among.asks.get(session.id), askee: among.askees.get(session.id) }).toEqual({ asks: 3, askee: jo });
  });

  it("moves to the next named person once the oldest is answered, and to nobody once none names anyone", async () => {
    const { session, ask, jo, pat } = await asking();
    const first = await ask("Round the tip?", jo);
    const second = await ask("Show the tip?", pat);
    await answerDeferredQuestion(first.id, ["Yes"], null, jo.id, jo);
    expect(await askeeOfRow(session.id)).toEqual(pat);
    await answerDeferredQuestion(second.id, ["Yes"], null, pat.id, pat);
    expect(await askeeOfRow(session.id)).toBeNull();
  });

  it("rides on the Explorations page's row and the session's own row", async () => {
    const { product, session, ask, jo } = await asking();
    await ask("Round the tip?", jo);
    const page = await explorationsPage({ products: [product.id] });
    expect(page.sessions.find((s) => s.id === session.id)).toMatchObject({ owner: { name: "Sam Okafor" }, askee: jo, asks: 1 });
    expect(await sessionRow((await getSession(session.id))!)).toMatchObject({ askee: jo });
  });

  it("is nobody where the person named no longer steers there, as the Inbox sends it to the owner", async () => {
    const { session, ask, tom } = await asking();
    await ask("Round the tip?", tom);
    expect(await askeeOfRow(session.id)).toBeNull();
  });
});
