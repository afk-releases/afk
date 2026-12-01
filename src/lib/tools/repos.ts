import { callerFor, placeOf, requireEdit } from "../reach";
import { z } from "zod";
import { addProductRepo, archiveProductRepo, relocateRepo, syncRepoOrigin } from "../product-workspace";
import { listDeliveryTargets } from "../store/bound/deliveries";
import { getProductRepo, updateProductRepo } from "../store/bound/products";
import { carryLandUses, landUseMove } from "../connections/app-claims";
import { pushBranchRefusal, releaseBranchRefusal } from "../releases";
import { heldBesidePullRequestsWords } from "../store/products";
import { besidePullRequestsWords, CHECKS_BY_REBASE, modeWords, pullRequestsRefusal, sameMode } from "../pull-requests/setting";
import type { PullRequestMode } from "../domain/products";
import { repoDirName } from "../repo-path";
import type { ApproveDeliveryCard, Channels, PullRequestsProposal, PushBranchProposal, ReleaseBranchProposal, RemoteProposal, RepoGuardsProposal, Seat } from "../session-channels";
import { guardOf, loosenedGuards } from "../repo-guards";
import { refuseFencedRemote } from "../fence";
import { switchOnLanderRoles } from "../lander-roles";
import { kickOffArchitect } from "../architect";
import type { CardVerdict } from "../stored-card";
import { requireProduct } from "./product";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * Moving and renaming a repo (AFK-18), for the two surfaces that reshape a
 * product: a product session, which acts on its own repos, and a client
 * session, which does portfolio work — splitting one product into two is
 * where a move is usually wanted — and so names the source product.
 *
 * `productId` fixes the source when given; without it the tools take a
 * `product_id`. `sessionId` is the caller, which the live-session refusal
 * leaves out: its cwd is a container, not the checkout being moved.
 */
export function repoRelocationTools(opts: {
  productId?: string;
  sessionId?: string | null;
}): HarnessTool[] {
  const source: { product_id?: z.ZodString } = opts.productId
    ? {}
    : {
        product_id: z
          .string()
          .min(1)
          .describe("The product the repo is in now — an id from list_products"),
      };
  const sourceOf = (args: { product_id?: string }) => opts.productId ?? args.product_id!;
  const exceptSessionId = opts.sessionId ?? undefined;
  const own = opts.productId ? "one of this product's repos" : "a product's repo";
  const shared =
    "The checkout moves with the row — the directory path comes from the product and the repo name, so the checkout cannot be left behind — and a repo with no checkout moves as a row alone. Its bare repo on afk's remote moves too, so main and every `s/` branch answer at the new address and the old address answers 404: a clone holding the old one runs `git remote set-url origin` with the new address, and a bare already at the new address refuses the move. Refused while any other session is live on the repo's product, since those sessions work in worktrees linked to this checkout; retry once they have ended.";

  return [
    defTool(
      "move_repo",
      `Move ${own} into another product this session may edit — how a product that has grown into two is split. The remote, landing gate and architecture stamp all move with the repo. Todos and documents stay where they are. ${shared} The last repo in use on a product cannot move. Pass name to rename the repo on the way; a name the target already has makes that necessary.`,
      {
        ...source,
        repo: z.string().min(1).max(64).describe("The repo's name, as add_repo set it"),
        to_product_id: z.string().min(1).describe("The product to move it into — an id from list_products"),
        name: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("A new name in the target; omit to keep the current one"),
      },
      async (input) => {
        const args = input as { product_id?: string; repo: string; to_product_id: string; name?: string };
        const to = { productId: args.to_product_id, name: args.name };
        // Moving code between products is a write on both (AFK-993).
        const who = await callerFor(opts.sessionId, opts.productId);
        await requireEdit(who, await placeOf({ productId: sourceOf(args) }), { what: `Moved repo ${args.repo}` });
        await requireEdit(who, await placeOf({ productId: args.to_product_id }), { what: `Moved repo ${args.repo}` });
        const result = await relocateRepo(sourceOf(args), args.repo, to, { exceptSessionId });
        return JSON.stringify({
          name: result.repo.name,
          productId: result.repo.productId,
          localPath: result.repo.localPath,
          cloned: result.repo.cloned,
        });
      },
    ),
    defTool(
      "rename_repo",
      `Rename ${own} — the name is the directory and what every repo tool addresses the repo by, so renaming moves the checkout inside the workspace too. ${shared}`,
      {
        ...source,
        repo: z.string().min(1).max(64).describe("The repo's name, as add_repo set it"),
        name: z.string().min(1).max(64).describe("The new name"),
      },
      async (input) => {
        const args = input as { product_id?: string; repo: string; name: string };
        const result = await relocateRepo(
          sourceOf(args),
          args.repo,
          { name: args.name },
          { exceptSessionId },
        );
        return JSON.stringify({
          name: result.repo.name,
          localPath: result.repo.localPath,
          cloned: result.repo.cloned,
        });
      },
    ),
  ];
}

