// AFK-13838. A product's default owner owns from the start what agents file
// there with no person behind it: a todo or ask a session nobody owns files,
// the Dos on it, and the product's own sessions no person started. Setting
// one moves the open work nobody owns to them, each todo's history naming the
// Admin; an ask goes to its owner where they are an Admin there. With none,
// everything is as before (inbox-address.test.ts holds that).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo } from "./store/bound/products";
import { grantRole } from "./store/bound/roles";
import { createSession, getSession, setSessionStatus } from "./store/bound/sessions";
import { createTodo, createTodoWith, fileHold, setTodoState } from "./store/bound/todo-writes";
import { todoHistoryPage } from "./store/bound/todo-history";
import { deferQuestion } from "./store/bound/deferred-questions";
import type { InboxItem } from "./domain/activity";
import type { Actor } from "./domain/jobs";
import { BY_PLATFORM } from "./domain/todos";
import { readInbox } from "./inbox";
import { assignOfAddressed, placeOf as placeFor } from "./inbox-address";
import { ownerOfSessionId, setDefaultOwner, setOwnerOfTodo, unownedAt } from "./owners";
import { signInOnHub } from "./hub-sign-in";
import { peopleAt } from "./people-view";

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };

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

/** A hub with a product, Ada an Admin at All clients from the chart, Pat its Admin and Sam its Member. */
async function hub() {
  const product = await createProduct(`Defaulted ${Math.random().toString(36).slice(2)}`);
  const [ada, pat, sam] = await Promise.all([person("ada", "Ada Okafor"), person("pat", "Pat Lee"), person("sam", "Sam Okafor")]);
  const scope = { kind: "product" as const, id: product.id };
  await grantRole({ personId: pat.id, scope, role: "admin", by: ada });
  await grantRole({ personId: sam.id, scope, role: "member", by: ada });
  return { product, ada, pat, sam };
}

const itemOf = async (key: string): Promise<InboxItem> => {
  const item = (await readInbox()).items.find((i) => i.key === key);
  if (!item) throw new Error(`no Inbox item ${key}`);
  return item;
};

/** An ask the ops manager's session files for a piece of work. */
async function askFrom(productId: string, sessionId: string) {
  const work = await createTodo(productId, "Ship the till", { creator: "human", person: { id: "p-none", name: "Nobody here" } });
  const { hold } = await fileHold({
    productId,
    hold: "ask",
    title: "Make a capped key",
    body: "",
    action: null,
    steps: [{ text: "Make the key" }],
    check: null,
    working: { wall: "physical", platform: "The spare iPhone", why: "a hand on the device", tried: "no route reaches a hand" },
    filedBy: { creator: "agent", sessionId },
    forTodos: [work.ref],
  });
  return hold;
}

