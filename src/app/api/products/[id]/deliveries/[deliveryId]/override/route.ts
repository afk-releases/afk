import { NextResponse } from "next/server";
import { recordDeliveryOverride } from "@/lib/store/bound/chains";
import { getDelivery, updateDelivery } from "@/lib/store/bound/deliveries";
import { getProduct } from "@/lib/store/bound/products";
import { asApprover, recordDecision } from "@/lib/approvals";
import { nudge } from "@/lib/live";
import { refreshKept } from "@/lib/releases-kept";
import { isUnreadMove, keptStepLines, stepTag } from "@/lib/releases-read";
import { macPerson } from "@/lib/people";
import { actorFrom } from "@/lib/actor";
import { loadRoleWorld } from "@/lib/roles";
import { outsideRequest } from "@/lib/request-note";
import { log } from "@/lib/log";
import type { RoleScope } from "@/lib/domain/jobs";
import { REASON_MAX, tooLongWords } from "@/lib/typed-bounds";
import { overrideJudgeMs, overrideReplyMs } from "@/lib/override-waits";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; deliveryId: string }> };

/**
 * The refusal where the step's judgement couldn't be read (AFK-9207): when
 * afk reads it again in whole seconds, rounded up, since the server's clock
 * zone isn't the reader's.
 */
function unreadRefusal(target: string, retryAt: string, now = Date.now()): string {
  const s = Math.max(1, Math.ceil((Date.parse(retryAt) - now) / 1000));
  return `${target}'s gates couldn't be read, so nothing was overridden. afk reads them again in ${s} second${s === 1 ? "" : "s"}: press Override again then`;
}

/**
 * Override one gate of a delivery's chain step (AFK-1002): a Production
 * approver lets this version past it on this target, mainly to advance a
 * soak early for a hotfix, and says why. Recorded on its own row, read as
 * evidence by the delivery's next look, and in the audit log. A skipped step
 * and the Ops policy's who-may-deliver are never overridden: neither is an
 * overridable line of the evidence. The line is judged as Install now judges
 * it (AFK-7175), so a gate Install now refuses on is never refused here as
 * met. Nothing is delivered here; the session delivers again, and its
 * confirming call reads the override.
 */
export async function POST(req: Request, { params }: Params) {
  const deadline = Date.now() + overrideReplyMs();
  const { id, deliveryId } = await params;
  const product = await getProduct(id);
  const delivery = await getDelivery(deliveryId);
  if (!product || !delivery || delivery.productId !== product.id) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { gate?: unknown; reason?: unknown };
  const gate = typeof body.gate === "string" ? body.gate : "";
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!reason) return NextResponse.json({ error: "say why the gate is overridden" }, { status: 400 });
  const long = tooLongWords(reason.length, REASON_MAX);
  if (long) return NextResponse.json({ error: long }, { status: 400 });
  const scope: RoleScope = { kind: "product", id: product.id };
  const world = await loadRoleWorld();
  const person = (await actorFrom(req)) ?? (world.hub ? null : await macPerson());
  const as = person ? asApprover(world, person.id, "production", scope) : null;
  if (!person || !as) return NextResponse.json({ error: "only a Production approver overrides a delivery's gate" }, { status: 403 });
  // The line as Install now judges it, from the same kept reading (AFK-7175); the delivery's record only where the step
  // couldn't be judged or the target is in no chain.
  const judged = await keptStepLines(product, delivery.target, delivery.version, overrideJudgeMs());
  if (judged === undefined) return NextResponse.json({ error: `${gate} on ${delivery.target} is still being judged, so nothing was overridden. Press Override again in a moment` }, { status: 409 });
  // A reading that failed lately is refused with when afk reads it again (AFK-9207), never judged from a record that may be stale.
  if (isUnreadMove(judged)) return NextResponse.json({ error: unreadRefusal(delivery.target, judged.unread) }, { status: 409 });
  const line = (judged?.length ? judged : delivery.evidence).find((e) => e.key === gate);
  if (!line) return NextResponse.json({ error: `${delivery.target}'s evidence has no gate ${gate}` }, { status: 400 });
  if (!line.overridable) return NextResponse.json({ error: `${line.label}: a skipped step is never overridden. Deliver it to the step before first` }, { status: 400 });
  if (line.met) return NextResponse.json({ error: `${line.label}: it is met already` }, { status: 409 });
  const override = await recordDeliveryOverride({ productId: product.id, target: delivery.target, version: delivery.version, gate, reason, by: person });
  // Shown on the delivery at once; its next look reads the override from its own row either way.
  await updateDelivery(delivery.id, {
    evidence: delivery.evidence.map((e) => (e.key === gate ? { ...e, met: true, override: { by: person.name, reason: override.reason, at: override.createdAt } } : e)),
  });
  await recordDecision({
    person,
    kind: "override",
    what: `overrode ${gate} for ${product.name} ${delivery.version.slice(0, 12)} on ${delivery.target}: ${reason}`,
    scope,
    as,
    world,
  });
  // Releases' kept judgement of this version on this target is dropped as the refresh starts, so no look serves the
  // old verdict as current, and read again (AFK-1672), then the rows holding it and Releases with them, and nothing
  // else (AFK-6102): the press waits for them until its deadline, so the page that pressed sees its own override judged
  // where the judging is quick, and otherwise answers with the override already written and the judging going on
  // behind it (AFK-4714), nudging Releases once it is in. Outside the request, so its statements are the server's own
  // (2.44).
  const judging = outsideRequest(() =>
    refreshKept(stepTag(product.id, delivery.target, delivery.version))
      .catch((e) => log.error("override", `${delivery.target}'s gates weren't judged again after ${gate}'s override: ${e instanceof Error ? e.message : String(e)}`))
      .finally(nudge),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([judging, new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, deadline - Date.now()))))]);
  clearTimeout(timer);
  return NextResponse.json({ override });
}
