import { describe, expect, it } from "vitest";
import { draftAmendment } from "@/lib/store/bound/amendments";
import { createClient } from "@/lib/store/bound/clients";
import { createEpic } from "@/lib/store/bound/epics";
import { addJourney } from "@/lib/store/bound/journeys";
import { createProduct, setTodoHold, setTodoReading } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import type { AmendedDocument } from "@/lib/domain/amendments";
import { REF_KINDS_MAX, type RefKind } from "@/lib/domain/journeys";
import { BY_HUMAN } from "@/lib/domain/todos";
import { GET } from "./route";

const tag = () => Math.random().toString(36).slice(2);

/**
 * Two clients, each with a product: on the first, a todo of each shape, an
 * epic, an exploration, a pass and a manager; on the second, a todo, an epic
 * and an exploration, and a client-altitude exploration. Tom is a Viewer on
 * the first product alone.
 */
async function board() {
  const globex = await createClient(`Globex ${tag()}`);
  const acme = await createClient(`Acme ${tag()}`);
  const mine = await createProduct(`Website ${tag()}`, { clientId: globex.id });
  const theirs = await createProduct(`Till ${tag()}`, { clientId: acme.id });
  const bug = await createTodo(mine.id, "A bug", BY_HUMAN);
  await setTodoReading(bug.id, { kind: "defect", size: "M", landsCode: true, reason: null, model: "Sonnet" });
  const unkinded = await createTodo(mine.id, "Not classified", BY_HUMAN);
  const ask = await createTodo(mine.id, "An ask", BY_HUMAN);
  await setTodoReading(ask.id, { kind: "proof", size: "M", landsCode: true, reason: null, model: "Sonnet" });
  await setTodoHold(ask.id, "ask", null, null);
  const trust = await createTodo(mine.id, "A trust todo", BY_HUMAN);
  await setTodoHold(trust.id, "trust", null, null);
  const epic = await createEpic({ productId: mine.id, title: "An epic" });
  const exploration = await createSession("product", mine.id, "Exploring");
  const pass = await createSession("product", mine.id, "Codebase pass", "architecture");
  const role = await createSession("product", mine.id, "Delivery lead", "delivery_lead");
  const hidden = {
    todo: await createTodo(theirs.id, "Theirs", BY_HUMAN),
    epic: await createEpic({ productId: theirs.id, title: "Their epic" }),
    exploration: await createSession("product", theirs.id, "Their exploration"),
    client: await createSession("client", acme.id, "Their client's exploration"),
  };
  const tom = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [mine.id]: "viewer" } }), [PERSON_HEADER]: "person:tom" };
  return { globex, acme, mine, theirs, bug, unkinded, ask, trust, epic, exploration, pass, role, hidden, tom };
}

async function read(refs: string[], headers: Record<string, string> = {}) {
  const res = await GET(new Request(`http://x/api/refs?refs=${refs.join(",")}`, { headers }));
  return { status: res.status, text: await res.clone().text(), body: (await res.json()) as { refs: Record<string, RefKind> } };
}

