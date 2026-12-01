import { describe, expect, it } from "vitest";
import { draftAmendment, settleAmendment } from "@/lib/store/bound/amendments";
import { recordInboxArrival, recordInboxGone } from "@/lib/store/bound/inbox-pushes";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { holdBackHref, holdInboxOf } from "./hold-inbox";

/**
 * AFK-3452: an ask's or a trust todo's page goes back, arrived at cold, to
 * the Inbox at its product: its item while it waits, its History row once it
 * has settled, and the list where it has never been in the Inbox. A trust
 * todo's page draws the amendment its newest stay names.
 */

async function product() {
  return await createProduct(`Holds ${Math.random().toString(36).slice(2)}`);
}

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 4, 9, minutes)).toISOString();

describe("holdInboxOf and holdBackHref", () => {
  it("is null on a todo that is no hold", async () => {
    const p = await product();
    expect(await holdInboxOf(await createTodo(p.id, "Plain work", BY_HUMAN))).toBeNull();
  });

  it("goes back to an ask's item while it waits, and to its History row once it has left", async () => {
    const p = await product();
    const { hold: ask } = await fileHold({
      productId: p.id,
      hold: "ask",
      title: "Press the button",
      body: "Only a hand can.",
      action: null,
      check: null,
      steps: [{ text: "Press it." }],
      filedBy: BY_HUMAN,
      forTodos: [],
    });
    expect(holdBackHref(p.slug, await holdInboxOf(ask))).toBe(`/p/${p.slug}/inbox`);

    const key = `ask:${ask.id}`;
    await recordInboxArrival(key, null, at(1), at(1));
    const waiting = await holdInboxOf(ask);
    expect(waiting?.stay).toMatchObject({ key, open: true, settled: null });
    expect(holdBackHref(p.slug, waiting)).toBe(`/p/${p.slug}/inbox?item=${encodeURIComponent(key)}`);

    await recordInboxGone(key, at(2), JSON.stringify({ kind: "ask", settled: { how: "Done", at: at(2), then: "" } }));
    const settled = await holdInboxOf(ask);
    expect(settled?.stay).toMatchObject({ open: false, settled: "Done" });
    expect(holdBackHref(p.slug, settled)).toBe(`/p/${p.slug}/inbox?tab=history&item=${encodeURIComponent(`stay:${settled!.stay!.id}`)}`);
  });

  it("names a trust todo's amendment by its newest stay, and says once it no longer waits", async () => {
    const p = await product();
    const { hold: trust } = await fileHold({ productId: p.id, hold: "trust", title: "Widen it", body: "Why.", action: null, check: null, filedBy: BY_HUMAN, forTodos: [] });
    const draft = (n: string) =>
      draftAmendment({ productId: p.id, trustTodoId: trust.id, sessionId: null, oldString: `old ${n}`, newString: `new ${n}`, replaceAll: false });
    const first = await draft("1");
    // No stay yet: its newest amendment, so the page draws what the Inbox will.
    expect((await holdInboxOf(trust))?.amendment).toEqual({ id: first.id, pending: true });

    await recordInboxArrival(`amendment:${first.id}`, null, at(1), at(1));
    await recordInboxGone(`amendment:${first.id}`, at(2));
    const second = await draft("2");
    await recordInboxArrival(`amendment:${second.id}`, null, at(3), at(3));
    const now = await holdInboxOf(trust);
    expect(now?.stay?.key).toBe(`amendment:${second.id}`);
    expect(now?.amendment).toEqual({ id: second.id, pending: true });

    await settleAmendment(second.id, "redirected", "say which step", null);
    expect((await holdInboxOf(trust))?.amendment).toEqual({ id: second.id, pending: false });
  });

  it("says what followed how a trust todo's amendment settled, so its page reads why it wasn't written (AFK-10265)", async () => {
    const p = await product();
    const { hold: trust } = await fileHold({ productId: p.id, hold: "trust", title: "Widen it", body: "Why.", action: null, check: null, filedBy: BY_HUMAN, forTodos: [] });
    const a = await draftAmendment({ productId: p.id, trustTodoId: trust.id, sessionId: null, oldString: "old", newString: "new", replaceAll: false });
    await recordInboxArrival(`amendment:${a.id}`, null, at(1), at(1));
    await recordInboxGone(`amendment:${a.id}`, at(2), JSON.stringify({ kind: "amendment", settled: { how: "Not written", at: at(2), then: ": the Architecture had moved since it was drafted" } }));
    expect((await holdInboxOf(trust))?.stay).toMatchObject({ open: false, settled: "Not written: the Architecture had moved since it was drafted" });
  });
});
