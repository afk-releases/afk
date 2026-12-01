import { afterEach, describe, expect, it, vi } from "vitest";
import { addSlide, answerSlide, createDeck, currentDeckForProduct, finishAssembly, getDeck, holdCurrentDeck, joinAssembly, placeInSitting, settleAssemblyOnRest } from "@/lib/store/bound/decks";
import { createProduct, getProduct, setProductRole } from "@/lib/store/bound/products";
import {
  ASSEMBLY_QUIET_GRACE_MS,
  kickOffOnSwitch,
  kickOffTaskFor,
  prepareKickOff,
  settleAndAnnounce,
  startKickOffDeck,
  sweepKickOffs,
  type KickOffWorld,
} from "./kick-off";
import { KICK_OFF_LABEL, preparingKickOffTitle } from "./domain/demo-deck";
import { type Product } from "./domain/products";
import { type RoleWakeResult } from "./domain/sessions";
import { roleWakes } from "./role-wakes";
import { HOLD_KICK_OFF_TASK, KICK_OFF_TASK } from "./wakes";

/**
 * The kick-off (AFK-1955), against a scripted world — the idiom the demo
 * cadence's sweep was tested in, whose settling half this keeps. What a
 * kick-off's wake says is `domain.test.ts`'s; this is about when one is
 * prepared, what happens around the wake (the deck), and what the sweep
 * settles and announces.
 */
function world() {
  const calls: string[] = [];
  const titles: string[] = [];
  const live = new Set<string>(["s1"]);
  const quiet = new Map<string, number>();
  const result = { ok: true, sessionId: "s1" } as RoleWakeResult;
  const w: KickOffWorld = {
    startDeck: async (product, sessionId) => {
      calls.push(`deck:${product.id}:${sessionId}`);
      return await startKickOffDeck(product, sessionId);
    },
    wakeProductManager: async (product, task, title) => {
      titles.push(title);
      calls.push(`product_manager:${product.id}:${task === KICK_OFF_TASK ? "kick-off" : task === HOLD_KICK_OFF_TASK ? "hold" : "other"}`);
      return result;
    },
    assemblyLive: (id) => live.has(id),
    assemblyQuietSince: (id) => quiet.get(id) ?? null,
    compactAssembler: async (deck) => {
      calls.push(`compact:${deck.id}`);
    },
    announce: async (product) => {
      calls.push(`announce:${product.id}`);
    },
  };
  return { w, calls, titles, live, quiet, setResult: (r: RoleWakeResult) => Object.assign(result, r) };
}

/** A product with its product manager on, never sat. */
async function managed(): Promise<Product> {
  const product = await createProduct(`Kick-off ${Math.random()}`);
  await setProductRole(product.id, "product_manager", true);
  return (await getProduct(product.id))!;
}

/** A product that has sat a kick-off: one deck, held. */
async function sat(): Promise<Product> {
  const product = await managed();
  const deck = await createDeck(product.id);
  const slide = await addSlide(deck.id, { kind: "roadmap", title: "Next", line: "Bookings" });
  await answerSlide(slide.id, "accepted", null);
  expect((await getDeck(deck.id))!.heldAt).not.toBeNull();
  return product;
}

const NOW = new Date(2026, 9, 29, 9, 30);

afterEach(() => vi.restoreAllMocks());