describe("GET /api/refs", () => {
  it("says what each ref names: a todo's kind and hold, an epic's colour, a session's job and scope", async () => {
    const b = await board();
    const { status, body } = await read([b.bug.ref, b.unkinded.ref, b.ask.ref, b.trust.ref, b.epic.ref, b.exploration.ref!, b.pass.ref!, b.role.ref!]);
    expect(status).toBe(200);
    const at = { kind: "product", id: b.mine.id };
    expect(body.refs).toEqual({
      [b.bug.ref]: { names: "todo", kind: "defect", hold: null, productId: b.mine.id, milestone: false },
      [b.unkinded.ref]: { names: "todo", kind: null, hold: null, productId: b.mine.id, milestone: false },
      [b.ask.ref]: { names: "todo", kind: "proof", hold: "ask", productId: b.mine.id, milestone: false },
      [b.trust.ref]: { names: "todo", kind: null, hold: "trust", productId: b.mine.id, milestone: false },
      [b.epic.ref]: { names: "epic", colour: b.epic.colour, productId: b.mine.id },
      [b.exploration.ref!]: { names: "exploration", scope: at },
      [b.pass.ref!]: { names: "pass", pass: "architecture", scope: at },
      [b.role.ref!]: { names: "role", role: "delivery_lead", scope: at },
    });
  });

  /* AFK-11181: a trust todo's icon names the document its amendment edits, as its Inbox subject does. */
  it("carries the document each trust todo amends, and a Working agreement's on an unmanaged product", async () => {
    const b = await board();
    const unmanaged = await createProduct(`Payments ${tag()}`, { clientId: b.globex.id, managed: false });
    const amend = async (productId: string, document: AmendedDocument, shape: { creates?: boolean; rewrites?: number } = {}) => {
      const ops = await createSession("product", productId, "Readiness", "ops_manager");
      const trust = await createTodo(productId, `Amends ${document}`, BY_HUMAN);
      await setTodoHold(trust.id, "trust", null, null);
      await draftAmendment({ productId, trustTodoId: trust.id, sessionId: ops.id, oldString: "a", newString: "b", replaceAll: false, document, ...shape });
      return trust.ref;
    };
    const refs = {
      ops: await amend(b.mine.id, "ops_manager"),
      security: await amend(b.mine.id, "security_lead"),
      // A first draft and a rewrite name their document alone.
      firstDraft: await amend(b.mine.id, "tech_lead", { creates: true }),
      rewrite: await amend(b.mine.id, "delivery_lead", { rewrites: 1 }),
      agreement: await amend(unmanaged.id, "ops_manager"),
      // A trust todo with no amendment yet says nothing of a document, and a todo with no hold never does.
      bare: b.trust.ref,
      bug: b.bug.ref,
    };
    const { body } = await read(Object.values(refs));
    const words = Object.fromEntries(Object.entries(refs).map(([name, ref]) => {
      const kind = body.refs[ref] as Extract<RefKind, { names: "todo" }>;
      return [name, [kind.amends ?? null, kind.agreement ?? null]];
    }));
    expect(words).toEqual({
      ops: ["ops_manager", null],
      security: ["security_lead", null],
      firstDraft: ["tech_lead", null],
      rewrite: ["delivery_lead", null],
      agreement: ["ops_manager", true],
      bare: [null, null],
      bug: [null, null],
    });
  });

  /* AFK-1850: a journey takes its ref from the shared counter, and wears the Route mark. */
  it("says a journey's ref names a journey, and cuts one on a product the reader can't see", async () => {
    const b = await board();
    const ours = await addJourney({ productId: b.mine.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    const theirs = await addJourney({ productId: b.theirs.id, title: "Their journey", roles: ["Manager"], why: "Theirs." });
    expect((await read([ours.ref, b.bug.ref])).body.refs[ours.ref]).toEqual({ names: "journey", productId: b.mine.id });
    expect(Object.keys((await read([ours.ref, theirs.ref], b.tom)).body.refs)).toEqual([ours.ref]);
  });

  it("takes refs in any case and leaves out one that names nothing and what isn't a ref", async () => {
    const b = await board();
    const { body } = await read([b.bug.ref.toLowerCase(), "ZZZZ-999999", "not a ref"]);
    expect(Object.keys(body.refs)).toEqual([b.bug.ref]);
  });

  it("refuses more than its cap of refs in one request", async () => {
    const refs = Array.from({ length: REF_KINDS_MAX + 1 }, (_, i) => `ZZZZ-${i + 1}`);
    expect((await read(refs)).status).toBe(400);
    expect((await read(refs.slice(1))).status).toBe(200);
  });

  it("sends a Mac's person everything, the client-altitude exploration at its client", async () => {
    const b = await board();
    const { body } = await read([b.hidden.todo.ref, b.hidden.client.ref!]);
    expect(body.refs[b.hidden.todo.ref]).toMatchObject({ names: "todo", productId: b.theirs.id });
    expect(body.refs[b.hidden.client.ref!]).toEqual({ names: "exploration", scope: { kind: "client", id: b.acme.id } });
  });
});

/** AFK-1131: a ref on a product the reader holds no role on is cut, and reads exactly as one that names nothing. */
describe("GET /api/refs cut by sight", () => {
  it("cuts a todo, an epic and a session the reader can't see, and keeps theirs", async () => {
    const b = await board();
    const { body } = await read([b.bug.ref, b.epic.ref, b.role.ref!, b.hidden.todo.ref, b.hidden.epic.ref, b.hidden.exploration.ref!, b.hidden.client.ref!], b.tom);
    expect(Object.keys(body.refs).sort()).toEqual([b.bug.ref, b.epic.ref, b.role.ref!].sort());
  });

  it("judges a client-altitude exploration at its client", async () => {
    const b = await board();
    const atAcme = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: { [b.acme.id]: "viewer" }, products: {} }), [PERSON_HEADER]: "person:ann" };
    const { body } = await read([b.hidden.client.ref!], atAcme);
    expect(Object.keys(body.refs)).toEqual([b.hidden.client.ref]);
    expect(Object.keys((await read([b.hidden.client.ref!], b.tom)).body.refs)).toEqual([]);
  });

  it("answers a hidden ref byte for byte as it answers one that names nothing", async () => {
    const b = await board();
    for (const ref of [b.hidden.todo.ref, b.hidden.epic.ref, b.hidden.exploration.ref!, b.hidden.client.ref!]) {
      const hidden = await read([b.bug.ref, ref], b.tom);
      const nothing = await read([b.bug.ref, "ZZZZ-999999"], b.tom);
      expect(hidden.text).toBe(nothing.text);
    }
  });
});
