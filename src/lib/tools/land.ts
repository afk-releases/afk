import { z } from "zod";
import { getLanding } from "../store/bound/landings";
import { calledByCommand, commandHold, commandHoldMs, outsideCall } from "../call-via";
import { getProduct, getTodo, setTodoWait } from "../store/bound/products";
import { getSession, peersMessaged } from "../store/bound/sessions";
import { runningVerifications } from "../store/bound/verifications";
import { sessionPushScope } from "../push-scope";
import { ownEnvironment, tearDownOwn } from "../environments/own";
import { copiesOf, endCopy, startCopy, type PinnedCopy } from "../environments/copies";
import type { EnvironmentName } from "../environments/spec";
import { MOVE_RUNS, SPOILS, type CopyRun, type Spoil } from "../environments/move-runs";
import { type Product } from "../domain/products";
import { bySession, type TodoActor } from "../domain/todos";
import { landingEnd, landingMoved } from "../landing-wait";
import { catchUpMain, conflictResult, holdLanding, LAND_HOLD_MS, landingReport, overlapsToTell, requestLanding, scanPublic, unmessagedLine, type Overlap, type PublicScan } from "../lander";
import { trailerValueOf } from "../commit-identity";
import { longSubjectsNote } from "../commit-subject";
import { certificationOf, putCertification } from "../dco";
import { countByFile, describeFinding, gitleaksFound, gitleaksStopped, MAX_FINDINGS } from "../public-guard";
import { defTool, type HarnessTool } from "../harness-tool";
import { queuedHeldNext, unacceptedStandard } from "../guardrails/hold";
import { peerMessages } from "../peer-messages";
import { ownBranch, OWN_BRANCH_FIELD } from "../own-branch";

/**
 * `land` (AFK-648, ADR 0059): how a session lands a repo that is on afk's
 * lander. The session has pushed its branch to afk's remote under its own
 * namespace. It is two calls (AFK-742): the first hands back what the
 * branch changes, computed by the lander; the confirming call carries that
 * back with a line on what the landing is, so the safety check judges the
 * change on the call that acts. Then the lander rebases it onto main, runs
 * the checks main's `.afk/checks.yaml` declares (or, where the product holds
 * guardrail changes and the branch changes that file, the branch's, above a
 * floor of main's, AFK-9937), fast-forwards and pushes, and the call hands
 * back how it ended. No landing deploys anything since AFK-10070.
 *
 * `own_environment` (AFK-814): a Do proves its change before it lands, on
 * an environment of its own at its pushed branch's head, which goes once
 * the landing lands. Since AFK-5508 it is a copy that follows the branch.
 *
 * `catch_up_main` (AFK-737) is the way back when the git of record's main
 * holds commits afk's lacks and afk's is behind: it fast-forwards afk's main
 * to the record's, verbatim, and refuses anything else. Who may call it is
 * the product's Ops policy's to say, through the safety check.
 *
 * `scan_public` (AFK-1050, AFK-1197) runs a public repo's guard over a repo's whole
 * main, read-only: what a repo is checked with before it is marked public.
 * It pages every finding, or counts them per file, and narrows to given
 * paths (AFK-1559), where a refusal stops at MAX_FINDINGS.
 */

/**
 * A copy's answer with its Mac agent (AFK-1683): the one its holder already
 * has, or a new one, once the copy is deployed and a cluster's. Its error,
 * where it can't be had yet, rides in the answer rather than failing it.
 */
async function withMacAgent(product: Product, copy: PinnedCopy, sessionId: string): Promise<PinnedCopy & { mac?: unknown }> {
  if (copy.state !== "deployed") return copy;
  if (!copy.namespace) return { ...copy, mac: { error: "a copy with no namespace of its own has no Mac agent" } };
  const { openEnvironmentAgent } = await import("../mac-service/env-agent");
  const { jobReport } = await import("../mac-service/session-jobs");
  try {
    const job = await openEnvironmentAgent(product, copy.name as EnvironmentName, sessionId);
    const mac = await jobReport(job, 20);
    // Where its copy refused the agent it had, which was stopped for this one (AFK-9659).
    return { ...copy, mac: job.replaced ? { ...mac, replaced: job.replaced } : mac };
  } catch (e) {
    return { ...copy, mac: { error: (e as Error).message } };
  }
}

/** The most of each list one scan_public page carries (AFK-1559). */
const MAX_SCAN_PAGE = 1000;
/**
 * The overlaps with who to message about each: the sessions live now, by
 * name (AFK-1405), and whether this session has messaged each yet (AFK-1696).
 */
async function toTell(overlaps: Overlap[], slug: string | undefined, sessionId: string) {
  if (overlaps.length === 0 || !slug) return overlaps.map((o) => ({ ...o, session: null }));
  const live = new Set((await peerMessages.relayPeers()).map((p) => p.name));
  return overlapsToTell(overlaps, slug, live, await peersMessaged(sessionId));
}

/** When a Do parked on its landing is revived, as `land` words it: at the push, since no landing deploys anything after it (AFK-10070). */
export function landingWakes(): string {
  return "at the push, and at any other end";
}

/**
 * `opts.finish` is a Do's (AFK-2290): its confirming call parks it on the
 * landing rather than holding the call, as `wait_for({ verify })` parks it on
 * its Verify, and the lander meets the wait when the landing ends
 * (`landing-wait.ts`). Every other session, which cannot sleep, holds as
 * before.
 */
/**
 * Park this Do's todo on a landing still in flight (AFK-2290): queued or
 * running. Null where it has already ended, so the call hands it back as it
 * always has. A landing that ends between the read and the write is met at
 * once, so the Do is revived rather than left asleep on it.
 */
export async function sleepOnLanding(by: TodoActor | null, todoId: string, landingId: string): Promise<{ state: string; wakes: string } | null> {
  const landing = await getLanding(landingId);
  if (!landing) return null;
  const end = landingEnd(landing);
  if (end.kind === "ended") return null;
  await setTodoWait(by, todoId, {
    on: { kind: "landing", landingId, repo: landing.repoName, branch: landing.branch },
    why: `the landing on ${landing.repoName}`,
  });
  await landingMoved(landingId);
  return {
    state: landing.state,
    wakes: landingWakes(),
  };
}