/**
 * Put a repo's remote, its release branch or its push branch to the user
 * before anything writes it. The remote is where the lander pushes main, so a
 * session that could move it unasked could send the product's main anywhere
 * from afk's server (AFK-1308). Setting the release branch puts main behind a
 * person's review on the record, and clearing it lets deliveries take commits
 * the record's main never reviewed (AFK-1514). Setting the push branch can
 * write a branch that means something to the client's own CI, and clearing it
 * lets afk write the record's main again (AFK-10294). Their yes's verdict, with the
 * remote re-read, for `writeHeld` to spend in the write; otherwise what the
 * call returns.
 */
async function parkRepoWrite(
  productId: string,
  approveDelivery: ApproveDeliveryCard | undefined,
  kind: "remote" | "release-branch" | "push-branch",
  repo: string,
  current: string | null,
  proposed: string | null,
): Promise<string | CardVerdict> {
  const what = kind === "remote" ? "remote" : kind === "release-branch" ? "release branch" : "push branch";
  if (!approveDelivery) {
    throw new Error(`a repo's ${what} is set, moved or cleared only when the user accepts it on a card, and this surface has no card to raise — nothing was written`);
  }
  const product = await requireProduct(productId);
  // The land use of afk's App that names the repo moves with it (AFK-9812), as the opt-in did (AFK-1045).
  const optIn = kind === "remote" ? await landUseMove(product, current, proposed) : null;
  // A landing pushes main to the push branch at the new remote (AFK-10294), so the card says so.
  const was = kind === "remote" ? await getProductRepo(productId, repo) : null;
  const pushBranch = was?.pushBranch;
  // And where it lands through pull requests (AFK-10411), that a landing opens one there.
  const pullRequests = !!was?.pullRequests;
  const card: RemoteProposal | ReleaseBranchProposal | PushBranchProposal = {
    kind,
    action: current === null ? "set" : proposed === null ? "remove" : "change",
    product: product.name,
    repo,
    current,
    proposed,
    ...(optIn ? { optIn } : {}),
    ...(pushBranch ? { pushBranch } : {}),
    ...(pullRequests ? { pullRequests: true as const } : {}),
  };
  const verdict = await approveDelivery(card);
  // Stored for a user not in the turn (AFK-891): the call returns that, and nothing is written.
  if (verdict.stored) return verdict.stored;
  if (!verdict.approved) {
    return JSON.stringify({ approved: false, ...(verdict.reason ? { reason: verdict.reason } : {}), note: kind === "remote" ? "The user declined. Nothing was written, and the checkout's origin is as it was." : kind === "push-branch" ? `The user declined. Nothing was written, and afk pushes ${repo} to ${current ?? "its main"} as before.` : "The user declined. Nothing was written." });
  }
  // A read that throws puts a held Accept back, as `writeHeld` does after this.
  const after = await getProductRepo(productId, repo).catch(async (e: unknown) => {
    await verdict.held?.release();
    throw e;
  });
  const now = (kind === "remote" ? after?.remoteUrl : kind === "release-branch" ? after?.releaseBranch : after?.pushBranch)?.trim() || null;
  if (now !== current) {
    await verdict.held?.void();
    throw new Error(`${repo}'s ${what} changed while the card was open, so what was accepted is not what would be written; nothing was written — propose again`);
  }
  return verdict;
};

