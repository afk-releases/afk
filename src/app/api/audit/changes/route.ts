import { createReadStream } from "node:fs";
import { Readable, pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { exportName, monthWindow } from "@/lib/audit";
import { asRoleAt, recordDecisionOrThrow } from "@/lib/approvals";
import { readyRecord, recordBuildsOf, startRecordBuild } from "@/lib/change-record-builds";
import { changesExporter } from "@/lib/changes-exporter";
import { CHANGE_RECORD_CSP } from "@/lib/change-record-html";
import { loadRoleWorld } from "@/lib/roles";
import type { RoleScope } from "@/lib/domain/jobs";
import type { Product } from "@/lib/domain/products";

export const dynamic = "force-dynamic";

/**
 * The record of changes (AFK-3776): every change a product landed or
 * delivered in a month, joined to its todo, decisions, checks, Verify,
 * release Verify and deliveries (`change-record.ts`), through afk's
 * redaction rules as every read of the record is. Only an Admin of the
 * product asks for it, lists it or takes it, never a machine.
 *
 * A month of afk's changes takes longer to build than the door holds a
 * request (AFK-5444), so it is built behind the ask
 * (`change-record-builds.ts`):
 *
 * - `POST ?product=&month=YYYY-MM&format=json|html` starts the build and
 *   answers 202 with it, at once.
 * - `GET ?product=` lists the asker's build for the product: its step in
 *   words while it runs, why it failed, or that it is ready.
 *   It reads this server's memory, which no memo's vector sees, so it reads
 *   it afresh on every nudge, with no memo.
 * - `GET ?product=&export=<id>` takes a ready build as a file to download:
 *   the stored file is gunzipped on the way out, and Next's compression
 *   gzips it once for a reader that takes gzip (AFK-14947), since Next drops
 *   a route's own Content-Encoding. Taking it is recorded first, as an
 *   Exports decision: where that record can't be written, nothing is sent.
 *   A build nobody takes records nothing, so it never reads as exported.
 */

async function exporter(req: Request, q: URLSearchParams) {
  const product = await getProduct(q.get("product") ?? "");
  if (!product) return { refused: NextResponse.json({ error: "name a product: the record of changes is a product's" }, { status: 400 }) };
  const exporter = await changesExporter(req, product.id, product.name);
  if ("refused" in exporter) return exporter;
  return { product, person: exporter.person };
}

export async function POST(req: Request) {
  const q = new URL(req.url).searchParams;
  const format = q.get("format");
  if (format !== "json" && format !== "html") return NextResponse.json({ error: "format is json or html" }, { status: 400 });
  const who = await exporter(req, q);
  if ("refused" in who) return who.refused;
  const { product, person } = who;
  const world = await loadRoleWorld();
  const window = monthWindow(q.get("month"));
  const as = asRoleAt(world, person.id, { kind: "product", id: product.id });
  const build = startRecordBuild({
    personId: person.id,
    product,
    window,
    takenBy: { name: person.name, as: as.asRole, source: as.asSource },
    format,
    name: exportName(product.name, window.month, format, "changes"),
  });
  return NextResponse.json({ build }, { status: 202 });
}

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const who = await exporter(req, q);
  if ("refused" in who) return who.refused;
  const { product, person } = who;
  const id = q.get("export");
  if (id) return take(product, person, id);
  // A tab of the release before links straight to the file, which a month of afk's changes can't be built inside (AFK-5444).
  if (q.get("format")) return NextResponse.json({ error: "The record of changes is built before it downloads now: reload Audit and ask for it again." }, { status: 400 });
  return NextResponse.json({ builds: recordBuildsOf(person.id, product.id) });
}

async function take(product: Product, person: { id: string; name: string }, id: string): Promise<Response> {
  const ready = readyRecord(person.id, product.id, id);
  if (!ready) return NextResponse.json({ error: "That record of changes isn't ready, or has gone: ask for it again on Audit." }, { status: 404 });
  const scope: RoleScope = { kind: "product", id: product.id };
  const world = await loadRoleWorld();
  const as = asRoleAt(world, person.id, scope);
  await recordDecisionOrThrow({ person, kind: "export", what: `Exported ${product.name}'s record of changes for ${ready.month} as ${ready.format.toUpperCase()}`, scope, as, world });
  const headers: Record<string, string> = {
    "Content-Type": ready.format === "html" ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "Content-Disposition": `attachment; filename="${ready.name}"`,
  };
  if (ready.format === "html") headers["Content-Security-Policy"] = CHANGE_RECORD_CSP;
  // pipeline passes a read or gunzip error on, so the reader sees a break rather than a file that ends early.
  const body = pipeline(createReadStream(/*turbopackIgnore: true*/ ready.file), createGunzip(), () => {});
  return new Response(Readable.toWeb(body) as ReadableStream, { headers });
}
