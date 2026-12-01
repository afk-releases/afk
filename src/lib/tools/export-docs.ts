import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getDoc, listDocsFor } from "../store/bound/docs";
import { getProduct } from "../store/bound/products";
import { EXPORT_DIR, exportBlock, exportDocs, exportSummary, writeExport } from "../docs-export";
import { onHub } from "../hub";
import { callerFor, placeOf, requireRead } from "../reach";
import { defTool, type HarnessTool, type ToolContent } from "../harness-tool";

const EXPORT_DOCS_DESC =
  "Export a product's documents about its own code — the ADRs, the architecture tree, DESIGN.md — from afk's store into a checkout's `docs/store/`, replacing what was there (AFK-1194). The store is canonical and docs/store/ is a copy, which the lander re-exports and lands by itself within about ten minutes of a change (AFK-1463): a landing needn't include it, and does better to leave docs/store/ alone. Use this for a current copy in a checkout of your own. " +
  "Takes the absolute path of the checkout's root (your own clone, the one you work in). Documents about one installation, and records, are left out. It returns the files written and counts, never a document's body. " +
  "On a hub your runner writes the files in your own checkout.";

/**
 * `export_docs` — the store's exported documents written into the session's
 * own checkout, from the session's own reach (AFK-1194).
 *
 * `scripts/export-docs.mjs` reads the board over HTTP with no credential,
 * which only a board answering loopback without sign-in allows; behind a
 * hub's door no session has that route. A tool reads the store as the
 * session, held to what it may read, so it works wherever the session does.
 * On a Mac the server writes the checkout itself; a hub can't write a pod's
 * disk, so it hands the files back in the answer and the session's runner
 * writes them (`runner-uploads.ts`).
 */
export function exportDocsTool(reader: string | null, product?: string): HarnessTool {
  return defTool(
    "export_docs",
    EXPORT_DOCS_DESC,
    {
      dir: z
        .string()
        .min(1)
        .describe("Absolute path to the root of the checkout to write docs/store/ into — your own clone"),
      product_id: z
        .string()
        .min(1)
        .optional()
        .describe("The product whose documents to export, by id — omit for this session's own."),
    },
    async ({ dir, product_id }): Promise<string | ToolContent[]> => {
      if (!path.isAbsolute(dir)) {
        throw new Error(`${dir} is not an absolute path — name the root of your checkout in full`);
      }
      const productId = product_id ?? product;
      if (!productId) throw new Error("name product_id — this surface has no product of its own");
      const row = await getProduct(productId);
      if (!row) throw new Error(`no product with id ${productId} — call list_products for the valid ids`);
      await requireRead(await callerFor(reader, product), await placeOf({ productId: row.id }), {
        what: `Exported ${row.name}'s documents`,
      });
      // A hub's own disk is never where a session names (`assertHostPath`): there the runner writes it.
      if (!onHub() && !(await stat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, ".git")).catch(() => null))) {
        throw new Error(`${dir} is not the root of a git checkout — name the clone you are landing from`);
      }
      const files = await exportDocs(row.name, await listDocsFor({ productId: row.id }), async (id) => {
        const doc = await getDoc(id);
        if (!doc) throw new Error(`document ${id} went while it was being exported — run export_docs again`);
        return doc.content;
      });
      const wrote = path.join(/*turbopackIgnore: true*/ dir, EXPORT_DIR);
      const summary = exportSummary(row.name, files, wrote);
      if (onHub()) return [{ type: "text", text: summary }, exportBlock({ dir, files })];
      await writeExport(dir, files);
      return summary;
    },
  );
}
