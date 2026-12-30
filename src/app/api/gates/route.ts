import { NextResponse } from "next/server";
import { refusal } from "@/lib/access";
import { getAmendment } from "@/lib/store/bound/amendments";
import { getTodo } from "@/lib/store/bound/products";
import { getDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { macPerson } from "@/lib/people";
import { actorFrom } from "@/lib/actor";
import { asApprover, gateState, groupOfCard, scopeLabel } from "@/lib/approvals";
import { keptRoleWorld } from "@/lib/roles";
import { questionScope, scopeOfSession } from "@/lib/scope-of";
import { liveSessions } from "@/lib/live-sessions";
import type { ApproverGroup } from "@/lib/domain/delivery-chains";
import type { RoleScope } from "@/lib/domain/jobs";
import type { DeferredQuestion } from "@/lib/domain/cards";
import { releaseWaitOf } from "@/lib/versions-read";
import type { ReleaseWait } from "@/lib/domain/releases";

export const dynamic = "force-dynamic";

/** A gate's group and scope, from its key, with the stored item a `card:` key names; null where it names no gate. */
async function gateOf(key: string): Promise<{ group: ApproverGroup; scope: RoleScope; item?: DeferredQuestion } | null> {
  const [kind, id, requestId] = key.split(":");
  if (kind === "card" && id) {
    const q = await getDeferredQuestion(id);
    const group = q?.card ? groupOfCard(q.card.tool, q.card.proposal) : null;
    return q && group ? { group, scope: questionScope(q), item: q } : null;
  }
  if (kind === "live" && id && requestId) {
    const pending = liveSessions.get(id)?.pendingPermission;
    const group = pending?.requestId === requestId ? groupOfCard(pending.toolName, pending.input) : null;
    const scope = await scopeOfSession(id);
    return group && scope ? { group, scope } : null;
  }
  if (kind === "amendment" && id) {
    const a = await getAmendment(id);
    return a ? { group: "policy", scope: { kind: "product", id: a.productId } } : null;
  }
  if (kind === "release") return { group: "production", scope: { kind: "all" } };
  // A click op's Approve (AFK-10219): its group, at its product.
  if (kind === "click-op" && id) {
    const t = await getTodo(id);
    return t?.clickOp ? { group: t.clickOp.approvers, scope: { kind: "product", id: t.productId } } : null;
  }
  return null;
}

/** Since when afk's next release has waited on the stored Delivery item a gate names (AFK-14846), where it has, and the release whose promotion it holds (AFK-15253). */
async function releaseWaitFor(item: DeferredQuestion | undefined): Promise<{ releaseSince?: string; releasePromotion?: NonNullable<ReleaseWait["promotion"]> }> {
  const wait = item ? await releaseWaitOf(item) : null;
  // An absent promotion is left out of the JSON.
  return wait ? { releaseSince: wait.since, releasePromotion: wait.promotion } : {};
}

/**
 * What an approval card says about its gate (AFK-1041, ADR 0079): its
 * approver group here and who is in it, how many approvals it needs and
 * who has given one, and whether the reader may approve it and as what,
 * which is the line saying how their approval is recorded. `key` is the
 * gate: `card:<question>`, `live:<session>:<request>`, `amendment:<id>`,
 * `release:<commit>`, `click-op:<todo>:<hash>`. 404 where it names no approval card.
 * A stored Delivery item that holds afk's next release says since when
 * (`releaseWaitOf`, AFK-14846), which only its pane in the Inbox draws.
 */
export async function GET(req: Request) {
  const key = new URL(req.url).searchParams.get("key") ?? "";
  const gate = await gateOf(key);
  if (!gate) return NextResponse.json({ error: "no approval by that key" }, { status: 404 });
  const refused = refusal(req, "read", gate.scope);
  if (refused) return refused;
  const world = await keptRoleWorld();
  const reader = (await actorFrom(req)) ?? (world.hub ? null : await macPerson());
  const as = reader ? asApprover(world, reader.id, gate.group, gate.scope) : null;
  const state = await gateState(key, gate.group, gate.scope, world);
  return NextResponse.json({
    ...state,
    ...(await releaseWaitFor(gate.item)),
    hub: world.hub,
    scope: await scopeLabel(gate.scope),
    you: reader ? { id: reader.id, name: reader.name, as, approved: state.approvals.some((a) => a.person?.id === reader.id) } : null,
  });
}
