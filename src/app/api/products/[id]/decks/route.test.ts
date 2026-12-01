import { describe, expect, it } from "vitest";
import { addSlide, createDeck, failAssembly, holdCurrentDeck } from "@/lib/store/bound/decks";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import type { StagePayload } from "@/lib/domain/demo-deck";
import { GET } from "./route";

/**
 * The stage's read (AFK-379): a current deck that is no longer open — held,
 * or failed with nobody in it — is history, so it is listed with the past
 * decks (AFK-1955), where a former cadence product's last weekly deck stays readable.
 */

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function read(id: string): Promise<StagePayload> {
  const res = await GET(new Request(`http://afk.test/api/products/${id}/decks`), params(id));
  return (await res.json()) as StagePayload;
}

async function product() {
  const p = await createProduct(`decks-${Math.random().toString(36).slice(2, 8)}`);
  await setProductRole(p.id, "product_manager", true);
  return p;
}

describe("GET /api/products/[id]/decks", () => {
  it("keeps an open kick-off out of the past decks, and says none has been held", async () => {
    const p = await product();
    const deck = await createDeck(p.id);
    await addSlide(deck.id, { kind: "note", title: "Open", line: "l" });
    const payload = await read(p.id);
    expect(payload.current?.id).toBe(deck.id);
    expect(payload.past.map((d) => d.id)).not.toContain(deck.id);
    expect(payload.kickOffHeld).toBe(false);
  });

  it("keeps the release before's keys a tab still reads: assemblyLeadMs, and the product's cadence as null", async () => {
    const p = await product();
    expect((await read(p.id)).assemblyLeadMs).toBe(2 * 60 * 60 * 1000);
    const { getProduct } = await import("@/lib/store/bound/products");
    const row = (await getProduct(p.id))!;
    expect(row).toMatchObject({ demoCadenceIntervalDays: null, demoCadenceHour: null, lastDemoWakeAt: null });
    expect(Object.keys(row)).toEqual(expect.arrayContaining(["demoCadenceIntervalDays", "demoCadenceHour", "lastDemoWakeAt"]));
  });

  it("lists a held current deck with the past decks, and says a kick-off has been held", async () => {
    const p = await product();
    const deck = await createDeck(p.id);
    await addSlide(deck.id, { kind: "note", title: "Held", line: "l" });
    await holdCurrentDeck(p.id);
    const payload = await read(p.id);
    expect(payload.past.map((d) => d.id)).toContain(deck.id);
    expect(payload.kickOffHeld).toBe(true);
  });

  it("lists a current deck that failed, nobody in it, with the past decks", async () => {
    const p = await product();
    const s = await createSession("product", p.id, "Preparing", "product_manager");
    const deck = await createDeck(p.id, { sessionId: s.id });
    await failAssembly(deck.id, "retired with the recurring sitting");
    expect((await read(p.id)).past.map((d) => d.id)).toContain(deck.id);
  });
});
