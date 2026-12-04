import { NextResponse } from "next/server";
import { getProduct, getProductRepo, updateProductRepo } from "@/lib/store/bound/products";
import { pushBranchRefusal, releaseBranchRefusal } from "@/lib/releases";
import { heldBesidePullRequestsWords } from "@/lib/store/products";
import { besidePullRequestsWords, CHECKS_BY_REBASE, pullRequestsRefusal, sameMode } from "@/lib/pull-requests/setting";
import type { PullRequestMode } from "@/lib/domain/products";
import { noteSettingWrite } from "@/lib/people";
import { switchOnLanderRoles } from "@/lib/lander-roles";
import { kickOffArchitect } from "@/lib/architect";
import { refreshWorkspaceCounts } from "@/lib/product-workspace";
import { stepsRepoRefusal } from "@/lib/person-only";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The repo fields with a UI affordance: how work lands in it, toggled from
 * the chip on the repo row — the PR gate, and whether a session pushes what
 * it fast-forwards. Adding, renaming, moving and archiving a repo are a
 * session's (add_repo, rename_repo, move_repo, archive_repo): fifteen days
 * of the UI usage record found nobody pressing them (TODO-73).
 *
 * Any one may be sent alone; what isn't sent is left as it is, so the flips
 * are independent requests and none carries another's stale value back. The
 * store refuses to gate a repo with no remote and the switch is disabled in
 * that case, so that only fires against a stale page.
 *
 * A proof's steps on staging's fixture board reach it for the toolchain
 * alone (`stepsRepoRefusal`, AFK-12862).
 *
 * Switching a product's first lander on switches its lander roles on too
 * (`switchOnLanderRoles`, AFK-3330): the tech lead, which owns what a
 * landing is held to.
 */
export async function PATCH(req: Request, { params }: Params) {
  const body = await req.json();
  // A proof's steps switch the toolchain alone (AFK-12862).
  return stepsRepoRefusal(req, body) ?? patchRepo(req, (await params).id, body);
}

/** The repo's settings as the request names them, by anyone but a proof's steps sending more than its toolchain. */
async function patchRepo(req: Request, id: string, body: Record<string, unknown>) {
  if (!await getProduct(id)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const autoPush = typeof body.autoPush === "boolean" ? body.autoPush : undefined;
  const lander = typeof body.lander === "boolean" ? body.lander : undefined;
  const toolchain = typeof body.toolchain === "boolean" ? body.toolchain : undefined;
  const dco = typeof body.dco === "boolean" ? body.dco : undefined;
  const isPublic = typeof body.public === "boolean" ? body.public : undefined;
  // '' or null turns a release branch off (AFK-1060).
  const releaseBranch = typeof body.releaseBranch === "string" ? body.releaseBranch.trim() || null : body.releaseBranch === null ? null : undefined;
  // And a push branch (AFK-10294), written at once: the route takes only an Admin of the product, whose Accept a session's card asks for.
  const pushBranch = typeof body.pushBranch === "string" ? body.pushBranch.trim() || null : body.pushBranch === null ? null : undefined;
  // And how it lands through pull requests (AFK-10411): an object, its parts defaulted, or null or false to land straight onto main again.
  const raw = body.pullRequests as unknown;
  const pullRequests: PullRequestMode | null | undefined =
    raw === null || raw === false
      ? null
      : raw && typeof raw === "object"
        ? ({ merge: (raw as { merge?: unknown }).merge ?? CHECKS_BY_REBASE.merge, method: (raw as { method?: unknown }).method ?? CHECKS_BY_REBASE.method } as PullRequestMode)
        : undefined;
  if (
    typeof body.name !== "string" ||
    (autoPush === undefined && lander === undefined && toolchain === undefined && dco === undefined && isPublic === undefined && releaseBranch === undefined && pushBranch === undefined && pullRequests === undefined)
  ) {
    return NextResponse.json(
      { error: "name and one of autoPush / lander / toolchain / dco / public / releaseBranch / pushBranch / pullRequests are required" },
      { status: 400 },
    );
  }
  if (releaseBranch && pushBranch) return NextResponse.json({ error: "a repo takes a release branch or a push branch, never both" }, { status: 400 });
  if (pullRequests && (releaseBranch || pushBranch)) return NextResponse.json({ error: besidePullRequestsWords(body.name) }, { status: 400 });
  // Nor a held push beside the mode (AFK-10411), whichever comes second.
  if (autoPush === false && (pullRequests !== undefined ? pullRequests : (await getProductRepo(id, body.name))?.pullRequests)) {
    return NextResponse.json({ error: heldBesidePullRequestsWords(body.name) }, { status: 400 });
  }
  try {
    if (releaseBranch || pushBranch) {
      const before = await getProductRepo(id, body.name);
      if (!before) return NextResponse.json({ error: "no such repo" }, { status: 404 });
      const refused = releaseBranch ? await releaseBranchRefusal(before, releaseBranch) : await pushBranchRefusal(before, pushBranch!);
      if (refused) return NextResponse.json({ error: refused }, { status: 400 });
    }
    if (pullRequests) {
      const before = await getProductRepo(id, body.name);
      if (!before) return NextResponse.json({ error: "no such repo" }, { status: 404 });
      const refused = sameMode(before.pullRequests, pullRequests) ? null : await pullRequestsRefusal((await getProduct(id))!, before, pullRequests);
      if (refused) return NextResponse.json({ error: refused }, { status: 400 });
    }
    const wasLanding = lander ? (await getProductRepo(id, body.name))?.lander : undefined;
    const repo = await updateProductRepo(id, body.name, { autoPush, lander, toolchain, dco, public: isPublic, releaseBranch, pushBranch, pullRequests });
    if (!repo) return NextResponse.json({ error: "no such repo" }, { status: 404 });
    if (lander && !wasLanding) await switchOnLanderRoles(id, [repo.name], kickOffArchitect);
    // A hold switched changes which repos the kept unpushed counts read (AFK-2962): read them again before answering.
    if (autoPush !== undefined || pushBranch !== undefined) await refreshWorkspaceCounts(id);
    // Who changed it (AFK-1036).
    await noteSettingWrite(req, `product:${id}`, "product.repo.update", { name: body.name, autoPush, lander, toolchain, dco, public: isPublic, releaseBranch, pushBranch, pullRequests });
    return NextResponse.json({ repo });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 400 },
    );
  }
}
