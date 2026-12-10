import { NextResponse } from "next/server";
import { dismissEgressSuggestion } from "@/lib/store/bound/egress";
import { getProduct } from "@/lib/store/bound/products";
import type { AllowListSpec } from "@/lib/domain/delivery-chains";
import { allowListSpecSchema, entryProblem, normalHost, specOf } from "@/lib/gateway/allow-list";
import { allowListView } from "@/lib/gateway/allow-list-view";
import { environmentOfHost } from "@/lib/gateway/environment-token";
import { addEgressByPerson, setReadingCi } from "@/lib/held-settings";
import { actorFrom } from "@/lib/actor";
import { credentialVariables } from "@/lib/gateway/credential-variables";
import { WHY_MAX, tooLongWords } from "@/lib/typed-bounds";
import { stepsEgress } from "@/lib/steps-egress";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** A product's allow-list as its Settings card draws it (AFK-1006). */
export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "no such product" }, { status: 404 });
  return NextResponse.json(await allowListView(product));
}

/**
 * A person's change to it, a Guardrail approver's on a hub:
 * - `{ action: "add", host, port?, entry, why }`: waits for another Guardrail approver on a hub (202), written at once on a Mac;
 * - `{ action: "ci", on }`: Reading CI, on held like an addition, off at once;
 * - `{ action: "dismiss", host }`: a suggestion no longer offered.
 *
 * A proof's steps take `stepsEgress`'s two acts alone (AFK-13476).
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "no such product" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  // A proof's steps on staging's fixture board: a sealed entry of afk's own list, or the removal of one they added (AFK-13476).
  const steps = await stepsEgress(req, id, body);
  if (steps) return steps;
  const person = await actorFrom(req);
  const port = typeof body.port === "number" ? body.port : 443;
  const host = typeof body.host === "string" ? normalHost(body.host) : "";
  let out;
  if (body.action === "add") {
    const parsed = allowListSpecSchema.safeParse(body.entry);
    if (!parsed.success) return NextResponse.json({ error: "the entry is not one: mode, and rules or credentials only where inspected" }, { status: 400 });
    const spec = specOf(parsed.data as AllowListSpec);
    const problem = entryProblem(host, port, spec, await credentialVariables(product), await environmentOfHost(product, host));
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    const why = typeof body.why === "string" ? body.why.trim() : "";
    const long = tooLongWords(why.length, WHY_MAX);
    if (long) return NextResponse.json({ error: long }, { status: 400 });
    out = await addEgressByPerson(id, { host, port, spec, why }, person);
  } else if (body.action === "ci" && typeof body.on === "boolean") {
    out = await setReadingCi(id, body.on, person);
  } else if (body.action === "dismiss") {
    if (!(await dismissEgressSuggestion(id, host, person?.name ?? "afk"))) return NextResponse.json({ error: `${host} is not suggested` }, { status: 404 });
    out = { kind: "written" as const };
  } else {
    return NextResponse.json({ error: 'say the action: "add", "ci" or "dismiss"' }, { status: 400 });
  }
  if (out.kind === "error") return NextResponse.json({ error: out.error }, { status: out.status });
  if (out.kind === "held") return NextResponse.json({ ok: true, held: out.held }, { status: 202 });
  return NextResponse.json({ ok: true, ...(await allowListView(product)) });
}