describe("kickOffTaskFor and prepareKickOff", () => {
  it("prepares the first kick-off with KICK_OFF_TASK on a product never sat", async () => {
    const { w, calls, titles } = world();
    const product = await managed();
    expect(await kickOffTaskFor(product)).toBe(KICK_OFF_TASK);
    expect(await prepareKickOff(product, NOW, w)).toEqual({ ok: true, sessionId: "s1" });
    expect(calls).toEqual([`product_manager:${product.id}:kick-off`, `deck:${product.id}:s1`]);
    expect(titles).toEqual([preparingKickOffTitle({ createdAt: NOW.toISOString() })]);
    expect((await currentDeckForProduct(product.id))!.assemblySessionId).toBe("s1");
  });

  it("prepares a held kick-off with HOLD_KICK_OFF_TASK on a product that has sat one", async () => {
    const { w, calls } = world();
    const product = await sat();
    expect(await kickOffTaskFor(product)).toBe(HOLD_KICK_OFF_TASK);
    await prepareKickOff(product, NOW, w);
    expect(calls[0]).toBe(`product_manager:${product.id}:hold`);
  });

  it("counts a kick-off attended but never held as sat", async () => {
    const product = await managed();
    const deck = await createDeck(product.id);
    const answered = await addSlide(deck.id, { kind: "roadmap", title: "One", line: "l" });
    await addSlide(deck.id, { kind: "roadmap", title: "Two", line: "l" });
    await answerSlide(answered.id, "redirected", "smaller");
    expect((await getDeck(deck.id))!.heldAt).toBeNull();
    expect(await kickOffTaskFor(product)).toBe(HOLD_KICK_OFF_TASK);
  });

  it("inserts the deck only after a wake that started a session", async () => {
    const product = await managed();
    for (const refused of [
      { ok: false, reason: "already-live" },
      { ok: false, reason: "role-off" },
      { ok: true, sessionId: null, quiet: "integration tier" },
    ] as RoleWakeResult[]) {
      const { w, calls, setResult } = world();
      setResult(refused);
      expect(await prepareKickOff(product, NOW, w)).toMatchObject(refused);
      expect(calls).toEqual([`product_manager:${product.id}:kick-off`]);
      expect(await currentDeckForProduct(product.id)).toBeNull();
    }
  });

  it("refuses while a kick-off is preparing, ready or under way, and wakes nobody", async () => {
    const product = await managed();
    const first = world();
    await prepareKickOff(product, NOW, first.w);
    const deck = (await currentDeckForProduct(product.id))!;

    // Preparing.
    const again = world();
    expect(await prepareKickOff(product, NOW, again.w)).toEqual({ ok: false, reason: "open" });
    expect(again.calls).toEqual([]);

    // Ready.
    await addSlide(deck.id, { kind: "note", title: "Opening", line: "l" });
    const slide = await addSlide(deck.id, { kind: "roadmap", title: "Next", line: "l" });
    await finishAssembly("s1");
    expect(await prepareKickOff(product, NOW, again.w)).toEqual({ ok: false, reason: "open" });

    // Under way.
    await placeInSitting(deck.id, slide.id);
    expect(await prepareKickOff(product, NOW, again.w)).toEqual({ ok: false, reason: "open" });
    expect(again.calls).toEqual([]);

    // Held: a new one may be prepared.
    await holdCurrentDeck(product.id);
    expect(await prepareKickOff(product, NOW, again.w)).toMatchObject({ ok: true });
    expect(again.calls).toEqual([`product_manager:${product.id}:hold`, `deck:${product.id}:s1`]);
  });

  it("lets a failed preparation be prepared again", async () => {
    const { w } = world();
    const product = await managed();
    await createDeck(product.id, { sessionId: "dead" });
    await settleAndAnnounce(product, NOW, w);
    expect((await currentDeckForProduct(product.id))!.assemblyFailedAt).not.toBeNull();
    expect(await prepareKickOff(product, NOW, w)).toMatchObject({ ok: true });
  });

  it("wakes the product manager unattended, replacing an idle session, and never waiting for money (AFK-1948)", async () => {
    const product = await managed();
    const wake = vi.spyOn(roleWakes, "wakeRole").mockResolvedValue({ ok: false, reason: "already-live" });
    expect(await prepareKickOff(product, NOW)).toEqual({ ok: false, reason: "already-live" });
    expect(wake).toHaveBeenCalledTimes(1);
    const [owner, role, opts] = wake.mock.calls[0];
    expect(owner).toEqual({ altitude: "product", id: product.id });
    expect(role).toBe("product_manager");
    expect(opts).toMatchObject({ label: KICK_OFF_LABEL, task: KICK_OFF_TASK, attended: false, replaceIfLive: true });
    expect((opts as { waitsForMoney?: boolean }).waitsForMoney).toBeFalsy();
    expect(await currentDeckForProduct(product.id)).toBeNull();
  });
});