/**
 * The branches that change some of the same files far from this one's
 * changes (AFK-2565), listed apart from `overlaps` for information: no
 * message is owed for them, so `next` never names them.
 */
function sharesOf(shares: readonly Overlap[]): { shares?: { branch: string; ref: string; files: string[]; owed: false }[] } {
  return shares.length === 0 ? {} : { shares: shares.map(({ branch, ref, files }) => ({ branch, ref, files, owed: false })) };
}

export function landTools(opts: { productId: string; sessionId: string; finish?: () => void }): HarnessTool[] {
  return [
    defTool(
      "land",
      "Land your branch in one of this product's repos through afk's lander, wherever the repo's landing line says it lands through `land`. Commit, then push your branch to afk's remote (`git push origin HEAD:s/<ref>/<branch>`). A Do's branch lands only once its Verify has passed the change: ask for it with wait_for({ verify }) after you push, and land once it passes. Landing is two calls. First call this with the repo and the branch, with or without the s/<ref>/ prefix: it changes nothing, and hands back `confirm`, the paths the branch changes and a diff summary, computed by the lander. Then call it again with the same repo and branch, `paths` and `diff` exactly as handed back, and `what`, one line on what the landing is: that confirming call is the one that lands, and the lander refuses it if they don't match the branch. It refuses too a landing that carries a commit whose subject, its first line, runs past 72 characters, counted as characters, not bytes: a subject is a headline, and the detail goes in the body. The first call names each such commit in `longSubjects`, so reword it and push again before confirming. The lander rebases it onto main (each commit authored and committed by afk, named with your ref, with trailers naming your todo, your session and the person the work is for, signed by afk), runs the gating checks main's .afk/checks.yaml declares (or, where the product holds guardrail changes and the branch changes that file, each check as the branch declares it, and any gating check of main's the branch drops as main declares it), then fast-forwards main, pushes it to the git of record (to the repo's push branch there in place of main, where update_repo set one). Every repo lands straight onto main, unless its landing line says it lands by pull request (update_repo's pull_requests): then, in place of the fast-forward and the push, the lander pushes the rebased branch to GitHub as s/<ref>/<branch> and opens a pull request into main, which `opened` names; the landing stays in flight, in review, until afk merges it and afk's main takes the merge (`landed`), or it wakes you, `failed` with GitHub's text quoted as data, for a failed check, the pull request closed without a merge, or a merge GitHub refused where waiting won't help; `merged` means a merge put on main something other than what afk checked, so none of it is afk's landing. From a Do, the confirming call queues the landing and returns at once, `queued` (with `ahead`, how many of the repo's landings are ahead of it: a tech lead's fix for a check red on main is taken before the rest, then an incident's landing, oldest mark first) or `running`: make no further call, since this session ends once the turn is over, and the platform revives you once the landing ends — at the push, and at any other end — with how it ended and everything this call would have handed back; woken early by a message or a Start, go back to sleep on it with wait_for({ landing }). From any other session the call waits while it queues and runs, up to 20 minutes; call it again with the same branch to keep waiting. On a repo whose landings are certified to DCO 1.1, a Do's first call puts the certification to the owner of its todo and comes back `certify`: park with wait_for({ sitting: true }) and land again once they answer; `declined` means they didn't, and nothing of it lands there. Where the product holds guardrail changes, a landing that changes a file main's .afk/guardrails.yaml names is put to the Security lead at the confirming call, and judged under the product's Security standard while it waits its turn: the answer names the hold as `guardrail`, and you make no further call for it. Approved by its turn, it lands then; declined, it ends `declined` at once. With no verdict by its turn it ends `held`: park with wait_for({ guardrail: true }) and, revived with the verdict, call land again with the same branch on an approve. A turn whose rebase onto main changes those files' diff is held again. `declined` means the Security lead declined exactly that change, or the user declined the widening of the standard it needed. What comes back: `landed`; `nothing` (main already had it); `conflict`, naming the files and the commits on main it met with their todos — rebase onto main, resolve, push to the same branch and land again, and the new ask keeps the place of the one that conflicted, however often it conflicts (a new branch, or a re-ask after a failed check, joins the back); the lander tries the rebase on either call, so a branch that can't land hears so before it queues, and one queued hears so once main moves under it within about an hour of its turn, or at its turn; or `failed`, with each failed check's output, or a push the git of record refused (main is put back), or a change the repo's route can't push (a workflow change through afk's App is the user's own act), or the git of record's main (its push branch, where the repo has one) holding commits afk's lacks, which only something other than afk's App could have written, or on a repo that holds its push the person who pushes it, such as a release commit (both tips are named; where afk's main is behind, catch_up_main brings it back); on a repo that lands by pull request afk's main follows main on GitHub by itself, recording each commit afk didn't land, so only a main there it can't fast-forward to, a force-push say, stops it. Where its minutes went comes back too: `queuedMs`, its time in the queue, and on each check `ms`, its run (with `beforeMs`, the time its pod took before its command, inside it), and `waitedMs`, its wait before it ran, with `waitedFor`, room (in its cell, or for a Mac) or the checks it needs; a reused check names `reusedFrom` and has no time. `overlaps` names other sessions' branches in flight whose changes meet yours (a trial merge of the two onto main conflicts, or their changes to a file come within 3 lines), each with the files where they meet, `session`, the live session on it, and `messaged`, whether this session has sent it a message yet: message that session before either of you lands, on every call, since a call after a rebase can name one the last didn't; `next` names any you haven't. `shares` lists the branches that change some of the same files with every change far from yours, for information: you owe them no message. Where `session` is null nobody is live on that branch to message; it meets your change when it rebases, so land. A Do parked on its own landing or Verify hears a message at its next wake, once that ends, so expect no reply from one before then. Never fast-forward the workspace checkout or push main yourself on such a repo. The tech lead landing its fix for a check red on main names that check in `fixes` on both calls, and the lander takes the landing ahead of every other queued one, a running one left alone; it is refused from any other session, for a check main's .afk/checks.yaml lacks, and for one whose newest run at a landing that passed or failed passed. Give it again on a re-ask after a conflict.",
      {
        repo: z.string().min(1).max(64).describe("The repo's name, as the briefing names it"),
        branch: z.string().min(1).max(200).describe(OWN_BRANCH_FIELD),
        what: z.string().min(1).max(500).optional().describe("The confirming call: one line on what the landing is"),
        paths: z.array(z.string().min(1).max(1000)).max(5000).optional().describe("The confirming call: the paths, exactly as the first call handed them back"),
        diff: z.string().max(200_000).optional().describe("The confirming call: the diff summary, exactly as the first call handed it back"),
        fixes: z.string().min(1).max(100).optional().describe("The tech lead's only: the check red on main this landing fixes, as main's .afk/checks.yaml names it"),
      },
      async ({ repo, branch: given, what, paths, diff, fixes }) => {
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const scope = await sessionPushScope(session, getTodo);
        if (!scope || scope.productId !== opts.productId) throw new Error("this session has no namespace on this product's repos");
        const branch = ownBranch(scope.ref, given);
        const todoRef = session.altitude === "todo" ? scope.ref : null;
        const confirming = what !== undefined || paths !== undefined || diff !== undefined;
        if (confirming && (what === undefined || paths === undefined || diff === undefined)) {
          throw new Error("the confirming call carries all three of what, paths and diff");
        }
        // A Do's change lands only once its Verify has passed it (AFK-1746):
        // the lander decides that from this session (`requestLanding`).
        const product = await getProduct(opts.productId);
        // A repo offered to a public upstream lands only with its owner's
        // DCO certification, put to them once per todo (AFK-1042).
        let signedOffBy: string | null = null;
        if (product?.repos.find((r) => r.name === repo)?.dco) {
          if (session.altitude !== "todo") throw new Error(`${repo}'s landings are certified to DCO 1.1 by a todo's owner, so only a Do lands it`);
          const certification = await certificationOf(session.attachId, repo);
          if (certification.state === "certified") {
            signedOffBy = await trailerValueOf(certification.by);
          } else if (certification.state === "declined") {
            return JSON.stringify({
              state: "declined",
              repo,
              declinedBy: certification.by?.name ?? null,
              at: certification.at,
              next: `${certification.by?.name ?? "The owner"} didn't certify ${scope.ref}'s contribution to ${repo} under DCO 1.1, so nothing of it lands there. Don't land it; say so in your closing body.`,
            });
          } else {
            if (certification.state === "none") {
              const preview = await outsideCall(() => requestLanding({ productId: opts.productId, repoName: repo, sessionId: opts.sessionId, ref: scope.ref, todoRef, branch }));
              const todo = await getTodo(session.attachId);
              await putCertification({
                productId: opts.productId,
                todoId: session.attachId,
                sessionId: opts.sessionId,
                ref: scope.ref,
                title: todo?.title ?? "",
                repo,
                diff: "preview" in preview ? preview.preview.diff : "",
              });
            }
            return JSON.stringify({
              state: "certify",
              repo,
              next: `${repo}'s landings are certified to DCO 1.1 by ${scope.ref}'s owner, and they haven't certified this one yet: it's waiting in their Inbox as "Certify DCO 1.1". Nothing has landed. Make wait_for({ sitting: true }) your last call; revived with their answer, call land again.`,
            });
          }
        }
        // The lander's turn is its own work, never this call's (AFK-7504): a turn
        // started here may run another session's landing, and its holds aren't capped.
        const requested = await outsideCall(() =>
          requestLanding({
            productId: opts.productId,
            repoName: repo,
            sessionId: opts.sessionId,
            ref: scope.ref,
            todoRef,
            branch,
            signedOffBy,
            fixes: fixes ?? null,
            confirm: confirming ? { what: what!, paths: paths!, diff: diff! } : undefined,
          }),
        );
        if ("preview" in requested) {
          const overlaps = await toTell(requested.overlaps, product?.slug, opts.sessionId);
          // The rebase its turn would make already conflicts (AFK-2279): say so, and offer nothing to confirm.
          if (requested.conflict) {
            const tell = unmessagedLine(overlaps, "conflict");
            const { next } = conflictResult({}, requested.conflict, undefined, false);
            return JSON.stringify({
              state: "conflict",
              repo,
              branch: `s/${scope.ref}/${branch}`,
              head: requested.preview.head,
              conflict: requested.conflict,
              caught: "when land was called, before anything queued",
              overlaps,
              ...sharesOf(requested.shares),
              next: `Nothing has landed, and it can't as it stands: rebasing it onto main conflicts. ${tell ? `${tell} ` : ""}${next}`,
            });
          }
          const tell = unmessagedLine(overlaps, "confirm");
          // Over-long subjects (AFK-2218): named now, since the confirming call refuses them.
          const long = longSubjectsNote(requested.longSubjects);
          return JSON.stringify({
            state: "confirm",
            repo,
            branch: `s/${scope.ref}/${branch}`,
            head: requested.preview.head,
            confirm: { paths: requested.preview.paths, diff: requested.preview.diff },
            overlaps,
            ...sharesOf(requested.shares),
            ...(long ? { longSubjects: requested.longSubjects } : {}),
            // The failed lines a person let through its Accepts (AFK-5870): the landing records each, and the Do's proof names them.
            ...(requested.letThrough?.length ? { letThrough: requested.letThrough } : {}),
            next: long
              ? `Nothing has landed. ${long}${tell ? ` ${tell}` : ""} Then call land again for a fresh preview.`
              : `Nothing has landed.${tell ? ` ${tell} Then call` : " Call"} land again with the same repo and branch, these paths and this diff exactly, and \`what\`: one line on what the landing is.`,
          });
        }
        const { landing, overlaps, shares, joined, held: heldAsQueued } = requested;
        // Held as it queues (AFK-4588): the Security lead judges it while it waits.
        const guardrail = heldAsQueued ? { guardrail: { hold: heldAsQueued.id, files: heldAsQueued.guarded }, held: queuedHeldNext(heldAsQueued, await unacceptedStandard(heldAsQueued.productId)) } : {};
        if (opts.finish && todoRef) {
          // A Do sleeps while it lands (AFK-2290): parked on the landing in flight, met when it ends.
          const asleep = await sleepOnLanding(bySession(session.id), session.attachId, landing.id);
          if (asleep) {
            const told = await toTell(overlaps, product?.slug, opts.sessionId);
            const tell = unmessagedLine(told, asleep.state);
            opts.finish();
            return JSON.stringify({
              landing: landing.id,
              state: asleep.state,
              repo,
              branch: `s/${scope.ref}/${branch}`,
              head: landing.headSha,
              overlaps: told,
              ...guardrail,
              ...sharesOf(shares),
              ...(joined ? { joined: "a landing of this branch was already in flight; this is it" } : {}),
              next: `${tell ? `${tell} Then make` : "Make"} no further call: this session ends once this turn is over, and the platform revives you once the landing ends (${asleep.wakes}), with how it ended and what land would have handed back.`,
            });
          }
        }
        // A call through afk-tool holds no longer than a shell call may (AFK-7504): the same call again joins the landing in flight.
        const held = (await holdLanding(landing.id, commandHold(LAND_HOLD_MS))) ?? landing;
        const report = await landingReport(held);
        // The overlaps as they stood when this call was made, which for a
        // landing joined in flight is fresher than the one it started with.
        const told = await toTell(overlaps, product?.slug, opts.sessionId);
        report.overlaps = told;
        Object.assign(report, sharesOf(shares));
        const tell = unmessagedLine(told, String(report.state));
        if (tell) report.next = typeof report.next === "string" ? `${tell} ${report.next}` : tell;
        if (joined) report.joined = "a landing of this branch was already in flight; this is it";
        // One still queued when the wait ran out says it is held as it queues.
        if (heldAsQueued && (report.state === "queued" || report.state === "running")) Object.assign(report, guardrail);
        return JSON.stringify(report);
      },
    ),
    defTool(
      "catch_up_main",
      "Bring afk's main for one of this product's repos back in line with its git of record, where the git of record's main holds commits afk's lacks and afk's main is an ancestor of it — what `land` refuses on, naming both tips. Where the repo has a push branch (update_repo's push_branch), it reads that branch on the record in place of main. It fast-forwards the workspace checkout's main and afk's remote to the record's tip, keeping those commits exactly as they are; it never re-lands them, since a landing would rewrite them and afk's main could then never fast-forward the record's again. Anything but a pure fast-forward is refused: where the two have diverged, a person decides which main stands. A repo that holds its push is read by the route the Push button pushes it by: afk's App where it reaches the repo, else a git connection whose land use names it, else the checkout's own remote. So afk's main can take a commit a person added there, such as a release commit, before the button pushes again. On a repo that lands by pull request (update_repo's pull_requests) afk's main follows main on GitHub by itself within a minute, and this does the same follow at once, recording each commit afk didn't land, which nothing counts as afk's. Run only where your Ops policy allows. Returns state aligned where there was nothing to do, or caught_up with both tips and the commits it took.",
      { repo: z.string().min(1).max(64).describe("The repo's name, as the briefing names it") },
      async ({ repo: name }) => {
        const product = await getProduct(opts.productId);
        const repo = product?.repos.find((r) => r.name === name);
        if (!product || !repo) throw new Error(`no repo "${name}" on this product`);
        if (!repo.cloned) throw new Error(`${name} has no workspace checkout yet`);
        // Queued on the repo's lander as its own work, never this call's (AFK-7504).
        const caught = outsideCall(() => catchUpMain(product, repo));
        if (!calledByCommand()) return JSON.stringify(await caught);
        // A call through afk-tool holds no longer than a shell call may (AFK-7504): the catch-up keeps its place behind the repo's landings.
        caught.catch(() => {});
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ended = await Promise.race([caught, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), commandHoldMs())))]);
        clearTimeout(timer);
        return JSON.stringify(
          ended ?? {
            state: "queued",
            next: "It waits behind this repo's landings and runs once its turn comes. Call catch_up_main again later: it answers aligned once this has run, and does nothing twice.",
          },
        );
      },
    ),
    defTool(
      "scan_public",
      "Check one of this product's repos for what would keep its code from reaching people outside its client: run the guard a public repo's landings meet (update_repo's `public`) over its whole main. It reports each place the tree names another client — its name, a product's name or slug, a repo's name, a ref prefix or a GitHub owner, read from the store now — each place it carries an identifier from this product's repos that aren't public — a GUID, an IP address, a hostname, a cloud resource id, an email address or a certificate body, read from their main now, but what main's `.afk/published` lists — and what gitleaks finds, each as file, line and kind, never the term matched. Read-only: it refuses nothing and main never moves. Run it before marking a repo public, and before publishing it. `paths` narrows names and identifiers to the files those globs name (`docs/**`, `*.md`, or a bare directory or file for everything under it); gitleaks always reads the whole tree. `names` and `identifiers` are paged alike, `limit` of each from `offset`, and `by_file` counts them per file instead; `total` says how many each holds, and `next_offset` is there while either has more. Returns the commit it read, `clean` (no names, identifiers or secrets), `total`, `names`, `identifiers`, `secrets` (gitleaks' state and output, redacted) and, where there are any, `unread`: each private text file past 1 MiB that the identifier guard didn't read, by repo, path and size alone, so a value only it holds isn't guarded; and, where gitleaks stopped before it finished, such as at its memory limit, secrets_stopped saying why: a tree it didn't finish is never clean.",
      {
        repo: z.string().min(1).max(64).describe("The repo's name, as the briefing names it"),
        paths: z.array(z.string().min(1).max(500)).max(100).optional().describe("Globs (git's :(glob) rules: `*` within a directory, `**` across them), or a directory or file — scan only these; omit for the whole tree"),
        offset: z.number().int().min(0).optional().describe("How many of each list to skip (default 0)"),
        limit: z.number().int().min(1).max(MAX_SCAN_PAGE).optional().describe(`How many of each list to return (default ${MAX_FINDINGS}, at most ${MAX_SCAN_PAGE})`),
        by_file: z.boolean().optional().describe("Count each list per file, `path: n`, rather than listing each finding"),
      },
      async ({ repo: name, paths, offset = 0, limit = MAX_FINDINGS, by_file }) => {
        const product = await getProduct(opts.productId);
        const repo = product?.repos.find((r) => r.name === name);
        if (!product || !repo) throw new Error(`no repo "${name}" on this product`);
        if (!repo.cloned) throw new Error(`${name} has no workspace checkout yet`);
        const scan = await scanPublic(product, repo, paths);
        const names = by_file ? countByFile(scan.names) : scan.names.map(describeFinding);
        const identifiers = by_file ? countByFile(scan.identifiers) : scan.identifiers.map(describeFinding);
        const more = offset + limit < Math.max(names.length, identifiers.length);
        return JSON.stringify({
          sha: scan.sha,
          clean: scan.names.length === 0 && scan.identifiers.length === 0 && scan.secrets.state === "passed",
          total: { names: names.length, identifiers: identifiers.length },
          names: names.slice(offset, offset + limit),
          identifiers: identifiers.slice(offset, offset + limit),
          ...(more ? { next_offset: offset + limit } : {}),
          ...secretsAnswer(scan.secrets),
          ...(scan.unread.length > 0 ? { unread: scan.unread.map((u) => `${u.repo}'s ${u.path}: ${u.bytes} bytes`) } : {}),
        });
      },
    ),
  ];
}