describe("a product's default owner (AFK-13838)", () => {
  it("owns a role's sessions, its findings and the Dos on them from the start, but not a Verify", async () => {
    const { product, pat } = await hub();
    await setDefaultOwner(product.id, pat, pat);
    const role = await createSession("product", product.id, "Security lead", "security_lead");
    expect(role.owner).toEqual(pat);
    expect((await createSession("product", product.id, "UX pass", "ux")).owner).toEqual(pat);
    expect((await createSession("product", product.id, "An idea")).owner).toEqual(pat);
    expect((await createSession("product", product.id, "Verify", "verify")).owner).toBeNull();
    expect((await createSession("product", product.id, "Go-ahead", "go_ahead")).owner).toBeNull();
    // A person's own exploration stays theirs.
    const sam = { id: "p-sam-own", name: "Sam's own" };
    expect((await createSession("product", product.id, "Mine", undefined, sam)).owner).toEqual(sam);

    // The finding a role files is the default owner's, recorded so on its filing.
    const { todo: finding } = await createTodoWith([product.id, "Rotate the key", { creator: "agent", sessionId: role.id }], null);
    expect(finding.owner).toEqual(pat);
    const filed = (await todoHistoryPage(finding.id, 1, 20)).entries.find((e) => e.field === "filed");
    expect((filed?.after as { owner?: unknown }).owner).toEqual(pat);
    // A Do on it reads its todo's owner.
    const doing = await createSession("todo", finding.id, "Do", "do");
    expect(await ownerOfSessionId(doing.id)).toEqual(pat);
  });

  it("leaves a filing from owned work with that work's owner", async () => {
    const { product, pat, sam } = await hub();
    await setDefaultOwner(product.id, pat, pat);
    const todo = await createTodo(product.id, "Parent", { creator: "human", person: sam });
    const doing = await createSession("todo", todo.id, "Do", "do");
    expect((await createTodo(product.id, "Loose end", { creator: "agent", sessionId: doing.id })).owner).toEqual(sam);
  });

  it("sends an ask to its owner where they are an Admin there, and to the Admins where they aren't", async () => {
    const { product, ada, pat, sam } = await hub();
    const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
    // Pat, an Admin, owns what the ops manager files from now on.
    await setDefaultOwner(product.id, pat, ada);
    const mine = await askFrom(product.id, ops.id);
    expect(mine.owner).toEqual(pat);
    const item = await itemOf(`ask:${mine.id}`);
    expect(item.to).toMatchObject({ kind: "owner", people: [pat.id] });
    expect(placeFor(item, pat.id)).toMatchObject({ place: "yours", why: `Waiting on you · you own ${mine.ref}` });
    expect(placeFor(item, ada.id)).toBeNull();
    // Addressed to its owner, it takes no assign key: its Assign… changes the owner, as any todo's does.
    expect(assignOfAddressed(item)).toBeNull();

    // Sam, a Member, can't do an ask's steps: the Admins get it.
    await setDefaultOwner(product.id, sam, ada);
    const later = await createSession("product", product.id, "Ops manager", "ops_manager");
    expect(later.owner).toEqual(sam);
    const theirs = await askFrom(product.id, later.id);
    expect(theirs.owner).toEqual(sam);
    const admins = await itemOf(`ask:${theirs.id}`);
    expect(admins.to?.kind).toBe("admins");
    expect([...(admins.to?.people ?? [])].sort()).toEqual([ada.id, pat.id].sort());
    expect(placeFor(admins, sam.id)).toBeNull();
    // Addressed to the Admins, it keeps the key its assignment is kept under (AFK-13841).
    expect(assignOfAddressed(admins)).toMatchObject({ key: `ask:${theirs.id}`, on: { kind: "admins" } });
  });

  it("refuses to assign an ask addressed to its owner, whose Assign… changes the owner, and assigns one the Admins share (AFK-13843)", async () => {
    const { product, ada, pat, sam } = await hub();
    const { assignableOf } = await import("./inbox-assign");
    const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
    await setDefaultOwner(product.id, pat, ada);
    const mine = await askFrom(product.id, ops.id);
    expect(await assignableOf(`ask:${mine.id}`)).toBeNull();
    await setDefaultOwner(product.id, sam, ada);
    const later = await createSession("product", product.id, "Ops manager", "ops_manager");
    const theirs = await askFrom(product.id, later.id);
    expect(await assignableOf(`ask:${theirs.id}`)).toMatchObject({ key: `ask:${theirs.id}`, on: { kind: "admins" } });
  });

  it("gives an ask from owned work its owner with no default owner named, and a trust todo the default owner", async () => {
    const { product, ada, pat } = await hub();
    const todo = await createTodo(product.id, "Pat's work", { creator: "human", person: pat });
    const doing = await createSession("todo", todo.id, "Do", "do");
    const ask = await askFrom(product.id, doing.id);
    expect(ask.owner).toEqual(pat);
    expect((await itemOf(`ask:${ask.id}`)).to).toMatchObject({ kind: "owner", people: [pat.id] });

    await setDefaultOwner(product.id, pat, ada);
    const role = await createSession("product", product.id, "Security lead", "security_lead");
    const work = await createTodo(product.id, "Widen egress", { creator: "agent", sessionId: role.id });
    const { hold: trust } = await fileHold({
      productId: product.id,
      hold: "trust",
      title: "Let egress reach the registry",
      body: "",
      action: null,
      check: null,
      filedBy: { creator: "agent", sessionId: role.id },
      forTodos: [work.ref],
    });
    expect(trust.owner).toEqual(pat);
  });

  it("moves the open work nobody owns when set, each todo's history naming the Admin, and nothing back when cleared", async () => {
    const { product, ada, pat, sam } = await hub();
    const role = await createSession("product", product.id, "Tech lead", "tech_lead");
    const ended = await createSession("product", product.id, "Tech lead", "tech_lead");
    await setSessionStatus(ended.id, "ended");
    const verify = await createSession("product", product.id, "Verify", "verify");
    const open = await createTodo(product.id, "Finding", { creator: "agent", sessionId: role.id });
    const ask = await askFrom(product.id, role.id);
    const closed = await createTodo(product.id, "Old finding", { creator: "agent", sessionId: role.id });
    await setTodoState(BY_PLATFORM, closed.id, "closed", "done", null, null);
    const owned = await createTodo(product.id, "Sam's", { creator: "human", person: sam });
    const question = await deferQuestion({ productId: product.id, todoId: null, sessionId: role.id, question: "Rotate?", options: [{ label: "Yes" }, { label: "No" }] });
    expect(question).toBeTruthy();
    expect((await itemOf(`questions:${role.id}`)).to?.kind).toBe("steer");

    // The confirmation's count: the open finding and the ask, and the live role session.
    expect(await unownedAt(product.id)).toEqual({ todos: 2, sessions: 1, dos: 0 });

    const set = await setDefaultOwner(product.id, pat, ada);
    expect(set).toEqual({ owner: pat, moved: { todos: 2, sessions: 1 } });
    expect((await getTodo(open.id))?.owner).toEqual(pat);
    expect((await getTodo(ask.id))?.owner).toEqual(pat);
    expect((await getTodo(closed.id))?.owner).toBeNull();
    expect((await getTodo(owned.id))?.owner).toEqual(sam);
    expect((await getSession(role.id))?.owner).toEqual(pat);
    expect((await getSession(ended.id))?.owner).toBeNull();
    expect((await getSession(verify.id))?.owner).toBeNull();
    const moved = (await todoHistoryPage(open.id, 1, 20)).entries.find((e) => e.field === "owner");
    expect(moved).toMatchObject({ before: null, after: pat, by: { kind: "person", id: ada.id, name: ada.name } });
    // The role's stored question now waits on Pat alone.
    const item = await itemOf(`questions:${role.id}`);
    expect(item.to).toMatchObject({ kind: "owner", people: [pat.id] });
    expect(await unownedAt(product.id)).toEqual({ todos: 0, sessions: 0, dos: 0 });

    // Naming nobody moves nothing back, and agents' next filing is unowned again.
    expect(await setDefaultOwner(product.id, null, ada)).toEqual({ owner: null, moved: { todos: 0, sessions: 0 } });
    expect((await getTodo(open.id))?.owner).toEqual(pat);
    const next = await createSession("product", product.id, "Tech lead", "tech_lead");
    expect(next.owner).toBeNull();
    expect((await createTodo(product.id, "Another", { creator: "agent", sessionId: next.id })).owner).toBeNull();
  });

  it("leaves work someone took meanwhile with them", async () => {
    const { product, ada, pat, sam } = await hub();
    const role = await createSession("product", product.id, "Tech lead", "tech_lead");
    const finding = await createTodo(product.id, "Finding", { creator: "agent", sessionId: role.id });
    await setOwnerOfTodo(finding.id, sam, { how: "answered" });
    expect((await setDefaultOwner(product.id, pat, ada))?.moved.todos).toBe(0);
    expect((await getTodo(finding.id))?.owner).toEqual(sam);
  });

  it("shows on People at the product, and nowhere above it", async () => {
    const { product, pat } = await hub();
    expect((await peopleAt({ kind: "product", id: product.id }, pat.id)).defaultOwner).toBeNull();
    await setDefaultOwner(product.id, pat, pat);
    expect((await peopleAt({ kind: "product", id: product.id }, pat.id)).defaultOwner).toEqual(pat);
    expect((await peopleAt({ kind: "all" }, pat.id)).defaultOwner).toBeUndefined();
  });

  it("is refused for a product that isn't there", async () => {
    const { pat } = await hub();
    expect(await setDefaultOwner("no-such-product", pat, pat)).toBeNull();
  });
});
