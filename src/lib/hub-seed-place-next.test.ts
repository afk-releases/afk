import { describe, expect, it } from "vitest";
import { SEED_STAMP_KEY } from "./hub-seed-keep";
import { ensureFixturePlaceNext } from "./hub-seed-place-next";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";
import { PRODUCT_MANAGER_SCRIPTS } from "../../e2e/journeys-seed";
import { fromResults } from "../../runner/scripted-cli.mts";
import { HOLD_KICK_OFF_TASK, proofSessionKickOff } from "./wakes";
import { createDeck, getDeck, listSlidesForDeck } from "./store/bound/decks";
import { publishDesign } from "./store/bound/designs";
import { createProduct, setProductRole } from "./store/bound/products";
import { getProposal } from "./store/bound/proposals";
import { createSession } from "./store/bound/sessions";
import { currentPlaceNext, requestPlaceNext } from "./store/bound/place-next";
import { productTools } from "./harness-mcp";

const MANIFEST = { title: "Kick-off", boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 1280, h: 800 }], notes: [] };

describe("What to place next asked on a hub's fixture board (AFK-11171)", () => {
  it("asks for one on Fixture where its product manager is on and none is open, only where the fixture stamp is", async () => {
    const store = openStore(TEST_DB);
    const fixture = (await store.listProducts("active")).find((p) => p.slug === "fixture") ?? (await store.createProduct("Fixture"));
    const had = await store.getSetting(SEED_STAMP_KEY);
    if (had) await store.deleteSetting(SEED_STAMP_KEY);
    const now = new Date("2026-11-29T09:00:00Z");
    expect(await ensureFixturePlaceNext(store, now)).toMatch(/no fixture seed's stamp/);
    expect(await store.currentPlaceNext(fixture.id)).toBeNull();
    await store.setSetting(SEED_STAMP_KEY, "test");
    try {
      await store.setProductRole(fixture.id, "product_manager", false);
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/product manager is off/);
      expect(await store.currentPlaceNext(fixture.id)).toBeNull();

      await store.setProductRole(fixture.id, "product_manager", true);
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/asked on Fixture/);
      const asked = (await store.currentPlaceNext(fixture.id))!;
      expect(asked).toMatchObject({ state: "preparing", runOutAt: "2026-12-04T09:00:00.000Z", perDay: null });

      // The next boot keeps it, preparing or open.
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/is preparing, so it is kept/);
      await store.preparePlaceNext(asked.id, { rows: [], designId: null, designVersion: null, runOutAt: asked.runOutAt, perDay: null, sessionId: null });
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/is open, so it is kept/);
      expect((await store.currentPlaceNext(fixture.id))!.id).toBe(asked.id);

      // Once a person places from it, the next boot asks again.
      await store.settlePlaceNext(asked.id, "placed");
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/asked on Fixture/);
      expect((await store.currentPlaceNext(fixture.id))!.id).not.toBe(asked.id);
    } finally {
      if (had) await store.setSetting(SEED_STAMP_KEY, had);
      else await store.deleteSetting(SEED_STAMP_KEY);
    }
  });
});

describe("Proof session's scripted kick-off, played through the product manager's tools (AFK-11171)", () => {
  it("prepares the deck, proposes, prepares What to place next, and finishes the assembly", async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const session = await createSession("product", product.id, "Kick-off", "product_manager");
    const tools = await productTools(product.id, session.id);
    const deck = await createDeck(product.id, { sessionId: session.id });
    const asked = (await requestPlaceNext(product.id, null, null))!;
    const prompt = String(proofSessionKickOff(HOLD_KICK_OFF_TASK));
    const turn = Object.entries(PRODUCT_MANAGER_SCRIPTS).find(([key]) => prompt.includes(key.slice("contains:".length)))![1];
    const results: unknown[] = [];
    for (const step of turn as Record<string, unknown>[]) {
      if ("shell" in step) results.push({ code: 0, stdout: "", stderr: "" });
      else if (step.tool === "publish_design") {
        // Its stills are drawn in a cell's browser: the store's own publish stands in for it here.
        const { design } = await publishDesign({ owner: { sessionId: session.id }, manifest: MANIFEST, files: [], note: "v1", sessionId: session.id });
        results.push({ design: design.id });
      } else if (typeof step.tool === "string") {
        const tool = tools.find((t) => t.name === step.tool)!;
        const out = (await tool.run(fromResults(step.input, results) as never)) as string;
        results.push(JSON.parse(out));
      } else results.push(null);
    }
    const proposal = (results[5] as { proposal: string }).proposal;
    expect(await getProposal(proposal)).toMatchObject({ state: "open", productId: product.id });
    const slides = await listSlidesForDeck(deck.id);
    expect(slides.map((s) => s.kind)).toEqual(["note", "roadmap", "proposal", "note"]);
    expect((await getDeck(deck.id))!.assembledAt).toBeTruthy();
    expect(await currentPlaceNext(product.id)).toMatchObject({ id: asked.id, state: "open", rows: [expect.objectContaining({ proposalId: proposal })] });
  });
});
