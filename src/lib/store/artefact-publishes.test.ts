import { describe, expect, it } from "vitest";
import { connection } from "./bound/connection";
import { createDoc } from "./bound/docs";
import { createProduct } from "./bound/products";
import { artefactPageOf, artefactPublishes, claimPublish, confluenceEditOf, decideEdit, decidedEditAt, endPublish, putArtefactPage, tookEdit, untakeEdit } from "./bound/artefact-publishes";
import { CLAIM_LAPSE_MS, LAPSED_WORDS } from "./artefact-publishes";

/**
 * An artefact's publishes (AFK-14487): one claim at a time, a lapsed one
 * ended in words and its page record refused, and its presses read newest
 * first by insertion where two share an instant (Verification standard 2.38).
 */

const ARCH = { space: "ARCH", parent: "123" };

async function anArtefact() {
  const product = await createProduct(`Published ${Math.random().toString(36).slice(2, 8)}`);
  const doc = await createDoc({ productId: product.id, artefact: true }, "High-level design", "A body.");
  return { product, doc };
}

const page = (claimId: string, documentId: string, productId: string, over: { pageVersion?: number; parentTitle?: string } = {}) =>
  putArtefactPage({ claimId, documentId, productId, place: "acme.atlassian.net/ARCH", pageId: "90001", url: "https://acme.atlassian.net/wiki/spaces/ARCH/pages/90001", parent: "123", parentTitle: "Solution designs", title: "HLD", documentVersion: 1, pageVersion: 1, ...over });

describe("an artefact's publish claim (AFK-14487)", () => {
  it("holds one claim at a time, and a later press takes one that lapsed, ending it in words", async () => {
    const { doc } = await anArtefact();
    const first = (await claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }, Date.now() - CLAIM_LAPSE_MS - 1000))!;
    expect(await claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }, Date.now() - CLAIM_LAPSE_MS + 60_000)).toBeNull();
    const second = (await claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }))!;
    expect(second.id).not.toBe(first.id);
    const rows = (await connection.db.prepare("SELECT id, state, words FROM artefact_publishes WHERE document_id = ? ORDER BY seq").all(doc.id)) as { id: string; state: string; words: string | null }[];
    expect(rows).toEqual([
      { id: first.id, state: "refused", words: LAPSED_WORDS },
      { id: second.id, state: "publishing", words: null },
    ]);
  });

  it("refuses a page record from a publish whose claim has lapsed, and takes the one holding it", async () => {
    const { doc, product } = await anArtefact();
    const lapsed = (await claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }, Date.now() - CLAIM_LAPSE_MS - 1000))!;
    const held = (await claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }))!;
    await expect(page(lapsed.id, doc.id, product.id)).rejects.toThrow(LAPSED_WORDS);
    expect(await artefactPageOf(doc.id)).toBeNull();
    await page(held.id, doc.id, product.id);
    expect(await artefactPageOf(doc.id)).toMatchObject({ pageId: "90001", pageVersion: 1, parentTitle: "Solution designs" });
    await page(held.id, doc.id, product.id, { pageVersion: 2, parentTitle: "Solution designs (renamed)" });
    expect(await artefactPageOf(doc.id)).toMatchObject({ pageId: "90001", pageVersion: 2, parentTitle: "Solution designs (renamed)" });
    expect((await connection.db.prepare("SELECT count(*)::int AS n FROM wiki_pages WHERE document_id = ?").get(doc.id)) as { n: number }).toEqual({ n: 1 });
  });

  it("reads the later of two presses at one instant first", async () => {
    const { doc } = await anArtefact();
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const c = (await claimPublish({ documentId: doc.id, version: 1, place: ARCH, by: null }))!;
      await endPublish(c.id, { state: i % 2 ? "published" : "refused", words: i % 2 ? null : "no" });
      ids.push(c.id);
    }
    await connection.db.prepare("UPDATE artefact_publishes SET at = ? WHERE document_id = ?").run("2026-12-18T12:00:00.000Z", doc.id);
    const read = await artefactPublishes(doc.id);
    expect({ latest: read.latest?.id, published: read.published?.id }).toEqual({ latest: ids[4], published: ids[3] });
  });
});

describe("an edit made in Confluence, decided (AFK-14492)", () => {
  const SAM = { id: "sam", name: "Sam Hill" };
  /** A refused press that read an edit at the page's Confluence version 2. */
  async function anEdit() {
    const { doc } = await anArtefact();
    const claim = (await claimPublish({ documentId: doc.id, version: 2, place: ARCH, by: null }))!;
    await endPublish(claim.id, { state: "refused", words: "edited", edit: { pageVersion: 2, by: "Priya Shah", at: "2026-12-20T14:05:00.000Z", base: 1, body: "Edited." } });
    return { doc, publishId: claim.id };
  }

  it("records one decision, refusing a second however it comes", async () => {
    const { doc, publishId } = await anEdit();
    expect(await decideEdit(publishId, "turned_down", SAM)).toBe(true);
    expect(await decideEdit(publishId, "taken", SAM)).toBe(false);
    expect(await decideEdit(publishId, "turned_down", SAM)).toBe(false);
    expect(await decidedEditAt(doc.id, 2)).toEqual({ kind: "turned_down" });
    expect(await decidedEditAt(doc.id, 3)).toBeNull();
  });

  it("counts a take only once its version is written, holds the edit while it writes, and gives it back where it wrote none", async () => {
    const { doc, publishId } = await anEdit();
    expect(await decideEdit(publishId, "taken", SAM)).toBe(true);
    expect(await decidedEditAt(doc.id, 2)).toBeNull();
    expect((await confluenceEditOf(doc.id))!.decision).toBeNull();
    expect(await decideEdit(publishId, "turned_down", SAM)).toBe(false);
    await untakeEdit(publishId);
    expect(await decideEdit(publishId, "taken", SAM)).toBe(true);
    await tookEdit(publishId, 3);
    expect(await decidedEditAt(doc.id, 2)).toEqual({ kind: "taken", version: 3 });
    expect((await confluenceEditOf(doc.id))!.decision).toMatchObject({ kind: "taken", version: 3, by: SAM });
    // A finished take is put back by nothing.
    await untakeEdit(publishId);
    expect(await decidedEditAt(doc.id, 2)).toEqual({ kind: "taken", version: 3 });
  });
});