/**
 * Put a repo's pull-request mode to the user before anything writes it
 * (AFK-10411), as its push branch is: setting it has the client's rules
 * decide each merge on GitHub, and clearing it has afk push main there
 * again. The Security standard keeps it an Admin's act (AFK-10392). Their
 * yes's verdict, with the mode re-read, for `writeHeld` to spend in the
 * write; otherwise what the call returns.
 */
async function parkPullRequestsWrite(
  productId: string,
  approveDelivery: ApproveDeliveryCard | undefined,
  repo: string,
  current: PullRequestMode | null,
  proposed: PullRequestMode | null,
): Promise<string | CardVerdict> {
  if (!approveDelivery) {
    throw new Error("how a repo lands through pull requests is set, changed or cleared only when an Admin accepts it on a card, and this surface has no card to raise — nothing was written");
  }
  const product = await requireProduct(productId);
  const card: PullRequestsProposal = {
    kind: "pull-requests",
    action: current === null ? "set" : proposed === null ? "remove" : "change",
    product: product.name,
    repo,
    current: modeWords(current),
    proposed: modeWords(proposed),
    ...(proposed ? { method: proposed.method, merge: proposed.merge } : {}),
  };
  const verdict = await approveDelivery(card);
  if (verdict.stored) return verdict.stored;
  if (!verdict.approved) {
    return JSON.stringify({ approved: false, ...(verdict.reason ? { reason: verdict.reason } : {}), note: `The user declined. Nothing was written, and ${repo} lands as it did.` });
  }
  const after = await getProductRepo(productId, repo).catch(async (e: unknown) => {
    await verdict.held?.release();
    throw e;
  });
  if (!sameMode(after?.pullRequests ?? null, current)) {
    await verdict.held?.void();
    throw new Error(`how ${repo} lands through pull requests changed while the card was open, so what was accepted is not what would be written; nothing was written — propose again`);
  }
  // A hold set while the card waited (AFK-10411's Verify, F1): the mode is refused beside it, as before the card.
  if (proposed && after && !after.autoPush) {
    await verdict.held?.void();
    throw new Error(`${repo}'s push was held while the card was open, and a held repo can't land through pull requests: switch auto_push on first. Nothing was written.`);
  }
  return verdict;
}

/**
 * Put the guards a call loosens to the user before anything writes them
 * (AFK-2003), as a repo's remote is (AFK-1308). Their yes's verdict, with the
 * guards re-read, for `writeHeld` to spend in the write; otherwise what the
 * call returns.
 */
async function parkGuardsWrite(
  productId: string,
  approveDelivery: ApproveDeliveryCard | undefined,
  repo: string,
  changes: RepoGuardsProposal["changes"],
): Promise<string | CardVerdict> {
  const named = changes.map((c) => c.guard).join(", ");
  if (!approveDelivery) {
    throw new Error(`loosening a repo's ${named} needs the user's Accept on a card, and this surface has no card to raise — nothing was written`);
  }
  const product = await requireProduct(productId);
  const card: RepoGuardsProposal = { kind: "repo-guards", product: product.name, repo, changes };
  const verdict = await approveDelivery(card);
  if (verdict.stored) return verdict.stored;
  if (!verdict.approved) {
    return JSON.stringify({ approved: false, ...(verdict.reason ? { reason: verdict.reason } : {}), note: "The user declined. Nothing was written." });
  }
  const after = await getProductRepo(productId, repo).catch(async (e: unknown) => {
    await verdict.held?.release();
    throw e;
  });
  // The repo a moved toolchain is taken from, as the card named it, is read again too.
  const others = after ? (await requireProduct(productId)).repos.filter((x) => x.id !== after.id) : [];
  const fromMoved = changes.some((c) => c.guard === "toolchain" && c.proposed && (others.find((o) => o.toolchain)?.name ?? undefined) !== c.from);
  if (!after || fromMoved || changes.some((c) => guardOf(after, c.guard) !== c.current)) {
    await verdict.held?.void();
    throw new Error(`${repo}'s ${named} changed while the card was open, so what was accepted is not what would be written; nothing was written — propose again`);
  }
  return verdict;
}

/**
 * Make a repo's write with the Accepts its cards' verdicts hold spent in its
 * transaction (AFK-2452), and put back whichever the call ends without
 * spending: it returns or throws before the write, or a later card was stored.
 */
