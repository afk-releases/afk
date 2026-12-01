import { NextResponse } from "next/server";
import { countDecisions, decidersOf, listDecisions, type DecisionFilter } from "@/lib/store/bound/audit";
import { AUDIT_PAGE } from "@/lib/domain/delivery-chains";
import { AUDIT_KINDS, AUDIT_SHOWN, auditCsvHead, auditCsvLines, auditRow, exportName, monthWindow } from "@/lib/audit";
import type { AuditKind } from "@/lib/domain/delivery-chains";
import { scopeLabel } from "@/lib/approvals";
import { mayExportChanges } from "@/lib/changes-exporter";

export const dynamic = "force-dynamic";

/**
 * Audit's rows at a scope (AFK-1041): `product=` or `client=` as the page's
 * scope names it (a client's include its products'), else All clients; cut
 * by `person=`, `kind=` and `month=YYYY-MM` (this month by default). With
 * `format=csv` or `format=json`, every decision the cut holds as a file to
 * download, streamed a page of AUDIT_PAGE at a time: the Export, which holds
 * the newest AUDIT_SHOWN the page shows and every one past them (AFK-8984). `changes` says whether the
 * reader may take the record of changes here (AFK-3776): at a product's
 * scope, as its Admin.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const productId = q.get("product");
  const clientId = productId ? null : q.get("client");
  const kind = AUDIT_KINDS.includes(q.get("kind") as AuditKind) ? (q.get("kind") as AuditKind) : null;
  const personId = q.get("person") || null;
  const window = monthWindow(q.get("month"));
  const scope = productId ? { kind: "product" as const, id: productId } : clientId ? { kind: "client" as const, id: clientId } : { kind: "all" as const };
  const filter = { productId, clientId, personId, kind, since: window.since, until: window.until };
  const name = await scopeLabel(scope);
  const format = q.get("format");
  if (format === "csv" || format === "json") return exported(filter, name, window.month, format);
  const month = { productId, clientId, since: window.since, until: window.until };
  // The page shows the newest AUDIT_SHOWN and says how many the filter holds; the export holds them all (AFK-8984).
  const [decisions, matching, total, people] = await Promise.all([listDecisions({ ...filter, limit: AUDIT_SHOWN }), countDecisions(filter), countDecisions(month), decidersOf(month)]);
  const rows = decisions.map(auditRow);
  const changes = scope.kind === "product" && mayExportChanges(req, scope.id);
  return NextResponse.json({ scope: name, month: window.month, total, matching, changes, rows, people });
}

/**
 * Every decision the filter holds, as a file, newest first: read a page of
 * `AUDIT_PAGE` at a time and streamed as each is read (AFK-8984), so an
 * export for an auditor holds the whole month whatever its size, and the
 * server holds one page.
 */
function exported(filter: DecisionFilter, scope: string, month: string, format: "csv" | "json"): Response {
  const encoder = new TextEncoder();
  let after: DecisionFilter["after"] = null;
  let first = true;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const page = await listDecisions({ ...filter, limit: AUDIT_PAGE, after });
      const rows = page.map(auditRow);
      let text = "";
      if (format === "csv") text = (first ? auditCsvHead() : "") + auditCsvLines(rows);
      else text = (first ? `{\n  "scope": ${JSON.stringify(scope)},\n  "month": ${JSON.stringify(month)},\n  "rows": [` : "") + rows.map((r, i) => `${first && i === 0 ? "" : ","}\n    ${JSON.stringify(r)}`).join("");
      first = false;
      if (page.length < AUDIT_PAGE) {
        if (format === "json") text += "\n  ]\n}\n";
        controller.enqueue(encoder.encode(text));
        controller.close();
        return;
      }
      after = { at: page.at(-1)!.at, id: page.at(-1)!.id };
      controller.enqueue(encoder.encode(text));
    },
  });
  const type = format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8";
  return new Response(stream, { headers: { "Content-Type": type, "Content-Disposition": `attachment; filename="${exportName(scope, month, format)}"` } });
}