/**
 * What `scan_public` answers of its gitleaks run: its state and output and,
 * where it stopped before it finished, at its memory limit or otherwise,
 * why in words (AFK-8998), since it read nothing past where it stopped.
 */
export function secretsAnswer(secrets: PublicScan["secrets"]): { secrets: PublicScan["secrets"]; secrets_stopped?: string } {
  return { secrets, ...(secrets.state !== "passed" && !gitleaksFound(secrets) ? { secrets_stopped: `gitleaks ${gitleaksStopped(secrets)}` } : {}) };
}

/**
 * `own_environment` (AFK-814), a Do's only: its call refuses any session not
 * on a todo, so it is served to a todo's seat alone (AFK-2567).
 */
export function ownEnvironmentTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "own_environment",
      "Start your own environment (a Do's only): a pinned copy of this product, held by you, that follows your branch. Push your branch to afk's remote first (`git push origin HEAD:s/<ref>/<branch>`), then call this with the branch, with or without the s/<ref>/ prefix. It is the product's own .afk/environment.yaml with integration's values, deployed as a copy is (`do-copy-<sha7>-<hex>`, the commit it first ran) wherever its environments run, on a fixture board whose every session runs on a scripted account, and you sign in to it as a copy's driver. Each later push is redeployed to it in place, so its name and URL stay the same: a redeploy starts within about a minute of the push, or of a redeploy under way ending, builds what the push changed and rolls the copy out, and until it ends the copy may still serve the commit before. A call deploys your head at once, queued behind any redeploy under way, or waits on the one already at your head; naming another branch re-aims it. Drive the copy only once a call answers `deployed` at your new head's `sha`. You have one. The call waits up to 20 minutes; call it again with the same branch to keep waiting. Returns its name, state (deploying, deployed or failed, with the tail), URL, the commit it runs, `follows`, and `buildPeak`, the `afk build memory peak:` line afk's hub image logs as it builds (AFK-4216); for afk on a hub, once deployed, `built` and `taken`, each image built from your branch and each taken from a built release by that release's digest, `release`, the commit it was taken from, and `neither`, an image neither built nor taken and why (AFK-4395). An image is taken only where its inputs, by git object id, are the same at the release's commit as at your head: the release built at your branch's base where there is one, else a built release main carries. So afk's hub is built and its runner and default toolchain are taken unless your branch changes what they copy; a default it can't take leaves the slim cell on the installation's toolchain, which then proves nothing of your branch's default. It is torn down once your landing lands, once your todo is closed or taken off Activity, once you rest or park on anything but your own Verify or landing (your next call makes it again), or 24 hours after its first deploy. One whose pods sit on an image that won't pull or in a crash loop for 15 minutes, or that no longer runs the Deployments and StatefulSets it rolled out, as when a node drain empties it, afk takes down as failed, to give the room back to its cell, and the next call's `earlier` says why (AFK-4808, AFK-13556). Where its cell has no room, it waits and is refused as pinned_copy is, and wait_for({ room: true }) parks you on your turn (AFK-5080). `remove: true` takes it down now. `mac: true` also runs the Mac agent your copy serves, which is your branch's mac-agent/agent.mts, in a throwaway VM on a VM host of this board's, joined to your copy alone, so a lease or build on its own board runs through it: once deployed, the answer's `mac` names that job, and mac_job reads it. A redeploy reaches it by the agent's own update, and its VM is deleted when your copy goes. The document *Developing the Mac service* says how.",
      {
        branch: z.string().min(1).max(200).optional().describe(OWN_BRANCH_FIELD),
        remove: z.boolean().optional().describe("Take your environment down now instead"),
        mac: z.boolean().optional().describe("Also run your branch's Mac agent in a VM, joined to your environment (AFK-1683)"),
      },
      async ({ branch, remove, mac }) => {
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const scope = await sessionPushScope(session, getTodo);
        if (!scope || scope.productId !== opts.productId || session.altitude !== "todo") throw new Error("only a Do has an environment of its own");
        const product = await getProduct(opts.productId);
        if (!product) throw new Error("this session's product is gone");
        if (remove) return JSON.stringify({ removed: await tearDownOwn(product, scope.ref) });
        if (!branch) throw new Error("name the branch to deploy, or remove: true");
        const own = await ownEnvironment(product, scope.ref, ownBranch(scope.ref, branch), opts.sessionId);
        return JSON.stringify(mac ? await withMacAgent(product, own, opts.sessionId) : own);
      },
    ),
  ];
}

