import { NextResponse } from "next/server";
import { acceptedAmendmentFor, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { designManifestsOf } from "@/lib/store/bound/designs";
import { getDoc } from "@/lib/store/bound/docs";
import { getEpic } from "@/lib/store/bound/epics";
import { getProduct, getTodo } from "@/lib/store/bound/products";
import { getProposal } from "@/lib/store/bound/proposals";
import { applyAmendment } from "@/lib/amendments";
import { applyEdit } from "@/lib/apply-edit";
import { architectureDoc } from "@/lib/architect";
import type { Proposal, ProposalArchitecture } from "@/lib/domain/activity";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; proposalId: string }> };

/**
 * The Architecture change a proposal carries, where it carries one and the
 * product's architect is on: while it waits, the accepted document and
 * what Accept would write, as an Architecture change's own pane reads them;
 * once accepted, the document as it stands and as it read before, the edit
 * undone. Null on a product whose architect is off, as though it carried none.
 */
async function architectureOf(proposal: Proposal): Promise<ProposalArchitecture | null> {
  if (!proposal.architectureTrustTodoId) return null;
  const [product, trust] = await Promise.all([getProduct(proposal.productId), getTodo(proposal.architectureTrustTodoId)]);
  if (!product?.rolesOn.includes("architect") || !trust) return null;
  const head = { ref: trust.ref, title: trust.title };
  const pending = await pendingAmendmentFor(trust.id);
  if (pending) {
    const after = await applyAmendment(proposal.productId, pending, "architect");
    const before = "error" in after ? null : await getDoc(after.docId);
    return { trust: head, state: "pending", views: before && !("error" in after) ? { before: before.content, after: after.content } : null };
  }
  const accepted = await acceptedAmendmentFor(trust.id);
  if (accepted && proposal.state === "accepted") {
    const doc = await architectureDoc(proposal.productId);
    let views: ProposalArchitecture["views"] = null;
    if (doc) {
      try {
        views = { before: applyEdit(doc.content, accepted.newString, accepted.oldString, accepted.replaceAll), after: doc.content };
      } catch {
        // Edited again since: the edit no longer undoes cleanly, so only the line says it was accepted.
      }
    }
    return { trust: head, state: "accepted", views };
  }
  return { trust: head, state: "settled", views: null };
}

/**
 * A proposal's Inbox pane (AFK-1951): its record, each version's boards from
 * its design, the epic it led to, and the Architecture change it carries
 * (AFK-2432). The Inbox row carries only what it draws; the pane reads the
 * rest here when it opens, every version's manifest in one statement, and
 * remembered until the store changes.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id, proposalId } = await params;
  const proposal = await getProposal(proposalId);
  if (!proposal || proposal.productId !== id) return NextResponse.json({ error: "no such proposal on this product" }, { status: 404 });
  // The architect's own proposal has no design (AFK-2434), so no boards.
  const manifests: Awaited<ReturnType<typeof designManifestsOf>> = proposal.designId
    ? await designManifestsOf(proposal.designId, proposal.versions.map((v) => v.version))
    : new Map();
  const boards = Object.fromEntries(
    proposal.versions.map((v) => [v.version, (manifests.get(v.version)?.boards ?? []).map((b) => ({ file: b.file, title: b.title, frame: b.frame }))]),
  );
  const epic = proposal.epicId ? await getEpic(proposal.epicId) : null;
  const architecture = await architectureOf(proposal);
  return NextResponse.json({ proposal, boards, epic: epic ? { ref: epic.ref, title: epic.title } : null, architecture });
}, { memo: true });