describe("kickOffOnSwitch", () => {
  it("prepares the first kick-off when the product manager is switched on for a product never sat", async () => {
    const { w, calls } = world();
    const product = await managed();
    expect(await kickOffOnSwitch(product.id, NOW, w)).toMatchObject({ ok: true });
    expect(calls).toEqual([`product_manager:${product.id}:kick-off`, `deck:${product.id}:s1`]);
  });

  it("does nothing on a product that has sat one: Hold a kick-off is its way to a rethink", async () => {
    const { w, calls } = world();
    const product = await sat();
    expect(await kickOffOnSwitch(product.id, NOW, w)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("does nothing with the role off", async () => {
    const { w, calls } = world();
    const product = await createProduct(`Kick-off ${Math.random()}`);
    expect(await kickOffOnSwitch(product.id, NOW, w)).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("settleAndAnnounce (real store)", () => {
  it("fails a preparation whose session is gone, and leaves a live one preparing", async () => {
    const { w, live, calls } = world();
    const gone = await managed();
    await createDeck(gone.id, { sessionId: "dead" });
    await settleAndAnnounce(gone, NOW, w);
    expect((await currentDeckForProduct(gone.id))!.assemblyFailedReason).toMatch(/ended before the kick-off was ready/);
    expect(calls).toContain(`announce:${gone.id}`);

    const running = await managed();
    live.add("alive");
    await createDeck(running.id, { sessionId: "alive" });
    await settleAndAnnounce(running, NOW, w);
    expect((await currentDeckForProduct(running.id))!.assemblyFailedAt).toBeNull();
  });

  it("settles a joined preparation whose session is gone by its slides, not failed (AFK-448)", async () => {
    const { w } = world();
    const product = await managed();
    const deck = await createDeck(product.id, { sessionId: "joined-gone" });
    await addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    await joinAssembly("joined-gone");
    await settleAndAnnounce(product, NOW, w);
    expect(await getDeck(deck.id)).toMatchObject({ assemblyFailedAt: null });
    expect((await getDeck(deck.id))!.assembledAt).not.toBeNull();
  });

  it("settles a quiet one by its slides past the grace, and not a minute before, compacting it (AFK-391, AFK-478)", async () => {
    const { w, live, quiet, calls } = world();
    const product = await managed();
    live.add("mute");
    const deck = await createDeck(product.id, { sessionId: "mute" });
    await addSlide(deck.id, { kind: "roadmap", title: "x", line: "y" });
    quiet.set("mute", NOW.getTime());

    await settleAndAnnounce(product, new Date(NOW.getTime() + ASSEMBLY_QUIET_GRACE_MS - 60_000), w);
    expect((await getDeck(deck.id))!.assembledAt).toBeNull();
    await settleAndAnnounce(product, new Date(NOW.getTime() + ASSEMBLY_QUIET_GRACE_MS), w);
    expect((await getDeck(deck.id))!.assembledAt).not.toBeNull();
    expect(calls).toContain(`compact:${deck.id}`);
  });

  it("fails a quiet one with no slides, without compacting it", async () => {
    const { w, live, quiet, calls } = world();
    const product = await managed();
    live.add("mute-empty");
    const deck = await createDeck(product.id, { sessionId: "mute-empty" });
    quiet.set("mute-empty", NOW.getTime() - ASSEMBLY_QUIET_GRACE_MS);
    await settleAndAnnounce(product, NOW, w);
    expect((await getDeck(deck.id))!.assemblyFailedReason).toMatch(/without adding a slide/);
    expect(calls).not.toContain(`compact:${deck.id}`);
  });

  it("never fails a deck already prepared", async () => {
    const { w } = world();
    const product = await managed();
    const deck = await createDeck(product.id, { sessionId: "gone-after" });
    await addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    await settleAssemblyOnRest("gone-after", "finished");
    await settleAndAnnounce(product, NOW, w);
    expect((await getDeck(deck.id))!.assemblyFailedAt).toBeNull();
  });
});

describe("sweepKickOffs", () => {
  it("settles and announces every active product, logging one that throws and going on", async () => {
    const { w, calls } = world();
    const a = await managed();
    const b = await managed();
    await createDeck(a.id, { sessionId: "dead-a" });
    const announce = w.announce;
    w.announce = async (product, now) => {
      if (product.id === a.id) throw new Error("boom");
      await announce(product, now);
    };
    const logs: string[] = [];
    await sweepKickOffs(NOW, w, (m) => logs.push(m));
    expect((await currentDeckForProduct(a.id))!.assemblyFailedAt).not.toBeNull();
    expect(calls).toContain(`announce:${b.id}`);
    expect(logs.some((l) => l.includes(a.name) && l.includes("boom"))).toBe(true);
  });
});
