import { NextResponse } from "next/server";
import { refusal } from "@/lib/access";
import { type AlertSourceEntry, type AlertSourceKind } from "@/lib/store/alert-poll";
import { listAlertSources, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { getProduct } from "@/lib/store/bound/products";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";
import { platformOpsWorld, readOpsPolicy } from "@/lib/ops-wakes";

export const dynamic = "force-dynamic";

const KINDS: AlertSourceKind[] = ["grafana", "healthchecks", "uptimerobot"];

/**
 * The alert poll's source config (AFK-350) — a route, not a screen control:
 * the party entering this is the ops manager, which needs a route and later an MCP tool, not a
 * click-to-edit control nobody but a human would use. Structured rather
 * than the Ops policy's prose (see migration 40) — credentials never live here,
 * only what to poll and an optional filter.
 *
 * `?product=<id>` names one product's: the parameter the gate checks
 * (AFK-1156), never another of the route's own. Naming none is every
 * product's, which is All clients'.
 */
export const GET = readRoute(async (req: Request) => {
  const productId = new URL(req.url).searchParams.get("product") || undefined;
  return NextResponse.json({ sources: await listAlertSources(productId) });
});

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "a JSON body is required" }, { status: 400 });
  }
  const { productId, kind, label, baseUrl, filter, enabled, place } = body as Record<string, unknown>;

  if (typeof productId !== "string" || !productId.trim()) {
    return NextResponse.json({ error: "productId is required" }, { status: 400 });
  }
  // A product's alert sources are its Admin's (AFK-1039).
  const refused = refusal(req, "admin", { kind: "product", id: productId });
  if (refused) return refused;
  if (!await getProduct(productId)) {
    return NextResponse.json({ error: `no product ${productId}` }, { status: 400 });
  }
  if (typeof kind !== "string" || !KINDS.includes(kind as AlertSourceKind)) {
    return NextResponse.json({ error: `kind must be one of ${KINDS.join(", ")}` }, { status: 400 });
  }
  if (typeof label !== "string" || !label.trim()) {
    return NextResponse.json({ error: "label is required" }, { status: 400 });
  }
  if (baseUrl !== undefined && baseUrl !== null && typeof baseUrl !== "string") {
    return NextResponse.json({ error: "baseUrl must be a string" }, { status: 400 });
  }
  if (filter !== undefined && filter !== null && typeof filter !== "string") {
    return NextResponse.json({ error: "filter must be a string" }, { status: 400 });
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
  }
  if (place !== undefined && place !== null && typeof place !== "string") {
    return NextResponse.json({ error: "place must be a string" }, { status: 400 });
  }
  // The place a source watches is one the accepted Ops policy serves (AFK-2877).
  if (typeof place === "string") {
    const policy = await readOpsPolicy(productId, platformOpsWorld);
    const serves = policy.status === "accepted" ? (policy.schedule?.serves ?? []) : [];
    if (!serves.includes(place)) {
      return NextResponse.json({ error: `${place} isn't a place the accepted Ops policy serves` }, { status: 400 });
    }
  }

  const entry: AlertSourceEntry = {
    productId,
    kind: kind as AlertSourceKind,
    label,
    baseUrl: baseUrl as string | null | undefined,
    filter: filter as string | null | undefined,
    enabled: enabled as boolean | undefined,
    place: place as string | null | undefined,
  };
  const source = await upsertAlertSource(entry);
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, `product:${productId}`, "alert-source", {
    kind: entry.kind,
    label: entry.label,
    baseUrl: entry.baseUrl,
    filter: entry.filter,
    enabled: entry.enabled,
    place: entry.place,
  });
  return NextResponse.json({ source });
}