/**
 * `pinned_copy` (AFK-1851), a Do's or the Verify of its change: its call
 * refuses any other session, so it is served to a todo's seat and a
 * Verify's alone (AFK-2567).
 */
export function pinnedCopyTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "pinned_copy",
      "Start a pinned copy of this product at one commit (AFK-1851), to prove a change on, or to verify a Do's proof on, where nothing else changes under you: only a Do, or the Verify of its change, may call it. `commit` is a sha, `main`, or a branch on afk's remote (`s/<ref>/<branch>`, pushed first). A cluster product's copy is its own .afk/environment.yaml with integration's values, deployed as `do-copy-<sha7>-<hex>` wherever its environments run. The call waits up to 20 minutes for its health; call it again with the same commit to keep waiting, which returns the copy you already have. Returns its name, state (deploying, deployed or failed, with the tail), URL and commit, `buildPeak`, the `afk build memory peak:` line afk's hub image logs as it builds (AFK-4216), and once deployed `images`, each image it runs by name. A copy of afk on a hub at a commit whose release has built, or that changes only docs/store/ past one (AFK-6172), runs that release's hub, runner and default toolchain, named `…/release/<name>@sha256:…`, and builds nothing (AFK-4392); a copy of afk at any other commit, a branch's included, builds the hub and takes from a built release each image whose inputs, by git object id, are the same at that release's commit (the one built at its base where there is one, else one main carries), and the answer's `built`, `taken`, `release` and `neither` say which (AFK-4395); any other copy builds its images. It is yours alone, and goes once your todo is closed or taken off Activity (for a Verify, once its round ends), or once nothing has called this for it for 30 minutes; a rest keeps it only that long. `end` with its name takes it down now. One whose pods sit on an image that won't pull or in a crash loop for 15 minutes, or that no longer runs the Deployments and StatefulSets it rolled out, as when a node drain empties it, afk takes down as failed, to give the room back to its cell, and your next call's `earlier` says why (AFK-4808, AFK-13556): a call at the same commit finds that at once and makes the copy afresh. Where its cell has no room, the call waits for it within its wait, in a line ordered by when each holder first asked (AFK-5080); refused at the end, it names each holder and how long it has held its room, and your place in line, which you keep for 30 minutes: call again at once to go on waiting from it, or park on wait_for({ room: true }), which keeps the place while you are parked and revives you when your turn comes. Every copy goes 24 hours after its first deploy. `mac: true` also runs the Mac agent a cluster copy serves, the copy's mac-agent/agent.mts, in a throwaway VM joined to that copy alone, as own_environment's does: once deployed, the answer's `mac` names that job, and its VM is deleted when the copy goes. On afk alone, `full: true` asks instead for a full copy (AFK-3161), for a change to the platform's own parts (charts, install scripts, the cell agent, images or fences): afk's own cluster-base, hub and cell at the commit, which must be on main or your todo's own branches, on a throwaway AKS cluster of its own in the sandbox, made by afk, installed by afk's executor and holding a fixture board on the scripted account. It takes 40 minutes or more: the call waits up to 20. While it is queued or being made, a Do parks on it with wait_for({ copy }), as the answer's `next` says, which keeps its place and the Do's full and kind copies, its pinned copies in the cell still ending; a Verify calls again with the same commit to keep waiting. At most three run at once, and one asked for past that waits, queued. The `kubeconfig` lines in the answer name a kubeconfig for it, through your gateway, whose role reads no Secret and works in `proof` alone; the copy's admin credential never reaches you. Once it is ready, the answer's `signIn` names a file holding the password of the copy's own board user, written again on each call and gone at the copy's end. It ends when your todo's landing lands, when you rest or park on anything but your Verify, your landing or one of your full or kind copies (once it is ready, a rest_until or a wait on an answer to your own question keeps it, and whatever runs in it: AFK-11117), when your todo closes, 24 hours after it was made, or five minutes after it failed; `full: true, end: \"copy\"` ends it now. A Do may hold a second full copy beside it, with `second: true` on each call about it (`end: \"copy2\"` ends it), for an installation's move between the two (AFK-10068): `full: true, move` has afk run one step of the move on the copy `second` names, as a Job on afk's executor with that copy's admin credential, and answers with the run's state and the tail of its log, calling again with the same move reading it. `keys` makes the move's keys on that copy (afk keeps the archive key; the copy's hub renders its export), `export` exports it into afk's keeping, `import` brings that archive into another copy of yours, the exported one still running or ended, so a fresh copy made once it ends takes it (AFK-10307) (`spoil: \"tampered\"` or `\"foreign\"` has it refused, for a proof of the refusal), `nightly` forces its nightly export `times` times and reads how many archives it kept, and `rejoin` joins that copy's cell to its hub again after an import, which leaves the hub knowing only the exported copy's cell (AFK-10931): afterwards its cell reads Connected, and you put each client in it on the copy's board. The archive, its keys and the copies' OpenBao recovery keys never reach you, and go when your todo closes, or a week after the export; `again: true` runs a finished step again. `full: true, deliver` (AFK-13415) delivers a second commit, on main or your todo's own branches as `commit` must be, into the ready full copy `second` names, as afk's deliveries change a hub and a cell: the cell builds that commit's images and afk copies them into the copy's hub Zot, then a Job with the copy's admin credential runs that commit's deploy/copy/install.sh in its deliver phase, which diffs, applies and checks cluster-base and then the hub, waits for the cell agent to upgrade itself to the chart the new hub names, and diffs, applies and checks the cell's fence; afk then puts the metadata block back and reads the copy's health. Install at main, then deliver your branch, to prove a chart, fence, cell-agent or install change as it rolls. It answers as a move's step does, and calling again with the same commit reads it; `again: true` delivers it again. The copy keeps its own commit, so asking for it again keeps it. The document *Driving and proving features on a pinned copy* says how to drive one. `kind: true` asks instead for a kind copy (AFK-6948), for a proof of the local sample (`deploy/local/`) on a real machine: made, queued, held and ended as a full copy is, but holding one privileged pod in namespace `kind` with Docker, where you run `deploy/local/up.sh` at the commit by exec, with kind, the charts and the images the cell built at the commit handed in, so nothing is built or fetched from off the sandbox's list. Its memory_gib (4 to 24, 16 unless named) and cpus (2 to 8, 6 unless named) size its Docker. A kind copy held on the Ops policy's terms for one (*Where afk works* › *Places for proofs* › *The throwaway sandbox*) needs no question to the ops manager: this answer gives its state and your place in the queue, and afk holds the sandbox's £200 stop and its three copies at once. What still needs one: a change to what you may do in the pod runs only after the Security lead's verdict, got by asking the ops manager (kind ops), which asks the Security lead and passes on the ruling; and a second privileged namespace, a name added to the sandbox's list, a key brought in, or a copy kept after you park on other work is an amendment. Once it is ready, the answer's `next` names the command that runs a command there; `kind: true, end: \"kind\"` ends it now. `beside`, with `kind: true`, names a second commit, on main or your todo's own branches as `commit` must be (AFK-11586), to rehearse the sample's upgrade from it to `commit`: the cell builds it too, its hub, runner, default and shell images go into the pod's registry beside the commit's, each tagged with the first 12 characters of the commit it was built at, the bundle names both, so /work/afk checks out either, and /work/charts holds what both commits' deploy/copy/sources.json and deploy/copy/kind/sources.json pin, each checked by its sha256; a name the two pin at different sha256s is refused when you ask. kind.sh runs from `commit`, which /work/afk is checked out at: check out `beside` and run `deploy/local/up.sh`, then check out `commit` and run it again. Asking with another `beside`, or none, makes a new copy.",
      {
        commit: z.string().min(1).max(200).optional().describe("The commit to copy: a sha, main, or your branch s/<ref>/<branch> on afk's remote"),
        end: z.string().min(1).max(64).optional().describe("A copy of yours to take down now, by its name"),
        mac: z.boolean().optional().describe("Also run the copy's Mac agent in a VM, joined to the copy (AFK-1683, AFK-5508)"),
        full: z.boolean().optional().describe("afk only: a full copy, afk's own install at the commit on a throwaway AKS cluster of its own (AFK-3161), for a change to the platform's own parts"),
        second: z.boolean().optional().describe("With full: your second full copy, a Do's, for an installation's move between the two (AFK-10068)"),
        move: z.enum(MOVE_RUNS).optional().describe("With full: one step of an installation's move, run by afk on the copy `second` names (AFK-10068)"),
        spoil: z.enum(SPOILS).optional().describe("With move: \"import\": an archive afk tampers, or checks against another hub's signing key, so the import refuses it"),
        times: z.number().int().min(1).max(10).optional().describe("With move: \"nightly\": how many times the copy's nightly export is forced"),
        again: z.boolean().optional().describe("With move or deliver: run a step that has ended again, rather than read it"),
        deliver: z.string().min(1).max(200).optional().describe("With full: a second commit to deliver into your ready full copy, as afk's deliveries do (AFK-13415): a sha, main, or your branch s/<ref>/<branch>"),
        kind: z.boolean().optional().describe("afk only: a kind copy, the local sample's privileged pod at the commit on a throwaway AKS cluster of its own (AFK-6948)"),
        memory_gib: z.number().int().min(4).max(24).optional().describe("A kind copy's memory for its Docker, in GiB: 4 to 24, 16 unless named"),
        cpus: z.number().int().min(2).max(8).optional().describe("A kind copy's CPUs for its Docker: 2 to 8, 6 unless named"),
        beside: z.string().min(1).max(200).optional().describe("With kind: a second commit the pod holds beside `commit`, its images, history and charts, to rehearse an upgrade from it: a sha, main, or your branch s/<ref>/<branch> (AFK-11586)"),
      },
      async ({ commit, end, mac, full, second, move, spoil, times, again, deliver, kind, memory_gib, cpus, beside }) => {
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const scope = await sessionPushScope(session, getTodo);
        const isDo = !!scope && scope.productId === opts.productId && session.altitude === "todo";
        // A Verify is the session of a running round on this product's change.
        const isVerify = !isDo && (await runningVerifications()).some((v) => v.sessionId === opts.sessionId && v.productId === opts.productId);
        if (!isDo && !isVerify) throw new Error("only a Do, or the Verify of its change, starts a pinned copy");
        const product = await getProduct(opts.productId);
        if (!product) throw new Error("this session's product is gone");
        const holder = `session:${opts.sessionId}` as const;
        kindSizeOnlyWithKind({ kind, memory_gib, cpus });
        besideOnlyWithKind({ kind, beside });
        deliverOnlyWithFull({ full, deliver });
        if (full || kind) return JSON.stringify(await fullCopyCall(product, { holder, sessionId: opts.sessionId, isDo, ref: scope?.ref ?? null, commit, end: !!end, second: !!second || end === "copy2", move, spoil, times, again: !!again, deliver, ...(kind ? { kind: { memoryGiB: memory_gib, cpus }, beside } : {}) }));
        if (end) {
          const mine = (await copiesOf(product.id)).find((c) => c.name === end);
          if (!mine) return JSON.stringify({ ended: false, why: `${product.name} has no copy ${end}` });
          if (mine.holder !== holder) throw new Error(`${end} is not your copy`);
          return JSON.stringify({ ended: await endCopy(product, end) });
        }
        if (!commit) throw new Error("name the commit to copy, or end: <name>");
        // A copy deploys only in the cell that serves the product's client, which fences it as an unlanded branch
        // (Security standard, The fence); a Mac's afk ran afk's copy as its own process, and copied only a commit
        // main carries, until AFK-2282.
        const copy = await startCopy(product, commit, holder);
        return JSON.stringify(mac ? await withMacAgent(product, copy, opts.sessionId) : copy);
      },
    ),
  ];
}

