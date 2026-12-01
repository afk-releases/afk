import { afterEach, describe, expect, it, vi } from "vitest";
import { addSlide, createDeck, currentDeckForProduct, failAssembly, holdCurrentDeck, joinAssembly } from "@/lib/store/bound/decks";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { PERSON_HEADER } from "@/lib/sign-in";
import { roleWakes } from "@/lib/role-wakes";
import { HOLD_KICK_OFF_TASK, KICK_OFF_TASK } from "@/lib/wakes";
import { PRESSED_BY_HEADER, PROOF_SESSION_NAME } from "@/lib/proof-session";
import { POST as hold } from "./route";
import { POST as start } from "../sittings/route";

/**
 * Hold a kick-off and Start the kick-off (AFK-1955): each a person's press
 * alone, refused to a session, a driver, a machine and a call no proxy
 * named, as a proposal's presses are (AFK-1951).
 */

afterEach(() => vi.restoreAllMocks());

const NOT_PEOPLE = ["runner:s1", "driver:tier.local", "mac:m1", "research:r1", null];

function req(who: string | null): Request {
  return new Request("http://afk.test/x", { method: "POST", headers: who ? { [PERSON_HEADER]: who } : {} });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

/** A product with its product manager on; the wake is stubbed, so no session starts. */
async function managed() {
  const product = await createProduct(`kick-${Math.random().toString(36).slice(2, 8)}`);
  await setProductRole(product.id, "product_manager", true);
  const wake = vi.spyOn(roleWakes, "wakeRole").mockResolvedValue({ ok: true, sessionId: `s-${product.id}` });
  return { product, wake };
}

describe("Hold a kick-off", () => {
  for (const who of NOT_PEOPLE) {
    it(`is refused to ${who ?? "a call no proxy named"}, waking nobody`, async () => {
      const { product, wake } = await managed();
      const res = await hold(req(who), params(product.id));
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toMatch(/person's press alone/);
      expect(wake).not.toHaveBeenCalled();
      expect(await currentDeckForProduct(product.id)).toBeNull();
    });
  }

  it("wakes the product manager to prepare one, and inserts its deck knowing the session", async () => {
    const { product, wake } = await managed();
    const res = await hold(req("loopback"), params(product.id));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ sessionId: `s-${product.id}` });
    expect(wake.mock.calls[0][2]).toMatchObject({ task: KICK_OFF_TASK, attended: false });
    expect((await currentDeckForProduct(product.id))!.assemblySessionId).toBe(`s-${product.id}`);
  });

  it("tells the product manager a kick-off Proof session held is no person's ask (AFK-9887)", async () => {
    const { product, wake } = await managed();
    await addSlide((await createDeck(product.id)).id, { kind: "roadmap", title: "Next", line: "l" });
    await holdCurrentDeck(product.id);
    const pressed = new Request("http://afk.test/x", { method: "POST", headers: { [PERSON_HEADER]: "person:proof", [PRESSED_BY_HEADER]: "AFK-4242" } });
    expect((await hold(pressed, params(product.id))).status).toBe(201);
    const task = String(wake.mock.calls[0][2].task);
    expect(task.startsWith(`${PROOF_SESSION_NAME}, the fixture identity`)).toBe(true);
    expect(task).toContain("pressed Hold a kick-off on this product");
    expect(task.endsWith(HOLD_KICK_OFF_TASK)).toBe(true);
    expect(task).not.toContain("AFK-4242");
  });

  it("prepares a rethink on a product that has sat one", async () => {
    const { product, wake } = await managed();
    await addSlide((await createDeck(product.id)).id, { kind: "roadmap", title: "Next", line: "l" });
    await holdCurrentDeck(product.id);
    expect((await hold(req("person:sam"), params(product.id))).status).toBe(201);
    expect(wake.mock.calls[0][2]).toMatchObject({ task: HOLD_KICK_OFF_TASK });
  });

  it("is refused while one is open, and says a mid-turn product manager is why when it is", async () => {
    const { product, wake } = await managed();
    expect((await hold(req("loopback"), params(product.id))).status).toBe(201);
    const again = await hold(req("loopback"), params(product.id));
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toMatch(/already open/);
    expect(wake).toHaveBeenCalledTimes(1);

    const other = await managed();
    other.wake.mockResolvedValue({ ok: false, reason: "already-live" });
    const busy = await hold(req("loopback"), params(other.product.id));
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { error: string }).error).toMatch(/mid-turn/);
    expect(await currentDeckForProduct(other.product.id)).toBeNull();
  });

  it("is a 404 on no product", async () => {
    expect((await hold(req("loopback"), params("no-such-product"))).status).toBe(404);
  });
});

describe("Start the kick-off", () => {
  for (const who of NOT_PEOPLE) {
    it(`is refused to ${who ?? "a call no proxy named"}, placing nobody`, async () => {
      const { product } = await managed();
      const deck = await createDeck(product.id);
      await addSlide(deck.id, { kind: "note", title: "Opening", line: "l" });
      const res = await start(req(who), params(product.id));
      expect(res.status).toBe(403);
      expect((await currentDeckForProduct(product.id))!.currentSlideId).toBeNull();
    });
  }

  it("opens the open kick-off for a person, and creates none where there is none", async () => {
    const { product } = await managed();
    const none = await start(req("loopback"), params(product.id));
    expect(none.status).toBe(409);
    expect(((await none.json()) as { error: string }).error).toMatch(/no kick-off open/);
    expect(await currentDeckForProduct(product.id)).toBeNull();

    const deck = await createDeck(product.id);
    const opening = await addSlide(deck.id, { kind: "note", title: "Opening", line: "l" });
    expect((await start(req("loopback"), params(product.id))).status).toBe(201);
    expect((await currentDeckForProduct(product.id))!.currentSlideId).toBe(opening.id);

    // Held, it is history: no kick-off is open.
    await holdCurrentDeck(product.id);
    expect((await start(req("loopback"), params(product.id))).status).toBe(409);
  });

  it("refuses a preparation that failed, unless the user had joined it", async () => {
    const { product } = await managed();
    const deck = await createDeck(product.id, { sessionId: "gone" });
    await addSlide(deck.id, { kind: "note", title: "Opening", line: "l" });
    await failAssembly(deck.id, "the product manager's session ended before the kick-off was ready");
    expect((await start(req("loopback"), params(product.id))).status).toBe(409);

    const joined = await managed();
    const second = await createDeck(joined.product.id, { sessionId: "joined" });
    await addSlide(second.id, { kind: "note", title: "Opening", line: "l" });
    await joinAssembly("joined");
    await failAssembly(second.id, "stopped");
    expect((await start(req("loopback"), params(joined.product.id))).status).toBe(201);
  });
});
