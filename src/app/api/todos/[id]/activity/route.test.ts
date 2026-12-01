import { describe, expect, it } from "vitest";
import { signInPerson } from "@/lib/store/bound/people";
import { createProduct, getTodo, setTodoIncident, setTodoOnActivity } from "@/lib/store/bound/products";
import { setUpkeepPosition } from "@/lib/store/bound/roadmap";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { todoHistoryPage } from "@/lib/store/bound/todo-history";
import { PERSON_HEADER } from "@/lib/sign-in";
import { randomUUID } from "node:crypto";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { liveSessions } from "@/lib/live-sessions";
import type { LiveSessionFace } from "@/lib/live-session-face";
import { DELETE } from "./route";

async function takeOff(ref: string, query: string, headers: Record<string, string>) {
  const res = await DELETE(new Request(`http://x/api/todos/${ref}/activity${query}`, { method: "DELETE", headers }), {
    params: Promise.resolve({ id: ref }),
  });
  return res.status;
}

async function onActivity() {
  const product = await createProduct(`Take off ${randomUUID().slice(0, 8)}`);
  const t = await createTodo(product.id, "In upkeep's order", BY_HUMAN);
  await setUpkeepPosition(BY_PLATFORM, t.id, "end");
  await setTodoOnActivity(BY_PLATFORM, t.id, true);
  const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
  return { t: (await getTodo(t.id))!, ada, as: { [PERSON_HEADER]: `person:${ada.id}` } };
}

describe("DELETE /api/todos/[id]/activity", () => {
  // AFK-1271: the todo menu's Take off Activity holds it, naming the person.
  it("stops the todo it takes off, naming the person", async () => {
    const { t, ada, as } = await onActivity();
    expect(await takeOff(t.ref, "", as)).toBe(200);
    const after = (await getTodo(t.id))!;
    expect(after.onActivityAt).toBeNull();
    expect(after.stoppedAt).not.toBeNull();
    expect(after.stoppedBy).toEqual({ id: ada.id, name: "Ada Lovelace" });
  });

  // AFK-5675: End it in the Inbox takes it off with no stop, so it keeps its place; the person still made the write.
  it("takes it off with no stop under ?stop=false, keeping its place and naming the person", async () => {
    const { t, ada, as } = await onActivity();
    // An incident's mark, which taking it off clears: its history entry names who took it off.
    await setTodoIncident(BY_PLATFORM, t.id, "stg returns 502");
    expect(t.upkeepPosition).not.toBeNull();
    expect(await takeOff(t.ref, "?stop=false", as)).toBe(200);
    const after = (await getTodo(t.id))!;
    expect(after.onActivityAt).toBeNull();
    expect(after.stoppedAt).toBeNull();
    expect(after.stoppedBy).toBeNull();
    expect(after.upkeepPosition).toBe(t.upkeepPosition);
    expect(after.incidentAt).toBeNull();
    const cleared = (await todoHistoryPage(t.id)).entries.find((e) => e.field === "incident" && e.after === null);
    expect(cleared?.by).toEqual({ kind: "person", id: ada.id, name: "Ada Lovelace" });
  });

  // AFK-7395: a stop ends the todo's sessions still starting, whose pods may wait in their cell for hours; one at work it leaves alone.
  it("ends a session on the todo still starting, and leaves one at work, under a stop alone", async () => {
    const { t, as } = await onActivity();
    const ended: string[] = [];
    const live = (id: string, status: string) => ({ id, status, identity: async () => ({ attachId: t.id }), endByHand: async () => void ended.push(id) }) as unknown as LiveSessionFace;
    const sessions = [live(`starting-${t.id}`, "starting"), live(`idle-${t.id}`, "idle")];
    for (const s of sessions) liveSessions.set(s);
    expect(await takeOff(t.ref, "?stop=false", as)).toBe(200);
    expect(ended).toEqual([]);
    await setTodoOnActivity(BY_PLATFORM, t.id, true);
    expect(await takeOff(t.ref, "", as)).toBe(200);
    expect(ended).toEqual([`starting-${t.id}`]);
  });
});
