import { describe, expect, it } from "vitest";
import { connection } from "./bound/connection";
import { createDoc } from "./bound/docs";
import { createProduct } from "./bound/products";
import { latestArtefactReview, listLiveArtefactShares, sendForReview } from "./bound/artefact-reviews";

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
