import { NextResponse } from "next/server";
import { getArchitectState, setArchitectInterval } from "@/lib/store/bound/architect";
import { getProduct } from "@/lib/store/bound/products";
import { architectureDoc, mainWhenFiled, openArchitectureChanges, runArchitectCheck } from "@/lib/architect";
import { checkLanesByHand, runPairCheck } from "@/lib/architect-lane";
import { relationshipViewsOf } from "@/lib/relationships";
import { sightFrom } from "@/lib/access";
import { seesProduct } from "@/lib/sight";
import { openFirstDraft } from "@/lib/open-first-draft";
import { liveRoles } from "@/lib/role-sessions";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";
import { ARCHITECT_CHECK_DAYS } from "@/lib/store/architect";
import type { ArchitectPayload } from "@/lib/domain/sessions";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The architect's page on this product (AFK-2427): its Architecture,
 * accepted or not, what of its waits on the user (its first drawing and each
 * Architecture change, each an Inbox item), and the
 * weekly check's interval and last finding, and what it gives other
 * products and uses from them (AFK-2428).
 *
 * Not memoised: whether the architect is live is read off the live
 * sessions, which `liveFingerprint` doesn't see. Its other reads are a
 * handful of rows on one product, and while a first drawing waits, main's
 * commit when it was filed, which git answers once per draft and is kept
 * (`mainWhenFiled`).
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const [doc, state, changes, live, relationships, first] = await Promise.all([
    architectureDoc(id),
    getArchitectState(id),
    openArchitectureChanges(id),
    liveRoles.liveRoleOf(id, "architect"),
    relationshipViewsOf(id),
    openFirstDraft(id, "architect"),
  ]);
  const sight = sightFrom(req);
  // Its first drawing is read from the store (AFK-3547): an Inbox item on its trust todo, never a live card.
  // While it waits it is reviewed here (AFK-3549): what the architect said it read and found, and main when it was filed.
  const answered = first ? first.amendment.outcome !== null : false;
  const read = first && !answered ? await mainWhenFiled(product, first.amendment.id, first.amendment.createdAt) : [];
  const baseline = first
    ? { item: `amendment:${first.amendment.id}`, ref: first.trust.ref, content: first.amendment.newString, at: first.amendment.createdAt, answered, why: first.trust.body ?? "", repos: product.repos.length, read }
    : null;
  const payload: ArchitectPayload = {
    doc,
    baseline,
    changes,
    checkIntervalDays: state?.checkIntervalDays ?? ARCHITECT_CHECK_DAYS,
    checkedAt: state?.checkedAt ?? null,
    drift: state?.drift ?? null,
    kickedOffAt: state?.kickedOffAt ?? null,
    live: !!live,
    // A person sees a relationship only where they read both its products (AFK-2428).
    relationships: relationships.filter((r) => seesProduct(sight, r.providerId) && seesProduct(sight, r.consumerId)),
    lane: state?.lane ?? null,
    pairs: state?.pairs ?? [],
  };
  return NextResponse.json(payload);
});

/** The weekly check's interval, in whole days (1 to 365): a setting of the product's. */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getProduct(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await req.json();
  const days = body.checkIntervalDays;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) {
    return NextResponse.json({ error: "checkIntervalDays must be a whole number of days from 1 to 365" }, { status: 400 });
  }
  const state = await setArchitectInterval(id, days);
  await noteSettingWrite(req, `product:${id}`, "product.architectCheckIntervalDays", { days });
  return NextResponse.json({ checkIntervalDays: state.checkIntervalDays });
}

/**
 * Check now: the weekly check by hand, a person's act, so it wakes the
 * architect on the integration tier too where it finds drift. It reads the
 * lane of every repo with a lander, and the repo pairs, by hand too
 * (AFK-2434).
 */
export async function POST(_req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const now = new Date();
  const result = await runArchitectCheck(id, now, { byHand: true });
  if (!result.ran) return NextResponse.json({ error: result.why }, { status: 409 });
  const lanes = await checkLanesByHand(product, now);
  const pairs = await runPairCheck(id);
  return NextResponse.json({ ...result, lanes, pairs });
}
