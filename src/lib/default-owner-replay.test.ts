// AFK-13838, criterion 9: the replay rule 1.2.13 asks of a change meant to
// send people fewer items. The 39 items open on the client's sample at 09:13
// UTC on 11 Dec 2026 (the reading's record, AFK-13763) are filed again here
// as their senders filed them, on one product with no default owner, as the
// sample ran, and on one whose default owner is P1, and each is routed by
// the Inbox's own code. Three people, P1 to P3, each an Admin at All clients
// and in every approver group, as on the sample.
//
// Each item is labelled before any run by who sent it and whose it is under
// ADR 0078's routing as the user's calls since keep it: an ask an Admin's, an
// amendment its Policy approvers', a proposal and a placement every
// steerer's, a question about owned work its owner's, and unowned work
// whoever answers first, which on a product with a default owner is that
// person's from the start (the user's call of 11 Dec, AFK-13838).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct } from "./store/bound/products";
import { grantRole } from "./store/bound/roles";
import { createSession, getSession } from "./store/bound/sessions";
import { createTodo, fileHold } from "./store/bound/todo-writes";
import { deferQuestion } from "./store/bound/deferred-questions";
import type { InboxItem } from "./domain/activity";
import type { Actor } from "./domain/jobs";
import { readInbox } from "./inbox";
import { addressed, addressOf } from "./inbox-address";
import { setDefaultOwner } from "./owners";
import { loadRoleWorld } from "./roles";
import { signInOnHub } from "./hub-sign-in";

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "p1" }, { subject: "p2" }, { subject: "p3" }]));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Who sent an item, as the record classes it. */
type Sender = "a person's Do" | "the ops manager" | "a role's Do" | "a role" | "the product manager";
/** Whose an item is, labelled before the run. */
type Label = "its owner's" | "an Admin's" | "the Policy approvers'" | "every steerer's" | "whoever answers first";

/** The record's open items, by kind and owner, each with its sender and label. */
const RECORD: { n: number; kind: InboxItem["kind"]; owner: "P1" | "P2" | null; sender: Sender; label: Label }[] = [
  { n: 14, kind: "question", owner: "P1", sender: "a person's Do", label: "its owner's" },
  { n: 1, kind: "question", owner: "P2", sender: "a person's Do", label: "its owner's" },
  { n: 8, kind: "ask", owner: null, sender: "the ops manager", label: "an Admin's" },
  { n: 7, kind: "question", owner: null, sender: "a role's Do", label: "whoever answers first" },
  { n: 5, kind: "amendment", owner: null, sender: "the ops manager", label: "the Policy approvers'" },
  { n: 2, kind: "proposal", owner: null, sender: "the product manager", label: "every steerer's" },
  { n: 1, kind: "place_next", owner: null, sender: "the product manager", label: "every steerer's" },
  { n: 1, kind: "stuck", owner: null, sender: "a role", label: "whoever answers first" },
];

interface Routed {
  sender: Sender;
  label: Label;
  people: string[];
}

type People = Record<"P1" | "P2" | "P3", Actor>;
type Row = (typeof RECORD)[number];

/** Where one replay files its items: its product, the two role sessions that file, and who holds what. */
interface Replayed {
  product: { id: string; name: string };
  people: People;
  ops: string;
  lead: string;
  world: Awaited<ReturnType<typeof loadRoleWorld>>;
}

/** A question from a Do: on a todo its person filed where the record names an owner, else on a finding the tech lead filed. */
async function question(b: Replayed, row: Row, i: number): Promise<string> {
  const todo =
    row.owner === null
      ? await createTodo(b.product.id, `Finding ${i}`, { creator: "agent", sessionId: b.lead })
      : await createTodo(b.product.id, `Work ${i}`, { creator: "human", person: b.people[row.owner] });
  const doing = await createSession("todo", todo.id, "Do", "do");
  await deferQuestion({ productId: b.product.id, todoId: todo.id, sessionId: doing.id, question: `Which ${i}?`, options: [{ label: "A" }, { label: "B" }] });
  return `questions:${todo.id}`;
}

/** An ask the ops manager files for a finding of the tech lead's. */
async function ask(b: Replayed, i: number): Promise<string> {
  const work = await createTodo(b.product.id, `Work for an ask ${i}`, { creator: "agent", sessionId: b.lead });
  const { hold } = await fileHold({
    productId: b.product.id,
    hold: "ask",
    title: `An ask ${i}`,
    body: "",
    action: null,
    steps: [{ text: "Make the key" }],
    check: null,
    working: { wall: "physical", platform: "The spare iPhone", why: "a hand on the device", tried: "no route reaches a hand" },
    filedBy: { creator: "agent", sessionId: b.ops },
    forTodos: [work.ref],
  });
  return `ask:${hold.id}`;
}

/** An item no store row stands for here, at the product, routed as the Inbox routes it: a stuck tech lead, or an item no owner reads. */
async function bare(b: Replayed, kind: InboxItem["kind"]): Promise<string[]> {
  const stuck = kind === "stuck" ? { stuck: { sessionId: b.lead, todoId: null } as InboxItem["stuck"] } : {};
  const owner = kind === "stuck" ? ((await getSession(b.lead))?.owner ?? null) : null;
  const item = { key: `${kind}:${Math.random()}`, kind, product: b.product, client: null, ...stuck } as InboxItem;
  return addressed(item, addressOf(item, { owner, world: b.world }), b.world).people;
}

/** One item of a row, filed as its sender filed it: the Inbox key a stored item reads under, or the people a bare one reaches. */
async function fileOne(b: Replayed, row: Row, i: number): Promise<{ key: string } | { people: string[] }> {
  if (row.kind === "question") return { key: await question(b, row, i) };
  if (row.kind === "ask") return { key: await ask(b, i) };
  return { people: await bare(b, row.kind) };
}

