import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, setTodoHold } from "@/lib/store/bound/products";
import { signInPerson } from "@/lib/store/bound/people";
import { grantRole } from "@/lib/store/bound/roles";
import { PERSON_HEADER } from "@/lib/sign-in";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { localCell } from "@/lib/capacity";
import { forgetPlanReadings, freshenPlan } from "@/lib/plan-kept";
import type { TodoJourney } from "@/lib/domain/todo-journey";
import { GET } from "./route";
import { DELETE, POST } from "../place/route";
import { PATCH } from "../route";

/**
 * A todo's journey after an act on its pane (AFK-3494). A look just after
 * the write answers with Plan's kept reading as it stood, and says when that
 * reading began (`readAt`), before the act's `writtenAt`: what the pane
 * holds its line on. Once a refresh begun after the write lands, the journey
 * says where the act put the todo, at a `readAt` at or after it. The refresh
 * is held here, as `plan-kept.test.ts` holds it.
 */
const held = vi.hoisted(() => ({ hold: null as Promise<void> | null }));

vi.mock("@/lib/plan-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/plan-read")>();
  return {
    ...real,
    readPlan: (...args: Parameters<typeof real.readPlan>) => (held.hold ? held.hold.then(() => real.readPlan(...args)) : real.readPlan(...args)),
  };
});

afterEach(() => {
  held.hold = null;
  forgetPlanReadings();
});

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

async function journey(id: string): Promise<TodoJourney> {
  const res = await GET(new Request(`http://x/api/todos/${id}/journey`), ctx(id));
  expect(res.status).toBe(200);
  return (await res.json()) as TodoJourney;
}

async function written(res: Response): Promise<string> {
  expect(res.status).toBe(200);
  const { writtenAt } = (await res.json()) as { writtenAt: string };
  expect(typeof writtenAt).toBe("string");
  return writtenAt;
}

/** Run `act` with every refresh of the kept reading held, then let them land. */
async function whileHeld(productId: string, act: () => Promise<void>) {
  let release = () => {};
  held.hold = new Promise<void>((r) => (release = r));
  try {
    await act();
  } finally {
    held.hold = null;
    release();
  }
  await freshenPlan(productId);
}

async function unstarted() {
  // The local cell's row, made first: its write would outdate the first reading at once (AFK-3469).
  await localCell();
  const p = await createProduct(`Journey hold ${Math.random().toString(36).slice(2)}`);
  const t = await createTodo(p.id, "a todo", BY_HUMAN);
  return { p, t };
}

describe("a todo's journey after an act on its pane (AFK-3494)", () => {
  it("reads as it stood, before the act's answer, until a reading after Place lands; and so for Take out", async () => {
    const { p, t } = await unstarted();
    expect((await journey(t.id)).standing).toEqual({ kind: "not_placed" });
    let at = "";
    await whileHeld(p.id, async () => {
      at = await written(await POST(new Request(`http://x/api/todos/${t.id}/place`, { method: "POST", body: JSON.stringify({ with: [] }) }), ctx(t.id)));
      const stale = await journey(t.id);
      expect(stale.standing).toEqual({ kind: "not_placed" });
      expect(stale.readAt! < at).toBe(true);
    });
    const placed = await journey(t.id);
    expect(placed.standing?.kind).toMatch(/^(queued|checking)$/);
    expect(placed.readAt! >= at).toBe(true);

    await whileHeld(p.id, async () => {
      at = await written(await DELETE(new Request(`http://x/api/todos/${t.id}/place`, { method: "DELETE" }), ctx(t.id)));
      const stale = await journey(t.id);
      expect(stale.standing?.kind).toMatch(/^(queued|checking)$/);
      expect(stale.readAt! < at).toBe(true);
    });
    const out = await journey(t.id);
    expect(out.standing).toEqual({ kind: "not_placed" });
    expect(out.readAt! >= at).toBe(true);
  });

  it("says a reading from before the act where the todo itself decides its standing too, as its start reads the order", async () => {
    const { p, t } = await unstarted();
    await journey(t.id);
    let at = "";
    await whileHeld(p.id, async () => {
      at = await written(await PATCH(new Request(`http://x/api/todos/${t.id}`, { method: "PATCH", body: JSON.stringify({ iced: true }) }), ctx(t.id)));
      const iced = await journey(t.id);
      // Iced is the todo's own, read at the look; the start beside it is the kept reading's.
      expect(iced.standing).toEqual({ kind: "waiting", on: "iced" });
      expect(iced.readAt! < at).toBe(true);
    });
    expect((await journey(t.id)).readAt! >= at).toBe(true);
    expect((await getTodo(t.id))!.icedAt).not.toBeNull();
  });
});

// AFK-13961: a hold addressed to a group says whether it is the reader's own, read for whoever the request names.
describe("a hold's journey read for a person", () => {
  beforeEach(() => vi.stubEnv("AFK_HUB", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it("marks the Admins its reader's own for an Admin, and not for a Member or nobody", async () => {
    const { p, t } = await unstarted();
    await setTodoHold(t.id, "ask", null, null);
    const person = (name: string) => signInPerson({ issuer: "test", subject: randomUUID(), name });
    const [ada, bo] = [await person("Ada Lovelace"), await person("Bo Lind")];
    await grantRole({ personId: ada.id, scope: { kind: "product", id: p.id }, role: "admin", by: { id: ada.id, name: ada.name } });
    await grantRole({ personId: bo.id, scope: { kind: "product", id: p.id }, role: "member", by: { id: ada.id, name: ada.name } });
    const whomFor = async (id: string | null) => {
      const res = await GET(new Request(`http://x/api/todos/${t.id}/journey`, { headers: id ? { [PERSON_HEADER]: `person:${id}` } : {} }), ctx(t.id));
      return ((await res.json()) as TodoJourney).whom;
    };
    expect(await whomFor(ada.id)).toEqual({ group: "the Admins", you: true });
    expect(await whomFor(bo.id)).toEqual({ group: "the Admins" });
    expect(await whomFor(null)).toEqual({ group: "the Admins" });
  });
});
