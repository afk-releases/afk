import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, setTodoHold, setTodoOnActivity, setTodoOwner, setTodoWait } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { signInPerson } from "@/lib/store/bound/people";
import { grantRole } from "@/lib/store/bound/roles";
import { deferQuestion } from "@/lib/store/bound/deferred-questions";
import { createSession } from "@/lib/store/bound/sessions";
import { assignInboxItem } from "@/lib/store/bound/inbox-assignments";
import { BY_HUMAN, BY_PLATFORM, type Todo } from "@/lib/domain/todos";
import type { Standing } from "@/lib/domain/activity";
import { ADMINS, journeyWhom } from "./journey-whom";
import { POLICY_APPROVERS } from "./waiting-on";

/*
 * AFK-13961: whom a todo's journey waits on, where that is a person's act,
 * as its Inbox item is addressed. On a hub, where roles decide who steers
 * and who is an Admin.
 */

beforeEach(() => vi.stubEnv("AFK_HUB", "1"));
afterEach(() => vi.unstubAllEnvs());

const NEEDS_YOU: Standing = { kind: "activity", column: "needs_you", card: "waiting", resumes: false, yours: true };

async function world() {
  const p = await createProduct(`Journey whom ${randomUUID()}`);
  const person = (name: string) => signInPerson({ issuer: "test", subject: randomUUID(), name });
  const [ada, bo, cy] = [await person("Ada Lovelace"), await person("Bo Lind"), await person("Cy Twombly")];
  const grant = (id: string, role: "admin" | "member") => grantRole({ personId: id, scope: { kind: "product", id: p.id }, role, by: { id: ada.id, name: ada.name } });
  await grant(ada.id, "admin");
  await grant(bo.id, "member");
  await grant(cy.id, "admin");
  const actor = (x: { id: string; name: string }) => ({ id: x.id, name: x.name });
  return { p, ada: actor(ada), bo: actor(bo), cy: actor(cy) };
}

const fresh = async (t: Todo) => (await getTodo(t.id))!;

describe("journeyWhom", () => {
  it("names a stored question's person, else the owner, else nobody, for a Do parked on its question", async () => {
    const { p, bo, cy } = await world();
    const t = await createTodo(p.id, "Asks a question", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, t.id, true);
    await setTodoWait(BY_PLATFORM, t.id, { on: { kind: "card" }, why: "an answer" });
    expect(await journeyWhom(await fresh(t), NEEDS_YOU)).toBeNull();
    await setTodoOwner(BY_PLATFORM, t.id, cy);
    expect(await journeyWhom(await fresh(t), NEEDS_YOU)).toEqual(cy);
    const session = await createSession("todo", t.id, "Do", "do");
    await deferQuestion({ productId: p.id, todoId: t.id, sessionId: session.id, question: "Round the tip?", options: [{ label: "Yes" }, { label: "No" }], toPerson: bo });
    expect(await journeyWhom(await fresh(t), NEEDS_YOU)).toEqual(bo);
  });

  it("names nothing where it waits on no person's act", async () => {
    const { p } = await world();
    const t = await createTodo(p.id, "Waits on a landing", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, t.id, true);
    await setTodoWait(BY_PLATFORM, t.id, { on: { kind: "health", url: "http://x/health", commit: "abc1234" }, why: "a deploy" });
    expect(await journeyWhom(await fresh(t), { ...NEEDS_YOU, column: "proving", yours: false })).toBeUndefined();
  });

  it("names an ask's owner where they are an Admin, else the Admins, or whom it was assigned to", async () => {
    const { p, ada, bo, cy } = await world();
    const t = await createTodo(p.id, "An ask", BY_HUMAN);
    await setTodoHold(t.id, "ask", null, null);
    const held: Standing = { kind: "held", hold: "ask" };
    await setTodoOwner(BY_PLATFORM, t.id, bo);
    expect(await journeyWhom(await fresh(t), held)).toEqual(ADMINS);
    // Read for a person: an Admin is among those it reaches, and a Member isn't.
    expect(await journeyWhom(await fresh(t), held, cy.id)).toEqual({ ...ADMINS, you: true });
    expect(await journeyWhom(await fresh(t), held, bo.id)).toEqual(ADMINS);
    // Assigned to someone who can't act on it, it waits on the Admins still, as the Inbox reads it.
    await assignInboxItem(`ask:${t.id}`, { person: bo, by: ada, at: new Date().toISOString() });
    expect(await journeyWhom(await fresh(t), held)).toEqual(ADMINS);
    await assignInboxItem(`ask:${t.id}`, { person: cy, by: ada, at: new Date().toISOString() });
    expect(await journeyWhom(await fresh(t), held)).toEqual(cy);
    await setTodoOwner(BY_PLATFORM, t.id, ada);
    expect(await journeyWhom(await fresh(t), held)).toEqual(ada);
  });

  it("names a trust todo's, and a Do parked on its amendment's, Policy approvers", async () => {
    const { p, ada, bo } = await world();
    const trust = await createTodo(p.id, "Let a fixture in", BY_HUMAN);
    await setTodoHold(trust.id, "trust", null, null);
    expect(await journeyWhom(await fresh(trust), { kind: "held", hold: "trust" })).toEqual(POLICY_APPROVERS);
    // Nobody holds the Policy approvers here, so its item reaches the Admins, as the Inbox sends it.
    expect(await journeyWhom(await fresh(trust), { kind: "held", hold: "trust" }, ada.id)).toEqual({ ...POLICY_APPROVERS, you: true });
    expect(await journeyWhom(await fresh(trust), { kind: "held", hold: "trust" }, bo.id)).toEqual(POLICY_APPROVERS);
    const t = await createTodo(p.id, "Held by the Security lead", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, t.id, true);
    await setTodoWait(BY_PLATFORM, t.id, { on: { kind: "guardrail", holdId: "h1", amendment: { ref: trust.ref, title: trust.title } }, why: "a widening" });
    expect(await journeyWhom(await fresh(t), NEEDS_YOU)).toEqual(POLICY_APPROVERS);
  });
});