/** One product's 39 items, filed as their senders filed them, and routed by the Inbox. */
async function replay(people: People, defaultOwner: Actor | null): Promise<Routed[]> {
  const product = await createProduct(`Replay ${Math.random().toString(36).slice(2)}`);
  if (defaultOwner) await setDefaultOwner(product.id, defaultOwner, people.P1);
  const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
  const lead = await createSession("product", product.id, "Tech lead", "tech_lead");
  const b: Replayed = { product: { id: product.id, name: product.name }, people, ops: ops.id, lead: lead.id, world: await loadRoleWorld() };
  const filed = await RECORD.reduce<Promise<{ row: Row; at: { key: string } | { people: string[] } }[]>>(async (done, row) => {
    const list = await done;
    for (let i = 0; i < row.n; i++) list.push({ row, at: await fileOne(b, row, i) });
    return list;
  }, Promise.resolve([]));
  const items = (await readInbox()).items;
  return filed.map(({ row, at }) => ({ sender: row.sender, label: row.label, people: "people" in at ? at.people : reachOf(items, at.key) }));
}

/** Whom the Inbox item under this key reaches. */
function reachOf(items: InboxItem[], key: string): string[] {
  const to = items.find((i) => i.key === key)?.to;
  if (!to) throw new Error(`no Inbox item ${key}`);
  return to.people;
}

/** How many items each label and sender sends each person. */
function tally(routed: Routed[], people: People) {
  const out: Record<string, { items: number; P1: number; P2: number; P3: number }> = {};
  for (const r of routed) {
    const row = (out[`${r.label} · ${r.sender}`] ??= { items: 0, P1: 0, P2: 0, P3: 0 });
    row.items++;
    for (const p of (["P1", "P2", "P3"] as const).filter((p) => r.people.includes(people[p].id))) row[p]++;
  }
  return out;
}

/** P1 to P3, as on the sample: each an Admin at All clients from the chart, and in every approver group there. */
async function threePeople(): Promise<People> {
  const sign = async (s: string): Promise<Actor> => {
    const p = await signInOnHub({ issuer: iss, subject: s, name: s.toUpperCase(), email: null, groups: [] });
    return { id: p.id, name: p.name };
  };
  const people = { P1: await sign("p1"), P2: await sign("p2"), P3: await sign("p3") };
  const groups = Object.values(people).flatMap((p) => (["production", "policy", "guardrail"] as const).map((role) => ({ p, role })));
  for (const { p, role } of groups) await grantRole({ personId: p.id, scope: { kind: "all" }, role, by: people.P1 });
  return people;
}

describe("the 11 Dec sample's open items, replayed with and without a default owner (AFK-13838)", () => {
  it("moves the unowned agents' work from everyone to the default owner, and every item still reaches whom it is theirs", async () => {
    const people = await threePeople();
    const before = await replay(people, null);
    const after = await replay(people, people.P1);
    expect(before).toHaveLength(39);
    expect(after).toHaveLength(39);

    // Both ways, by label and sender: each row's items, and how many reach each person.
    expect(tally(before, people)).toEqual({
      "its owner's · a person's Do": { items: 15, P1: 14, P2: 1, P3: 0 },
      "an Admin's · the ops manager": { items: 8, P1: 8, P2: 8, P3: 8 },
      "whoever answers first · a role's Do": { items: 7, P1: 7, P2: 7, P3: 7 },
      "the Policy approvers' · the ops manager": { items: 5, P1: 5, P2: 5, P3: 5 },
      "every steerer's · the product manager": { items: 3, P1: 3, P2: 3, P3: 3 },
      "whoever answers first · a role": { items: 1, P1: 1, P2: 1, P3: 1 },
    });
    expect(tally(after, people)).toEqual({
      "its owner's · a person's Do": { items: 15, P1: 14, P2: 1, P3: 0 },
      "an Admin's · the ops manager": { items: 8, P1: 8, P2: 0, P3: 0 },
      "whoever answers first · a role's Do": { items: 7, P1: 7, P2: 0, P3: 0 },
      "the Policy approvers' · the ops manager": { items: 5, P1: 5, P2: 5, P3: 5 },
      "every steerer's · the product manager": { items: 3, P1: 3, P2: 3, P3: 3 },
      "whoever answers first · a role": { items: 1, P1: 1, P2: 0, P3: 0 },
    });

    // Every item of P1's own still reaches P1: each that reached P1 before does after.
    expect(after.filter((r) => r.people.includes(people.P1.id))).toHaveLength(before.filter((r) => r.people.includes(people.P1.id)).length);
    expect(after.every((r) => r.people.includes(people.P1.id) || r.label === "its owner's")).toBe(true);
    // Every item still reaches whom its label says it is: an owner's its owner, an ask an Admin, a group all of it.
    const everyone = Object.values(people).map((p) => p.id);
    for (const r of after) {
      if (r.label === "the Policy approvers'" || r.label === "every steerer's") expect(r.people.sort()).toEqual([...everyone].sort());
      else expect(r.people.length).toBeGreaterThan(0);
    }
    // What moves from everyone to P1 alone: the 8 asks, the 7 Do questions and the stuck role, 16 items each fewer for P2 and P3.
    const moved = after.filter((r, i) => r.people.length === 1 && before[i].people.length === 3);
    expect(moved).toHaveLength(16);
    expect(new Set(moved.map((r) => r.sender))).toEqual(new Set(["the ops manager", "a role's Do", "a role"]));
  });
});