async function writeHeld<T>(verdicts: CardVerdict[], fn: (spend: <W>(write: () => Promise<W>) => Promise<W>) => Promise<T>): Promise<T> {
  const spend = async <W,>(write: () => Promise<W>): Promise<W> => {
    let run = write;
    for (const v of verdicts) {
      const inner = run;
      if (v.held) run = () => v.held!.spendWith(inner);
    }
    return await run();
  };
  try {
    return await fn(spend);
  } finally {
    for (const v of verdicts) await v.held?.release();
  }
}

/** Adding a repo to this product, setting its remote and how work lands in it, and archiving it. */
export function repoTools({ productId }: Seat, { approveDelivery }: Channels): HarnessTool[] {
  const parkRemoteWrite = (repo: string, current: string | null, proposed: string | null) =>
    parkRepoWrite(productId, approveDelivery, "remote", repo, current, proposed);
  const parkReleaseBranchWrite = (repo: string, current: string | null, proposed: string | null) =>
    parkRepoWrite(productId, approveDelivery, "release-branch", repo, current, proposed);
  const parkPushBranchWrite = (repo: string, current: string | null, proposed: string | null) =>
    parkRepoWrite(productId, approveDelivery, "push-branch", repo, current, proposed);
  return [
    defTool(
      "add_repo",
      "Add a repo to this product — a directory inside the workspace container, which holds one codebase. Use it when the layers of a product need separate repos (an API and a UI), NOT for unrelated code: this is one product split by architecture. With a url the repo is cloned (importing existing code), and since the url becomes where the lander pushes, the user accepts it on a card first, as with update_repo's remote_url; without one it is `git init`ed empty. The name is the directory and what every other tool addresses the repo by, so name it for the layer: api, ui, infra.",
      {
        name: z.string().min(1).max(64).describe("The directory inside the workspace, e.g. 'api'"),
        url: z.string().max(500).optional().describe("Clone this remote instead of starting empty"),
      },
      async ({ name, url }) => {
        // Cloning a url makes it the checkout's origin, which the lander pushes (AFK-1308).
        const proposed = url?.trim() || null;
        const verdicts: CardVerdict[] = [];
        if (proposed) {
          const pending = await getProductRepo(productId, repoDirName(name));
          if (pending && !pending.cloned && proposed !== pending.remoteUrl) await refuseFencedRemote(await requireProduct(productId), pending.name, proposed);
          const held = await parkRemoteWrite(repoDirName(name), pending?.remoteUrl?.trim() || null, proposed);
          if (typeof held === "string") return held;
          verdicts.push(held);
        }
        const repo = await writeHeld(verdicts, (spend) => addProductRepo(productId, name, { url, spend, kickOff: kickOffArchitect }));
        return JSON.stringify({
          name: repo.name,
          localPath: repo.localPath,
          remoteUrl: repo.remoteUrl,
        });
      },
    ),
    defTool(
      "update_repo",
      "Set one repo's remote and how work lands in it. remote_url records the forge repo once this one has been pushed up, and makes it the checkout's origin ('' removes it); the checkout does not move, the remote is just a remote. It is where the lander pushes main, so setting, moving or clearing it raises a card for the user showing the remote as it is and as it would be, and nothing is written until they accept; in a turn the user did not start the card goes to their Inbox and the call returns at once, so after their Accept make the identical call again. Every repo lands straight into main, unless it lands through pull requests (pull_requests, below). auto_push: off, a session commits and fast-forwards as usual but stops before pushing, and the work sits in main for a human to review and push from the app. lander puts the repo on afk's lander (AFK-648): sessions then land it with `land`, which rebases, runs main's .afk/checks.yaml (or, where the product holds guardrail changes and the branch changes that file, each check as the branch declares it, and any gating check of main's the branch drops as main declares it), fast-forwards and pushes; switch it on only once the Ops policy of this product mentions `land`. toolchain makes this repo's .devcontainer/devcontainer.json the product's toolchain (AFK-641): afk builds the image for the product's session pods from that file at main, and runs the Compose services the file lists beside them; one repo per product, so turning it on turns it off on the others. dco (AFK-1042), for a lander repo whose work is offered to a public upstream: `land` asks the owner of each todo to certify the landing under DCO 1.1, and records the certification as Signed-off-by; leave it off on a repo of the AFK's own line. public (AFK-1050), for a repo whose code reaches people outside its client, published or installed by other organisations: `land` refuses a landing whose added lines mention another client or any product, repo, ref prefix or GitHub owner of one (read from the store at landing), or contain a secret gitleaks finds; scan_public checks the repo's whole main the same way before you mark it. release_branch (AFK-1060), off by default and not afk's recommendation, is for an installation whose git host requires a person's review before main: it sets the line's own branch on the git of record (such as afk/line), which afk's App then pushes instead of main, and main moves only by a release pull request a person approves; `land` is unchanged, and deliveries take only commits on the record's main. afk refuses it unless the App lands the repo and the App installation has Pull requests (write); '' turns it off. Setting, moving or clearing it needs the user's Accept on a card, as remote_url does (AFK-1514), so after their Accept make the identical call again. push_branch (AFK-10294), off by default, is for a client not yet ready to let afk write its main: it names a branch on the git of record (such as afk/line) that every push of afk's main goes to in place of main, on every route (afk's App, the client's git connection, the checkout's own remote), creating it where it is missing; `land`, push_main and the Overview's Push then never write the record's main, and the stray-write guard and catch_up_main read this branch instead. `land` is unchanged, and deliveries take afk's main as before. It takes a release branch's name rules and is refused beside a release branch; '' turns it off, and afk pushes main again from the next landing. Setting, moving or clearing it needs the user's Accept on a card in the same way. pull_requests (AFK-10411), off by default, is for a client whose people review and merge into main on their own GitHub: each landing then passes every gate of `land` as before, and afk pushes it to GitHub as s/<ref>/<branch> and opens a pull request into main in place of pushing main, then merges it by rebase once GitHub says it may and every check that reported on its latest push has passed ({ merge: 'checks', method: 'rebase' }, the defaults); a squash or a merge commit (method 'squash' or 'merge') carries a message afk writes, the landing's what with the ref at the end, the commits' subjects and afk's trailers; nothing afk does pushes main there. It is refused on afk's own product, on a repo off the lander or one that holds its push, beside a push branch or a release branch (each of which is refused beside it), where the repo lands neither through afk's GitHub App, on an installation granting Pull requests (write), Checks (read) and Commit statuses (read) (refused naming each it lacks), nor through a token connection on github.com or a GitHub Enterprise host, and while afk's main holds commits main on GitHub lacks, and for a method GitHub says the repo doesn't allow; while it is set, auto_push can't be switched off. Setting, changing or clearing it needs an Admin's Accept on a card in the same way; false turns it off, and afk pushes main again from the next landing. Switching public, dco or lander off, auto_push on, or moving toolchain either way loosens a guard, so it needs the user's Accept in the same way, and nothing in that call is written until they accept (AFK-2003); a call that only switches them the other way is written at once. What a repo's product *runs* is not here: its environments are declared in a repo's .afk/environment.yaml.",
      {
        repo: z.string().min(1).max(64).describe("The repo's name, as add_repo set it"),
        remote_url: z.string().max(500).optional().describe("The forge remote — '' clears it"),
        auto_push: z
          .boolean()
          .optional()
          .describe("Whether a session pushes what it fast-forwards — see above"),
        lander: z.boolean().optional().describe("Whether sessions land this repo through `land` — see above"),
        toolchain: z.boolean().optional().describe("Whether this repo's devcontainer.json is the product's toolchain — see above"),
        dco: z.boolean().optional().describe("Whether `land` asks the todo owner to certify each landing here under DCO 1.1 — see above"),
        public: z.boolean().optional().describe("Whether the repo's code reaches people outside its client, so landings on it are guarded — see above"),
        release_branch: z.string().max(100).optional().describe("The line's own branch on the git of record, releasing into a protected main — '' turns it off; see above"),
        push_branch: z.string().max(100).optional().describe("The branch on the git of record afk pushes main to in place of main — '' turns it off; see above"),
        pull_requests: z
          .union([
            z.literal(false),
            z.object({
              merge: z
                .string()
                .max(20)
                .optional()
                .describe(
                  "When afk merges: checks (the default), once GitHub says it may and every check that reported on the latest push has passed; rules, as soon as GitHub's rules allow, whatever checks they don't require; or auto, through GitHub's auto-merge, refused where the repo doesn't allow it. Where main needs a merge queue, afk adds each pull request to it at that moment instead, and the method must be the queue's",
                ),
              method: z.string().max(20).optional().describe("How afk merges: rebase (the default), squash, or merge, for a merge commit; refused where GitHub says the repo doesn't allow it, and where main needs a merge queue, it must be the queue's"),
            }),
          ])
          .optional()
          .describe("Land through pull requests on the client's GitHub, or false to land straight onto main again — see above"),
      },
      async ({ repo, remote_url, auto_push, lander, toolchain, dco, public: isPublic, release_branch, push_branch, pull_requests }) => {
        if (remote_url === undefined && auto_push === undefined && lander === undefined && toolchain === undefined && dco === undefined && isPublic === undefined && release_branch === undefined && push_branch === undefined && pull_requests === undefined) {
          throw new Error("nothing to update: pass remote_url, auto_push, lander, toolchain, dco, public, release_branch, push_branch and/or pull_requests");
        }
        if (release_branch?.trim() && push_branch?.trim()) throw new Error("a repo takes a release branch or a push branch, never both: nothing was written");
        if (pull_requests && (release_branch?.trim() || push_branch?.trim())) throw new Error(`${besidePullRequestsWords(repo)} Nothing was written.`);
        // The mode asked for, its parts defaulted (AFK-10411): null clears it.
        const mode: PullRequestMode | null | undefined =
          pull_requests === undefined ? undefined : pull_requests === false ? null : ({ merge: pull_requests.merge ?? CHECKS_BY_REBASE.merge, method: pull_requests.method ?? CHECKS_BY_REBASE.method } as PullRequestMode);
        // A held push never stands beside the mode, whichever comes second.
        if (auto_push === false && (mode !== undefined ? mode : (await getProductRepo(productId, repo))?.pullRequests)) throw new Error(`${heldBesidePullRequestsWords(repo)} Nothing was written.`);
        // Each card's Accept is spent in the row's write, and put back where the call ends before it (AFK-2452).
        const verdicts: CardVerdict[] = [];
        let remoteBefore: string | null | undefined;
        return await writeHeld(verdicts, async (spend) => {
          if (release_branch !== undefined) {
            const before = await getProductRepo(productId, repo);
            if (!before) throw new Error(`no repo "${repo}" on this product`);
            if (release_branch.trim()) {
              const refused = await releaseBranchRefusal(before, release_branch);
              if (refused) throw new Error(`release_branch not set: ${refused}`);
            }
            const current = before.releaseBranch?.trim() || null;
            const proposed = release_branch.trim() || null;
            if (current !== proposed) {
              const held = await parkReleaseBranchWrite(repo, current, proposed);
              if (typeof held === "string") return held;
              verdicts.push(held);
            }
          }
          if (push_branch !== undefined) {
            const before = await getProductRepo(productId, repo);
            if (!before) throw new Error(`no repo "${repo}" on this product`);
            if (push_branch.trim()) {
              const refused = await pushBranchRefusal(before, push_branch);
              if (refused) throw new Error(`push_branch not set: ${refused}`);
            }
            const current = before.pushBranch?.trim() || null;
            const proposed = push_branch.trim() || null;
            if (current !== proposed) {
              const held = await parkPushBranchWrite(repo, current, proposed);
              if (typeof held === "string") return held;
              verdicts.push(held);
            }
          }
          if (mode !== undefined) {
            const before = await getProductRepo(productId, repo);
            if (!before) throw new Error(`no repo "${repo}" on this product`);
            if (mode && !sameMode(before.pullRequests, mode)) {
              const refused = await pullRequestsRefusal(await requireProduct(productId), before, mode);
              if (refused) throw new Error(`pull_requests not set: ${refused}`);
            }
            if (!sameMode(before.pullRequests, mode)) {
              const held = await parkPullRequestsWrite(productId, approveDelivery, repo, before.pullRequests, mode);
              if (typeof held === "string") return held;
              verdicts.push(held);
            }
          }
          if (remote_url !== undefined) {
            const before = await getProductRepo(productId, repo);
            if (!before) throw new Error(`no repo "${repo}" on this product`);
            const current = before.remoteUrl?.trim() || null;
            remoteBefore = current;
            const proposed = remote_url.trim() || null;
            if (current !== proposed) {
              await refuseFencedRemote(await requireProduct(productId), repo, proposed);
              const held = await parkRemoteWrite(repo, current, proposed);
              if (typeof held === "string") return held;
              verdicts.push(held);
            }
          }
          if (isPublic === false) {
            // A publication is a fast-forward, so the landing guard must read every commit before one can carry it (AFK-1652).
            const publishing = (await listDeliveryTargets(productId)).filter((t) => t.spec.kind === "publish" && t.spec.repo === repo).map((t) => t.name);
            if (publishing.length) throw new Error(`${repo} is published by delivery ${publishing.join(", ")}, so it stays public: the guard reads every landing on it because a publication can't skip a commit. Remove the target first (remove_target).`);
          }
          // A loosened guard waits on the user's card, and the whole call with it, so the row is never half-written (AFK-2003).
          const asked = { public: isPublic, dco, lander, auto_push, toolchain };
          if (Object.values(asked).some((v) => v !== undefined)) {
            const before = await getProductRepo(productId, repo);
            if (before) {
              const others = (await requireProduct(productId)).repos.filter((x) => x.id !== before.id);
              const changes = loosenedGuards(before, others, asked);
              if (changes.length) {
                const held = await parkGuardsWrite(productId, approveDelivery, before.name, changes);
                if (typeof held === "string") return held;
                verdicts.push(held);
              }
            }
          }
          const wasLanding = lander ? (await getProductRepo(productId, repo))?.lander : undefined;
          const r = await spend(async () => {
            // Read again at the write: another client may have named the owner while the card waited.
            if (remote_url !== undefined) {
              const current = (await getProductRepo(productId, repo))?.remoteUrl?.trim() || null;
              const proposed = remote_url.trim() || null;
              if (current !== proposed) await refuseFencedRemote(await requireProduct(productId), repo, proposed);
            }
            const written = await updateProductRepo(productId, repo, {
              remoteUrl: remote_url,
              autoPush: auto_push,
              lander,
              toolchain,
              dco,
              public: isPublic,
              releaseBranch: release_branch === undefined ? undefined : release_branch.trim() || null,
              pushBranch: push_branch === undefined ? undefined : push_branch.trim() || null,
              pullRequests: mode,
            });
            if (!written) throw new Error(`no repo "${repo}" on this product`);
            return written;
          });
          if (remote_url !== undefined) {
            await syncRepoOrigin(r);
            // The App's land use is matched by name, so it moves with the remote the user accepted (AFK-1045, AFK-9812).
            if (remoteBefore !== undefined) await carryLandUses(productId, remoteBefore, r.remoteUrl?.trim() || null);
          }
          // A lander brings the product's lander roles (AFK-3330).
          if (lander && !wasLanding) await switchOnLanderRoles(productId, [r.name], kickOffArchitect);
          return JSON.stringify({
            name: r.name,
            remoteUrl: r.remoteUrl,
            autoPush: r.autoPush,
            lander: r.lander,
            toolchain: r.toolchain,
            dco: r.dco,
            public: r.public,
            releaseBranch: r.releaseBranch,
            pushBranch: r.pushBranch,
            pullRequests: r.pullRequests,
          });
        });
      },
    ),
    defTool(
      "archive_repo",
      "Archive one of this product's repos, or restore it — how a repo is retired, since nothing deletes one. Archiving leaves the row, the remote and any checkout on disk in place, but drops the repo from the briefing and every repo tool: update_repo no longer reaches it, and no other repo can take the name. A product's last repo in use cannot be archived: archive the product instead. Restoring is the same call with restore.",
      {
        repo: z.string().min(1).max(64).describe("The repo's name, as add_repo set it"),
        restore: z.boolean().optional().describe("Restore instead of archive (default: false)"),
      },
      async ({ repo, restore }) => {
        const result = await archiveProductRepo(productId, repo, { restore });
        return JSON.stringify({
          name: result.repo.name,
          archived: result.repo.archivedAt !== null,
        });
      },
    ),
  ];
}
