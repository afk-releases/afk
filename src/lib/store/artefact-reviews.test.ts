import { describe, expect, it } from "vitest";
import { connection } from "./bound/connection";
import { createDoc } from "./bound/docs";
import { createProduct } from "./bound/products";
import { getArtefactDiagram, keepArtefactDiagrams, latestArtefactReview, listLiveArtefactShares, sendForReview } from "./bound/artefact-reviews";

/**
 * An artefact's sends and links in time order (AFK-14486, Verification
 * standard 2.38): two stamped at one instant read newest first by insertion,
 * never by a random id.
 */

const send = (documentId: string) =>
  sendForReview({ documentId, version: 1, how: "link", lastsMs: 86_400_000, diagrams: [], by: null });

describe("an artefact's sends at one instant (AFK-14486)", () => {
  it("read the later send and link first", async () => {
    const product = await createProduct("Tied sends");
    const doc = await createDoc({ productId: product.id, artefact: true }, "High-level design", "A body.");
    const sends = [];
    for (let i = 0; i < 6; i++) sends.push(await send(doc.id));
    const at = "2026-12-18T12:00:00.000Z";
    await connection.db.prepare("UPDATE artefact_reviews SET at = ? WHERE document_id = ?").run(at, doc.id);
    await connection.db.prepare("UPDATE artefact_shares SET created_at = ? WHERE document_id = ?").run(at, doc.id);
    const last = sends[sends.length - 1];
    expect({ review: (await latestArtefactReview(doc.id))?.id, links: (await listLiveArtefactShares(doc.id)).map((s) => s.id) }).toEqual({
      review: last.id,
      links: sends.map((s) => s.share.id).reverse(),
    });
  });
});

describe("a version's stored diagrams (AFK-14935)", () => {
  const HASH = "c".repeat(64);
  const png = (last: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, last]);
  const held = async (id: string) => [...new Uint8Array((await getArtefactDiagram(id, 1, HASH))!)].at(-1);

  it("are never replaced, by a later send or a Publish press", async () => {
    const product = await createProduct("Kept pictures");
    const doc = await createDoc({ productId: product.id, artefact: true }, "High-level design", "A body.");
    await sendForReview({ documentId: doc.id, version: 1, how: "link", lastsMs: 86_400_000, diagrams: [{ hash: HASH, bytes: png(1) }], by: null });
    await sendForReview({ documentId: doc.id, version: 1, how: "print", lastsMs: 3_600_000, diagrams: [{ hash: HASH, bytes: png(2) }], by: null });
    expect([await keepArtefactDiagrams(doc.id, 1, [{ hash: HASH, bytes: png(3) }]), await held(doc.id)]).toEqual([false, 1]);
  });

  it("refuse a set of other fences for a version that holds one, writing none of it", async () => {
    const product = await createProduct("Other pictures");
    const doc = await createDoc({ productId: product.id, artefact: true }, "High-level design", "A body.");
    expect(await keepArtefactDiagrams(doc.id, 1, [{ hash: HASH, bytes: png(6) }])).toBe(true);
    expect(await keepArtefactDiagrams(doc.id, 1, [{ hash: "d".repeat(64), bytes: png(7) }])).toBe(false);
    expect(await getArtefactDiagram(doc.id, 1, "d".repeat(64))).toBeNull();
  });

  it("go to the first of two presses that both found none, and the second is told it lost", async () => {
    const product = await createProduct("Racing pictures");
    const doc = await createDoc({ productId: product.id, artefact: true }, "High-level design", "A body.");
    const kept = await Promise.all([keepArtefactDiagrams(doc.id, 1, [{ hash: HASH, bytes: png(4) }]), keepArtefactDiagrams(doc.id, 1, [{ hash: HASH, bytes: png(5) }])]);
    expect(kept.filter(Boolean)).toHaveLength(1);
    expect(await held(doc.id)).toBe(kept[0] ? 4 : 5);
  });
});
