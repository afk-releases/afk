#!/usr/bin/env node
/**
 * Exports afk's documents about its own code from a board's store into
 * `docs/store/` (AFK-1047), over the board's HTTP API.
 *
 * The lander keeps main's copy in step itself (AFK-1463); a session wanting a
 * current copy in its own clone uses the `export_docs` harness tool (AFK-1194), which
 * reads the store as the session and works on a hub. This is the same export
 * (`src/lib/docs-export.ts`) for a board that answers without a sign-in: a
 * tier, or the Mac that hosts one.
 *
 *   node scripts/export-docs.mjs [--url http://127.0.0.1:2351] [--product afk]
 *
 * `--url` defaults to `AFK_URL`, then the deployed instance on :2350;
 * `--product` is a product's slug or id.
 */
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { exportDocs, writeExport } from "../src/lib/docs-export.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

const base = arg("url", process.env.AFK_URL || "http://127.0.0.1:2350").replace(/\/$/, "");
const wanted = arg("product", "afk");

async function get(path) {
  const res = await fetch(base + path);
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

const { clients } = await get("/api/clients");
const product = clients.flatMap((c) => c.products).find((p) => p.slug === wanted || p.id === wanted);
if (!product) throw new Error(`no product ${wanted} at ${base}`);

const { docs: listed } = await get(`/api/products/${product.id}/docs`);
const files = await exportDocs(product.name, listed, async (id) => (await get(`/api/docs/doc?id=${encodeURIComponent(id)}`)).doc.content);
const out = await writeExport(ROOT, files);

console.log(`exported ${files.length - 1} documents of ${product.name} to ${relative(ROOT, out)}/`);