/** pinned_copy's memory_gib and cpus size a kind copy alone (AFK-6948): refused beside a full or pinned copy, where they would do nothing. */
export function kindSizeOnlyWithKind(o: { kind?: boolean; memory_gib?: number; cpus?: number }): void {
  if (!o.kind && (o.memory_gib !== undefined || o.cpus !== undefined)) throw new Error("memory_gib and cpus size a kind copy alone: add kind: true");
}

/** pinned_copy's deliver delivers into a full copy alone (AFK-13415): refused beside a pinned copy, which would ignore it. */
export function deliverOnlyWithFull(o: { full?: boolean; deliver?: string }): void {
  if (o.deliver !== undefined && !o.full) throw new Error("deliver delivers into a full copy: add full: true");
}

/** pinned_copy's beside names a kind copy's second commit alone (AFK-11586): refused beside a full or pinned copy, which holds one commit. */
export function besideOnlyWithKind(o: { kind?: boolean; beside?: string }): void {
  if (!o.kind && o.beside !== undefined) throw new Error("beside names a kind copy's second commit alone: add kind: true");
}

/**
 * A full copy (AFK-3161), as `pinned_copy` with `full: true` serves it: the
 * holder's one, at a commit on main or the holder's todo's own branches,
 * read again or ended, and waited on up to 20 minutes while it is made.
 */
export async function fullCopyCall(
  product: Product,
  o: { holder: `session:${string}`; sessionId: string; isDo: boolean; ref: string | null; commit?: string; end: boolean; second?: boolean; move?: CopyRun; spoil?: Spoil; times?: number; again?: boolean; deliver?: string; kind?: { memoryGiB?: number; cpus?: number }; beside?: string },
): Promise<unknown> {
  const fc = await import("../environments/full-copies");
  const { runAsked } = await import("../environments/copy-moves");
  let ref = o.ref;
  if (!o.isDo) {
    const v = (await runningVerifications()).find((r) => r.sessionId === o.sessionId);
    ref = v ? ((await getTodo(v.todoId))?.ref ?? null) : null;
  }
  if (!ref) throw new Error("this session holds no todo a full copy can be named for");
  const run = runAsked(o);
  if (o.kind && (o.second || run)) throw new Error("a kind copy has no second, runs no move and takes no delivery");
  if ((o.second || run) && !o.isDo) throw new Error("only a Do holds a second full copy, or has afk run an installation's move or a delivery into its copy");
  if (run) return moveCall(product, { holder: o.holder, ref, second: !!o.second, run, spoil: o.spoil, times: o.times, deliver: o.deliver, again: o.again });
  const group = await fc.groupFor(product, ref, !o.isDo, o.second, !!o.kind);
  if (o.end) {
    const mine = (await fc.fullCopies()).find((c) => c.group === group);
    if (!mine) return { ended: false, why: `you hold no ${o.kind ? "kind" : "full"} copy (${group})` };
    if (mine.holder !== o.holder) throw new Error(`${group} is not your copy`);
    return { ended: await fc.endFullCopy(product, group, "its holder ended it") };
  }
  if (!o.commit) throw new Error(`name the commit to copy, or end: "${o.kind ? "kind" : "copy"}" to end yours`);
  const size = o.kind ? fc.kindSize(o.kind) : undefined;
  const held = (await fc.fullCopies()).find((c) => c.group === group && c.holder === o.holder);
  const { sha, main } = await fc.commitFor(product, o.commit, ref, held);
  // A kind copy's second commit, held to the same reach, and kept at `main` as its own commit is (AFK-11586).
  const beside = await fc.besideFor(product, o.beside, ref, held);
  // Its install is afk's own work, never this call's (AFK-7504).
  let report = await outsideCall(() => fc.startFullCopy(product, { sha, holder: o.holder, ref, verify: !o.isDo, second: o.second, ...(size ? { kind: size } : {}), beside }));
  const deadline = Date.now() + commandHold(20 * 60_000);
  while (report.state !== "ready" && report.state !== "failed" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15_000));
    report = (await fc.readFullCopy(group)) ?? report;
  }
  // A kubeconfig its holder was refused, such as while it was parked on the copy, is put again (AFK-11364).
  report = await fc.handOwedKubeconfigs(group, o.holder, report);
  // A copy kept at `main` says so, and how to have it made again at main's head (AFK-9986).
  const kept = main ? { kept: `main is at ${main.slice(0, 12)} now; your copy at ${sha.slice(0, 12)} is on main, so it is kept. Name ${main.slice(0, 12)} to have it made again there.` } : {};
  // The board's sign-in, written again on each call while the copy is ready; a kind copy's board is the sample's own.
  return report.state === "ready" && !o.kind ? { ...report, ...kept, signIn: await fc.handBoardSignIn(group, o.holder) } : { ...report, ...kept };
}

/**
 * One step of an installation's move between a Do's two full copies
 * (AFK-10068), or a delivery into one (AFK-13415), as `pinned_copy` with
 * `full: true, move` or `deliver` serves it: started, or read, and waited on
 * up to 20 minutes while it runs.
 */
async function moveCall(product: Product, { deliver, ...asked }: { holder: `session:${string}`; ref: string; second: boolean; run: CopyRun; spoil?: Spoil; times?: number; deliver?: string; again?: boolean }): Promise<unknown> {
  const moves = await import("../environments/copy-moves");
  const o = { ...asked, commit: await moves.deliveredCommit(product, deliver, asked.ref) };
  // The run is afk's own work, never this call's (AFK-7504).
  let report = await outsideCall(() => moves.startMove(product, o));
  const deadline = Date.now() + commandHold(20 * 60_000);
  while (report.state === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15_000));
    report = await moves.startMove(product, { ...o, again: false });
  }
  return report;
}
