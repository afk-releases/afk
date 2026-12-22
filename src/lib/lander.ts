import { killSwitchEngaged, killSwitchRefusal, refuseOnKillSwitch } from "./kill-switch";
import { refuseUnmanaged } from "./unmanaged";
import { declinedNext, guardrailVerdict, heldNext, holdOn, onVerdictInFlight, unacceptedStandard, type HoldVerdict } from "./guardrails/hold";
import { GUARDRAILS_PATH } from "./guardrails/manifest";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chmod, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getDoc, listDocsFor } from "./store/bound/docs";
import { getGuardrailHold, markHoldUntold } from "./store/bound/guardrail-holds";
import { carryTodoRecordings } from "./store/bound/journey-recordings";
import { completeJourneys, recordJourneyRuns } from "./store/bound/journey-runs";
import { journeysOnProduct } from "./store/bound/journeys";
import { activeLanding, cellChecksEnded, cellChecksInFlight, checkRedOnLandings, checkRunsOfLanding, createLanding, getLanding, landingRequest, listLandings, newestLandingOf, repoQueue, restartCheckRunClock, takeOverLandings as takeOverStoredLandings, updateLanding } from "./store/bound/landings";
import { readCodeHealth } from "./code-health/reading";
import { CODE_HEALTH_CHECK, readingOutcome } from "./code-health/record";
import { getProduct, getTodo, listProducts } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { deleteSetting, getSetting, setSettingQuietly } from "./store/bound/settings";
import { type Landing, type Regenerated } from "./domain/chrome-status";
import { type GuardrailHold } from "./domain/delivery-chains";
import { type RoleJob } from "./domain/jobs";
import { type Journey } from "./domain/journeys";
import { type Product, type ProductRepo } from "./domain/products";
import { installationRoleDoc, ROLE_DOCS, type HarnessSession } from "./domain/sessions";
import { type Todo } from "./domain/todos";
import { CHECKS_PATH, checkLabel, parseChecks, type Check, type ChecksFile } from "./checks";
import { checkedAgainLine, QUEUED_HELD_STEP, TRAIN_AGAIN_STEP, TRAIN_WAIT_STEP, type CheckedAgain } from "./landing-words";
import { becameHead, freshRoom, growing, joins, placed, resetRoom, seatOf, type RoomCar, type RoomTrain } from "./train-room";
import { landingLanded, landingsMoved, landingWaitsFrom } from "./cells/sessions";
import { declarationsAt } from "./journey-changes";
import { JOURNEYS_PATH, journeysProblems, type JourneyDeclaration } from "./journeys-spec";
import { acceptedComplete, droppedJourneys, failedJourneys, fixTodoOf, forcedChecks, journeyResults, journeysRefusal, nowComplete, resultsMapping, switchedOff, type JourneyRunResult } from "./journeys-gate";
import { patchOf, pathsOf, readChange, type LandingChange } from "./landing-change";
import { afterHandBack, checksToRun, gatingChecks, landingGroups, withNeeds, type ImagePull } from "./landing-checks";
import { verifyPassFor } from "./verify-gate";
import { settleKeeps } from "./cells/keeps";
import { notInCells } from "./cells/checks";
import { checkShell, failsOnCode, NO_CHECK_PLACE, placeFor, recorded, recordKept, recordSkipped, stoppedByKept, type CheckContext, type CheckOutcome, type ScanOutcome, type ScanSpec } from "./check-place";
import { adoptableOf, forgetKept, keptAcross, leaveEnded, leaveToAdopt, settleAdoptable, stopInterrupted } from "./check-place/cell-adopt";
import { git, run, type RunResult } from "./run-command";
import { exists } from "./exists";
import { nearTurn } from "./landing-near-turn";
import { medianRunOf } from "./landing-pace";
import { cappedSubject, longSubjects, longSubjectsRefusal, type LongSubject } from "./commit-subject";
import { appLandOf, installations, readAppReady, recordRoute, type RecordRoute } from "./git-of-record";
import { fetchRecordThroughApp, pushMainThroughApp, readAppRoutes, recordHeadThroughApp, recordHostThroughApp } from "./connections/app-routes";
import { HostKeyRefused, landing } from "./git-hosts";
import { fetchRecordThroughConnection, pushMainThroughConnection, readLandRoutes } from "./connections/land-routes";
import { heldRouteOf, type RouteReads } from "./push-route";
import { anotherClientNames } from "./fence";
import { requestIdOf, serverFaultOf } from "./push-fault";
import { releaseStep, type ReleaseStep } from "./releases";
import { bareRepoPath, closedNamespaces, pinAttributes, prepareBare } from "./git-remote";
import { branchesUnder, commitsIn, gitDirsOf, headCommitIn, headCommitOf, headOf, heldGit, heldRun, keepAsk, keptAsk, tipOf } from "./lander-git";
import { allFull } from "./delivery/git-kept";
import { afterLanding } from "./agent-images/sweep";
import { checkoutFree, checkoutHeld, withCheckout } from "./checkout-lock";
import { LANDER_ROOT, repoDirName, SECRETS_DIR } from "./repo-path";
import { productSessionName } from "./session-name";
import { agentAuthor, AFK_COMMITTER, commitDomain, gitIdentityEnv, trailerValueOf } from "./commit-identity";
import { DOCS_BRANCH, DOCS_REF, docsRefusedKey, docsStagedKey, EXPORT_DIR, nextDocsRefusal, readDocsRefusal, stagedHashAt, exportDocs, exportedSelection, ROLES_FOLDER, writeExport, type InstallationDocs } from "./docs-export";
import { ensureDocsExportSource } from "./docs-export-alert";
import { ownerOfSessionId } from "./owners";
import { landingMoved, type PullWake } from "./landing-wait";
import { branchHead, github, githubFaultOf, openPullFrom, pullHostFor, pushPullBranch, type Pull, type PullHost } from "./pull-requests/github";
import { fetchPullHead, lackingTheirs, lackingWords, readForeignHead, theirAuthors, type TheirAuthor } from "./pull-requests/theirs";
import { judgeMerge, type UncheckedCause } from "./pull-requests/judge";
import { openedWords, pullBody, pullCarried, pullHeadBranch, pullOf, pullRef, pullTitle, type PullRecord, type TheirCommit } from "./pull-requests/record";
import { getVerification } from "./store/bound/verifications";
import { forgetForeignCommits, recordForeignCommits } from "./store/bound/foreign-commits";
import type { NotLandedCommit } from "./domain/products";
import {
  GITLEAKS,
  GITLEAKS_LANDING,
  GITLEAKS_PUBLIC_LANDING,
  foundByPublicationReading,
  describeFindings,
  meetingsWords,
  privateChangeMeets,
  type PublicMeeting,
  gitleaksFound,
  gitleaksStopped,
  landingScanMemory,
  type GuardFinding,
  guardWords,
  type UnreadFile,
  publicGuard,
  scanChange,
  scanMessages,
  scanText,
  scanTree,
  treeBytes,
  treeOfAdditions,
  filesLeftOut,
  treeOfDir,
  treeOfText,
} from "./public-guard";
import { gitleaksFindings, imageFindings, type ImageFinding } from "./delivery/image-findings";
import type { ImageRead } from "./delivery/image-read";
import { dependenciesOfChange, longFilesOfChange, testsOfChange } from "./landing-findings";
import { describeShapeFinding, shapeOfChange } from "./landing-shape";
import { removeTree } from "./remove-tree";
import { applyHandBack, ownedBy, readHandBack, type HandedBack } from "./hand-back";
import { recordReports } from "./flaky-tests";
import { checkedAgainOf } from "./landing-report";
// `land` and the tests read the report here, as before it moved (AFK-5214).
export { landingReport } from "./landing-report";
import { claimTurn } from "./install-hold";
import { allAccepted, carriedRecordings, letThroughLines, staleOnMain, todoAccepts, type LetThroughLine, type StaleJourney, type TodoAccepts } from "./todo-accepts";
import { log } from "./log";
import { installationExport } from "./installation-export";
import { spawnsAs } from "./spawn-holds";
import type { ForeignCommit, RecordDrift } from "./lander-types";
export type { ForeignCommit } from "./lander-types";
export type { RecordDrift } from "./lander-types";

/**
 * afk's lander (AFK-648, part P16 of AFK-634's plan; ADR 0059). Landing is a
 * request, not a routine each session performs: a session pushes its branch
 * to afk's remote under `s/<ref>/` and calls `land`, and one queue per repo
 * works it:
 *
 * 0. **gate**, on the request itself: a Do's change lands only once its
 *    Verify has passed it (`verifyGate`, AFK-1746), and the landing names the
 *    pass. The lander decides that from the request's session, never from
 *    its caller;
 * 1. **rebase** onto main in the lander's own clone, rewriting each commit
 *    with trailers naming its todo, its session and the person it was done
 *    for, authored and committed by afk and signed with afk's key (AFK-1042);
 * 2. **check**: run the gating checks `.afk/checks.yaml` declares *on main*,
 *    or, where the product holds guardrail changes and the branch changes
 *    that file, each as the branch declares it, above a floor of main's
 *    (`landingGroups`, AFK-9937), with only the candidate's tree, where `placeFor` says the product's
 *    checks run (`check-place/`, AFK-1101); record each journey's result
 *    from its fast check's report, by main's `.afk/journeys.yaml`, and fail
 *    a change that drops a complete journey (`journeys-gate.ts`, AFK-1852);
 * 3. **fast-forward** the workspace checkout's main, which afk's remote
 *    mirrors — every repo lands direct (AFK-742);
 * 4. **push** to the git of record: as afk's App where it lands the repo, else
 *    with the repo's own remote, and not at all where the repo holds its push.
 *    A push the git of record refuses puts main back where it was and the
 *    landing is `failed`, so afk and the git of record never part; a change
 *    the route can't push (workflows, through the App) is refused before
 *    main moves. Before any of it, the git of record's main is read: one
 *    holding commits afk's main lacks was written by something other than
 *    afk's App, and the landing is refused naming both tips (AFK-737);
 * 5. delete the branch it landed; on afk's own repo, ask for its runner
 *    image at the commit it landed (AFK-641). The landing is `landed` at the
 *    push and leaves the queue then. Until AFK-10070 it also deployed the
 *    product's integration environment (AFK-637) as a restart off the queue
 *    (AFK-2280); no product keeps one now, and the seam went with AFK-10549,
 *    so a stored landing's `restart` is only history.
 *
 * `land` is two calls (AFK-742). The first changes nothing: it hands back
 * the paths the branch changes and a diff summary, computed here. The
 * confirming call carries them back with a line on what the landing is, so
 * the safety check judges the change against the product's Ops policy on
 * the call that acts; the lander recomputes them and refuses any mismatch.
 *
 * A conflict comes back as a result naming the files and the commits on main
 * it met, with their todos and sessions from the trailers. A landing also
 * says which other branches in flight change the same files.
 *
 * The queue is in memory, one promise chain per repo, on `globalThis` so a
 * dev hot reload keeps it; the record is the `landings` and `check_runs`
 * tables. A landing afk restarted under is marked `interrupted` at boot, and
 * `land` called again starts it afresh.
 */

/** How long `land` holds before handing back a landing still in flight. */
export const LAND_HOLD_MS = 20 * 60_000;
/** How many times a landing re-rebases when main moves under its checks. */
const FF_ATTEMPTS = 3;
export const SIGNING_KEY_PATH = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "signing_ed25519");

/* ---------- git ---------- */

/**
 * afk's commit-signing key, made on first use: an SSH key only afk's server
 * reads. Held to 0600 on every use, since ssh refuses a key others can read:
 * on a hub the pod's `fsGroup` has the kubelet make its volume group-writable
 * at each start, which left every landing after a hub restart failing to
 * sign (AFK-962, 17 Oct). The look and the chmod on every use go through
 * `node:fs/promises`, since on a hub SECRETS_DIR is on the replicas' shared
 * volume, where a new leader's first calls wait seconds (AFK-14252).
 */
export async function ensureSigningKey(file = SIGNING_KEY_PATH): Promise<string> {
  if (await stat(/*turbopackIgnore: true*/ file).then(() => true, () => false)) {
    await chmod(/*turbopackIgnore: true*/ file, 0o600);
    return file;
  }
  // Made beside the key and linked into place (AFK-5105): two first uses
  // at once, as two lander test files in one shard were, had the second
  // ssh-keygen find the first's key and wait on "Overwrite (y/n)?" until
  // its 300 s timeout. link() never replaces a key, so the race's loser
  // keeps the winner's and drops its own.
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ path.dirname(file), ".signing-"));
  const made = path.join(/*turbopackIgnore: true*/ dir, "key");
  try {
    const r = await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "afk lander", "-f", made]);
    if (!r.ok) {
      if (existsSync(/*turbopackIgnore: true*/ file)) return await ensureSigningKey(file);
      throw new Error(`afk could not make its signing key: ${r.stderr}`);
    }
    try {
      linkSync(made, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return await ensureSigningKey(file);
    }
    try {
      linkSync(`${made}.pub`, `${file}.pub`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    chmodSync(file, 0o600);
    return file;
  } finally {
    // Two files and their directory, never a tree's synchronous delete (2.20).
    rmSync(made, { force: true });
    rmSync(`${made}.pub`, { force: true });
    rmdirSync(dir);
  }
}

/**
 * A rewrite signed from a private copy of afk's key (AFK-5390): written at
 * 0600 into a directory of its own under the pod's own /tmp, off afk-home,
 * and removed whatever the rewrite did. A pod that mounts afk-home while a
 * rebase signs has the kubelet's fsGroup walk turn the key itself back to
 * 0660 after {@link ensureSigningKey}'s chmod, and ssh then refuses it: the
 * copy is out of that walk's reach. `wideMode` is the key's mode where it was
 * wider than 0600 when copied, a rewrite that met a walk and still signed.
 */
async function withPrivateKey<T>(key: string, sign: (copy: string) => Promise<T>): Promise<{ value: T; wideMode: string | null }> {
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-signing-"));
  const copy = path.join(/*turbopackIgnore: true*/ dir, path.basename(key));
  try {
    // The key is on afk-home, read off the thread (AFK-14252); the copy is on the pod's own disk.
    const mode = (await stat(/*turbopackIgnore: true*/ key)).mode & 0o777;
    writeFileSync(copy, await readFile(/*turbopackIgnore: true*/ key), { mode: 0o600 });
    return { value: await sign(copy), wideMode: mode === 0o600 ? null : `0${mode.toString(8)}` };
  } finally {
    // One file and its directory, never a tree's synchronous delete (2.20).
    rmSync(copy, { force: true });
    rmdirSync(dir);
  }
}

/** git's own line where a commit couldn't be written, which a refused signature ends in. ssh ends its lines before it in \r, which git prints as `?`. */
export const SIGNING_REFUSED = /^(?:error|fatal): failed to write commit object\r?$/m;

/**
 * A rewrite's failure to sign, as the lander's side (AFK-5390): its first
 * line names signing, with ssh's reason where it printed one, never the
 * banner of @s it opens with. Null where git wrote the commit, or failed
 * for some other reason.
 */
export function signingRefusal(what: string, stderr: string): Error | null {
  if (!SIGNING_REFUSED.test(stderr)) return null;
  const lines = stderr.split("\n").map((l) => l.replace(/[\r?]+$/, "").trim());
  const why = lines.find((l) => /too open|No private key found|Load key|Couldn't load/i.test(l)) ?? "failed to write commit object";
  return new Error(`${what} couldn't sign with afk's key: ${why.replace(/\.$/, "")}`);
}

/** Config every lander rewrite runs with: afk as committer at its no-reply address, signing with its key. */
function signingConfig(key: string, email: string): string[] {
  return ["-c", "gpg.format=ssh", "-c", `user.signingkey=${key}`, "-c", "commit.gpgsign=true", "-c", `user.name=${AFK_COMMITTER}`, "-c", `user.email=${email}`];
}

/* ---------- overlap ---------- */

/**
 * The files a branch changes since it left main; none once main carries it,
 * or where it shares no history with main. `base`, where the caller has read
 * it, is the two's merge-base, null where there is none; otherwise one `git
 * diff main...sha`, which diffs from that merge-base, reads it all in one
 * process (AFK-13130).
 */
export async function changedFiles(gitDir: string, mainRef: string, sha: string, base?: string | null): Promise<string[]> {
  if (base === null || base === sha) return [];
  const diff = await heldGit(gitDir, ["diff", "--name-only", ...(base === undefined ? [`${mainRef}...${sha}`] : [base, sha])], base === undefined ? [mainRef, sha] : [base, sha]);
  return diff.ok && diff.stdout ? diff.stdout.split("\n") : [];
}

export interface Overlap {
  /** The other branch, as `s/<ref>/<branch>`. */
  branch: string;
  ref: string;
  files: string[];
}

/**
 * How near, in lines of main, two branches' changes to one file come and
 * still meet (AFK-2565): changed lines 4 or more apart are apart. Of the
 * pairs `land` named from 23 to 25 Oct, all 23 that later conflicted and
 * could be measured were within 1 line, and 72% had every shared file 4 or
 * more lines apart.
 */
export const MEET_WITHIN = 3;

/** What `land` finds of other branches in flight: those whose changes meet this one's, and those that only share files with it, far apart. */
export interface Overlaps {
  /** The branches a message is owed to, each with the files where the two changes meet. */
  overlaps: Overlap[];
  /** The branches that change some of the same files with every change far from this one's, for information: nothing is owed. */
  shares: Overlap[];
}

/**
 * Run `fn` with git's writes going to an object store of its own, borrowing
 * the bare's objects, thrown away after: how a trial merge in afk's bare copy
 * leaves nothing behind. Null where the bare can't be read.
 */
async function withScratchObjects<T>(bare: string, fn: (env: Record<string, string>) => Promise<T>): Promise<T | null> {
  const objects = await run("git", ["rev-parse", "--path-format=absolute", "--git-path", "objects"], bare);
  if (!objects.ok) return null;
  const scratch = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-try-"));
  const env = {
    GIT_OBJECT_DIRECTORY: scratch,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.stdout,
    GIT_AUTHOR_NAME: AFK_COMMITTER,
    GIT_AUTHOR_EMAIL: "noreply@afk.invalid",
    GIT_COMMITTER_NAME: AFK_COMMITTER,
    GIT_COMMITTER_EMAIL: "noreply@afk.invalid",
  };
  try {
    return await fn(env);
  } finally {
    await removeTree(scratch);
  }
}

/** A branch's change as it would stand on main: the commit of its tree merged onto main, main its only parent, or null where it can't merge cleanly. */
async function changeOnMain(bare: string, mainRef: string, sha: string, env: Record<string, string>): Promise<string | null> {
  const merged = await run("git", ["merge-tree", "--write-tree", "--no-messages", mainRef, sha], bare, env);
  const tree = merged.ok ? merged.stdout.split("\n")[0] : "";
  if (!tree) return null;
  const made = await run("git", ["commit-tree", tree, "-p", mainRef, "-m", "tried"], bare, env);
  return made.ok && made.stdout ? made.stdout : null;
}

/** A run of main's lines a change touches; an insertion between lines n and n+1 is the point n + 0.5. */
interface Span {
  from: number;
  to: number;
}

/**
 * Each of `files` with the spans of main's lines `commit` (made on main by
 * {@link changeOnMain}) changes, from `git diff -U0`. A file changed with no
 * text hunk (binary, or its mode alone) has none, and so meets whatever else
 * changes it.
 */
async function spansOf(bare: string, commit: string, files: string[], env: Record<string, string>): Promise<Map<string, Span[]> | null> {
  const diff = await run("git", ["diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", `${commit}^`, commit, "--", ...files], bare, env);
  if (!diff.ok) return null;
  const spans = new Map<string, Span[]>(files.map((f) => [f, []]));
  let file: string | null = null;
  for (const line of diff.stdout.split("\n")) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (header) {
      file = header[2];
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (!hunk || file === null) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    spans.get(file)?.push(count === 0 ? { from: start + 0.5, to: start + 0.5 } : { from: start, to: start + count - 1 });
  }
  return spans;
}

/** Whether two changes to one file come within {@link MEET_WITHIN} lines of each other; a side with no span meets. */
export function spansMeet(mine: readonly Span[], theirs: readonly Span[]): boolean {
  if (mine.length === 0 || theirs.length === 0) return true;
  return mine.some((a) => theirs.some((b) => Math.max(a.from - b.to, b.from - a.to) <= MEET_WITHIN));
}

/**
 * The paths a check's `hands_back:` owns on main (AFK-2564), by the matcher
 * the lander judges a hand-back by: the lander writes them from main itself,
 * so no two changes meet in one. Only a check with no `paths:`, which runs on
 * every landing, as `copies` does: one with `paths:` may not run, and then a
 * hand edit lands as written.
 */
async function handedBackOnMain(bare: string, mainRef: string): Promise<(p: string) => boolean> {
  const checks = await checksAt(bare, mainRef).catch(() => null);
  const owners = (checks?.checks ?? []).flatMap((c) => (c.handsBack && c.paths === null ? [ownedBy(c.handsBack)] : []));
  return (p) => owners.some((owned) => owned(p));
}

/**
 * Other sessions' branches still in flight on afk's remote that change any
 * of the files this one does, split by whether the two changes meet
 * (AFK-2565). A branch main already carries changes nothing, so it drops out
 * by itself, and so does a file whose copy on the other branch is main's
 * already: a pre-rebase copy of a commit that landed (AFK-935). A closed
 * todo's branches wait out the sweep's grace for a revived Do, but are not in
 * flight, so `closed` (push prefixes) leaves them out. A path a check hands
 * back is left out too.
 *
 * Whether two changes meet has one decider, merge-tree, as a conflict has
 * (`tryRebase`): each branch is merged onto main, and the two results merged
 * with main as their base. A shared file meets where that merge conflicts, or
 * where the two changes come within {@link MEET_WITHIN} lines of main's
 * (`git diff -U0` of each against main). A branch that won't merge onto main
 * meets on every file it shares, as does any file a trial can't read.
 */
export async function sharesWith(
  bare: string,
  mainRef: string,
  ownPrefix: string,
  sha: string,
  { closed = [], base, branches }: SharesRead = {},
): Promise<Overlaps> {
  const none: Overlaps = { overlaps: [], shares: [] };
  const handedBack = await handedBackOnMain(bare, mainRef);
  const mine = new Set((await changedFiles(bare, mainRef, sha, base)).filter((f) => !handedBack(f)));
  if (mine.size === 0) return none;
  const refs = await branchesInFlight(bare, branches);
  if (!refs) return none;
  const shared: (Overlap & { obj: string })[] = [];
  for (const line of refs.split("\n")) {
    const [refname, obj] = line.split(" ");
    if (refname.startsWith(ownPrefix) || closed.some((p) => refname.startsWith(p))) continue;
    const theirs = (await changedFiles(bare, mainRef, obj)).filter((f) => mine.has(f));
    if (theirs.length === 0) continue;
    const unlanded = await heldGit(bare, ["diff", "--name-only", mainRef, obj, "--", ...theirs], [mainRef, obj]);
    const files = unlanded.ok && unlanded.stdout ? unlanded.stdout.split("\n") : [];
    if (files.length === 0) continue;
    const short = refname.replace(/^refs\/heads\//, "");
    shared.push({ branch: short, ref: short.split("/")[1] ?? "", files, obj });
  }
  if (shared.length === 0) return none;
  const split = await withScratchObjects(bare, async (env) => {
    const out: Overlaps = { overlaps: [], shares: [] };
    const ours = await changeOnMain(bare, mainRef, sha, env);
    const ourSpans = ours ? await spansOf(bare, ours, [...mine], env) : null;
    for (const { obj, ...o } of shared) {
      const meet = await meetingFiles(bare, ours, ourSpans, await changeOnMain(bare, mainRef, obj, env), o.files, env);
      const apart = o.files.filter((f) => !meet.has(f));
      if (meet.size > 0) out.overlaps.push({ ...o, files: o.files.filter((f) => meet.has(f)) });
      if (apart.length > 0) out.shares.push({ ...o, files: apart });
    }
    return out;
  });
  // Where the bare can't be tried, every share is owed, as it was before the trial.
  return split ?? { overlaps: shared.map(({ obj: _obj, ...o }) => o), shares: [] };
}

/** What a caller of {@link sharesWith} has already read, so it isn't read again (AFK-13130). */
interface SharesRead {
  /** {@link closedNamespaces}' push prefixes, whose branches are left out. */
  closed?: string[];
  /** The branch's merge-base with main, null where they share none. */
  base?: string | null;
  /** {@link branchesInFlight} as read, null where git couldn't list them. */
  branches?: string | null;
}

/** Each branch under `refs/heads/s/` with its tip, a line each: null where git couldn't list them, or there are none. `listed` is them as a caller already read them. */
async function branchesInFlight(bare: string, listed?: string | null): Promise<string | null> {
  if (listed !== undefined) return listed;
  const refs = await branchesUnder(bare, "refs/heads/s/");
  return refs.ok && refs.stdout ? refs.stdout : null;
}

/** Of `files`, those where two changes made on main meet: every one where either is missing or a trial can't read it. */
async function meetingFiles(
  bare: string,
  ours: string | null,
  ourSpans: Map<string, Span[]> | null,
  theirs: string | null,
  files: string[],
  env: Record<string, string>,
): Promise<Set<string>> {
  if (!ours || !ourSpans || !theirs) return new Set(files);
  const merged = await run("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs], bare, env);
  // Exit 1 with the files that conflict after the tree; any other failure says nothing, so all meet.
  const [tree, ...conflicted] = merged.stdout.split("\n").filter(Boolean);
  if (!merged.ok && (!tree || conflicted.length === 0)) return new Set(files);
  const meet = new Set(conflicted.filter((f) => files.includes(f)));
  const theirSpans = await spansOf(bare, theirs, files, env);
  if (!theirSpans) return new Set(files);
  for (const f of files) if (spansMeet(ourSpans.get(f) ?? [], theirSpans.get(f) ?? [])) meet.add(f);
  return meet;
}

/** The branches in flight whose changes meet this one's ({@link sharesWith}), each with the files where they meet. */
export async function overlapsWith(
  bare: string,
  mainRef: string,
  ownPrefix: string,
  sha: string,
  closed: string[] = [],
): Promise<Overlap[]> {
  return (await sharesWith(bare, mainRef, ownPrefix, sha, { closed })).overlaps;
}

/** An overlap as `land` hands it back: with the live session to message about it, or null where none is (AFK-1405). */
export interface OverlapToTell {
  branch: string;
  ref: string;
  /** The live session on the overlapping todo, by the name `SendMessage` takes; null where nobody is live on it. */
  session: string | null;
  /** Where `session` is live: whether the caller has sent a message naming that todo's ref yet (AFK-1696). */
  messaged?: boolean;
  files: string[];
}

/** Whether a `SendMessage` `to` reaches the session on `ref`, by ref as `rule-compliance.ts` counts it. */
function namesRef(to: string, ref: string): boolean {
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|/)${escaped}($|[^-0-9A-Za-z])`).test(to);
}

/**
 * Each overlap with the live Do or Chat on its todo, from the names of the
 * sessions live now. A branch whose session has parked, rested or ended has
 * nobody to message, so it says so rather than leave the caller to find
 * out (AFK-1405): 47 of 60 unmessaged overlaps on 18 Oct named one. A live
 * one says whether the caller has messaged it (AFK-1696), from `messagedTo`,
 * the `to` of each message the caller has sent: a re-land after a conflict
 * named peers the first call hadn't, and five of nine misses confirmed
 * without messaging them.
 */
export function overlapsToTell(
  overlaps: readonly Overlap[],
  slug: string,
  live: ReadonlySet<string>,
  messagedTo: readonly string[] = [],
): OverlapToTell[] {
  return overlaps.map(({ branch, ref, files }) => {
    const session = (["do", "chat"] as const).map((job) => productSessionName(slug, job, ref)).find((name) => live.has(name)) ?? null;
    if (!session) return { branch, ref, session, files };
    return { branch, ref, session, messaged: messagedTo.some((to) => namesRef(to, ref)), files };
  });
}

/** What `land` says to do about the live overlaps the caller hasn't messaged, or null where there are none (AFK-1696). */
export function unmessagedLine(overlaps: readonly OverlapToTell[], state: string): string | null {
  const names = [...new Set(overlaps.filter((o) => o.session && o.messaged === false).map((o) => o.session!))];
  if (names.length === 0) return null;
  const one = names.length === 1;
  const when =
    state === "confirm" ? "before you confirm"
    : state === "landed" ? "now, since your change is on main and theirs meets it when they rebase"
    : state === "queued" || state === "running" ? "now, while this lands"
    : "before you land again";
  return `${names.join(", ")} ${one ? "changes" : "change"} the same lines as you, or near them, and ${one ? "hasn't" : "haven't"} heard from you: message ${one ? "it" : "each"} with SendMessage ${when}.`;
}

/* ---------- the queue ---------- */

interface LanderState {
  /** A counter naming each turn that probes a hold (AFK-4822). */
  seq?: number;
  queues: Map<string, Promise<void>>;
  waiters: Map<string, Set<() => void>>;
  scheduled: Set<string>;
  /** The landings this server has queued and not finished (AFK-2013): a takeover leaves them to it. */
  mine?: Set<string>;
  /** Those still waiting for their turn, with what an early end records (AFK-2279). */
  waiting?: Map<string, Waiting>;
  /** Each repo's chain of early tries, so a burst of landings tries in turn. */
  tries?: Map<string, Promise<void>>;
  /** Each repo's landings in flight, in the order they reach main (AFK-2437). */
  trains?: Map<string, Train>;
  /** Each lander clone's chain of fetches, so two landings in flight never fetch into it at once. */
  fetches?: Map<string, Promise<unknown>>;
  /** Each repo queue's hold, while a failure on the lander's side would fail every landing on it (AFK-4822). */
  holds?: Map<string, Hold>;
  /** When a landing on a repo last passed a kind of step, by `<repo's queue>#<kind>` (AFK-4822). */
  passes?: Map<string, { at: number }>;
  /** The landings waiting to run again once one passes it, by the same key. */
  passWakers?: Map<string, Set<() => void>>;
  /** Each repo queue's last hold, when it lifted and by what (AFK-4822). */
  lifts?: Map<string, Lift>;
  /** The repos whose docs export is staging (AFK-4974): off the queue, one at a time. */
  docsStaging?: Set<string>;
  /** The reading clones a job of this server holds (AFK-4974), which no read of a left one removes. */
  readsLive?: Set<string>;
  /** The cell each repo's train grows by the room of, by its queue, as its depth was last read (AFK-7973): null where none. */
  roomCells?: Map<string, string | null>;
  /**
   * The landings a takeover put back that were on a train (AFK-8733), each
   * with its place there, front first, and what its last life's base carried:
   * a turn takes them before any other, in that order, so the train re-forms
   * as it stood.
   */
  rejoining?: Map<string, { place: number; carried: string[] | null }>;
  /** The settles of merged pull requests queued on their repos' queues (AFK-10615), by landing: one each, however many ticks see the merge. */
  settling?: Map<string, Promise<"landed" | "merged" | null>>;
}
/** A landing waiting for its turn: its repo's queue, the fields every end of it carries, and what its turn runs. */
interface Waiting {
  key: string;
  base: Record<string, unknown>;
  run: (car: Car) => Promise<void | GaveUp>;
  branch: string;
  productId: string;
  repoName: string;
  /** Held for a person's verdict on its guardrail (AFK-4588), so it waits for no room (AFK-7973). */
  held?: boolean;
  /** Puts no pod on its cell's checks pool, as the docs export (AFK-8178), so it waits for no room there. */
  roomless?: boolean;
}
const g = globalThis as unknown as { __afkLander?: LanderState };
const state: LanderState = (g.__afkLander ??= { queues: new Map(), waiters: new Map(), scheduled: new Set() });
const mine = (state.mine ??= new Set());
const waiting = (state.waiting ??= new Map());
const tries = (state.tries ??= new Map());
const trains = (state.trains ??= new Map());
const fetches = (state.fetches ??= new Map());
const holds: Map<string, Hold> = (state.holds ??= new Map());
const passes: Map<string, { at: number }> = (state.passes ??= new Map());
const passWakers: Map<string, Set<() => void>> = (state.passWakers ??= new Map());
const lifts: Map<string, Lift> = (state.lifts ??= new Map());
const settling: Map<string, Promise<"landed" | "merged" | null>> = (state.settling ??= new Map());
const docsStaging: Set<string> = (state.docsStaging ??= new Set());
const readsLive: Set<string> = (state.readsLive ??= new Set());
const roomCells: Map<string, string | null> = (state.roomCells ??= new Map());
const rejoining: Map<string, { place: number; carried: string[] | null }> = (state.rejoining ??= new Map());

/**
 * A repo's landings in flight (AFK-2437), in the order they reach main: up
 * to main's `depth:` of them, each checked on main plus the candidates of
 * the landings ahead of it, so main moves one landing at a time, each
 * exactly as it was checked. A landing that runs the train holds a turn of
 * Install now's hold (AFK-2639) until it ends. `wakers` are what waits on a
 * landing of it changing.
 */
interface Train {
  cars: Car[];
  wakers: Set<() => void>;
}
/** A landing in flight on its repo's train, with what it holds of its room there (AFK-4435). */
export interface Car extends RoomCar {
  id: string;
  /** Its worktree of the lander's clone: 0 is the clone itself. */
  slot: number;
  /**
   * What it is doing: rebasing; checking, or waiting to land, on
   * `candidate`, the commit it would leave main at; or failing, an end it
   * met before that end is written (on main, on a base that can still
   * move, or at a push that failed), read as never landing (AFK-10892).
   */
  state: "rebasing" | "candidate" | "failing";
  candidate: string | null;
  /** The commit it landed, or null where it ended without landing; undefined while in flight. */
  ended?: string | null;
  /**
   * Where its candidate moved only by what checks handed back (AFK-7991):
   * by the lander's commit of what its own handed back, or by being checked
   * again on a candidate ahead that moved so.
   */
  handedBack?: HandBackMove;
  /** Puts no pod on its cell's checks pool, as the docs export (AFK-8178): it holds no new Do there, and its end lets none start. */
  roomless?: boolean;
  /** The landings ahead its base carries, front first (AFK-6351): those the car it was checked on carried, and that car. */
  carries?: string[];
  /** When it joined the train (AFK-8733), which each attempt writes on its row, so a takeover puts it back in its place. */
  joinedAt?: string;
  /** What its base carried in afk's last life (AFK-8733), where a takeover put it back from a train: its first attempt names any landing that moved since. */
  carriedBefore?: string[];
  /** What it assumed of the landings ahead when its base was taken (AFK-5821), until it ends. */
  assumed?: Assumed[];
}
/**
 * A candidate's move by what checks handed back (AFK-7991): every candidate
 * it moved `from`, to the one it is now, or null while it is rebased onto
 * the moved candidate ahead, the checks that handed back and the paths
 * their commits changed. A landing behind checked on any of `from` runs
 * again only those checks, where its own tree moved by nothing they don't own.
 */
export interface HandBackMove {
  from: string[];
  to: string | null;
  checks: string[];
  paths: string[];
}

/** A car's move from its candidate now, by what `checks` handed back, carried on from any such move that led to it. */
function handBackFrom(car: Car, to: string | null, checks: string[], paths: string[]): HandBackMove {
  const prev = car.handedBack && car.handedBack.to === car.candidate ? car.handedBack : null;
  return {
    from: [...(prev?.from ?? []), ...(car.candidate ? [car.candidate] : [])],
    to,
    checks: [...new Set([...(prev?.checks ?? []), ...checks])],
    paths: [...new Set([...(prev?.paths ?? []), ...paths])],
  };
}
/** What a landing assumed of one ahead of it when it was checked: that it lands exactly `lands`, or, where null, that it never lands. */
export interface Assumed {
  car: Car;
  lands: string | null;
}

function trainOf(key: string): Train {
  let train = trains.get(key);
  if (!train) trains.set(key, (train = { cars: [], wakers: new Set() }));
  return train;
}

/** Wake whatever waits on the train. */
function moved(train: Train): void {
  // The head stamps when it became the head, which its pods' deadlines for room count from (AFK-4435).
  if (train.cars[0]) becameHead(train.cars[0]);
  const wakers = [...train.wakers];
  train.wakers.clear();
  for (const wake of wakers) wake();
  // A new Do held behind a landing of it looks again (AFK-7973).
  landingsMoved();
}

/** Until a landing of the train next changes. */
const change = (train: Train) => new Promise<void>((resolve) => train.wakers.add(resolve));

function setCar(key: string, car: Car, patch: Partial<Pick<Car, "state" | "candidate" | "handedBack">>): void {
  Object.assign(car, patch);
  // Checked again, it asks for every pod afresh, so what its last pods said of room goes.
  if (patch.state === "rebasing") resetRoom(car);
  moved(trainOf(key));
}

/**
 * A landing leaves its train, having landed `landed` or, where null, not
 * landed; `ends` is false where it gave its turn up to rejoin the queue.
 * Only its first end counts.
 */
function endCar(key: string, car: Car, landed: string | null, ends = true): void {
  if (car.ended !== undefined) return;
  const train = trainOf(key);
  car.ended = landed;
  car.candidate = null;
  // An ended car's base no longer matters, and what it assumed would keep every car ahead of it in memory.
  car.assumed = undefined;
  train.cars = train.cars.filter((c) => c !== car);
  if (ends && landed !== null && !car.roomless) landedIn(key);
  moved(train);
}

/**
 * A landing of the repo's queue landed, one that puts pods on its cell's
 * checks pool: one new Do held there may start where the repo's own
 * landings wait (AFK-8178, AFK-9291). One that ends otherwise, on the train
 * or while it waits its turn, earns none.
 */
function landedIn(key: string): void {
  const cell = roomCells.get(key);
  if (!cell) return;
  const ofRepo = new Set<string>((trains.get(key)?.cars ?? []).map((c: Car) => c.id));
  for (const [id, w] of waiting) if (w.key === key) ofRepo.add(id);
  landingLanded(cell, ofRepo);
}

/**
 * Where a landing is checked (AFK-2437): on the candidate of the nearest
 * landing ahead of it still meaning to land, assuming that each failing one
 * between them never lands, or on main where none is. While that nearest
 * one rebases its candidate isn't known, so this waits; and so it does
 * while a landing ahead is checked, or failing, on a base that no longer
 * stands (AFK-5821), since it is checked again once its run ends and only
 * then is its next candidate known.
 */
export async function ontoOf(train: Pick<Train, "cars" | "wakers">, car: Car): Promise<{ onto: string | null; assumed: Assumed[] }> {
  for (;;) {
    const ahead = train.cars.slice(0, train.cars.indexOf(car)).reverse();
    const assumed: Assumed[] = [];
    let rebasing = false;
    for (const a of ahead) {
      if (a.state !== "rebasing" && baseBroken(a)) {
        rebasing = true;
        break;
      }
      if (a.state === "failing") {
        assumed.push({ car: a, lands: null });
        continue;
      }
      if (a.state === "candidate" && a.candidate) {
        assumed.push({ car: a, lands: a.candidate });
        return { onto: a.candidate, assumed };
      }
      rebasing = true;
      break;
    }
    if (!rebasing) return { onto: null, assumed };
    await change(train as Train);
  }
}

/**
 * Whether a landing in flight is checked on a base that no longer stands
 * (AFK-5821): one it assumed of has ended or moved otherwise than a
 * hand-back (AFK-7991), or is itself checked on such a base, read down the
 * chain, since a car records only the nearest candidate it was checked on.
 */
function baseBroken(car: Car): boolean {
  for (const { car: a } of car.assumed ?? []) if (a.ended === undefined && a.state !== "rebasing" && baseBroken(a)) return true;
  const now = standsNow(car.assumed ?? []);
  return now !== null && !now.stands && !now.handedBack;
}

/** {@link stands} as it reads now: null while some landing it assumed of is still in flight as assumed. */
function standsNow(assumed: Assumed[]): { stands: true } | { stands: false; handedBack?: HandBackMove; moved: Car } | null {
  let open = false;
  let handedBack: { move: HandBackMove; car: Car } | undefined;
  for (const { car: a, lands } of assumed) {
    const back = lands !== null && a.handedBack?.from.includes(lands) ? a.handedBack : undefined;
    if (a.ended !== undefined) {
      if (a.ended === lands) continue;
      if (back && back.to !== null && a.ended === back.to) {
        handedBack = { move: back, car: a };
        continue;
      }
      return { stands: false, moved: a };
    }
    if (lands === null ? a.state !== "failing" : a.state !== "candidate" || a.candidate !== lands) {
      // Rebased onto a candidate ahead that moved by a hand-back, it moves by one too once its candidate is known.
      if (back && back.to === null && a.state === "rebasing") {
        open = true;
        continue;
      }
      if (back && a.state === "candidate" && a.candidate === back.to) {
        handedBack = { move: back, car: a };
        continue;
      }
      return { stands: false, moved: a };
    }
    open = true;
  }
  if (handedBack) return { stands: false, handedBack: handedBack.move, moved: handedBack.car };
  return open ? null : { stands: true };
}

/**
 * Whether what a landing was checked on stands (AFK-2437): it stands once
 * every landing it assumed of has ended as assumed, and doesn't as soon as
 * one ended otherwise, or no longer means to (a failing one rebases again,
 * or one whose candidate it was checked on moves to another). Where the
 * only such move is the candidate it was checked on gaining the lander's
 * commit of what its checks handed back, in flight or landed, it doesn't
 * stand either, and `handedBack` says so (AFK-7991): only the checks that
 * commit names need run again. Where it doesn't stand, `moved` is the
 * landing whose move set it aside (AFK-6351).
 */
export async function stands(train: Pick<Train, "cars" | "wakers">, assumed: Assumed[]): Promise<{ stands: true } | { stands: false; handedBack?: HandBackMove; moved: Car }> {
  for (;;) {
    const now = standsNow(assumed);
    if (now) return now;
    await change(train as Train);
  }
}

/**
 * How a repo's train grows (AFK-2437, AFK-4435): where its checks run in a
 * cell with a checks pool, by room, up to the `depth:` main's checks file
 * declares as a ceiling, else by room alone (AFK-8991), since a landing
 * joins only while every pod ahead of it is placed and none wants room; in
 * a cell with none, up to that `depth:`, else one at a time (AFK-5387), since nothing
 * there bounds what a deep train takes of the cell's room; one at a time
 * where main's file can't be read.
 */
async function depthOf(productId: string, repoName: string): Promise<{ byRoom: boolean; ceiling: number }> {
  const one = { byRoom: false, ceiling: 1 };
  const product = await getProduct(productId);
  if (!product) return one;
  const place = placeFor(product);
  if (place.where !== "cell") return one;
  const shown = await checksOnMain(bareRepoPath(product.slug, repoName));
  if (!shown.ok) return one;
  let depth: number | undefined;
  try {
    depth = parseChecks(shown.stdout).depth;
  } catch {
    return one;
  }
  // By room only where a checks pool bounds the train (AFK-5387); in a cell with none, the repo's depth, else one.
  const cell = await place.byRoom(product);
  roomCells.set(queueKey(productId, repoName), cell);
  return cell ? { byRoom: true, ceiling: depth ?? Number.POSITIVE_INFINITY } : { byRoom: false, ceiling: depth ?? 1 };
}

/** Main's checks file as afk's copy holds it, read at main's commit where git's files say it, so the read is the one the ask kept (AFK-14743). */
async function checksOnMain(bare: string): Promise<RunResult> {
  const at = (await headCommitOf(bare)) ?? "HEAD";
  return await heldGit(bare, ["show", `${at}:${CHECKS_PATH}`], [at]);
}

/**
 * The landings of this server that wait for room, each with the cell its
 * checks run in (AFK-7973), which a new Do there waits behind (AFK-4037):
 * where a repo's train grows by its cell's room, each landing on the train
 * with a pod not yet placed, or not yet asked, and each queued for its turn.
 * None of a train that waits only for a node its pool is adding; none queued
 * behind a hold on the lander (AFK-4822), whose probe counts once on the
 * train; none held for a person's verdict on its guardrail; and none that
 * puts no pod on the checks pool, as the docs export (AFK-8178).
 */
export function landingsWaitingForRoom(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, cell] of roomCells) {
    if (!cell) continue;
    const cars = trains.get(key)?.cars ?? [];
    if (growing(cars)) continue;
    for (const c of cars) if (!placed(c) && !c.roomless) out.set(c.id, cell);
    if (holds.has(key)) continue;
    for (const [id, w] of waiting) if (w.key === key && !w.held && !w.roomless) out.set(id, cell);
  }
  return out;
}

landingWaitsFrom(landingsWaitingForRoom);

/** Whether a train takes another landing: by its room in a cell (`train-room.ts`), else while it is empty. */
export function trainTakes(cars: readonly RoomCar[], depth: { byRoom: boolean; ceiling: number }): boolean {
  return depth.byRoom ? joins(cars, depth.ceiling) : cars.length < depth.ceiling;
}

/** Until the repo's train has room for another landing. */
async function roomOn(key: string, productId: string, repoName: string): Promise<void> {
  const train = trainOf(key);
  for (;;) {
    // Listening before the read, so a landing that ends, or a pod that says where it stands, while depth is read still wakes it.
    const next = change(train);
    if (trainTakes(train.cars, await depthOf(productId, repoName))) return;
    await next;
  }
}

/** A repo's train as a landing's seat reads it (AFK-4435): its landings as they stand at each read. */
function trainView(key: string): RoomTrain<Car> {
  const train = trainOf(key);
  return {
    get cars() {
      return train.cars;
    },
    moved: () => moved(train),
    change: () => change(train),
  };
}

/** Until the repo's train is empty: lander work other than a landing runs on main with nothing in flight. */
async function drained(key: string): Promise<void> {
  const train = trainOf(key);
  while (train.cars.length > 0) await change(train);
}

/** A turn of a repo's queue: `rename` says what it runs, and `keep` keeps its hold on Install now past the job, for whoever calls what it returns. */
interface Turn {
  rename: (what: string) => void;
  keep: () => () => void;
}

/**
 * A job on a repo's queue, after the one before it. It claims its turn only
 * while no release holds the lander (AFK-2639, `install-hold.ts`), so Install
 * now's swap never cuts its checks off; `what` is how the hold names it.
 */
function enqueue(
  key: string,
  job: (turn: Turn) => Promise<void>,
  what = `lander work on ${key.split("/").slice(1).join("/")}`,
  ready: () => Promise<void> = () => drained(key),
): void {
  const before = state.queues.get(key) ?? Promise.resolve();
  const next = before.catch(() => {}).then(async () => {
    // Before its claim, so a turn waiting for room never holds Install now's swap.
    await ready();
    const done = await claimTurn(what);
    let kept = false;
    try {
      await job({ rename: done.rename, keep: () => ((kept = true), done) });
    } finally {
      if (!kept) done();
    }
  });
  state.queues.set(key, next);
  void next.catch((e: unknown) => log.error("lander", `lander ${key}`, e));
}

/**
 * A landing on its repo's queue, this server's until it ends, so a takeover
 * never queues it twice. Until its turn it is `waiting`, where an early try
 * may end it (AFK-2279).
 *
 * Each landing queued is one turn on its repo's queue, but a turn is not
 * bound to the landing that queued it (AFK-4073): it takes the waiting
 * landing first in the store's queue order, read as the turn comes
 * (`repoQueue`): the tech lead's fix for a check red on main (AFK-8433),
 * then an open incident's by the oldest mark, else the one first asked, so
 * a re-ask after a conflict takes its old place (AFK-5118). A landing
 * already running is never interrupted, and whichever is taken rebases and checks on main as it
 * stands then. The turn takes it out of `waiting` with no await between the
 * last look and the take, so a try never ends a landing that has started,
 * and a landing a try ended never starts.
 *
 * A turn comes once the repo's train has room (AFK-2437): it puts the
 * landing it takes on the train and ends, so the next turn can take another
 * while this one is checked, up to main's `depth:`. The turn, and the train
 * work it starts, spawn as the lander's (`spawnsAs`, AFK-7713).
 */
function enqueueLanding(productId: string, repoName: string, id: string, base: Record<string, unknown>, run: (car: Car) => Promise<void | GaveUp>, branch: string, held = false, roomless = false): void {
  mine.add(id);
  const key = queueKey(productId, repoName);
  waiting.set(id, { key, base, run, branch, productId, repoName, ...(held ? { held } : {}), ...(roomless ? { roomless } : {}) });
  enqueue(key, (turn) => spawnsAs("lander", () => takeTurn(key, turn)), `the landing of ${branch} on ${repoName}`, async () => {
    await roomOn(key, productId, repoName);
    // A hold on the queue starts nothing but the one try that probes it (AFK-4822).
    await heldTurn(key);
  });
}

/** One turn of a repo's landing queue: the waiting landing it takes, put on the repo's train and run there to its end. */
async function takeTurn(key: string, turn: Turn): Promise<void> {
  // This turn probes the queue's hold, where one stands (AFK-4822): whatever it takes is the try.
  if (holds.get(key)?.prober === "turn") holds.get(key)!.prober = `turn:${(state.seq = (state.seq ?? 0) + 1)}`;
  const probe = holds.get(key)?.prober ?? null;
  try {
    await takeOne(key, turn, probe);
  } catch (e) {
    if (probe) probeEnded(key, probe);
    throw e;
  }
}

async function takeOne(key: string, turn: Turn, probe: string | null): Promise<void> {
  const ofKey = () => [...waiting].filter(([, w]) => w.key === key);
  const first = ofKey()[0];
  if (!first) {
    if (probe) probeEnded(key, probe);
    return;
  }
  const order = await repoQueue(first[1].productId, first[1].repoName).catch((e: unknown) => {
    log.warn("lander", `${key}: the queue's order unread, so this turn takes the landings as they joined`, e);
    return [];
  });
  const left = ofKey();
  if (left.length === 0) {
    if (probe) probeEnded(key, probe);
    return;
  }
  const place = new Map(order.map((l, i) => [l.id, i]));
  // A landing a takeover put back from a train goes first, in its place there (AFK-8733): the queue orders by first ask, which a re-ask copies.
  const at = (id: string) => (rejoining.has(id) ? rejoining.get(id)!.place - rejoining.size - 1 : (place.get(id) ?? Number.MAX_SAFE_INTEGER));
  const [id, w] = left.reduce((best, x) => (at(x[0]) < at(best[0]) ? x : best));
  waiting.delete(id);
  const back = rejoining.get(id);
  rejoining.delete(id);
  turn.rename(`the landing of ${w.branch} on ${w.repoName}`);
  const train = trainOf(key);
  const slots = new Set(train.cars.map((c) => c.slot));
  let slot = 0;
  while (slots.has(slot)) slot++;
  const car: Car = { id, slot, state: "rebasing", candidate: null, joinedAt: new Date().toISOString(), ...(back?.carried ? { carriedBefore: back.carried } : {}), ...freshRoom(), ...(w.roomless ? { roomless: true } : {}) };
  train.cars.push(car);
  moved(train);
  const release = turn.keep();
  void (async () => {
    let gaveUp: void | GaveUp = undefined;
    try {
      gaveUp = await w.run(car);
    } catch (e) {
      log.error("lander", `lander ${key}`, e);
    } finally {
      endCar(key, car, null, !gaveUp);
      release();
      if (!gaveUp) mine.delete(id);
      if (probe) probeEnded(key, probe);
    }
    // Off the queue until then, and still this server's, so a takeover never queues it twice.
    if (gaveUp) void gaveUp.rejoin.then(() => enqueueLanding(w.productId, w.repoName, id, w.base, w.run, w.branch, false, w.roomless));
  })();
}

/**
 * A landing that gave its turn up (AFK-2482): it rejoins its repo's queue
 * once `rejoin` resolves, as the same landing, so the store's queue order
 * keeps its place by its row (AFK-5118); a landing the lander runs again
 * after a failure on its own side does the same (AFK-4822).
 */
interface GaveUp {
  rejoin: Promise<void>;
}

/** A job on a repo's queue whose result the caller waits on. */
function onQueue<T>(key: string, job: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => enqueue(key, () => job().then(resolve, reject)));
}

function settled(id: string): void {
  for (const wake of state.waiters.get(id) ?? []) wake();
  state.waiters.delete(id);
  // A Do asleep on it hears at the push, and once it ends (AFK-2290).
  void landingMoved(id);
}

const inFlight = (l: Landing) => l.state === "queued" || l.state === "running";

/** Wait for a landing to end, up to `ms`: it comes back as it stands either way. */
export async function holdLanding(id: string, ms = LAND_HOLD_MS): Promise<Landing | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const l = await getLanding(id);
    if (!l || !inFlight(l)) return l;
    const left = deadline - Date.now();
    if (left <= 0) return l;
    await new Promise<void>((resolve) => {
      const set = state.waiters.get(id) ?? new Set();
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      // A poll as well, should the landing end in another process's queue.
      const timer = setTimeout(() => {
        set.delete(wake);
        resolve();
      }, Math.min(left, 5_000));
      set.add(wake);
      state.waiters.set(id, set);
    });
  }
}

export interface LandRequest {
  productId: string;
  repoName: string;
  sessionId: string | null;
  /** The session's namespace on afk's remote: its todo's ref, or its own. */
  ref: string;
  /** The todo the work is for, for the trailer; null for a session on none. */
  todoRef: string | null;
  branch: string;
  /**
   * The owner's recorded DCO 1.1 certification, `Name <email>`, for a repo
   * whose landings need one (`ProductRepo.dco`, AFK-1042): its confirming
   * call is refused without it.
   */
  signedOffBy?: string | null;
  /** The confirming call's echo of the preview, and what the landing is; absent on the preview. */
  confirm?: LandConfirm;
  /** The failed lines a person let through the todo's Accepts (AFK-5870), as the gate read them: set by `requestLanding`, never by its caller. */
  letThrough?: LetThroughLine[];
  /** The check red on main this landing fixes, the tech lead's mark (AFK-8433): the queue takes it first. */
  fixes?: string | null;
}

/** What `land`'s confirming call carries for the safety check to judge. */
export interface LandConfirm {
  what: string;
  paths: string[];
  diff: string;
}

/** What the branch changes since it left main, as the preview hands it back. */
export interface LandPreview {
  head: string;
  paths: string[];
  /** One line per path: `+added -deleted path`, or `binary path`. */
  diff: string;
}

/**
 * A branch's change against its merge-base with main: computed against the
 * merge-base, so main moving between the preview and the confirming call
 * leaves a correct echo correct.
 */
export async function previewOf(gitDir: string, mainRef: string, sha: string, known?: string | null): Promise<LandPreview> {
  const base = known !== undefined ? known : await mergeBase(gitDir, mainRef, sha);
  if (base === null || base === sha) return { head: sha, paths: [], diff: "" };
  // As the landing reads it once rebased: both sides of a rename (AFK-2557).
  const change = await readChange(gitDir, base, sha);
  const lines = change.files.map((f) => (f.added === null ? `binary ${f.path}` : `+${f.added} -${f.deleted} ${f.path}`));
  return { head: sha, paths: pathsOf(change), diff: lines.join("\n") };
}

const norm = (text: string) => text.split("\n").map((l) => l.trim().replace(/\s+/g, " ")).filter(Boolean).join("\n");

/** Why a confirming call doesn't match the real change, or null when it does. */
export function confirmMismatch(preview: LandPreview, confirm: LandConfirm): string | null {
  const want = [...preview.paths].sort();
  const got = [...new Set(confirm.paths.map((p) => p.trim()))].sort();
  const missing = want.filter((p) => !got.includes(p));
  const extra = got.filter((p) => !want.includes(p));
  if (missing.length > 0 || extra.length > 0) {
    return `the paths don't match the branch's change${missing.length ? `; it also changes ${missing.join(", ")}` : ""}${extra.length ? `; it doesn't change ${extra.join(", ")}` : ""}`;
  }
  if (norm(confirm.diff) !== norm(preview.diff)) return "the diff summary doesn't match the branch's change";
  if (!confirm.what.trim()) return "say in `what` what the landing is";
  return null;
}

/** The paths a route can't push to its git of record, among those a landing changes. */
export function unpushable(route: RecordRoute, paths: string[]): string[] {
  // afk's App has no Workflows permission, and GitHub refuses its push of any
  // workflow change; while workflows exist, changing one is the user's act.
  return route === "app-main" ? paths.filter((p) => p.startsWith(".github/workflows/")) : [];
}

/**
 * Queue a landing of `s/<ref>/<branch>`, or join the one already in flight
 * for that branch. Refuses at once what cannot land: a repo not on the
 * lander, or a branch afk's remote doesn't have.
 */
/**
 * A branch that shares no history with main (AFK-1045): cut before a main
 * that was re-rooted, as afk's was when it was published from one fresh
 * commit. A rebase would replay the whole of the old history onto main,
 * and a public repo's main would publish it, so it is refused, never landed.
 */
export const NO_SHARED_HISTORY =
  "your branch shares no history with main, which was re-rooted since you cut it: re-cut it from main (git fetch origin && git rebase --onto origin/main <your branch's base>) and land again";

/**
 * `land`'s `fixes` (AFK-8433): the tech lead's mark on its fix for a check
 * red on main, which the lander takes ahead of every other queued landing
 * (`QUEUE_ORDER` in `store/landings.ts`), so the landings that check would
 * fail wait behind the fix rather than fail ahead of it. Verification
 * standard 1.1 has only the tech lead land such a fix, alone, and keeps one
 * out of a Do's branch.
 *
 * Why `land` refuses to mark a landing as fixing `check`, or null where it
 * may: only the tech lead of the landing's own product marks one, for a
 * check main's `.afk/checks.yaml` declares, and only while that check is red
 * on the repo's landings (`checkRedOnLandings`).
 */
export function fixesRefusal(o: {
  check: string;
  session: Pick<HarnessSession, "altitude" | "attachId" | "job"> | null;
  productId: string;
  repoName: string;
  declared: readonly string[];
  red: boolean | null;
}): string | null {
  const { check, session, productId, repoName, declared, red } = o;
  if (!session || session.altitude !== "product" || session.job !== "tech_lead" || session.attachId !== productId) {
    return `only this product's tech lead marks a landing as fixing a check red on main (Verification standard 1.1): land without fixes`;
  }
  if (!declared.includes(check)) {
    return `main's .afk/checks.yaml in ${repoName} declares no check "${check}"; its checks are ${declared.join(", ") || "none"}`;
  }
  if (red !== true) {
    const why = red === false ? "its newest run at a landing that passed or failed passed" : "it has never passed or failed at a landing";
    return `"${check}" isn't red on ${repoName}'s landings: ${why}, so nothing waits on this fix; land without fixes`;
  }
  return null;
}

/**
 * Whether `sha` carries history main doesn't share: it has no commit in
 * common with an existing `mainRef`, or the commits it would land include a
 * root, as a re-cut branch that merged the old history would. A main not
 * yet born has nothing to share.
 */
export async function sharesNoHistory(gitDir: string, mainRef: string, sha: string, known?: string | null): Promise<boolean> {
  // A merge-base the caller read says main is born; where it found none, main may not be.
  if (typeof known !== "string" && !(await run("git", ["rev-parse", "--verify", "--quiet", `${mainRef}^{commit}`], gitDir)).ok) return false;
  const base = known !== undefined ? known : await mergeBase(gitDir, mainRef, sha);
  if (base === null) return true;
  const brought = await broughtOnto(gitDir, mainRef, sha);
  // A root is a commit with no parent: its line is its mark and itself alone.
  return !brought.ok || brought.stdout.split("\n").some((l) => l !== "" && !l.includes(" "));
}

/**
 * The commits `sha` brings onto `mainRef`, oldest first, a line each as
 * `git rev-list --cherry-mark --parents` prints them: `+`, or `=` for a
 * patch main already has, then the commit and its parents. One read, kept,
 * gives both the roots a branch brings and the commits a trial rebase
 * replays, which each read apart before (AFK-14743).
 */
function broughtOnto(gitDir: string, mainRef: string, sha: string): Promise<RunResult> {
  return heldGit(gitDir, ["rev-list", "--reverse", "--topo-order", "--right-only", "--cherry-mark", "--parents", `${mainRef}...${sha}`], [mainRef, sha]);
}

/** The merge-base of `mainRef` and `sha`, or null where git finds none or can't say: read once by a landing's ask, and handed on (AFK-13130). */
async function mergeBase(gitDir: string, mainRef: string, sha: string): Promise<string | null> {
  const base = await heldGit(gitDir, ["merge-base", mainRef, sha], [mainRef, sha]);
  return base.ok && base.stdout ? base.stdout : null;
}

export async function requestLanding(
  req: LandRequest,
): Promise<
  | { landing: Landing; overlaps: Overlap[]; shares: Overlap[]; joined: boolean; held?: GuardrailHold }
  | { preview: LandPreview; overlaps: Overlap[]; shares: Overlap[]; conflict?: ConflictResult; longSubjects: LongSubject[]; letThrough?: LetThroughLine[] }
> {
  const { product, repo } = await landingRepoOf(req);
  const { bare, head } = await branchHeadOf(product, repo, req);
  // A person's commit on the branch's pull request that the branch doesn't carry (AFK-10412) is refused on either call, before its Verify is read.
  if (repo.pullRequests) await refuseLackingTheirs(product, repo, req, bare, head);
  const verified = await verifyGate(product, req, head);
  req = { ...req, letThrough: verified ? letThroughLines(verified.accepts) : [] };
  const mainRef = await headOf(bare);
  // The tech lead's mark on a red check's fix (AFK-8433), judged on either call.
  if (req.fixes != null) await refuseFixes(product, repo, req, { bare, main: mainRef.ok ? mainRef.stdout : null });
  if (!mainRef.ok) return askedOnUnbornMain({ product, repo, req, bare, head, verified });
  return askedOnMain({ product, repo, req, bare, head, verified, main: mainRef.stdout });
}

/** What a landing asks for, read before either call does anything with it. */
interface LandingAsk {
  product: Product;
  repo: ProductRepo;
  req: LandRequest;
  bare: string;
  head: string;
  verified: Awaited<ReturnType<typeof verifyGate>>;
}

type RequestAnswer = Awaited<ReturnType<typeof requestLanding>>;

/** The product and repo a landing names, where they land through the lander at all, and a branch name that can be one. */
async function landingRepoOf(req: LandRequest): Promise<{ product: Product; repo: ProductRepo }> {
  const product = await getProduct(req.productId);
  const repo = product?.repos.find((r) => r.name === req.repoName);
  if (!product || !repo) throw new Error(`no repo "${req.repoName}" on this product`);
  refuseUnmanaged(product, "lands into its repos");
  if (!repo.lander) {
    throw new Error(`${repo.name} does not land through the lander: land it by the route the landing line in its briefing gives`);
  }
  // The dev server runs no checks (AFK-2282), so it lands nothing.
  if (placeFor(product).where === "none") throw new Error(`nothing landed: ${NO_CHECK_PLACE}`);
  // The kill switch (AFK-1062) refuses a session's landing. A person's own,
  // Install now's release, still lands, so the fix can be installed.
  if (req.sessionId) await refuseOnKillSwitch("A landing");
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(req.branch) || req.branch.includes("..")) {
    throw new Error(`"${req.branch}" is not a branch name`);
  }
  return { product, repo };
}

/** The branch's head on afk's remote, which must have been pushed there. */
async function branchHeadOf(product: Product, repo: ProductRepo, req: LandRequest): Promise<{ bare: string; head: string }> {
  const bare = bareRepoPath(product.slug, repo.name);
  await prepareBare(bare, repo.localPath);
  const source = `refs/heads/s/${req.ref}/${req.branch}`;
  const head = await tipOf(bare, source);
  if (!head.ok || !head.stdout) {
    throw new Error(`afk's remote has no s/${req.ref}/${req.branch}: push your branch there first (git push origin HEAD:s/${req.ref}/${req.branch})`);
  }
  return { bare, head: head.stdout };
}

/** Refuses the tech lead's `fixes` mark where `fixesRefusal` does, reading main's checks where main is born. */
async function refuseFixes(product: Product, repo: ProductRepo, req: LandRequest, at: { bare: string; main: string | null }): Promise<void> {
  const checks = at.main ? await checksAt(at.bare, at.main) : null;
  const refusal = fixesRefusal({
    check: req.fixes!,
    session: req.sessionId ? await getSession(req.sessionId) : null,
    productId: product.id,
    repoName: repo.name,
    declared: (checks?.checks ?? []).map((c) => c.name),
    red: await checkRedOnLandings(product.id, repo.name, req.fixes!),
  });
  if (refusal) throw new Error(refusal);
}

/** A landing into a repo whose main isn't born yet: nothing to share, overlap, rebase onto or read subjects against. */
async function askedOnUnbornMain(ask: LandingAsk): Promise<RequestAnswer> {
  const { product, repo, req, head } = ask;
  const none = { overlaps: [], shares: [] };
  const active = await activeLanding(product.id, repo.name, req.ref, req.branch);
  if (active) return { landing: active, ...none, joined: true };
  const preview = { head, paths: [], diff: "" };
  if (!req.confirm) return { preview, ...none, longSubjects: [], ...letThroughOf(req) };
  refuseUnconfirmed(ask, preview, []);
  return queueConfirmed(ask, { ...none, main: null, conflict: null, change: undefined });
}

/** A landing onto a born main: its shared history, overlaps, the rebase its turn would make, and its subjects, read on either call. */
async function askedOnMain(ask: LandingAsk & { main: string }): Promise<RequestAnswer> {
  const { product, repo, req, bare, head } = ask;
  // Main's commit, read once, so what git answers of it is kept (AFK-14743); a main with none is asked by its name.
  const tip = await tipOf(bare, ask.main);
  const main = tip.ok && tip.stdout ? tip.stdout : ask.main;
  // Read once for every read below that needs them (AFK-13130).
  const base = await mergeBase(bare, main, head);
  if (await sharesNoHistory(bare, main, head, base)) throw new Error(NO_SHARED_HISTORY);
  const branches = await branchesInFlight(bare);
  const closed = await closedNamespaces(bare, getTodo, branches ?? "");
  const { overlaps, shares } = await sharesWith(bare, main, `refs/heads/s/${req.ref}/`, head, { closed, base, branches });
  const active = await activeLanding(product.id, repo.name, req.ref, req.branch);
  if (active) return { landing: active, overlaps, shares, joined: true };
  const { preview, conflict, tried } = await askRead(bare, main, head, base);
  // The subject cap (AFK-2218), on every commit the landing carries: named
  // on the preview, so it is reworded before the confirming call refuses it.
  const long = await longSubjects(bare, main, head, heldRun([main, head]));
  if (!req.confirm) return { preview, overlaps, shares, ...(conflict ? { conflict } : {}), longSubjects: long, ...letThroughOf(req) };
  refuseUnconfirmed(ask, preview, long);
  return queueConfirmed(ask, { overlaps, shares, main, conflict, change: tried });
}

/** What {@link askRead} reads: the preview, the trial's conflict, and the change as the trial's rebase made it, where it applied and was read. */
interface AskRead {
  preview: LandPreview;
  conflict: ConflictResult | null;
  tried: LandingChange | undefined;
}

/**
 * The branch's preview and the rebase its turn would make, tried now
 * (AFK-2279), so a branch that can't land hears so on either call rather
 * than after the queue, with the change as that rebase would make it, for
 * the guardrail judged while it queues (AFK-4588). Kept for the confirming
 * call by afk's copy, main's commit and the branch's (AFK-14743), and only
 * where the trial said for certain: a conflict, or a change it read.
 */
async function askRead(bare: string, main: string, head: string, base: string | null): Promise<AskRead> {
  const key = allFull(main, head) ? `${bare}\0${main}\0${head}` : null;
  const had = key ? keptAsk<AskRead>(key) : undefined;
  if (had) return had;
  const preview = await previewOf(bare, main, head, base);
  const read: AskRead = { preview, conflict: null, tried: undefined };
  read.conflict = await tryRebase(bare, main, head, {
    base,
    read: async (tree, env) => {
      read.tried = await readChange(bare, main, tree, env).catch(() => undefined);
    },
  });
  // Only what the trial said for certain is kept: a conflict, or the change it read.
  const certain = read.conflict !== null || read.tried !== undefined;
  if (key && certain) keepAsk(key, read, askBytes(read));
  return read;
}

/** About the bytes an ask's read holds: its preview, and the trial's change, each line held in its patch and again in its lines. */
function askBytes(read: AskRead): number {
  const files = read.tried?.files ?? [];
  return read.preview.diff.length + files.reduce((n, f) => n + f.path.length + 2 * f.patch.text.length, 0);
}

function letThroughOf(req: LandRequest): { letThrough?: LetThroughLine[] } {
  return req.letThrough?.length ? { letThrough: req.letThrough } : {};
}

/** The confirming call's refusals: a preview it didn't confirm, a subject past the cap, or a DCO landing nobody certified. */
function refuseUnconfirmed(ask: LandingAsk, preview: LandPreview, long: LongSubject[]): void {
  const mismatch = confirmMismatch(preview, ask.req.confirm!);
  if (mismatch) throw new Error(`${mismatch}: call land without what, paths and diff for a fresh preview, then confirm with exactly what it hands back`);
  if (long.length > 0) throw new Error(longSubjectsRefusal(long, "landed"));
  if (ask.repo.dco && !ask.req.signedOffBy) {
    throw new Error(`${ask.repo.name}'s landings are certified to DCO 1.1 by the work's owner, and this one carries no certification`);
  }
}

/** What the confirming call read of main, for the landing it makes. */
interface ConfirmedOn {
  overlaps: Overlap[];
  shares: Overlap[];
  main: string | null;
  conflict: ConflictResult | null;
  change: LandingChange | undefined;
}

/** The confirming call's landing: made, then ended at once where it can't land, else judged early and queued. */
async function queueConfirmed(ask: LandingAsk, on: ConfirmedOn): Promise<RequestAnswer> {
  const { product, repo, req, bare } = ask;
  const { overlaps, shares } = on;
  const landing = await createAsked(ask, on);
  const ended = await endedAtAsk(ask, on);
  if (ended) {
    await finish(landing.id, { state: "conflict", result: conflictResult(baseOf(req, overlaps, shares), ended, "land") });
    return { landing: (await getLanding(landing.id)) ?? landing, overlaps, shares, joined: false };
  }
  const early = on.change ? await judgeQueued(product, repo.name, req, landing.id, bare, on.main!, on.change) : null;
  if (early?.kind === "declined") {
    await finish(landing.id, { state: "declined", result: { ...baseOf(req, overlaps, shares), guardrail: { hold: early.hold.id, files: early.hold.guarded }, next: declinedNext(early.hold) } });
    return { landing: (await getLanding(landing.id)) ?? landing, overlaps, shares, joined: false };
  }
  const held = early?.kind === "held";
  if (held) await updateLanding(landing.id, { step: QUEUED_HELD_STEP });
  enqueueLanding(product.id, repo.name, landing.id, baseOf(req, overlaps, shares), (car) => runLanding({ id: landing.id, req, overlaps, car, shares }), `s/${req.ref}/${req.branch}`, held, isDocsLanding(req));
  return { landing, overlaps, shares, joined: false, ...(held ? { held: early.hold } : {}) };
}

/** The landing's row, keeping the request a takeover runs it again from (AFK-1066). */
function createAsked(ask: LandingAsk, on: ConfirmedOn): Promise<Landing> {
  const { product, repo, req, head, verified } = ask;
  const { overlaps, shares } = on;
  return createLanding({
    productId: product.id,
    repoName: repo.name,
    sessionId: req.sessionId,
    ref: req.ref,
    branch: req.branch,
    headSha: head,
    verificationId: verified?.id ?? null,
    request: { todoRef: req.todoRef, signedOffBy: req.signedOffBy ?? null, confirm: req.confirm, overlaps, shares, ...letThroughOf(req), ...(req.fixes != null ? { fixes: req.fixes } : {}) },
  });
}

/** The conflict a confirmed landing ends on at once: its trial rebase's, or an Accept main has made stale since its recording (AFK-5509). */
async function endedAtAsk(ask: LandingAsk, on: ConfirmedOn): Promise<ConflictResult | null> {
  if (on.conflict) return on.conflict;
  if (!ask.verified || !on.main) return null;
  const stale = await staleOnMain(ask.bare, ask.bare, ask.verified.todo, ask.verified.accepts, on.main);
  return stale.length > 0 ? journeysConflict(stale) : null;
}

/**
 * The guardrail judged at the confirming call (AFK-4588), on the change as
 * the trial rebase onto main makes it, by the digest its turn computes: a
 * fresh hold asks the Security lead now, so the verdict comes while the
 * landing queues rather than after. Its turn judges again on the change as
 * it rebases then, so this only asks sooner and ends sooner a change
 * already declined; anything it can't read is left to the turn.
 */
async function judgeQueued(product: Product, repoName: string, req: LandRequest, landingId: string, bare: string, mainRef: string, change: LandingChange): Promise<HoldVerdict | null> {
  try {
    const verdict = await guardrailVerdict({
      product,
      repoName,
      ref: req.ref,
      todoId: req.todoRef ? ((await getTodo(req.todoRef))?.id ?? null) : null,
      sessionId: req.sessionId,
      branch: req.branch,
      landingId,
      what: req.confirm?.what ?? "",
      paths: pathsOf(change),
      manifest: async () => {
        const r = await run("git", ["show", `${mainRef}:${GUARDRAILS_PATH}`], bare);
        return r.ok ? r.stdout : null;
      },
      diffOf: async (paths) => patchOf(change, paths).trim(),
    });
    return verdict.kind === "error" ? null : verdict;
  } catch (e) {
    log.warn("lander", `${repoName}: s/${req.ref}/${req.branch}'s guardrail wasn't judged as it queued, so its turn judges it: ${(e as Error).message}`);
    return null;
  }
}

/**
 * A verdict on a hold whose landing is still in flight (AFK-4588), read
 * from the landing's row, so a landing on any server's queue counts. Its
 * Do sleeps on the landing, so nobody tells it: an approve leaves the
 * landing to land at its turn, where `judge()` finds the approved digest,
 * and a decline ends a landing still waiting in this server's queue
 * declined now, or is met by its turn's `judge()`, and the landing's end
 * tells the Do. True where the landing takes the verdict, so the hold is
 * stamped told; false where it has ended, and the Do is told as a held
 * landing's is.
 */
export async function settleQueuedHold(hold: GuardrailHold): Promise<boolean> {
  const id = hold.landingId;
  if (!id || (hold.outcome !== "approved" && hold.outcome !== "declined")) return false;
  const landing = await getLanding(id);
  if (!landing || !inFlight(landing)) return false;
  if (hold.outcome === "approved") {
    // It waits for room again from now (AFK-7973).
    const queued = waiting.get(id);
    if (queued) queued.held = false;
    if (landing.state === "queued" && landing.step === QUEUED_HELD_STEP && waiting.has(id)) await updateLanding(id, { step: null });
    return true;
  }
  const w = waiting.get(id);
  // No await between the look and the take, so a landing whose turn has come is left to it.
  if (w && waiting.delete(id)) {
    mine.delete(id);
    await finish(id, { state: "declined", result: { ...w.base, guardrail: { hold: hold.id, files: hold.guarded }, next: declinedNext(hold) } });
  }
  return true;
}

onVerdictInFlight(settleQueuedHold);

/**
 * A landing that ends `held`, whose hold was settled and stamped told while
 * its turn judged it pending: the stamp is taken off, so the sweep tells
 * its Do the verdict, as any held landing's (AFK-4588).
 */
async function untellSettledHold(result: Record<string, unknown> | null | undefined): Promise<void> {
  const holdId = (result?.guardrail as { hold?: string } | undefined)?.hold;
  if (!holdId) return;
  const hold = await getGuardrailHold(holdId).catch(() => null);
  if (hold?.outcome && hold.toldAt) await markHoldUntold(hold.id);
}

/** The fields every end of a landing carries. */
const baseOf = (req: LandRequest, overlaps: Overlap[], shares: Overlap[] = []): Record<string, unknown> => ({
  overlaps,
  shares,
  ...(req.confirm ? { what: req.confirm.what } : {}),
  // Each failed line a person let through, with who, why and the failed recording or still, as Releases records an Override (AFK-5870).
  ...(req.letThrough?.length ? { letThrough: req.letThrough } : {}),
});

/** What a conflict's end says of the re-ask's place (AFK-5118). */
export const KEPT_PLACE =
  "Push to the same branch and land again: the new ask keeps this one's place in the queue, behind only the landings asked before it, however often it conflicts. A new branch, or a re-ask after a check fails, joins the back.";

/**
 * A conflict's end, alike whenever it is met: at its turn, when `land` was
 * called, or when main moved while it waited (AFK-2279). `caught` says
 * which of the early two it was. `kept` is false for `land`'s preview,
 * which records no ask, so there is no place to keep.
 */
export function conflictResult(base: Record<string, unknown>, conflict: ConflictResult, caught?: "land" | "main moved", kept = true): Record<string, unknown> {
  return {
    ...base,
    conflict,
    ...(caught ? { caught: caught === "land" ? "when land was called, without queueing" : "when main moved, before its turn" } : {}),
    next: conflict.journeys?.length
      ? `Main changed ${conflict.journeys.map((j) => j.ref).join(", ")} since ${conflict.journeys.length === 1 ? "its recording was" : "their recordings were"} accepted: ${conflict.journeys.map((j) => `${j.ref} ${j.lines.join("; ")}`).join("; ")}. Fetch main from afk's remote, rebase onto it, push again, call record_journeys and make wait_for({ accepted }) your last call; once every one is accepted, call land.${kept ? ` ${KEPT_PLACE}` : ""}`
      : `Main moved under ${conflict.files.join(", ")}. Fetch main from afk's remote, rebase onto it, resolve those files, push again and call land.${kept ? ` ${KEPT_PLACE}` : ""}`,
  };
}

/**
 * A stale Accept as a conflict (AFK-5509): the files are the journeys' own
 * that main changed, and `met` the commits on main that changed them.
 */
export function journeysConflict(stale: StaleJourney[]): ConflictResult {
  const met = new Map<string, ConflictResult["met"][number]>();
  for (const j of stale) for (const c of j.commits) met.set(c.sha, { ...c, session: null });
  return { files: [...new Set(stale.flatMap((j) => j.files))], applying: null, met: [...met.values()], journeys: stale };
}

/**
 * The Verify gate (AFK-1746, AFK-2006): a Do's change lands only once its
 * Verify has passed it. The lander decides it here from the request's own
 * session, so no caller can land a Do's branch around it: a request from a
 * session on a todo needs a pass on the change its branch carries, read
 * through `verify-gate.ts`. A role or an exploration has no todo for a
 * Verify to name, and a request from no session (the release train, the
 * docs sync, a person's Install now) none to gate, so neither is gated. A
 * session afk doesn't know is refused rather than read as ungated. The pass
 * found names the landing, linking the head that passed to the commit that
 * lands; a branch pushed again while it was read is refused.
 */
async function verifyGate(product: Product, req: LandRequest, head: string): Promise<{ id: string; todo: Todo; accepts: TodoAccepts } | null> {
  if (!req.sessionId) return null;
  const session = await getSession(req.sessionId);
  if (!session) throw new Error("this landing's session is not known to afk, so whether its change needs a Verify can't be read");
  if (session.altitude !== "todo") return null;
  const todo = await getTodo(session.attachId);
  if (!todo) throw new Error("this session's todo is gone");
  if (req.ref !== todo.ref) throw new Error(`a Do on ${todo.ref} lands only from s/${todo.ref}/, not s/${req.ref}/`);
  const pass = await verifyPassFor(product, todo, req.repoName, req.branch);
  if (typeof pass === "string") throw new Error(pass);
  if (pass.head !== head) {
    throw new Error(`s/${req.ref}/${req.branch} moved from ${head.slice(0, 7)} to ${pass.head.slice(0, 7)} while the lander read its Verify pass: call land again`);
  }
  const accepts = await acceptsGate(product, req, todo, head);
  return { id: pass.pass.id, todo, accepts };
}

/**
 * A Do's todo whose criteria name journeys or a still lands only once a
 * person has accepted each, recorded at a head of its branch with nothing
 * since changing the journey (AFK-5505, `todo-accepts.ts`), or let through
 * where it failed (AFK-5870): those it hands back, for the landing to
 * record. Read from the recorder's and the answers' own records at the head
 * afk's remote holds; a todo that names neither owes nothing here.
 */
async function acceptsGate(product: Product, req: LandRequest, todo: Todo, head: string): Promise<TodoAccepts> {
  const read = await todoAccepts(product, req.repoName, todo, head);
  if (allAccepted(read)) return read;
  const lines = read.owed.filter((o) => o.state !== "accepted" && o.state !== "let_through").map((o) => `- ${o.line}`);
  throw new Error(
    `${todo.ref}'s criteria name journeys or a still that a person accepts before it lands, and not every one is accepted at ${head.slice(0, 7)}:\n${lines.join("\n")}\nCall record_journeys with this repo and branch, then make wait_for({ accepted }) your last call, and land once you are revived with every one accepted`,
  );
}

/**
 * A Do's todo and its Accepts at a head, as the Verify gate reads the
 * session (AFK-5509); null for any other landing, or where the session or
 * todo is gone, which the Verify gate already refused at land.
 */
async function turnAccepts(product: Product, req: LandRequest, head: string): Promise<{ todo: Todo; accepts: TodoAccepts } | null> {
  if (!req.sessionId) return null;
  const session = await getSession(req.sessionId);
  if (session?.altitude !== "todo") return null;
  const todo = await getTodo(session.attachId);
  if (!todo) return null;
  return { todo, accepts: await todoAccepts(product, req.repoName, todo, head) };
}

const queueKey = (productId: string, repoName: string) => `${productId}/${repoName}`;

/**
 * On taking over as the server that lands, at boot (AFK-1066): every
 * landing a server left in flight goes back on its repo's queue in the order
 * it was asked for, and runs again from the start with the request it kept.
 * Again from the start is safe: until main moves a landing changes nothing,
 * and one that moved main before its server died finds main already
 * carrying it and ends `nothing`. The session waiting on it calls `land`
 * again with the same branch and joins it. A landing made before requests
 * were kept is marked interrupted, as every one was before.
 *
 * A landing this server queued itself is left to run (AFK-2013): one asked
 * for while the takeover was under way runs once, not again behind itself.
 */
export async function takeOverLandings(): Promise<{ resumed: number; interrupted: number }> {
  // On a hub, a check is a pod in a cell, which outlives the server that
  // asked for it (AFK-4042). A resumed landing's runs still running in a
  // cell whose agent adopts are left running, for its rerun to join; every
  // other run ends interrupted and its pod is stopped, so none holds the
  // rerun's room or runs on beside it.
  const hub = placeFor(null).where === "cell";
  const adopt = hub ? await adoptableOf(await cellChecksInFlight([...mine])) : [];
  // And those that had ended, which its rerun asks its cell for, keeping each that stands for the same tree (AFK-5485).
  const ended = hub ? await adoptableOf(await cellChecksEnded([...mine])) : [];
  const { resumed, interrupted, checks, train } = await takeOverStoredLandings(
    [...mine],
    adopt.map((a) => a.id),
  );
  // Those that were on a train go back to it in the order they stood (AFK-8733), each with what its base carried.
  const results = new Map(resumed.map(({ landing }) => [landing.id, landing.result]));
  train.forEach((id, place) => rejoining.set(id, { place, carried: carriedOf(results.get(id)) }));
  if (hub) stopInterrupted(checks);
  leaveToAdopt(adopt);
  const rerun = new Set(resumed.filter(({ landing }) => !mine.has(landing.id)).map(({ landing }) => landing.id));
  leaveEnded(ended.filter((e) => rerun.has(e.landingId)));
  settleUnresumed(adopt, rerun);
  for (const { landing, request } of resumed) {
    if (mine.has(landing.id)) continue;
    rejoinQueue(landing, request, landing.state === "queued" && landing.step === QUEUED_HELD_STEP);
  }
  return { resumed: resumed.length, interrupted };
}

/** What a landing that isn't run again left running in a cell is settled now, rather than left for a rerun to join (AFK-4042). */
function settleUnresumed(adopt: { landingId: string }[], rerun: Set<string>): void {
  for (const landingId of new Set(adopt.map((a) => a.landingId))) {
    if (!rerun.has(landingId)) void settleAdoptable(landingId).catch(() => {});
  }
}

/** Queue a landing again from its kept request (AFK-1066): at a takeover, or to bring its pull request up to date (AFK-10411). */
function rejoinQueue(landing: Landing, request: Record<string, unknown>, held = false): void {
  const req: LandRequest = {
    productId: landing.productId,
    repoName: landing.repoName,
    sessionId: landing.sessionId,
    ref: landing.ref,
    branch: landing.branch,
    todoRef: typeof request.todoRef === "string" ? request.todoRef : null,
    signedOffBy: typeof request.signedOffBy === "string" ? request.signedOffBy : null,
    ...(request.confirm ? { confirm: request.confirm as LandConfirm } : {}),
    ...(Array.isArray(request.letThrough) ? { letThrough: request.letThrough as LetThroughLine[] } : {}),
    ...(typeof request.fixes === "string" ? { fixes: request.fixes } : {}),
  };
  const overlaps = Array.isArray(request.overlaps) ? (request.overlaps as Overlap[]) : [];
  const shares = Array.isArray(request.shares) ? (request.shares as Overlap[]) : [];
  enqueueLanding(landing.productId, landing.repoName, landing.id, baseOf(req, overlaps, shares), (car) => runLanding({ id: landing.id, req, overlaps, car, shares }), `s/${req.ref}/${req.branch}`, held, isDocsLanding(req));
}

/* ---------- a landing ---------- */

/**
 * The lander's clone of a repo, made from afk's remote and fetched fresh,
 * with `mainSha` main's head as fetched. A slot past 0 is a worktree of
 * its own beside it (AFK-2437), sharing its objects, so the landings in
 * flight each rebase and check in one, and each sees the others' commits.
 * Fetches into one clone take turns.
 */
async function freshClone(product: Product, repo: ProductRepo, slot = 0): Promise<{ clone: string; bare: string; main: string; mainSha: string }> {
  const bare = bareRepoPath(product.slug, repo.name);
  const root = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, repoDirName(repo.name));
  const before = fetches.get(root) ?? Promise.resolve();
  const fetched = before.catch(() => {}).then(async () => {
    await prepareBare(bare, repo.localPath);
    if (!existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ root, ".git"))) {
      mkdirSync(path.dirname(root), { recursive: true });
      await git(["clone", "--quiet", "--no-checkout", bare, root], path.dirname(root));
    }
    await pinAttributes(path.join(/*turbopackIgnore: true*/ root, ".git"));
    await git(["fetch", "--quiet", "--prune", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*"], root);
    const main = (await mustGit(headOf(bare), "symbolic-ref")).replace(/^refs\/heads\//, "");
    const mainSha = await mustGit(tipOf(root, `refs/remotes/origin/${main}`, path.join(/*turbopackIgnore: true*/ root, ".git")), "rev-parse");
    const clone = slot === 0 ? root : path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees", `land-${repoDirName(repo.name)}-${slot}`);
    if (slot > 0 && !existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ clone, ".git"))) {
      await run("git", ["worktree", "prune"], root);
      await removeTree(clone);
      mkdirSync(path.dirname(clone), { recursive: true });
      await git(["worktree", "add", "--quiet", "--detach", "--no-checkout", clone], root);
    }
    return { clone, bare, main, mainSha };
  });
  fetches.set(root, fetched);
  return fetched;
}

/**
 * A clone of a repo's main for one job that only reads it (AFK-4974): made
 * from the bare with `--shared`, so it borrows the bare's objects and costs
 * a few files, beside the landings' trees and removed once `job` ends. No
 * landing writes it, so the job needs neither the repo's queue nor its
 * train to drain: a scan, a guard or a scheduled check runs while landings
 * are in flight, on main as the bare holds it then. `checkout` checks main
 * out, for a job that writes files.
 */
async function readingClone<T>(
  product: Product,
  repo: ProductRepo,
  job: (at: { clone: string; bare: string; main: string; sha: string }) => Promise<T>,
  checkout = false,
): Promise<T> {
  const bare = bareRepoPath(product.slug, repo.name);
  await prepareBare(bare, repo.localPath);
  const trees = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees");
  mkdirSync(trees, { recursive: true });
  const prefix = `read-${repoDirName(repo.name)}-`;
  await removeLeftReads(trees, prefix);
  // Each job its own directory, so two at once (two scan_public calls) never share one.
  const clone = mkdtempSync(path.join(/*turbopackIgnore: true*/ trees, prefix));
  readsLive.add(clone);
  try {
    await git(["clone", "--quiet", "--shared", "--no-checkout", bare, clone], trees);
    const main = (await mustGit(headOf(bare), "symbolic-ref")).replace(/^refs\/heads\//, "");
    const sha = await mustGit(tipOf(clone, `refs/remotes/origin/${main}`, path.join(/*turbopackIgnore: true*/ clone, ".git")), "rev-parse");
    if (checkout) await checkoutAt(clone, sha);
    return await job({ clone, bare, main, sha });
  } finally {
    readsLive.delete(clone);
    await removeTree(clone);
  }
}

/** How old a reading clone no job of this server holds must be before the next read of its repo removes it. */
export const LEFT_READ_MS = 6 * 3_600_000;

/**
 * The reading clones of a repo a server that ended left behind, a restart
 * mid-job among them: each one no job here holds, untouched for
 * {@link LEFT_READ_MS}, longer than any scan or check runs, so one a
 * server still winding down holds is left to it.
 */
async function removeLeftReads(trees: string, prefix: string, now = Date.now()): Promise<void> {
  for (const name of readdirSync(/*turbopackIgnore: true*/ trees)) {
    const dir = path.join(/*turbopackIgnore: true*/ trees, name);
    if (!name.startsWith(prefix) || readsLive.has(dir)) continue;
    const at = statSync(/*turbopackIgnore: true*/ dir, { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined && now - at >= LEFT_READ_MS) await removeTree(dir);
  }
}

/** The branch a slot's worktree checks a landing out on: `afk-landing` in the clone itself. */
export const landingBranch = (slot: number) => (slot === 0 ? "afk-landing" : `afk-landing-${slot}`);

/** Check out `sha` on the lander's branch, discarding whatever the last job left. */
async function checkoutAt(clone: string, sha: string, branch = "afk-landing"): Promise<void> {
  if (await rebaseLeft(clone)) await run("git", ["rebase", "--abort"], clone);
  await git(["checkout", "--quiet", "--force", "-B", branch, sha], clone);
  await git(["clean", "-fdq"], clone);
}

/** Whether a rebase the last job left is still under way in `clone`, so only then is it aborted; asked where git's files can't say. */
async function rebaseLeft(clone: string): Promise<boolean> {
  const dirs = await gitDirsOf(clone);
  if (!dirs) return true;
  return (await exists(path.join(/*turbopackIgnore: true*/ dirs.gitDir, "rebase-merge"))) || (await exists(path.join(/*turbopackIgnore: true*/ dirs.gitDir, "rebase-apply")));
}

/** A read's stdout, throwing as `git()` throws where it fails. */
async function mustGit(read: Promise<RunResult>, what: string): Promise<string> {
  const r = await read;
  if (!r.ok) throw new Error(`git ${what} failed: ${r.stderr}`);
  return r.stdout;
}

/** Whether the rebased change touches `file`, as `git diff --quiet` between main and it would say: its paths list both sides of a rename. */
const changes = (a: AttemptAt, file: string) => pathsOf(a.change).includes(file);

export interface ConflictResult {
  files: string[];
  /** The branch's commit that would not apply. */
  applying: { sha: string; subject: string } | null;
  /** The commits on main since the branch left it that touch those files. */
  met: { sha: string; subject: string; todo: string | null; session: string | null }[];
  /** The accepted journeys main changed since their recordings (AFK-5509): the rebase applies, and the Accept is stale. */
  journeys?: StaleJourney[];
}

/** What the lander writes on each commit it lands. */
export interface LandingTrailers {
  todo: string | null;
  session: string | null;
  /** The work's owner, `Name <email>` (AFK-1042); null for unowned work. */
  onBehalfOf?: string | null;
  /** The owner's DCO 1.1 certification, `Name <email>`, on a repo that asks for one (AFK-1042). */
  signedOffBy?: string | null;
}

/**
 * Rebase the checked-out branch onto `upstream`, main or the candidate of the
 * landing ahead (AFK-2437), rewriting each commit with its trailers
 * and afk's signature, committed by afk. A commit that came authored by
 * anything but afk's no-reply address (a session that inherited a person's
 * `~/.gitconfig`) is authored afk, named with `author`'s ref (AFK-1042),
 * but for one of `people`'s, keyed by the sha the branch holds: a person's
 * commit taken in from afk's pull request, which lands authored by them as
 * GitHub had them (AFK-10667). A conflict is aborted and described.
 */
export async function rebaseOnto(
  clone: string,
  upstream: string,
  trailers: LandingTrailers,
  key: string,
  author: { name: string; email: string },
  { people = new Map(), reads }: { people?: ReadonlyMap<string, TheirAuthor>; reads?: HistoryReads } = {},
): Promise<{ ok: true; sha: string; wideMode: string | null } | { ok: false; conflict: ConflictResult | null; error: string; wideMode?: string | null }> {
  const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const amend = [
    "git commit --amend --no-edit --no-verify --allow-empty --quiet",
    ...(trailers.todo ? [`--trailer ${quote(`Afk-Todo: ${trailers.todo}`)}`] : []),
    ...(trailers.session ? [`--trailer ${quote(`Afk-Session: ${trailers.session}`)}`] : []),
    ...(trailers.onBehalfOf ? [`--trailer ${quote(`On-behalf-of: ${trailers.onBehalfOf}`)}`] : []),
    ...(trailers.signedOffBy ? [`--trailer ${quote(`Signed-off-by: ${trailers.signedOffBy}`)}`] : []),
  ].join(" ");
  // A commit the rebase drops as already on main (--empty=drop, AFK-2273)
  // still runs its exec, on what it left HEAD at: main's own tip, or the
  // commit before, already stamped. Each is amended once, never main's.
  const mark = '"$(git rev-parse --git-path afk-stamped)"';
  // A person's commit is found by the sha the rebase just replayed, done's last pick, and their name, address and date are read
  // from its file, never written into the exec, since they are a stranger's words reaching a shell (AFK-10667).
  const person =
    `o=$(sed -n 's/^pick \\([0-9a-f]*\\).*/\\1/p' "$(git rev-parse --git-path rebase-merge/done)" | tail -n 1); f=; ` +
    `if [ -n "$o" ] && o=$(git rev-parse --verify --quiet "$o^{commit}"); then f="$(git rev-parse --git-path afk-theirs)/$o"; fi`;
  const stamp = `${person}; if [ -n "$f" ] && [ -f "$f" ]; then ${amend} --author="$(sed -n 1p "$f")" --date="$(sed -n 2p "$f")"; elif [ "$(git log -1 --format=%ae)" = ${quote(author.email)} ]; then ${amend}; else ${amend} --author=${quote(`${author.name} <${author.email}>`)}; fi`;
  const exec = `if git merge-base --is-ancestor HEAD ${quote(upstream)} || [ "$(git rev-parse HEAD)" = "$(cat ${mark} 2>/dev/null)" ]; then :; else ${stamp} && git rev-parse HEAD > ${mark}; fi`;
  const { base, shares } = await historyOnto(clone, upstream, reads);
  if (!shares) return { ok: false, conflict: null, error: NO_SHARED_HISTORY };
  const [stamped, theirs] = await stampPaths(clone);
  rmSync(path.resolve(/*turbopackIgnore: true*/ clone, stamped), { force: true });
  const theirsDir = path.resolve(/*turbopackIgnore: true*/ clone, theirs);
  await removeTree(theirsDir);
  if (people.size > 0) {
    mkdirSync(theirsDir, { recursive: true });
    // Nothing that would break `Name <email>` reaches git's parse of it.
    const plain = (s: string) => s.replace(/[<>\r\n]/g, "").trim();
    for (const [sha, who] of people) writeFileSync(path.join(theirsDir, sha), `${plain(who.name)} <${plain(who.email)}>\n${plain(who.date)}\n`);
  }
  const { value: r, wideMode } = await withPrivateKey(key, (copy) =>
    run("git", [...signingConfig(copy, author.email), "rebase", "--quiet", "--force-rebase", "--empty=drop", "--exec", exec, upstream], clone, {
      GIT_COMMITTER_NAME: AFK_COMMITTER,
      GIT_COMMITTER_EMAIL: author.email,
    }),
  );
  if (r.ok) return { ok: true, sha: await mustGit(headCommitIn(clone), "rev-parse"), wideMode };
  const unmerged = await run("git", ["diff", "--name-only", "--diff-filter=U"], clone);
  const files = unmerged.ok && unmerged.stdout ? unmerged.stdout.split("\n") : [];
  if (files.length === 0) {
    await run("git", ["rebase", "--abort"], clone);
    return { ok: false, conflict: null, error: r.stderr, wideMode };
  }
  const applyingLine = await run("git", ["log", "-1", "--format=%H%x1f%s", "REBASE_HEAD"], clone);
  const [aSha, aSubject] = applyingLine.ok ? applyingLine.stdout.split("\x1f") : [];
  const met = await metOn(clone, base ? `${base}..${upstream}` : upstream, files);
  await run("git", ["rebase", "--abort"], clone);
  return { ok: false, conflict: { files, applying: aSha ? { sha: aSha, subject: aSubject } : null, met }, error: r.stderr };
}

/** Where a rebase reads the branch's history: afk's copy and the branch's head, where the ask kept what it read there (AFK-14743). */
interface HistoryReads {
  gitDir: string;
  head: string;
}

/**
 * The branch's merge-base with `upstream`, and whether they share history,
 * read where `reads` says, as the landing's ask read it (AFK-14743), and
 * in the clone where that finds no merge-base or none is named. No
 * merge-base refuses where `upstream` is there at all; one hands
 * sharesNoHistory what it would read again.
 */
async function historyOnto(clone: string, upstream: string, reads?: HistoryReads): Promise<{ base: string | null; shares: boolean }> {
  const kept = reads ? await mergeBase(reads.gitDir, upstream, reads.head) : null;
  const at = kept !== null ? reads! : { gitDir: clone, head: "HEAD" };
  const base = kept ?? (await mergeBase(clone, upstream, "HEAD"));
  if (base === null) return { base, shares: !(await run("git", ["rev-parse", "--verify", "--quiet", upstream], clone)).ok };
  return { base, shares: !(await sharesNoHistory(at.gitDir, upstream, at.head, base)) };
}

/** The rebase's marks, `afk-stamped` and `afk-theirs`, as `--git-path` names them: in the clone's git directory where its files name it (AFK-14743). */
async function stampPaths(clone: string): Promise<string[]> {
  const dirs = await gitDirsOf(clone);
  if (!dirs) return (await git(["rev-parse", "--git-path", "afk-stamped", "--git-path", "afk-theirs"], clone)).split("\n");
  return [path.join(/*turbopackIgnore: true*/ dirs.gitDir, "afk-stamped"), path.join(/*turbopackIgnore: true*/ dirs.gitDir, "afk-theirs")];
}

/** The commits in `range` on main that touch `files`, with their todos and sessions from the trailers. */
async function metOn(gitDir: string, range: string, files: string[]): Promise<ConflictResult["met"]> {
  const log = await run(
    "git",
    ["log", "--format=%H%x1f%s%x1f%(trailers:key=Afk-Todo,valueonly,separator=%x2C)%x1f%(trailers:key=Afk-Session,valueonly,separator=%x2C)%x1e", range, "--", ...files],
    gitDir,
  );
  return (log.ok ? log.stdout.split("\x1e") : [])
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [sha, subject, todo, session] = s.split("\x1f");
      return { sha, subject, todo: todo?.trim() || null, session: session?.trim() || null };
    })
    .slice(0, 20);
}

/** What {@link tryRebase} starts from: the branch's merge-base with main, null where they share none, and what reads the tree it makes. */
interface TryAt {
  base: string | null;
  read?: (tree: string, env: Record<string, string>) => Promise<void>;
}

/**
 * The rebase a landing's turn would make, tried before its turn (AFK-2279):
 * the conflict it would meet, or null where it would apply or the try
 * can't say. It never touches a worktree, so it runs beside the landing
 * that holds the lander's clone, in afk's bare copy: each commit the rebase
 * would replay (merges dropped, and patches main already has, as the rebase
 * drops them) is merged in turn onto the tree before it with `git
 * merge-tree`, its own parent as the base. A merge of the two tips alone
 * misses a conflict only an earlier commit meets. The base comes from a
 * commit of the tree before it, made with the commit's own parent as its
 * parent, so the two share exactly that parent: `--merge-base` would say it
 * outright, but needs git 2.40, and a hub's Debian git is 2.39. What the
 * merges write goes to an object store of its own, borrowing the bare's,
 * and is thrown away. Anything the try can't read is null: it only ever
 * ends a landing sooner, and the turn still decides. Where it applies,
 * `read` is handed the tree it made, with the environment that reaches it,
 * before that store goes (AFK-4588).
 */
export async function tryRebase(bare: string, mainRef: string, sha: string, at: TryAt): Promise<ConflictResult | null> {
  const { base, read } = at;
  if (base === null) return null;
  // Those the rebase replays: merges dropped, and patches main already has, as `--no-merges --cherry-pick` leaves them.
  const brought = await broughtOnto(bare, mainRef, sha);
  const replayed = brought.stdout
    .split("\n")
    .map((l) => l.split(" "))
    .filter((w) => w[0].startsWith("+") && w.length <= 2)
    .map((w) => w[0].slice(1));
  if (!brought.ok || replayed.length === 0) return null;
  // The bare's object directory and main's tree, in one process (AFK-13130): a line each, where both are read.
  const paths = await heldGit(bare, ["rev-parse", "--path-format=absolute", "--git-path", "objects", `${mainRef}^{tree}`], [mainRef]);
  if (!paths.ok) return null;
  const [objects, onto] = paths.stdout.split("\n");
  let tree = onto;
  const scratch = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-try-"));
  const env = {
    GIT_OBJECT_DIRECTORY: scratch,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    GIT_AUTHOR_NAME: AFK_COMMITTER,
    GIT_AUTHOR_EMAIL: "noreply@afk.invalid",
    GIT_COMMITTER_NAME: AFK_COMMITTER,
    GIT_COMMITTER_EMAIL: "noreply@afk.invalid",
  };
  try {
    for (const commit of replayed) {
      const before = await run("git", ["commit-tree", tree, "-p", `${commit}^`, "-m", "tried"], bare, env);
      if (!before.ok) return null;
      const r = await run("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", before.stdout, commit], bare, env);
      const [next, ...files] = r.stdout.split("\n").filter(Boolean);
      if (r.ok && next) {
        tree = next;
        continue;
      }
      // Exit 1 with the files that conflict after the tree; any other failure says nothing.
      if (files.length === 0) return null;
      const subject = await run("git", ["log", "-1", "--format=%s", commit], bare);
      return { files: [...new Set(files)], applying: { sha: commit, subject: subject.stdout }, met: await metOn(bare, `${base}..${mainRef}`, [...new Set(files)]) };
    }
    if (read) await read(tree, env);
    return null;
  } finally {
    await removeTree(scratch);
  }
}

/**
 * Try again each landing of this repo still waiting for its turn and near
 * it (`nearTurn`, AFK-5118), now main has moved (AFK-2279), and end the ones
 * that now conflict, as their turn would. Chained per repo and never awaited
 * by the queue, so the next landing's turn doesn't wait on it. A landing
 * whose turn comes while it is tried has left `waiting`, and is left to its
 * turn.
 */
export function tryWaiting(product: Product, repo: ProductRepo): Promise<void> {
  const key = queueKey(product.id, repo.name);
  const next = (tries.get(key) ?? Promise.resolve()).then(async () => {
    const bare = bareRepoPath(product.slug, repo.name);
    const mainRef = await headOf(bare);
    if (!mainRef.ok) return;
    const [queue, medianRun] = await Promise.all([repoQueue(product.id, repo.name), medianRunOf(product.id, repo.name)]);
    const near = nearTurn(queue, medianRun);
    for (const [id, w] of [...waiting]) {
      if (w.key !== key || !near.has(id)) continue;
      const landing = await getLanding(id);
      if (!landing || landing.state !== "queued") continue;
      const conflict = await tryRebase(bare, mainRef.stdout, landing.headSha, { base: await mergeBase(bare, mainRef.stdout, landing.headSha) });
      if (!conflict || !waiting.delete(id)) continue;
      // Ended before any turn took it: no turn will, so it is no longer this server's.
      mine.delete(id);
      await finish(id, { state: "conflict", result: conflictResult(w.base, conflict, "main moved") });
    }
  });
  const settledTry = next.catch((e: unknown) => log.warn("lander", `${key}: an early try failed`, e));
  tries.set(key, settledTry);
  return settledTry;
}

/** A checks file git couldn't read at a ref that has one: the lander's, never the change's (AFK-5913). */
export class ChecksUnreadError extends Error {}

/**
 * The checks file as `ref` has it, or null where it has none. Throws on one
 * that doesn't parse, and {@link ChecksUnreadError} where git fails to show
 * it and can't say it is absent: read as none, a landing would land with no
 * check run (AFK-5913). A failed show is tried once more, since a starved
 * host fails a spawn now and then.
 */
export async function checksAt(clone: string, ref: string): Promise<ChecksFile | null> {
  const show = () => heldGit(clone, ["show", `${ref}:${CHECKS_PATH}`], [ref]);
  let r = await show();
  for (let again = 1; !r.ok; again--) {
    const listed = await run("git", ["ls-tree", "--name-only", ref, "--", CHECKS_PATH], clone);
    if (listed.ok && listed.stdout === "") return null;
    if (again === 0) throw new ChecksUnreadError(`git couldn't read ${ref}'s ${CHECKS_PATH}: ${r.stderr}`);
    r = await show();
  }
  return parseChecks(r.stdout);
}

/**
 * What is wrong with the journeys file as `ref` has it, or null where it is
 * sound or has gone: removing a complete journey's entry is AFK-1852's gate.
 */
async function journeysWrongAt(clone: string, ref: string, productId: string): Promise<string | null> {
  const at = await declarationsAt(clone, ref);
  if (at.state === "unparsed") return `does not parse: ${at.why}`;
  if (at.state !== "read") return null;
  const file = at.file;
  let checks: ChecksFile | null = null;
  try {
    checks = await checksAt(clone, ref);
  } catch (e) {
    // Its own refusal, above, has already said so, where it doesn't parse.
    if (e instanceof ChecksUnreadError) throw e;
  }
  const own = new Set((await journeysOnProduct(productId)).map((j) => j.ref));
  const problems = journeysProblems(file, own, checks);
  return problems.length > 0 ? `is refused: ${problems.join("; ")}` : null;
}

/**
 * What gates a landing's journeys (AFK-1852): main's declarations, the
 * branch's (null where it removes the file, and main's where `touched`
 * says it leaves the file alone), and the product's journeys.
 * Main's file is read as main's checks are; one that doesn't parse guards
 * nothing where no journey is complete yet, and fails the landing where one
 * is, since a gate that can't read its mapping fails closed.
 */
async function journeysGateAt(a: AttemptAt, touched: boolean): Promise<{ main: JourneyDeclaration[]; branch: JourneyDeclaration[] | null; journeys: Journey[] } | { error: string }> {
  const { clone, mainSha: main, rebasedSha: sha, mainIn } = a;
  const journeys = await journeysOnProduct(a.t.product.id);
  // Both commits are in the repos they are read in: main's was rebased onto, and the branch's is the rebase's own.
  const read = async (ref: string, dir = clone): Promise<JourneyDeclaration[] | null> => {
    const at = await declarationsAt(dir, ref, undefined, true);
    if (at.state === "unparsed") throw new Error(at.why);
    return at.state === "read" ? at.file.journeys : null;
  };
  // A branch that leaves the file alone declares what main does, read once (AFK-14743).
  const onMain = read(main, mainIn);
  onMain.catch(() => {});
  let mainDecls: JourneyDeclaration[];
  try {
    mainDecls = (await onMain) ?? [];
  } catch (e) {
    if (journeys.some((j) => j.state === "complete")) return { error: `main's ${JOURNEYS_PATH} does not parse, so its complete journeys can't be guarded: ${(e as Error).message}` };
    mainDecls = [];
  }
  let branch: JourneyDeclaration[] | null;
  try {
    branch = touched ? await read(sha) : await onMain;
  } catch (e) {
    return { error: `your ${JOURNEYS_PATH} does not parse: ${(e as Error).message}` };
  }
  return { main: mainDecls, branch, journeys };
}

/**
 * The route a repo's git of record is read and written by. Where another
 * client's product names the repo's place ({@link anotherClientNames},
 * AFK-7629), neither afk route is taken, and the checkout's own remote,
 * which carries no credential of afk's, is all that is left.
 */
async function routeOf(product: Product, repo: ProductRepo): Promise<RecordRoute> {
  // Read outside the try, as the App is: a sealed store, or a move of Another
  // host's entries that can't run yet, is no reason to push a repo a client's
  // connection lands down its own remote (AFK-2635, AFK-9811).
  const hosts = landing(await readLandRoutes(product));
  // The land uses of the client's installations of afk's App (AFK-9812), read as the hosts are: a move that can't run yet throws.
  const apps = await readAppRoutes(product);
  const app = await readAppReady();
  if (!app && hosts.length === 0) return "own";
  let route: RecordRoute;
  try {
    route = recordRoute(repo, app ? await installations() : [], apps, hosts);
  } catch (e) {
    route = routeUnlisted(repo, apps, hosts, e);
  }
  if (route !== "own" && anotherClientNames(product, repo.remoteUrl, await listProducts())) return "own";
  return route;
}

/**
 * The route a repo takes while GitHub can't list the App's installations: a
 * repo a land use gives the App is never read as its own remote for it, so
 * the read's fault `e` is the landing's step's (AFK-10980).
 */
function routeUnlisted(repo: ProductRepo, apps: Awaited<ReturnType<typeof readAppRoutes>>, hosts: Parameters<typeof recordRoute>[3], e: unknown): RecordRoute {
  const route = recordRoute(repo, [], [], hosts);
  if (route !== "own") return route;
  if (repo.autoPush && appLandOf(repo.remoteUrl, apps)) throw e;
  return route;
}

async function finish(id: string, patch: Parameters<typeof updateLanding>[1]): Promise<void> {
  const row = await getLanding(id);
  // A landing the lander ran again keeps its tries on whatever ends it (AFK-4822), and one checked again its attempts set aside (AFK-6351).
  if (patch.result) {
    // An ended landing is on no train.
    const kept = Object.entries(keptOf(row?.result)).filter(([k]) => !(k in patch.result!) && k !== "train");
    if (kept.length > 0) patch = { ...patch, result: { ...patch.result, ...Object.fromEntries(kept) } };
  }
  // Read before the end is written: once it reads ended, a sweep may stage the next export over it (AFK-4469).
  const docs = row && isDocsLanding(row) ? stagedHashAt(await getSetting(docsStagedKey(row.productId, row.repoName)), row.headSha) : undefined;
  await updateLanding(id, patch);
  if (row && docs !== undefined) await settleDocsLanding(row, patch, docs).catch((e) => log.warn("lander", `docs export ${row.productId}/${row.repoName}: its end wasn't settled`, e));
  // A verdict that came while its turn judged it pending was left to this end to tell (AFK-4588): the sweep tells it now.
  if (patch.state === "held") await untellSettledHold(patch.result);
  settled(id);
  // What its checks staged in a cell is kept only once it has landed (AFK-4099).
  void settleKeeps(id, patch.state === "landed");
}

/* ---------- a failure on the lander's own side (AFK-4822) ---------- */

/**
 * What a landing failed on that was the lander's, never the change's
 * (Verification standard 2.35, 2.36). Two of them fail alike for every
 * landing on the repo, so they hold its queue: `lander`, fetching afk's
 * copy or reading the git of record (as the App, its token included);
 * `disk`, a write that met a full disk anywhere before the push; and
 * `github`, on a repo that lands through pull requests, GitHub out of reach
 * or answering a server error as afk pushes the branch or opens the pull
 * request (AFK-10615), which only a pull request opening lifts. Three can be
 * one landing's own, so only that landing runs again: `room`, a check that
 * found no room; `network`, a check or gitleaks that couldn't reach what it
 * fetches; `scan`, the lander's own secrets scan ending neither passed
 * nor failed; and `push`, a push the git of record answered with a server
 * error on every try (AFK-4946), or a branch's push GitHub answered so
 * (AFK-10615), which runs again alone because the
 * sweep's read of the record works while its pushes fail. None of them
 * wakes the landing's Do until
 * {@link requeueForMs} has passed since it first met the failure, naming
 * each try. A failure on the change (a check failing its own command, the
 * public guard, a secret, a conflict, a hold, drift on the git of record, a
 * commit missing at its checkout, a push the record refused for what it
 * carried) goes back at once.
 */
export type LanderSide = "lander" | "disk" | "room" | "network" | "scan" | "push" | "github";
const HOLDS_REPO: ReadonlySet<LanderSide> = new Set(["lander", "disk", "github"]);

/** One try of a landing that failed on the lander's side: when, on what, and its first line. */
export interface LandingTry {
  at: string;
  kind: LanderSide;
  error: string;
}

/** How long after it first met a failure on the lander's side a landing still waits, rather than go back to its Do. */
const requeueForMs = () => Number(process.env.AFK_LANDER_REQUEUE_FOR_MS ?? 2 * 60 * 60_000);
/** The gap after the first failed try: 2, 4, 8 and 16 minutes, then every 30. */
const requeueBaseMs = () => Number(process.env.AFK_LANDER_REQUEUE_MS ?? 2 * 60_000);
const gapAfter = (tries: number) => Math.min(requeueBaseMs() * 2 ** Math.max(0, tries - 1), requeueBaseMs() * 15);

/**
 * The clock a failure on the lander's side waits by (AFK-13114): the now its
 * holds, lifts, passes and tries are stamped and bounded by, and the timer
 * each gap waits on, which a waker cuts short through what `after` returns.
 * Tests put in a clock moved only by these timers, as they set
 * {@link pushFaultRetry}, so a gap is read without waiting it out.
 */
export const holdClock = {
  now: (): number => Date.now(),
  after: (ms: number, fire: () => void): (() => void) => {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  },
};

const NO_ROOM = /ENOSPC|no space left on device/i;

/** A repo queue's hold as it lifted: when, and the try that got past it, in {@link holdRepo}'s words for that try. */
interface Lift {
  hold: Hold;
  at: number;
  by: string;
}

/** A repo's queue, held while a failure on the lander's side would fail every landing on it. */
interface Hold {
  kind: LanderSide;
  since: number;
  /** Its failed tries, by any landing or the sweep's read, for the gaps between them. */
  tries: number;
  /** When the next try may probe it. */
  nextAt: number;
  /** A try is under way: one at a time probes a hold, a turn of the queue's or the sweep's read. */
  probing: boolean;
  /** The landing whose turn probes it, where a turn does. */
  prober?: string | null;
  wakers: Set<() => void>;
}

/** What kind of failure on the lander's side ended a landing, or null where the end is the change's. */
export function landerSideOf(end: Pick<LandingEnd, "state" | "result">): LanderSide | null {
  if (end.state !== "failed") return null;
  const kind = end.result?.infrastructure;
  return kind === "lander" || kind === "disk" || kind === "room" || kind === "network" || kind === "scan" || kind === "push" || kind === "github" ? kind : null;
}

/** The end of a landing one of the lander's own steps threw on. */
function landerStepFailed(base: Record<string, unknown>, e: unknown): LandingEnd {
  const message = (e as Error).message;
  return {
    state: "failed",
    landedSha: null,
    result: {
      ...base,
      infrastructure: NO_ROOM.test(message) ? "disk" : "lander",
      error: `${message}: the lander's own step failed, not your change, and nothing landed. Call land again with the same branch; there is nothing to fix.`,
    },
  };
}

/**
 * The end of a landing the git of record's host key refused (AFK-10007): its
 * own failure, so the queue isn't held and the landing goes back at once.
 */
function hostKeyRefused(base: Record<string, unknown>, e: HostKeyRefused): LandingEnd {
  return {
    state: "failed",
    landedSha: null,
    result: {
      ...base,
      error: `${e.message} Nothing landed, and landing again fails the same way until an Admin has confirmed the key: nothing in your change needs fixing, so ask an Admin, then call land again.`,
    },
  };
}

/**
 * The outcomes a landing's journeys read by name (AFK-9937): the branch's
 * run of each check, and the base's floor run of one only the floor ran,
 * under the name its journey maps.
 */
function journeyOutcomes(outcomes: CheckOutcome[], floor: Check[]): CheckOutcome[] {
  const declared = new Map(floor.map((c) => [c.name, c.declared ?? c.name]));
  const own = outcomes.filter((o) => !declared.has(o.name));
  const ranOwn = new Set(own.map((o) => o.name));
  const floorOnly = outcomes.flatMap((o) => {
    const name = declared.get(o.name);
    return name !== undefined && !ranOwn.has(name) ? [{ ...o, name }] : [];
  });
  return [...own, ...floorOnly];
}

/**
 * What a landing's row keeps through every write of its result: its tries
 * (AFK-4822), its attempts set aside (AFK-6351), its place on the train
 * (AFK-8733) and what its branch did to the checks file (AFK-9937). A
 * landing that goes back to the queue keeps its place on the train, but
 * only a running one's is read, and the write that makes it running again
 * writes a new one, so no landing that rejoined is put back ahead of one
 * that joined before it.
 */
function keptOf(result: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const tries = triesOf(result);
  const again = checkedAgainOf(result);
  const train = placeOnTrain(result);
  // What its branch did to the checks file (AFK-9937), as its turn read it, which an end a takeover writes names too.
  const checksFile = result?.checksFile;
  // The pull request a landing pushed to (AFK-10412), through every hold and end of a run that brings it up to date, so the next push leases on its head.
  const pullRequest = pullOf(result);
  // The head afk pushed to GitHub before its pull request opened (AFK-10615), which a run after a fault leases on.
  const pushedToGitHub = pushedOf(result);
  // A Do's replies on its pull request (AFK-10414), which the landing's page draws under what they answer (AFK-10415).
  const replies = Array.isArray(result?.replies) ? result.replies : null;
  return {
    ...(tries.length > 0 ? { tries } : {}),
    ...(again.length > 0 ? { checkedAgain: again } : {}),
    ...(train ? { train } : {}),
    ...(checksFile ? { checksFile } : {}),
    ...(pullRequest ? { pullRequest } : {}),
    ...(pushedToGitHub ? { pushedToGitHub } : {}),
    ...(replies && replies.length > 0 ? { replies } : {}),
  };
}

/** The branch and head afk pushed to GitHub for a landing before its pull request opened, as its row records it (AFK-10615). */
function pushedOf(result: Record<string, unknown> | null | undefined): { branch: string; head: string } | null {
  const p = result?.pushedToGitHub as { branch?: unknown; head?: unknown } | undefined;
  return p && typeof p.branch === "string" && typeof p.head === "string" ? { branch: p.branch, head: p.head } : null;
}

/** A running landing's place on its train (AFK-8733), as each attempt writes it on its row: when it joined, and the landings its base carries. */
export interface TrainPlace {
  joined: string;
  carries: string[];
}

/** The place on its train a landing's row records, where it does. */
function placeOnTrain(result: Record<string, unknown> | null | undefined): TrainPlace | null {
  const t = result?.train as Partial<TrainPlace> | undefined;
  return t && typeof t.joined === "string" && Array.isArray(t.carries) ? { joined: t.joined, carries: t.carries.filter((c): c is string => typeof c === "string") } : null;
}

/** What the base of a landing's last attempt carried, as its row records it: null where it records none. */
const carriedOf = (result: Record<string, unknown> | null | undefined) => placeOnTrain(result)?.carries ?? null;

/** Landing states a carried landing is still on its train in, or got to main from. */
const STILL_CARRIED = new Set(["queued", "running", "landed"]);

/**
 * Where the base of a landing put back by a takeover carries other landings
 * than its last life's did (AFK-8733): a landing it carried then ended
 * without landing, or one is newly ahead of it. Its last life's attempt is
 * set aside under the landing that moved, and the line naming it comes
 * back, in `checkedAgainLine`'s words, for the runs its cell won't join.
 * A carried landing that landed meanwhile is on main, so it moved nothing.
 */
async function movedAcrossRestart(id: string, before: readonly string[], now: readonly string[]): Promise<string | undefined> {
  const newly = now.find((c) => !before.includes(c)) ?? null;
  const rows = new Map((await Promise.all([...before, ...now].map((c) => getLanding(c)))).flatMap((l) => (l ? [[l.id, l] as const] : [])));
  const ended = before.some((c) => !STILL_CARRIED.has(rows.get(c)?.state ?? "landed"));
  if (!ended && !newly) return undefined;
  const row = await getLanding(id);
  const setApart = new Set(checkedAgainOf(row?.result).flatMap((a) => a.shas));
  const shas = [...new Set((await checkRunsOfLanding(id)).map((r) => r.sha).filter((sha) => !setApart.has(sha)))];
  const attempt: CheckedAgain = { shas, carried: [...before], moved: newly };
  await setAside(id, attempt);
  return checkedAgainLine(attempt, (c) => rows.get(c));
}

/**
 * An attempt of a landing set aside to be checked again (AFK-6351), kept on
 * its row so `land` lists that attempt's runs apart, under the base they ran on.
 */
async function setAside(id: string, attempt: CheckedAgain): Promise<void> {
  if (attempt.shas.length === 0) return;
  const row = await getLanding(id);
  await updateLanding(id, { result: { ...(row?.result ?? {}), checkedAgain: [...checkedAgainOf(row?.result), attempt] } });
}

/** The tries a landing's row records. */
export function triesOf(result: Record<string, unknown> | null | undefined): LandingTry[] {
  return Array.isArray(result?.tries) ? (result.tries as LandingTry[]) : [];
}

const KIND_WORDS: Record<LanderSide, string> = {
  lander: "reading afk's copy, the git of record or the lander's signing key",
  disk: "for want of disk",
  room: "for want of room for its checks",
  network: "on the network",
  scan: "in the lander's own secrets scan",
  push: "pushing to the git of record",
  github: "reaching GitHub",
};

const hhmm = (at: string | number) => `${new Date(at).toISOString().slice(11, 16)} UTC`;
const eachTry = (tries: LandingTry[]) => tries.map((t) => `${hhmm(t.at)} ${KIND_WORDS[t.kind] ?? t.kind}`).join("; ");

/** Until no hold stands on the repo's queue, or this turn may probe it: one try at a time, once its gap has passed. */
async function heldTurn(key: string): Promise<void> {
  for (;;) {
    const hold = holds.get(key);
    if (!hold) return;
    const left = hold.nextAt - holdClock.now();
    if (!hold.probing && left <= 0) {
      hold.probing = true;
      hold.prober = "turn";
      return;
    }
    await new Promise<void>((resolve) => {
      const go = () => {
        cancel();
        hold.wakers.delete(go);
        resolve();
      };
      const cancel = holdClock.after(hold.probing ? 60_000 : left, go);
      hold.wakers.add(go);
    });
  }
}

/**
 * A probe that ended neither lifting the hold nor failing it again (a turn
 * with nothing left to take, or a landing that ended on its change first):
 * the next turn may probe.
 */
function probeEnded(key: string, prober: string): void {
  const hold = holds.get(key);
  if (!hold?.probing || hold.prober !== prober) return;
  hold.probing = false;
  hold.prober = null;
  for (const wake of [...hold.wakers]) wake();
}

/** The step a landing got past for every landing on the repo: whatever its hold waits on goes on now. */
function liftHold(key: string, by: string): void {
  const hold = holds.get(key);
  if (!hold) return;
  holds.delete(key);
  const at = holdClock.now();
  lifts.set(key, { hold, at, by });
  log.info("lander", `${key}: the hold on its queue lifted, ${Math.round((at - hold.since) / 60_000)} min after a landing first failed ${KIND_WORDS[hold.kind]}`);
  for (const wake of [...hold.wakers]) wake();
  for (const [id, w] of waiting) {
    if (w.key === key) void updateLanding(id, { step: null }).catch((e) => log.warn("lander", `${key}: ${id}'s held step wasn't cleared`, e));
  }
}

/** A landing got past reading the git of record: every hold on the queue lifts but a `github` one, which only a pull request opening lifts (AFK-10615). */
function liftUnlessGitHub(key: string, by: string): void {
  if (holds.get(key)?.kind !== "github") liftHold(key, by);
}

/**
 * A try failed alike for every landing on the repo: its queue holds, or
 * stays held with a longer gap. Each landing waiting on it records the try,
 * and one waiting since {@link requeueForMs} goes back to its Do.
 */
async function holdRepo(key: string, kind: LanderSide, error: string, by: string): Promise<void> {
  const now = holdClock.now();
  // Held again by the try that lifted it (a probe got past the checkout and met a full disk after it, however
  // long its checks ran: AFK-6215), or by another within a gap of the lift: the same hold, its count and its
  // start carried on, so the gaps still grow (2.35).
  const lifted = lifts.get(key);
  const again = !holds.has(key) && lifted && (lifted.by === by || now - lifted.at < gapAfter(lifted.hold.tries + 1)) ? lifted.hold : null;
  if (again) again.wakers = new Set();
  lifts.delete(key);
  const hold = holds.get(key) ?? again ?? { kind, since: now, tries: 0, nextAt: now, probing: false, wakers: new Set<() => void>() };
  hold.kind = kind;
  hold.tries++;
  hold.nextAt = now + gapAfter(hold.tries);
  hold.probing = false;
  hold.prober = null;
  holds.set(key, hold);
  log.warn("lander", `${key}: ${by} failed ${KIND_WORDS[kind]} (try ${hold.tries} under the hold since ${hhmm(hold.since)}), so its queue starts nothing until the next try at ${hhmm(hold.nextAt)}: ${error}`);
  const at = new Date(now).toISOString();
  for (const [id, w] of [...waiting]) {
    if (w.key !== key) continue;
    const row = await getLanding(id);
    if (!row || row.state !== "queued" || !waiting.has(id)) continue;
    const tries = [...triesOf(row.result), { at, kind, error }];
    const end = boundReached(tries) ? goBack({ state: "failed", landedSha: null, result: { ...w.base, infrastructure: kind, error } }, tries) : null;
    if (end) {
      waiting.delete(id);
      mine.delete(id);
      await finish(id, end);
      continue;
    }
    await updateLanding(id, { step: heldStep(kind), result: { ...keptOf(row.result), tries } });
  }
  for (const wake of [...hold.wakers]) wake();
}

const heldStep = (kind: LanderSide) =>
  `held: every landing on this repo is failing ${KIND_WORDS[kind]}, so it waits in its place for the next try`;

const boundReached = (tries: LandingTry[]) => tries.length > 0 && holdClock.now() - Date.parse(tries[0].at) >= requeueForMs();

/** A failure on the lander's side as it goes back to its Do, naming each try. */
function goBack(end: LandingEnd, tries: LandingTry[], why = "so it comes back to you"): LandingEnd {
  const error = typeof end.result?.error === "string" ? end.result.error : "failed";
  const said = tries.length > 1 ? ` The lander ran it ${tries.length} times, each failing on the lander's side, not on your change (${eachTry(tries)}), ${why}.` : "";
  return { ...end, result: { ...end.result, tries, error: `${error}${said}` } };
}

/** Another landing on the repo passed this kind of step, and when: what one landing's own failure waits on. */
function passed(key: string, ...kinds: LanderSide[]): void {
  for (const kind of kinds) {
    const slot = `${key}#${kind}`;
    passes.set(slot, { at: holdClock.now() });
    for (const wake of passWakers.get(slot) ?? []) wake();
    passWakers.delete(slot);
  }
}

/**
 * A landing's end, or, where it failed on the lander's side within the
 * bound, its return to the queue in its place, its row back to `queued`
 * with its tries and what it waits on, and no Do woken. Returns what its
 * turn gives up, or null where it ended.
 */
async function requeueOrFinish(id: string, key: string, end: LandingEnd): Promise<GaveUp | null> {
  const kind = landerSideOf(end);
  if (!kind) {
    await finish(id, end);
    return null;
  }
  const row = await getLanding(id);
  const prior = triesOf(row?.result);
  const error = (typeof end.result?.error === "string" ? end.result.error : "failed").split("\n")[0].slice(0, 400);
  const tries = [...prior, { at: new Date(holdClock.now()).toISOString(), kind, error }];
  if (HOLDS_REPO.has(kind)) {
    await holdRepo(key, kind, error, `landing ${id}`);
    if (boundReached(tries)) {
      await finish(id, goBack(end, tries));
      return null;
    }
    await updateLanding(id, { state: "queued", step: heldStep(kind), result: { ...keptOf(row?.result), tries } });
    return { rejoin: Promise.resolve() };
  }
  // One landing's own: back at once where the same step passed for another landing since its last try.
  const last = prior.at(-1);
  const passedSince = passes.get(`${key}#${kind}`)?.at ?? 0;
  if (last && passedSince > Date.parse(last.at)) {
    await finish(id, goBack(end, tries, `and it failed again after another landing got past that step, so the failure looks like its own: read \`error\` and the checks' output`));
    return null;
  }
  if (boundReached(tries)) {
    await finish(id, goBack(end, tries));
    return null;
  }
  const wait = gapAfter(tries.length);
  const slot = `${key}#${kind}`;
  const rejoin = new Promise<void>((resolve) => {
    const set = passWakers.get(slot) ?? new Set<() => void>();
    const go = () => {
      cancel();
      set.delete(go);
      resolve();
    };
    const cancel = holdClock.after(wait, go);
    set.add(go);
    passWakers.set(slot, set);
  });
  await updateLanding(id, {
    state: "queued",
    step: `waiting to run again: it failed ${KIND_WORDS[kind]}, so it runs again once another landing gets past that, or after a wait`,
    result: { ...keptOf(row?.result), tries },
  });
  log.warn("lander", `${key}: landing ${id} failed ${KIND_WORDS[kind]} (try ${tries.length}), queued again: ${error}`);
  return { rejoin };
}

/**
 * The sweep's read of the git of record, as a try of the hold on its repo's
 * queue (AFK-4822): it lifts the hold where it reads, and counts as a failed
 * try where it doesn't. Null where no hold stands, or a try already probes it.
 */
async function probeHold(product: Product, repo: ProductRepo): Promise<{ drift: RecordDrift | null } | null> {
  const key = queueKey(product.id, repo.name);
  const hold = holds.get(key);
  if (!hold) return null;
  // A read of the git of record gets through while GitHub's API is down: only a pull request opening lifts that hold (AFK-10615).
  if (hold.probing || hold.kind === "github") return null;
  hold.probing = true;
  hold.prober = "sweep";
  try {
    const { clone, main, mainSha } = await freshClone(product, repo);
    const drift = await recordDrift(repo, await routeOf(product, repo), clone, main, mainSha, await checkShell());
    liftHold(key, "the sweep's read of the git of record");
    return { drift };
  } catch (e) {
    const message = (e as Error).message;
    await holdRepo(key, NO_ROOM.test(message) ? "disk" : "lander", message.split("\n")[0].slice(0, 400), "the sweep's read of the git of record");
    return { drift: null };
  }
}

/**
 * The pauses before each try again of a push the git of record answered
 * with a server error (AFK-4946): four tries over about a minute, with main
 * held where the checks ran. Tests set it to nothing.
 */
export const pushFaultRetry = { delaysMs: [10_000, 20_000, 30_000] };

/** One push the git of record answered with a server error: when, why, and the Request ID it gave, where it gave one. */
export interface PushFault {
  at: string;
  reason: string;
  requestId: string | null;
}

/** Push main to the git of record once, by the repo's route: to its push branch, where it has one (AFK-10294). */
async function pushOnce(repo: ProductRepo, main: string, route: RecordRoute, shell: Record<string, string>): Promise<Record<string, unknown>> {
  if (!repo.autoPush) return { pushed: "held: the repo holds its push, so main waits for a human to push it" };
  if (route === "app-main") {
    try {
      // With a release branch (AFK-1060), the line's branch, never main; with a push branch, that one.
      const r = await pushMainThroughApp(repo, { to: repo.releaseBranch ?? repo.pushBranch });
      return { pushed: `${r.repo} ${r.branch} → ${r.pushed.slice(0, 7)} as afk's App${r.upToDate ? " (already there)" : ""}` };
    } catch (e) {
      return { pushError: (e as Error).message };
    }
  }
  if (route === "host") {
    // A client's git connection (AFK-2635, AFK-9811): main, or the push branch in its place, never a tag.
    try {
      const r = await pushMainThroughConnection(repo);
      return { pushed: `${r.repo} ${r.branch} → ${r.pushed.slice(0, 7)} as afk${r.upToDate ? " (already there)" : ""}` };
    } catch (e) {
      return { pushError: (e as Error).message };
    }
  }
  if (!repo.remoteUrl) return { pushed: "nowhere: the repo has no remote" };
  const to = guardedBranch(repo, route, main);
  const spec = to === main ? main : `${main}:refs/heads/${to}`;
  const r = await run("git", ["push", "--quiet", "origin", spec], repo.localPath, shell, 300_000);
  return r.ok ? { pushed: `origin ${to}` } : { pushError: `git push origin ${spec} failed: ${r.stderr}` };
}

/** What the git of record's branch the push writes ({@link guardedBranch}) names now, by the repo's route: null where it couldn't be read. */
async function recordHeadOf(repo: ProductRepo, main: string, route: RecordRoute, shell: Record<string, string>): Promise<string | null> {
  const branch = guardedBranch(repo, route, main);
  try {
    if (route === "app-main") return await recordHeadThroughApp(repo, branch);
    if (route === "host") {
      const into = "refs/afk/pushed";
      const sha = await fetchRecordThroughConnection(repo, repo.localPath, branch, into);
      await run("git", ["update-ref", "-d", into], repo.localPath);
      return sha;
    }
    const r = await run("git", ["ls-remote", "origin", `refs/heads/${branch}`], repo.localPath, shell, 60_000);
    return r.ok ? r.stdout.split(/\s+/)[0] || null : null;
  } catch {
    return null;
  }
}

/**
 * Push main to the git of record, by the repo's route, trying again after
 * each pause in {@link pushFaultRetry} where it answers with a server error
 * (AFK-4946): each try starts with the record's own read, so a push it took
 * despite the error reads as already there. A refusal of what was pushed
 * ends it at once. After the last fault the record is read once more, and
 * where it holds main the push landed. `stops` is read before each try
 * again: a thrown kill switch ends it with the switch's words.
 */
async function pushOf(
  repo: ProductRepo,
  main: string,
  route: RecordRoute,
  shell: Record<string, string>,
  ctx: { key: string; id: string; stops: () => Promise<string | null> },
): Promise<Record<string, unknown>> {
  const faults: PushFault[] = [];
  const said = (r: Record<string, unknown>) => (faults.length > 0 ? { ...r, pushFaults: faults } : r);
  for (let i = 0; ; i++) {
    const r = await pushOnce(repo, main, route, shell);
    const error = typeof r.pushError === "string" ? r.pushError : null;
    const reason = error ? serverFaultOf(error) : null;
    if (!error || !reason) return said(r);
    const requestId = requestIdOf(error);
    faults.push({ at: new Date().toISOString(), reason, requestId });
    log.warn("lander", `${ctx.key}: landing ${ctx.id}'s push met a server error (try ${faults.length}): ${reason}${requestId ? `, Request ID ${requestId}` : ""}`);
    const wait = pushFaultRetry.delaysMs[i];
    if (wait === undefined) {
      const sha = await git(["rev-parse", "HEAD"], repo.localPath);
      if ((await recordHeadOf(repo, main, route, shell)) === sha) return said({ pushed: `${sha.slice(0, 7)}: the git of record holds it, though it answered every push with a server error` });
      return said({ pushError: error, serverFault: reason });
    }
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const thrown = await ctx.stops();
    if (thrown) return said({ pushError: error, thrown });
  }
}

/* ---------- the git of record's main (AFK-737) ---------- */

/** Where the lander's clone holds the git of record's main while it compares. */
const RECORD_REF = "refs/afk/record";

/**
 * The branch on the git of record only afk writes, which the guard reads and
 * every push writes: main, or the line's own branch where the repo releases
 * into a protected main (AFK-1060), since there main moves by a person's
 * approval, or the repo's push branch on any route (AFK-10294), since there
 * main is the client's own.
 */
export function guardedBranch(repo: Pick<ProductRepo, "releaseBranch" | "pushBranch">, route: RecordRoute, main: string): string {
  if (route === "app-main" && repo.releaseBranch) return repo.releaseBranch;
  return repo.pushBranch || main;
}

/**
 * Fetch the git of record's guarded branch ({@link guardedBranch}) into
 * `gitDir` at {@link RECORD_REF}: as the App where it lands the repo, else
 * from the checkout's own `origin`, as the push would go, with prompts off.
 * Null where the repo pushes nowhere, or the record has no such branch yet.
 * A repo that holds its push is read only where `held` says the caller
 * routed it as the Push button would (AFK-7640).
 */
async function readRecord(repo: ProductRepo, route: RecordRoute, gitDir: string, main: string, shell: Record<string, string>, held = false): Promise<string | null> {
  if ((!repo.autoPush && !held) || !repo.remoteUrl) return null;
  const branch = guardedBranch(repo, route, main);
  // A repo that holds its push is read as the Push button routes it: through any installation its client holds (Verify F1 on AFK-9812).
  if (route === "app-main") return fetchRecordThroughApp(repo, gitDir, branch, RECORD_REF, held ? "claim" : "land");
  if (route === "host") return fetchRecordThroughConnection(repo, gitDir, branch, RECORD_REF);
  const origin = await run("git", ["remote", "get-url", "origin"], repo.localPath);
  if (!origin.ok || !origin.stdout) return null;
  shell = { ...shell, GIT_TERMINAL_PROMPT: "0" };
  const ls = await run("git", ["ls-remote", origin.stdout, `refs/heads/${branch}`], gitDir, shell, 120_000);
  if (!ls.ok) throw new Error(`reading ${repo.name}'s git of record failed: ${ls.stderr}`);
  const sha = ls.stdout.split(/\s+/)[0] || null;
  if (!sha) return null;
  const fetched = await run("git", ["fetch", "--quiet", "--no-tags", origin.stdout, `+refs/heads/${branch}:${RECORD_REF}`], gitDir, shell, 300_000);
  if (!fetched.ok) throw new Error(`fetching ${repo.name}'s git of record failed: ${fetched.stderr}`);
  return sha;
}

/** What the git of record's main holds that `mainSha` lacks, or null where afk's main has all of it. */
export async function recordDrift(
  repo: ProductRepo,
  route: RecordRoute,
  gitDir: string,
  main: string,
  mainSha: string,
  shell: Record<string, string>,
  held = false,
): Promise<RecordDrift | null> {
  const record = await readRecord(repo, route, gitDir, main, shell, held);
  if (!record || record === mainSha) return null;
  const count = Number((await git(["rev-list", "--count", `${mainSha}..${record}`], gitDir)) || "0");
  if (count === 0) return null;
  const log = await git(["log", "--format=%H%x1f%an <%ae>%x1f%s", "-20", `${mainSha}..${record}`], gitDir);
  const foreign = log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, author, subject] = line.split("\x1f");
      return { sha, author, subject };
    });
  const catchUp = (await run("git", ["merge-base", "--is-ancestor", mainSha, record], gitDir)).ok;
  const branch = guardedBranch(repo, route, main);
  return { repo: repo.name, record, main: mainSha, count, foreign, catchUp, ...(branch !== main ? { branch } : {}), ...(held ? { held: true } : {}), ...(repo.pullRequests ? { pullRequests: true } : {}) };
}

/** Where {@link heldDrift} reads the git of record from: the Push button's reads, or a test's stand-ins. */
export const heldRecordReads: { reads: RouteReads | undefined } = { reads: undefined };

/**
 * {@link recordDrift} for a repo that holds its push (AFK-7659), read by the
 * Push button's route ({@link heldRouteOf}). A person pushes such a repo, so
 * a record afk can't read, such as one only the person's own credential
 * reaches, is said rather than thrown: the landing goes on without it.
 */
async function heldDrift(
  product: Product,
  repo: ProductRepo,
  gitDir: string,
  main: string,
  mainSha: string,
  shell: Record<string, string>,
): Promise<{ drift: RecordDrift | null; unread: string | null }> {
  try {
    const route = await heldRouteOf(product, repo, heldRecordReads.reads);
    return { drift: await recordDrift(repo, route, gitDir, main, mainSha, shell, true), unread: null };
  } catch (e) {
    return { drift: null, unread: (e as Error).message.split("\n")[0].slice(0, 400) };
  }
}

/** Why a landing is refused over drift, naming both tips and what to do. */
export function driftError(d: RecordDrift): string {
  const on = d.branch ?? "main";
  // Through pull requests afk's main follows main on GitHub (AFK-10413), so only a main it can't fast-forward to stops it.
  if (d.pullRequests) {
    return `${d.repo}'s main on GitHub (at ${d.record.slice(0, 7)}) isn't afk's main (at ${d.main.slice(0, 7)}) plus commits, so afk's main can't fast-forward to it: main there was rewritten, by a force-push say. afk follows main on GitHub only by fast-forward, so the lander stops rather than force or follow it. Nothing landed, and main didn't move. A person decides which main stands: put it to your ops manager, naming both tips.`;
  }
  const lacks = `${d.repo}'s git of record has ${d.count} commit${d.count === 1 ? "" : "s"} on ${on} that afk's main lacks (record at ${d.record.slice(0, 7)}, afk at ${d.main.slice(0, 7)})`;
  const why = d.held
    ? `${d.repo} holds its push, so a person pushes it, and ${on} there gained commits since, a release commit say. The lander stops rather than land over them or follow them. Nothing landed, and main didn't move.`
    : `Only afk may write ${on} there, so something else did, and the lander stops rather than force or follow it. Nothing landed, and main didn't move.`;
  const fix = d.catchUp
    ? `afk's main is behind the record's, so catch_up_main(${d.repo}) fast-forwards afk's main to it, keeping those commits as they are, where your Ops policy allows; then land again.`
    : "The two have diverged, so a person decides which main stands: put it to your ops manager, naming both tips.";
  return `${lacks}. ${why} ${fix}`;
}

/**
 * One turn of a repo's release loop (AFK-1060, `releases.ts`), on its queue
 * so it never shares the lander's clone with a landing: settle the open
 * release, then cut the next. Off where the repo sets no release branch, or
 * where afk's App no longer lands it.
 */
export function releaseTick(product: Product, repo: ProductRepo): Promise<ReleaseStep> {
  return onQueue(queueKey(product.id, repo.name), async () => {
    if (!repo.releaseBranch || (await routeOf(product, repo)) !== "app-main") return { state: "off" } as const;
    const { clone, main } = await freshClone(product, repo);
    return releaseStep(product, repo, await recordHostThroughApp(repo, clone), clone, main);
  });
}

/**
 * Read the git of record's main against afk's, in a clone of its own, so it
 * never waits on the repo's landings (AFK-4974): the sweep's check.
 */
export async function driftOf(product: Product, repo: ProductRepo): Promise<RecordDrift | null> {
  // Under a hold the read probes the hold (AFK-4822), and only the probe reads.
  const probed = await probeHold(product, repo);
  if (probed) return probed.drift;
  if (holds.has(queueKey(product.id, repo.name))) return null;
  return readingClone(product, repo, async ({ clone, main, sha }) => recordDrift(repo, await routeOf(product, repo), clone, main, sha, await checkShell()));
}

/** The route the lander takes to a repo's git of record (AFK-10411's setting reads it). */
export const recordRouteOf = (product: Product, repo: ProductRepo): Promise<RecordRoute> => routeOf(product, repo);

/**
 * How many commits afk's main holds that main on the repo's git of record
 * lacks, read by its route in a clone of its own (AFK-10411): what a repo
 * must have merged into main there before it lands through pull requests.
 * Main itself, never the repo's push branch, is read: commits afk pushed
 * only there are still ahead of main.
 */
export async function aheadOfRecord(product: Product, repo: ProductRepo): Promise<number> {
  const route = await routeOf(product, repo);
  return readingClone(product, repo, async ({ clone, main, sha }) => {
    const record = await readRecord({ ...repo, autoPush: true, pushBranch: null }, route, clone, main, await checkShell());
    return Number((await git(["rev-list", "--count", record ? `${RECORD_REF}..${sha}` : sha], clone)) || "0");
  });
}

export type CatchUpResult = { state: "aligned"; main: string } | { state: "caught_up"; from: string; to: string; commits: ForeignCommit[]; count: number };

/**
 * Bring afk's main back in line with the git of record's, where afk's is an
 * ancestor of it: fast-forward the workspace checkout to the record's tip,
 * and afk's remote with it, keeping the commits exactly as they are. A
 * landing would rewrite them (trailers, signature), and afk's main could
 * then never fast-forward the record's again, so nothing here re-lands.
 * Anything but a pure fast-forward is refused, naming both tips.
 *
 * A repo that holds its push is read by the Push button's route
 * ({@link heldRouteOf}, AFK-7640): a person may push it and then add a
 * commit of their own there, such as a release commit, which afk's main must
 * take before the button can push it again.
 */
export function catchUpMain(product: Product, repo: ProductRepo, reads?: RouteReads): Promise<CatchUpResult> {
  // Through pull requests, afk's main follows main on GitHub, recording each commit afk didn't land (AFK-10413).
  if (repo.pullRequests) {
    return followGitHubMain(product, repo).then((f) => {
      if (f.state === "aligned") return f;
      if (f.state === "followed") return { state: "caught_up", from: f.from, to: f.to, commits: f.commits.map(({ sha, author, subject }) => ({ sha, author, subject })), count: f.commits.length };
      throw new Error(f.state === "diverged" ? driftError(f.drift) : f.why);
    });
  }
  return onQueue(queueKey(product.id, repo.name), async () => {
    if (!repo.remoteUrl) throw new Error(`${repo.name} has no git of record to catch up with`);
    const { clone, bare, main } = await freshClone(product, repo);
    const mainSha = await git(["rev-parse", `refs/remotes/origin/${main}`], clone);
    const shell = await checkShell();
    const held = !repo.autoPush;
    const route = held ? await heldRouteOf(product, repo, reads) : await routeOf(product, repo);
    const drift = await recordDrift(repo, route, clone, main, mainSha, shell, held);
    if (!drift) return { state: "aligned", main: mainSha };
    if (!drift.catchUp) {
      throw new Error(
        `afk's main (${mainSha.slice(0, 7)}) and the git of record's (${drift.record.slice(0, 7)}) have diverged, so this is not a fast-forward: a person decides which main stands`,
      );
    }
    const at = await run("git", ["symbolic-ref", "--quiet", "HEAD"], repo.localPath);
    if (!at.ok || at.stdout !== `refs/heads/${main}`) throw new Error(`the workspace checkout is not on ${main}, so it will not be moved`);
    const before = await git(["rev-parse", "HEAD"], repo.localPath);
    if (before !== mainSha) throw new Error(`the workspace checkout's ${main} moved while this ran: call catch_up_main again`);
    // Never under a run's build (AFK-2280).
    await withCheckout(repo.localPath, async () => {
      const fetched = await run("git", ["fetch", "--quiet", "--no-tags", clone, RECORD_REF], repo.localPath);
      const ff = fetched.ok ? await run("git", ["merge", "--ff-only", "--quiet", "FETCH_HEAD"], repo.localPath) : fetched;
      if (!ff.ok) throw new Error(`fast-forwarding the workspace checkout failed, and it was left at ${before.slice(0, 7)}: ${ff.stderr}`);
      await prepareBare(bare, repo.localPath);
    });
    void tryWaiting(product, repo);
    return { state: "caught_up", from: mainSha, to: drift.record, commits: drift.foreign, count: drift.count };
  });
}

/* ---------- landing through a pull request (AFK-10411) ---------- */

/**
 * The commits `from..to` in `clone` that no checked landing of the repo
 * recorded, and none of `own`, oldest first (AFK-10413): those afk's main
 * takes from main on GitHub as commits it didn't land.
 */
async function notLandedIn(product: Product, repo: ProductRepo, clone: string, from: string, to: string, own: readonly string[] = []): Promise<NotLandedCommit[]> {
  const out = await git(["log", "--reverse", "--format=%H%x1f%an <%ae>%x1f%cI%x1f%s", `${from}..${to}`], clone);
  const recorded = new Set([...own, ...(await checkedCommitsOf(product, repo))]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, author, committedAt, subject] = line.split("\x1f");
      return { sha, author, committedAt, subject: subject ?? "" };
    })
    .filter((c) => !recorded.has(c.sha));
}

/** The commits the repo's recent checked landings recorded as their own (`pullRequest.landed`). */
async function checkedCommitsOf(product: Product, repo: ProductRepo): Promise<string[]> {
  return (await listLandings(product.id, repo.name, 200)).flatMap((l) => (l.state === "landed" ? (pullOf(l.result)?.landed ?? []) : []));
}

/**
 * Fast-forward afk's main, the workspace checkout and afk's remote, to `to`,
 * which the clone holds at its record ref: on the repo's queue already. Each
 * commit it takes that no checked landing recorded, and none of `own`, is
 * recorded first as one afk didn't land (AFK-10413, trust AFK-10392), so
 * nothing reaches afk's main unrecorded; then the landings waiting their
 * turn are tried against the new main (AFK-2279).
 */
async function followRecord(product: Product, repo: ProductRepo, clone: string, bare: string, main: string, mainSha: string, to: string, own: readonly string[] = []): Promise<NotLandedCommit[]> {
  let commits = await notLandedIn(product, repo, clone, mainSha, to, own);
  await recordForeignCommits(product.id, repo.name, commits);
  // A merge settled as a checked landing between the read above and that write took its commits out of the record before
  // they went in (AFK-10413's Verify, F2): read the landings again, so the record converges whichever wrote last.
  if (commits.length > 0) {
    const checked = new Set(await checkedCommitsOf(product, repo));
    await forgetForeignCommits(product.id, repo.name, commits.map((c) => c.sha).filter((sha) => checked.has(sha)));
    commits = commits.filter((c) => !checked.has(c.sha));
  }
  await withCheckout(repo.localPath, async () => {
    const at = await run("git", ["symbolic-ref", "--quiet", "HEAD"], repo.localPath);
    if (!at.ok || at.stdout !== `refs/heads/${main}`) throw new Error(`the workspace checkout is not on ${main}, so it will not be moved`);
    const before = await git(["rev-parse", "HEAD"], repo.localPath);
    const fetched = await run("git", ["fetch", "--quiet", "--no-tags", clone, RECORD_REF], repo.localPath);
    // Another follow may have moved it meanwhile (`followGitHubMain` runs beside the queue): taking `to` or more is the same follow.
    if (before !== mainSha && fetched.ok && (await run("git", ["merge-base", "--is-ancestor", to, before], repo.localPath)).ok) return;
    if (before !== mainSha && !(fetched.ok && (await run("git", ["merge-base", "--is-ancestor", before, to], repo.localPath)).ok)) {
      throw new Error(`the workspace checkout's ${main} moved from ${mainSha.slice(0, 7)} to ${before.slice(0, 7)} while main on GitHub was read`);
    }
    const ff = fetched.ok ? await run("git", ["merge", "--ff-only", "--quiet", to], repo.localPath) : fetched;
    if (!ff.ok) throw new Error(`fast-forwarding the workspace checkout to ${to.slice(0, 7)} failed, and it was left at ${before.slice(0, 7)}: ${ff.stderr}`);
    await prepareBare(bare, repo.localPath);
  });
  void tryWaiting(product, repo);
  return commits;
}

/** What following main on GitHub came to (AFK-10413). */
export type FollowResult =
  | { state: "aligned"; main: string }
  | { state: "followed"; from: string; to: string; commits: NotLandedCommit[] }
  | { state: "diverged"; drift: RecordDrift }
  | { state: "stopped"; why: string };

/** Each repo's follows of main on GitHub, one at a time (AFK-10413). */
const follows = new Map<string, Promise<unknown>>();

/**
 * afk's main follows main on GitHub, for a repo that lands through pull
 * requests (AFK-10413, R4 of AFK-10372's plan): where GitHub's main is
 * afk's plus commits, afk's main fast-forwards to it, recording each commit
 * afk didn't land ({@link followRecord}), and the landings waiting their
 * turn are tried against it, so one that now conflicts ends before its turn
 * (AFK-2279); where it isn't (a force-push there), nothing moves and the
 * drift comes back, which stops the repo's landings and goes to the ops
 * manager. A thrown kill switch follows nothing, as it settles no merge.
 *
 * It reads in a clone of its own and runs beside the repo's queue, never
 * behind it, since a landing whose checks run would otherwise hold the
 * follow, and the tries with it, until its turn ends. On such a repo only
 * a follow moves afk's main, each under the checkout's lock, and a landing
 * checked on an older main is brought up to date by the watch.
 */
export function followGitHubMain(product: Product, repo: ProductRepo): Promise<FollowResult> {
  const key = queueKey(product.id, repo.name);
  const next = (follows.get(key) ?? Promise.resolve()).catch(() => {}).then(async (): Promise<FollowResult> => {
    const thrown = await killSwitchRefusal("Following main on GitHub");
    if (thrown) return { state: "stopped", why: thrown };
    const now = (await getProduct(product.id))?.repos.find((r) => r.name === repo.name);
    if (!now?.pullRequests || !now.autoPush || !now.remoteUrl) return { state: "stopped", why: `${repo.name} no longer lands through pull requests with its push on` };
    const route = await routeOf(product, now);
    return readingClone(product, now, async ({ clone, bare, main, sha }): Promise<FollowResult> => {
      const drift = await recordDrift(now, route, clone, main, sha, await checkShell());
      if (!drift) return { state: "aligned", main: sha };
      if (!drift.catchUp) return { state: "diverged", drift };
      const commits = await followRecord(product, now, clone, bare, main, sha, drift.record);
      return { state: "followed", from: sha, to: drift.record, commits };
    });
  });
  follows.set(key, next);
  return next;
}

/** afk's main for a repo, as the workspace checkout holds it: its branch and head, or null where neither reads. */
export async function afkMainOf(repo: Pick<ProductRepo, "localPath">): Promise<{ main: string; sha: string } | null> {
  const [at, sha] = await Promise.all([run("git", ["symbolic-ref", "--quiet", "HEAD"], repo.localPath), run("git", ["rev-parse", "HEAD"], repo.localPath)]);
  return at.ok && sha.ok ? { main: at.stdout.replace(/^refs\/heads\//, ""), sha: sha.stdout } : null;
}

/**
 * The newest earlier landing of the branch whose pull request may still be
 * open (AFK-10372's answers): a later `land` is that pull request's next
 * push, a landing row of its own (AFK-10412). One whose pull request merged,
 * or was closed, is no longer taken on, and neither is anything older.
 */
async function earlierPullOf(product: Product, repo: ProductRepo, req: Pick<LandRequest, "ref" | "branch">, id: string): Promise<{ landing: Landing; pr: PullRecord } | null> {
  const earlier = (await listLandings(product.id, repo.name, 200)).filter((l) => l.id !== id && l.ref === req.ref && l.branch === req.branch && l.state !== "queued" && l.state !== "running");
  for (const l of earlier) {
    const pr = pullOf(l.result);
    if (l.state === "landed" || l.state === "merged" || pr?.closed) return null;
    if (pr) return { landing: l, pr };
  }
  return null;
}

/**
 * Every person's commit afk read on the pull request this landing pushes
 * to: its own, where it has one, and each earlier landing's of the same
 * pull request, since a later push records none it carries but still holds
 * them below its own commits (AFK-10667).
 */
async function theirsOfPull(product: Product, repo: ProductRepo, req: Pick<LandRequest, "ref" | "branch">, id: string, own: PullRecord | null): Promise<TheirCommit[]> {
  const out: TheirCommit[] = [...(own?.theirs ?? [])];
  let number = own?.number ?? null;
  const earlier = (await listLandings(product.id, repo.name, 200)).filter((l) => l.id !== id && l.ref === req.ref && l.branch === req.branch && l.state !== "queued" && l.state !== "running");
  for (const l of earlier) {
    const pr = pullOf(l.result);
    if (l.state === "landed" || l.state === "merged" || pr?.closed) break;
    if (!pr) continue;
    if (number === null) number = pr.number;
    if (pr.number !== number) break;
    out.push(...(pr.theirs ?? []).filter((t) => !out.some((o) => o.sha === t.sha)));
  }
  return out;
}

/** Refuse a branch lacking, by patch-id, a person's commit on its pull request that afk hasn't pushed over (AFK-10412). */
async function refuseLackingTheirs(product: Product, repo: ProductRepo, req: Pick<LandRequest, "ref" | "branch">, bare: string, head: string): Promise<void> {
  const earlier = await earlierPullOf(product, repo, req, "");
  if (!earlier?.pr.theirs?.length) return;
  const shas = (await run("git", ["rev-list", "--reverse", head, "--not", "HEAD"], bare)).stdout.split("\n").filter(Boolean);
  const lacking = await lackingTheirs(bare, shas, earlier.pr.theirs);
  if (lacking.length > 0) throw new Error(lackingWords(lacking, earlier.pr.number, pullHeadBranch(req.ref, earlier.pr.number)));
}

/**
 * Once a landing on a repo that lands through pull requests has passed
 * every gate (AFK-10411): push its rebased head to GitHub as
 * `s/<ref>/<branch>`, with a lease on the head afk last pushed there or on
 * the branch's absence, and open its pull request into main, or take on the
 * one already open from that branch. The landing goes `in_review` and leaves
 * the repo's queue and train, holding no slot; the watch reads it from here
 * (`pull-requests/watch.ts`). Nothing pushes main on GitHub.
 *
 * GitHub's own fault on the way (AFK-10615, Verification standard 2.36),
 * GitHub out of reach or a server error, holds the landing as the lander's
 * step rather than ending it (`githubFaultOf`): what it gives up is its
 * turn, to run again from its rebase. The head each push put on GitHub is
 * on the row from the push, so that run leases on afk's own push. A
 * refusal of what the change carries, a protected branch's or a workflow
 * file the token can't write, still ends it at once, in GitHub's words.
 */
async function openPullRequest(o: PullTurn): Promise<GaveUp | void> {
  const refused = await pullRefusal(o);
  if (refused) return pullEnded(o, refused);
  await updateLanding(o.id, { step: "pushing to GitHub" });
  let pr: PullRecord | null;
  try {
    pr = await pushAndOpen(o);
  } catch (e) {
    return pullFailed(o, e);
  }
  // A push lacking a person's commit has already ended it.
  if (!pr) return;
  // A pull request opened, so GitHub answers again: a hold that waited on it lifts (AFK-10615).
  if (holds.get(o.qkey)?.kind === "github") liftHold(o.qkey, `landing ${o.id}`);
  await finish(o.id, {
    state: "in_review",
    step: `pull request #${pr.number} open on GitHub`,
    result: {
      ...o.base,
      pullRequest: pr,
      // Its pull request records the head from here.
      pushedToGitHub: null,
      opened: openedWords(pr),
      checkedOn: { main: o.checkedOn, ahead: null, sha: o.checkedSha },
      ...(o.regenerated ? { regenerated: o.regenerated } : {}),
      ...(o.completes.length > 0 ? { completes: o.completes } : {}),
    },
  });
  endCar(o.qkey, o.car, null);
}

/** A landing that has passed every gate on a repo that lands through pull requests, as `openPullRequest` takes it. */
interface PullTurn {
  id: string;
  req: LandRequest;
  product: Product;
  repo: ProductRepo;
  car: Car;
  qkey: string;
  base: Record<string, unknown>;
  clone: string;
  bare: string;
  main: string;
  landedSha: string;
  checkedOn: string;
  checkedSha: string;
  regenerated: Regenerated | null;
  switchStops: boolean;
  completes: string[];
}

/** Ends a pull landing failed with `error`, leaving its train. */
async function pullEnded(o: PullTurn, error: string): Promise<void> {
  await finish(o.id, { state: "failed", landedSha: null, result: { ...o.base, error } });
  endCar(o.qkey, o.car, null);
}

/** Why nothing goes to GitHub now: the kill switch thrown, or the repo no longer landing through pull requests with its push on. */
async function pullRefusal(o: PullTurn): Promise<string | null> {
  const thrown = o.switchStops ? await killSwitchRefusal("This landing") : null;
  if (thrown) return thrown;
  // Read again at the push (AFK-10411's Verify, F1): a held repo writes nothing on GitHub, which the store already refuses beside the mode.
  const now = (await getProduct(o.product.id))?.repos.find((r) => r.name === o.repo.name);
  if (now?.autoPush && now.pullRequests) return null;
  return `${o.repo.name} no longer lands through pull requests with its push on, so nothing went to GitHub: call land again with the same branch`;
}

/** GitHub's own fault holds the landing as the lander's step; anything else ends it in GitHub's words. */
async function pullFailed(o: PullTurn, e: unknown): Promise<GaveUp | void> {
  const words = `the pull request on GitHub wasn't opened, so nothing landed: ${(e as Error).message}`;
  const fault = githubFaultOf(e);
  if (!fault) return pullEnded(o, words);
  const end: LandingEnd = { state: "failed", landedSha: null, result: { ...o.base, infrastructure: fault, error: `${words.replace(/\.$/, "")}. That was GitHub's fault, not your change's: call land again with the same branch; there is nothing to fix.` } };
  return (await requeueOrFinish(o.id, o.qkey, end)) ?? undefined;
}

/** What a pull landing knows before its push: GitHub, its branch there, its commits, and the pull request it follows, where one came before. */
interface PullBefore {
  host: PullHost;
  branch: string;
  commits: string[];
  row: Landing | null;
  own: PullRecord | null;
  earlier: { landing: Landing; pr: PullRecord } | null;
  /** A push of this landing's that a fault on GitHub cut off before its pull request opened (AFK-10615): afk's own, and newer than any it records. */
  ours: string | null;
  prev: PullRecord | null;
  /** The head the push leases on: afk's own cut-off push, else the last head afk read or pushed. */
  lease: string | null;
}

/** Pushes the landing's head to GitHub and opens its pull request, or takes on the one open; null where the push would drop a person's commit, which ends it. */
async function pushAndOpen(o: PullTurn): Promise<PullRecord | null> {
  const before = await pullBefore(o);
  if (before.prev) {
    const { prev, lease } = await readNewerHead(o, before, before.prev);
    before.prev = prev;
    before.lease = lease;
    // A person's commit is pushed over only once this push carries it (AFK-10412, Decided 9).
    const lacking = await lackingTheirs(o.clone, before.commits, prev.theirs ?? []);
    if (lacking.length > 0) {
      await finish(o.id, { state: "failed", landedSha: null, result: { ...o.base, error: lackingWords(lacking, prev.number, pullHeadBranch(o.req.ref, prev.number)), pullRequest: prev } });
      endCar(o.qkey, o.car, null);
      return null;
    }
  }
  // Read before the push, so nothing said on GitHub after it reads as said before (AFK-10412).
  const pushedAt = new Date().toISOString();
  await pushPullBranch(before.host, o.clone, o.landedSha, before.branch, before.lease);
  await updateLanding(o.id, { result: { ...(before.row?.result ?? {}), pushedToGitHub: { branch: before.branch, head: o.landedSha } } });
  passed(o.qkey, "push");
  const pull = (await openPullFrom(before.host, before.branch)) ?? (await newPull(o, before));
  await settleEarlierPull(o, before, pull);
  return pullRecordOf(o, before, pull, pushedAt);
}

async function pullBefore(o: PullTurn): Promise<PullBefore> {
  const { id, req, product, repo, car, clone, bare, landedSha, checkedOn } = o;
  const branch = `s/${req.ref}/${req.branch}`;
  const host = await pullHostFor(product, repo, await routeOf(product, repo));
  // The checked commits stay on afk's remote while the pull request is open, for the judge after its merge.
  await git(["fetch", "--quiet", "--no-tags", clone, `+refs/heads/${landingBranch(car.slot)}:${pullRef(id)}`], bare);
  const commits = (await git(["rev-list", "--reverse", `${checkedOn}..${landedSha}`], clone)).split("\n").filter(Boolean);
  const row = await getLanding(id);
  const own = pullOf(row?.result);
  const earlier = own ? null : await earlierPullOf(product, repo, req, id);
  const pushed = pushedOf(row?.result);
  const ours = pushed?.branch === branch ? pushed.head : null;
  const prev = own ?? earlier?.pr ?? null;
  const lease = ours ?? (prev ? (prev.onGitHub ?? prev.head) : null);
  return { host, branch, commits, row, own, earlier, ours, prev, lease };
}

/**
 * A head on GitHub afk hasn't read since its last push (AFK-10412): an
 * Update branch it may push over, or a person's commit the Do must take in
 * first. Read from afk's cut-off push where there is one, so its own commits
 * never count as a person's (AFK-10682).
 */
async function readNewerHead(o: PullTurn, before: PullBefore, prev: PullRecord): Promise<{ prev: PullRecord; lease: string | null }> {
  const { host, branch, ours } = before;
  const there = await branchHead(host, branch);
  if (!there || [prev.head, prev.onGitHub, ours].includes(there)) return { prev, lease: before.lease };
  const pullBranch = pullHeadBranch(o.req.ref, prev.number);
  const read = await readForeignHead(o.bare, ours ?? prev.head, await fetchPullHead(host, o.bare, branch, o.main, pullBranch), (await branchHead(host, o.main)) ?? o.checkedOn, prev.onGitHub ? [prev.onGitHub] : []);
  if (read.kind === "update") {
    await run("git", ["update-ref", "-d", `refs/heads/${pullBranch}`], o.bare);
    return { prev: { ...prev, onGitHub: read.head }, lease: read.head };
  }
  const theirs = prev.theirs ?? [];
  return { prev: { ...prev, onGitHub: read.head, theirs: [...theirs, ...read.commits.filter((c) => !theirs.some((t) => t.sha === c.sha))] }, lease: read.head };
}

/** Opens the branch's pull request into main, titled and described from its todo, its Verify and its subjects. */
async function newPull(o: PullTurn, before: PullBefore): Promise<Pull> {
  const { req, repo, clone, landedSha, checkedOn } = o;
  const ref = req.todoRef ?? req.ref;
  const todo = req.todoRef ? await getTodo(req.todoRef) : null;
  const verification = before.row?.verificationId ? await getVerification(before.row.verificationId) : null;
  const subjects = (await git(["log", "--reverse", "--format=%s", `${checkedOn}..${landedSha}`], clone)).split("\n").filter(Boolean);
  return github<Pull>(before.host, "POST", "/pulls", {
    title: pullTitle(todo?.title ?? null, ref),
    head: before.branch,
    base: o.main,
    body: pullBody({ ref, todoTitle: todo?.title ?? null, by: before.host.by, round: verification?.round ?? null, method: repo.pullRequests!.method, merge: repo.pullRequests!.merge, subjects }),
  });
}

/** The earlier landing of the branch still in review is pushed over, and a person's commit this push took in is carried. */
async function settleEarlierPull(o: PullTurn, before: PullBefore, pull: Pull): Promise<void> {
  const { earlier, prev } = before;
  if (earlier?.landing.state === "in_review") {
    await finish(earlier.landing.id, { state: "failed", result: { ...(earlier.landing.result ?? {}), error: `landing ${o.id} of the same branch pushed over it, and watches pull request #${pull.number} from now`, pushedOverBy: o.id } });
  }
  // Each push to the pull request is numbered (AFK-10412); a person's commit taken in is carried, so none is left to wait on.
  if (prev?.theirs?.length) await run("git", ["update-ref", "-d", `refs/heads/${pullHeadBranch(o.req.ref, prev.number)}`], o.bare);
}

function pullRecordOf(o: PullTurn, before: PullBefore, pull: Pull, pushedAt: string): PullRecord {
  const { prev, own, host, branch, commits } = before;
  const same = prev !== null && prev.number === pull.number;
  const pr: PullRecord = { number: pull.number, url: pull.html_url, branch, head: o.landedSha, base: o.checkedOn, commits, pushedAt, method: o.repo.pullRequests!.method, by: host.by, push: same ? (prev.push ?? 1) + 1 : 1 };
  // What its page draws carries over a later push (AFK-10415): what the watch read, and, on this row, its own earlier pushes and why this one was made.
  return same ? { ...pr, ...pullCarried(prev, own?.number === pull.number) } : pr;
}

/**
 * Bring a landing's open pull request up to date with main (AFK-10411,
 * Decided 8 of AFK-10372's plan): the landing goes back on the repo's queue
 * and runs every gate again on main as it stands, then pushes with a lease
 * on the head afk last pushed. False where it is no longer in review.
 */
export async function bringUpToDate(landingId: string, why: string, pr?: PullRecord): Promise<boolean> {
  const landing = await getLanding(landingId);
  const request = landing ? await landingRequest(landingId) : null;
  if (!landing || landing.state !== "in_review" || !request) return false;
  // What the watch read on GitHub (AFK-10412), such as an Update branch's head the push leases on.
  const result = pr ? { result: { ...(landing.result ?? {}), pullRequest: pr } } : {};
  if (!(await updateLanding(landingId, { state: "queued", step: `bringing pull request #${pullOf(landing.result)?.number ?? "?"} up to date: ${why}`, ...result }))) return false;
  rejoinQueue({ ...landing, state: "queued" }, request);
  return true;
}

/**
 * Settle a landing whose pull request GitHub merged, by afk or by anyone
 * (AFK-10411, F3 and F4 of AFK-10372's plan), on the repo's queue: judge
 * what the merge put on main against the commits afk checked
 * (`pull-requests/judge.ts`). A checked landing fast-forwards afk's main,
 * the workspace checkout and afk's remote, to the merged commit, records
 * those commits and `landed_sha`, deletes the branch on GitHub and on afk's
 * remote, does what a landing does after its push, and meets the Do's
 * wait. Any other merge ends `merged` with no `landed_sha`, the checked
 * base and the merge's actual parent recorded, and the ops manager told;
 * afk's main stays where it was, so the next landing stops on the commits
 * main on GitHub holds past it, as the stray-write guard stops.
 */
export async function settleMergedPull(landingId: string, merged: string, mergedBy: string | null): Promise<"landed" | "merged" | null> {
  const first = await getLanding(landingId);
  if (!first) return null;
  return onQueue(queueKey(first.productId, first.repoName), async () => {
    const row = await getLanding(landingId);
    const pr = pullOf(row?.result);
    const product = await getProduct(first.productId);
    const repo = product?.repos.find((r) => r.name === first.repoName);
    if (!row || row.state !== "in_review" || !pr || !product || !repo) return null;
    // A thrown kill switch stops afk's main following a merge too (AFK-10411's Verify, F2): it stays in review until the switch lifts.
    const stopped = await killSwitchRefusal("Following a merge on GitHub");
    if (stopped) throw new Error(stopped);
    const { clone, bare, main, mainSha } = await freshClone(product, repo);
    const route = await routeOf(product, repo);
    const record = await readRecord({ ...repo, autoPush: true, pushBranch: null }, route, clone, main, await checkShell());
    if (!record || !(await run("git", ["merge-base", "--is-ancestor", merged, RECORD_REF], clone)).ok) {
      throw new Error(`main on GitHub (${record?.slice(0, 7) ?? "unread"}) doesn't hold the merged commit ${merged.slice(0, 7)} yet`);
    }
    await git(["fetch", "--quiet", "--no-tags", "origin", `+${pullRef(landingId)}:${pullRef(landingId)}`], clone);
    // A queue's merge may go onto checked landings past the base (AFK-10417): what those recorded is what it may go onto.
    const recorded = new Set((await listLandings(product.id, repo.name, 200)).flatMap((l) => (l.state === "landed" ? (pullOf(l.result)?.landed ?? []) : [])));
    const judged = await judgeMerge(clone, merged, pr.commits, pr.base, recorded, pr.method);
    const done: PullRecord = { ...pr, mergedBy };
    const unchecked = async (why: string, parent: string | null, cause: UncheckedCause) => {
      const result = { ...(row.result ?? {}), pullRequest: done, unchecked: { why, cause, base: pr.base, parent, merged } };
      // The ops manager is told by whoever settled it, which can reach it (`pull-requests/watch.ts`).
      await finish(landingId, { state: "merged", landedSha: null, result });
      return "merged" as const;
    };
    if (!judged.checked) {
      // A queue merges in order onto the entries ahead (AFK-10417): one ahead not yet followed is judged first, at the next look.
      const ahead = (await listLandings(product.id, repo.name, 200)).find((l) => l.id !== landingId && l.state === "in_review" && pullOf(l.result)?.queue && l.createdAt < row.createdAt);
      if (pr.queue && ahead) throw new Error(`landing ${ahead.id} is ahead of it in main's merge queue and isn't followed yet, so this merge is judged after it`);
      return unchecked(judged.why, judged.parent, judged.cause);
    }
    // The todo's Accepts, read as a landing's turn reads them (AFK-10615), before its branch goes from afk's remote.
    const request = await landingRequest(landingId);
    const asked: LandRequest = { productId: row.productId, repoName: row.repoName, sessionId: row.sessionId, ref: row.ref, branch: row.branch, todoRef: typeof request?.todoRef === "string" ? request.todoRef : null };
    const accepted = await turnAccepts(product, asked, row.headSha).catch((e) => (log.warn("lander", `${row.ref}'s Accepts weren't read`, e), null));
    // afk's main follows main on GitHub (AFK-10413), so it may already hold the merge, or commits past it: it takes what it lacks,
    // this landing's own commits never recorded as ones afk didn't land, and forgotten there where a follow took them first.
    if (!(await run("git", ["merge-base", "--is-ancestor", mainSha, RECORD_REF], clone)).ok) {
      throw new Error(`afk's main (${mainSha.slice(0, 7)}) can't fast-forward to main on GitHub (${record.slice(0, 7)}), so the merge isn't followed until a person settles which main stands`);
    }
    if (mainSha !== record) await followRecord(product, repo, clone, bare, main, mainSha, record, judged.commits);
    await finish(landingId, { state: "landed", landedSha: merged, result: { ...(row.result ?? {}), pullRequest: { ...done, landed: judged.commits }, merged: `merged on GitHub as ${merged.slice(0, 7)}` } });
    // After the landed write, never before: a follow beside the queue that read this landing in review re-reads the landings after
    // its own write, so whichever of the two writes last, the record ends without these commits (AFK-10413's Verify, F2).
    await forgetForeignCommits(product.id, repo.name, judged.commits);
    passed(queueKey(product.id, repo.name), "push");
    // The branch goes on GitHub and on afk's remote, and so do the checked commits, now on main.
    void (async () => {
      const host = await pullHostFor(product, repo, await routeOf(product, repo));
      await github(host, "DELETE", `/git/refs/heads/${pr.branch.split("/").map(encodeURIComponent).join("/")}`).catch(() => undefined);
    })().catch((e) => log.warn("lander", `${product.slug}/${repo.name}: ${pr.branch} wasn't deleted on GitHub: ${(e as Error).message}`));
    await run("git", ["update-ref", "-d", `refs/heads/${pr.branch}`, row.headSha], bare);
    await run("git", ["update-ref", "-d", pullRef(landingId)], bare);
    await run("git", ["update-ref", "-d", `refs/heads/${pullHeadBranch(row.ref, pr.number)}`], bare);
    void tryWaiting(product, repo);
    afterLanding(product, repo, merged);
    void import("./proposed-deliveries").then(({ proposeAfterLanding }) => proposeAfterLanding(product, repo, { from: pr.base, to: merged })).catch((e) => log.warn("lander", `proposals ${product.slug}/${repo.name}`, e));
    const completes = Array.isArray(row.result?.completes) ? (row.result.completes as string[]) : [];
    const todoRef = typeof row.result?.todoRef === "string" ? row.result.todoRef : asked.todoRef;
    // As a landing on the lander does (AFK-5509, AFK-10615): the todo's Accepts are carried to the merged commit first, and what they cover isn't recorded again.
    const covering = (accepted ? carriedRecordings(bare, accepted.todo, accepted.accepts, row.branch, pr.base) : Promise.resolve([] as string[]))
      .then(async (carried) => {
        const ids = await carryTodoRecordings(carried, merged);
        return (accepted?.accepts.owed ?? []).filter((o) => o.kind === "journey" && o.recording && ids.includes(o.recording)).map((o) => o.ref);
      })
      // Not carried, so not covered: the merge marks those journeys to be recorded after it, as before.
      .catch((e) => (log.warn("lander", `${row.ref}'s Accepts weren't carried to ${merged.slice(0, 7)}`, e), [] as string[]));
    void Promise.all([completes.length > 0 ? completeJourneys(product.id, completes) : Promise.resolve([] as string[]), covering])
      .then(async ([completed, covered]) => (await import("./journey-record")).markAfterLanding(product, repo, { before: pr.base, landed: merged, todoRef: typeof todoRef === "string" ? todoRef : null, completed, covered }))
      .catch((e) => log.warn("lander", `${product.slug}/${repo.name}'s changed journeys weren't marked`, e));
    if (typeof todoRef === "string") {
      void import("./environments/own").then(({ tearDownOwn }) => tearDownOwn(product, todoRef)).catch((e) => log.warn("environments", `${todoRef}'s own wasn't torn down: ${(e as Error).message}`));
      void import("./environments/full-copies").then(({ endFullCopiesOf }) => endFullCopiesOf(product, todoRef, `${todoRef} landed`)).catch((e) => log.warn("full-copies", `${todoRef}'s full copies weren't ended: ${(e as Error).message}`));
    }
    return "landed";
  });
}

/**
 * Put the settle of a landing whose pull request GitHub merged on its repo's
 * queue, and return at once (AFK-10615, Verification standard 2.37): the
 * watch's tick never waits on the queue, which runs as late as it is deep.
 * Until its turn, the landing's step says it waits there. A landing whose
 * settle is already queued isn't queued again, so `"already"`; once it
 * settles, `then` hears how. One that throws, such as a main on GitHub not
 * yet holding the merge, is logged, and the next tick queues it again.
 */
export function queueMergedPull(landingId: string, merged: string, mergedBy: string | null, then: (as: "landed" | "merged" | null) => Promise<void>): "queued" | "already" {
  if (settling.has(landingId)) return "already";
  const settle = (async () => {
    // Said before the settle can end the row; a row a settle queued by an earlier tick has already ended (the tick read it
    // before that settle finished) takes no step, since an ended row refuses one, and queues nothing more (AFK-10615's Verify, F2).
    const said = (await getLanding(landingId))?.state === "in_review" && (await updateLanding(landingId, { step: `merged on GitHub as ${merged.slice(0, 7)}: following the merge once the lander's other work on this repo is done` }));
    if (!said) return null;
    const as = await settleMergedPull(landingId, merged, mergedBy);
    await then(as);
    return as;
  })();
  settling.set(landingId, settle);
  void settle
    .catch((e) => log.warn("lander", `landing ${landingId}: its merge on GitHub wasn't followed yet: ${(e as Error).message}`))
    .finally(() => settling.delete(landingId));
  return "queued";
}

/** The settle queued for a landing, where one is (AFK-10615): what a test awaits. */
export function settlingOf(landingId: string): Promise<"landed" | "merged" | null> | null {
  return settling.get(landingId) ?? null;
}

/**
 * End a landing whose pull request wakes its Do (AFK-10411): a failed check,
 * a pull request closed without a merge, or a merge GitHub refused where
 * waiting won't help. It ends `failed`, its line and GitHub's own text on
 * its result for `landingSaid`, which quotes the text as data. The pull
 * request is left as GitHub has it: a later `land` on the branch pushes over
 * it and takes it on, where it is still open.
 */
export async function wakeFromPull(landingId: string, wake: PullWake, pr?: PullRecord): Promise<boolean> {
  const row = await getLanding(landingId);
  if (!row || row.state !== "in_review") return false;
  // `pr` is the pull request as the watch read it (AFK-10412): a person's commits, or a close.
  await finish(landingId, { state: "failed", landedSha: null, result: { ...(row.result ?? {}), error: wake.line, github: wake, ...(pr ? { pullRequest: pr } : {}) } });
  return true;
}

/**
 * How long the docs export gives its turn up to a run's restart before it
 * waits for the checkout like any landing (AFK-2482): each landing's restart
 * takes the checkout just before the export's turn would come, so in a busy
 * queue only this bound makes sure it lands.
 */
export const DOCS_YIELD_MS = 30 * 60_000;

/** What a landing's end records. */
type LandingEnd = Parameters<typeof updateLanding>[1];

/** One check of a landing on one base: how it ended, or, where it passed, what lands and what it was checked on. */
type Attempt =
  | { end: LandingEnd }
  | {
      pass: {
        clone: string;
        bare: string;
        main: string;
        route: RecordRoute;
        docs: boolean;
        gate: Awaited<ReturnType<typeof journeysGateAt>> extends infer G ? Exclude<G, { error: string }> | null : never;
        results: JourneyRunResult[];
        landedSha: string;
        regenerated: Regenerated | null;
        checkedOn: string;
        /** The candidate its checks ran on, before any commit of what they handed back, and how each ended (AFK-7991). */
        checked: { sha: string; outcomes: CheckOutcome[] };
      };
    };

/**
 * What a landing keeps of its last check, where the candidate ahead it was
 * checked on moved only by what that candidate's checks handed back
 * (AFK-7991): the commit its checks ran on, how each ended, and that move.
 */
interface KeptCheck {
  sha: string;
  outcomes: CheckOutcome[];
  handedBack: Pick<HandBackMove, "checks" | "paths">;
}

/**
 * A landing whose earlier life fast-forwarded the workspace checkout to
 * `landedSha` and died before its push or its end (AFK-2273): where main
 * still carries that commit, it is pushed (again, where it was), its branch
 * goes and it ends `landed`. Null where main doesn't carry it, for the run to go on as usual.
 * A push the git of record refused puts main back at the `movedFrom` its
 * earlier life stamped, where main is still exactly its commit, and it goes
 * back to the change saying where main is (AFK-11423).
 * A fault reading its route, or a push the git of record answered with a
 * server error on every try, is the lander's own step: it goes back to the
 * queue with `landedSha` kept, and `gaveUp` is what its turn gives up (AFK-11218).
 */
async function landedEarlier(
  id: string,
  req: LandRequest,
  product: Product,
  repo: ProductRepo,
  landedSha: string,
  base: Record<string, unknown>,
  shell: Record<string, string>,
  switchStops: boolean,
): Promise<{ landed: string | null; gaveUp?: GaveUp } | null> {
  const key = queueKey(product.id, repo.name);
  let route: RecordRoute;
  try {
    route = await routeOf(product, repo);
  } catch (e) {
    return { landed: null, gaveUp: (await requeueOrFinish(id, key, resumedLanderSide(base, "lander", (e as Error).message))) ?? undefined };
  }
  liftUnlessGitHub(key, `landing ${id}`);
  const moved = await withCheckout(repo.localPath, async (): Promise<{ main: string; pushed: Record<string, unknown> } | null> => {
    const at = await run("git", ["symbolic-ref", "--quiet", "HEAD"], repo.localPath);
    if (!at.ok) return null;
    if (!(await run("git", ["merge-base", "--is-ancestor", landedSha, "HEAD"], repo.localPath)).ok) return null;
    const main = at.stdout.replace(/^refs\/heads\//, "");
    await prepareBare(bareRepoPath(product.slug, repo.name), repo.localPath);
    await updateLanding(id, { step: "pushing" });
    const pushed = await pushOf(repo, main, route, shell, { key, id, stops: async () => (switchStops ? await killSwitchRefusal("This landing") : null) });
    // Refused, it goes back to the change: main goes back first, as a fresh landing's does (AFK-11423).
    if (pushed.pushError && !pushOnLanderSide(pushed)) {
      const head = await git(["rev-parse", "HEAD"], repo.localPath);
      const landing = await getLanding(id);
      const putBack =
        head !== landedSha
          ? `NOT put back: main has moved past ${landedSha.slice(0, 7)} to ${head.slice(0, 7)}, so it is ahead of the git of record`
          : landing?.movedFrom
            ? await putMainBack(id, repo.localPath, bareRepoPath(product.slug, repo.name), landing.movedFrom)
            : `NOT put back (afk recorded no main this landing moved from): main is ahead of the git of record`;
      return { main, pushed: { ...pushed, main: putBack } };
    }
    return { main, pushed };
  });
  if (!moved) {
    await updateLanding(id, { landedSha: null });
    return null;
  }
  const { pushed } = moved;
  if (pushed.pushError) return await earlierPushFailed(id, key, base, pushed);
  passed(key, "push");
  const bare = bareRepoPath(product.slug, repo.name);
  const landing = await getLanding(id);
  if (landing) await run("git", ["update-ref", "-d", `refs/heads/s/${req.ref}/${req.branch}`, landing.headSha], bare);
  void tryWaiting(product, repo);
  const docs = isDocsLanding(req);
  if (!docs) afterLanding(product, repo, landedSha);
  await finish(id, { state: "landed", landedSha, result: { ...keptOf(landing?.result), ...base, ...pushed, note: "an earlier run of this landing put it on main before afk restarted" } });
  return { landed: landedSha };
}

/**
 * A resumed landing's push that didn't get through: a server error on every
 * try is the lander's own step, and goes back to the queue as a fresh
 * landing's does (AFK-4946, AFK-11218); a push the git of record refused
 * goes back to the change at once.
 */
async function earlierPushFailed(id: string, key: string, base: Record<string, unknown>, pushed: Record<string, unknown>): Promise<{ landed: null; gaveUp?: GaveUp }> {
  if (pushOnLanderSide(pushed)) {
    const tries = (pushed.pushFaults as PushFault[] | undefined)?.length ?? 1;
    const end = resumedLanderSide({ ...base, ...pushed }, "push", `the git of record answered the push with a server error on each of ${tries} tries (${pushed.serverFault})`);
    return { landed: null, gaveUp: (await requeueOrFinish(id, key, end)) ?? undefined };
  }
  const at = typeof pushed.main === "string" ? `; main is ${pushed.main}` : "";
  await finish(id, { state: "failed", landedSha: null, result: { ...base, ...pushed, error: `the git of record refused the push of what an earlier run of this landing put on main, so nothing landed${at}: ${pushed.pushError}` } });
  return { landed: null };
}

/** A push whose every try met a server error, the kill switch not thrown: the lander's own step, not the change's (AFK-4946). */
function pushOnLanderSide(pushed: Record<string, unknown>): boolean {
  return typeof pushed.serverFault === "string" && typeof pushed.thrown !== "string";
}

/**
 * Main put back at `to` after the git of record refused its push, in the
 * workspace checkout and on afk's remote, so the two never part from the
 * record: `landed` means the git of record has it. Its commit is then no
 * longer main's, so the landing's `landedSha` (and `movedFrom`) clear. Run
 * inside the checkout's lock; the words say where main is (AFK-11423).
 */
async function putMainBack(id: string, localPath: string, bare: string, to: string): Promise<string> {
  const back = await run("git", ["reset", "--keep", "--quiet", to], localPath);
  await prepareBare(bare, localPath);
  if (back.ok) await updateLanding(id, { landedSha: null });
  return back.ok ? `put back at ${to.slice(0, 7)}` : `NOT put back (${back.stderr}): main is ahead of the git of record`;
}

/**
 * The end of a resumed landing whose push to the git of record failed on
 * the lander's side: requeued, its `landedSha` stays, since requeueing
 * writes only its state, step and result; at the bound it is cleared, and
 * the words say where its change is (AFK-11218).
 */
function resumedLanderSide(base: Record<string, unknown>, kind: "lander" | "push", why: string): LandingEnd {
  return {
    state: "failed",
    landedSha: null,
    result: {
      ...base,
      infrastructure: kind,
      error: `${why}: the lander's own step failed, not your change. An earlier run of this landing put your change on afk's main before afk restarted, so it is there already, and the git of record gets it with the next push there, which any later landing on this repo makes. There is nothing to fix.`,
    },
  };
}

/** One run of a landing: its row, what it asked for, and its place on its repo's train. */
interface LandingRun {
  id: string;
  req: LandRequest;
  overlaps: Overlap[];
  car: Car;
  shares: Overlap[];
}

async function runLanding(r: LandingRun): Promise<void | GaveUp> {
  let gaveUp: void | GaveUp = undefined;
  try {
    return (gaveUp = await runLandingOnce(r));
  } finally {
    // What its last life left running in a cell and this one never joined goes, once it has ended (AFK-4042).
    if (!gaveUp) void settleAdoptable(r.id).catch((e) => log.warn("lander", `${r.id}: its last life's checks weren't settled: ${(e as Error).message}`));
  }
}

/**
 * A landing's turn, read once at its start and carried through each attempt
 * at it: what it lands, who its commits name, and what each attempt leaves
 * for the next.
 */
interface LandingTurn {
  id: string;
  req: LandRequest;
  car: Car;
  base: Record<string, unknown>;
  landing: Landing;
  product: Product;
  repo: ProductRepo;
  /**
   * The landings the kill switch stops: a session's and the docs export's,
   * never a person's own (Install now's), so the fix can still land. Read
   * at the start and again in the checkout hold before the fast-forward.
   */
  switchStops: boolean;
  key: Awaited<ReturnType<typeof ensureSigningKey>>;
  shell: Record<string, string>;
  author: ReturnType<typeof agentAuthor>;
  /** Through pull requests, a person's commit the Do took in from afk's pull request lands authored by them (AFK-10667). */
  pullTheirs: TheirCommit[];
  trailers: LandingTrailers;
  /** A Do's Accepts at its head, read once for the turn (AFK-5509): judged stale against what it is checked on, and carried once it lands. */
  accepted: Awaited<ReturnType<typeof turnAccepts>>;
  qkey: string;
  train: Train;
  /** Main carries it from the push on, so nothing after runs it again. */
  at: { main: boolean };
  /** Why a held repo's git of record went unread on the last try, which the landing's result says (AFK-7659). */
  recordUnread: string | null;
  /** The commits the attempt under way checked and handed back, kept where a landing ahead sets it aside (AFK-6351). */
  attemptShas: string[];
  /** How its train moved across afk's restart, for its first attempt's runs a cell won't join (AFK-8733). */
  trainMoved: string | undefined;
  /** What its last check keeps, where the candidate ahead moved only by what its checks handed back (AFK-7991). */
  keeping: KeptCheck | null;
  /** Fast-forwards tried, against FF_ATTEMPTS. */
  attempt: number;
}

async function runLandingOnce(r: LandingRun): Promise<void | GaveUp> {
  const base = baseOf(r.req, r.overlaps, r.shares);
  const at = { main: false };
  try {
    const opened = await openTurn(r, base, at);
    if ("done" in opened) return opened.done;
    return await landTurn(opened.turn);
  } catch (e) {
    return turnThrew(r, base, at.main, e);
  }
}

/** A throw the turn didn't catch: a write that met a full disk before main moved is the lander's, never the change's (AFK-4822), as is a checks file git couldn't read (AFK-5913). */
async function turnThrew(r: LandingRun, base: Record<string, unknown>, atMain: boolean, e: unknown): Promise<void | GaveUp> {
  const lander = !atMain && (NO_ROOM.test((e as Error).message) || e instanceof ChecksUnreadError);
  const end: LandingEnd = lander ? landerStepFailed(base, e) : { state: "failed", result: { ...base, error: (e as Error).message } };
  if (atMain) {
    await finish(r.id, end);
    return;
  }
  return (await requeueOrFinish(r.id, queueKey(r.req.productId, r.req.repoName), end)) ?? undefined;
}

type Opened = { done: void | GaveUp } | { turn: LandingTurn };

/** The landing's rows at its turn, where it still has them all. */
async function turnRows(r: LandingRun): Promise<{ landing: Landing; product: Product; repo: ProductRepo } | null> {
  const landing = await getLanding(r.id);
  const product = await getProduct(r.req.productId);
  const repo = product?.repos.find((x) => x.name === r.req.repoName);
  if (!landing || !repo) return null;
  return { landing, product: product!, repo };
}

/** The turn's start: what ends it before any attempt, else the turn it runs. */
async function openTurn(r: LandingRun, base: Record<string, unknown>, at: { main: boolean }): Promise<Opened> {
  const rows = await turnRows(r);
  if (!rows) {
    await finish(r.id, { state: "failed", result: { ...base, error: "the repo is no longer on this product" } });
    return { done: undefined };
  }
  const { landing, product, repo } = rows;
  // Ended by another server's run of it while this one was queued behind
  // a takeover (AFK-2273): it is not run again.
  if (landing.endedAt) {
    settled(r.id);
    return { done: undefined };
  }
  const switchStops = !!r.req.sessionId || isDocsLanding(r.req);
  // Queued before the kill switch was thrown, and reached after (AFK-1062).
  const stopped = switchStops ? await killSwitchRefusal("This landing") : null;
  if (stopped) {
    await finish(r.id, { state: "failed", result: { ...base, error: stopped } });
    return { done: undefined };
  }
  const key = await ensureSigningKey();
  const shell = await checkShell();
  const earlier = await earlierLife({ r, base, rows, shell, switchStops });
  if (earlier) return earlier;
  return { turn: await turnOf({ r, base, rows, shell, switchStops }, { key, at }) };
}

/** What the turn's start has read, for the steps that make the turn from it. */
interface TurnStart {
  r: LandingRun;
  base: Record<string, unknown>;
  rows: { landing: Landing; product: Product; repo: ProductRepo };
  shell: Record<string, string>;
  switchStops: boolean;
}

/** An earlier life of this landing moved main and died before it ended (AFK-2273): it landed, so it is pushed and ended as it would have been. */
async function earlierLife(s: TurnStart): Promise<Opened | null> {
  const { r, base, rows, shell, switchStops } = s;
  const { landing, product, repo } = rows;
  if (!landing.landedSha) return null;
  const earlier = await landedEarlier(r.id, r.req, product, repo, landing.landedSha, base, shell, switchStops);
  if (!earlier) return null;
  endCar(queueKey(product.id, repo.name), r.car, earlier.landed);
  return { done: earlier.gaveUp };
}

async function turnOf(s: TurnStart, more: { key: LandingTurn["key"]; at: { main: boolean } }): Promise<LandingTurn> {
  const { r, base, rows, shell, switchStops } = s;
  const { landing, product, repo } = rows;
  const { req } = r;
  // Who the commits name (AFK-1042): afk as author and committer, and the
  // person the work was for as a trailer, never as the author.
  const author = agentAuthor(req.ref, await commitDomain());
  const pullTheirs = repo.pullRequests ? await theirsOfPull(product, repo, req, r.id, pullOf(landing.result)) : [];
  const owner = req.sessionId ? await ownerOfSessionId(req.sessionId) : null;
  const trailers: LandingTrailers = {
    todo: req.todoRef,
    session: req.sessionId,
    onBehalfOf: owner ? await trailerValueOf(owner) : null,
    signedOffBy: req.signedOffBy ?? null,
  };
  const accepted = await turnAccepts(product, req, landing.headSha);
  const qkey = queueKey(product.id, repo.name);
  return {
    id: r.id, req, car: r.car, base, landing, product, repo, switchStops, key: more.key, shell, author, pullTheirs, trailers, accepted,
    qkey, train: trainOf(qkey), at: more.at, recordUnread: null, attemptShas: [], trainMoved: undefined, keeping: null, attempt: 1,
  };
}

/**
 * The docs export restarts nothing and nothing waits on it, so where a
 * run's restart holds the workspace checkout it gives its turn up rather
 * than hold the queue at the fast-forward (AFK-2482), and rejoins the
 * queue's tail once the checkout is free. Not a refusal: it lands as this
 * same landing.
 */
async function giveUpTurn(t: LandingTurn): Promise<GaveUp | null> {
  if (!isDocsLanding(t.req) || Date.now() - Date.parse(t.landing.createdAt) >= DOCS_YIELD_MS) return null;
  if (!checkoutHeld(t.repo.localPath)) return null;
  // Subscribed in the tick it was found held, so a release while the row is written is never missed.
  const rejoin = checkoutFree(t.repo.localPath);
  await updateLanding(t.id, { state: "queued", step: "waiting for a run's restart to let the workspace checkout go" });
  return { rejoin };
}

/** One step of the turn's loop: check again, or the turn's end. */
type TurnStep = { again: true } | { done: void | GaveUp };

async function landTurn(t: LandingTurn): Promise<void | GaveUp> {
  for (;;) {
    const step = await turnOnce(t);
    if ("done" in step) return step.done;
  }
}

/** Where the landing is checked this time round, on main or on the landings ahead of it still in flight. */
interface TrainSeat {
  onto: string | null;
  assumed: Assumed[];
  carried: string[];
}

async function turnOnce(t: LandingTurn): Promise<TurnStep> {
  const atTurn = await giveUpTurn(t);
  if (atTurn) return { done: atTurn };
  const seat = await takeSeat(t);
  if (!seat) return { done: undefined };
  const keeping = t.keeping;
  const tried = await attemptOn(t, seat.onto, keeping);
  t.keeping = null;
  t.trainMoved = undefined;
  // Failing from the end of its checks, not from the end written later, so one joining in that gap is never checked on its candidate (AFK-10892).
  if ("end" in tried) setCar(t.qkey, t.car, { state: "failing", candidate: null });
  if (await setAsideByTrain(t, seat, tried)) return { again: true };
  if ("end" in tried) return { done: await endTried(t, tried.end) };
  return landPassed(t, tried.pass, seat);
}

/**
 * Checked on main plus the landings ahead of it still in flight
 * (AFK-2437): an end met on a base that can still move is held until
 * each landing ahead has ended as it assumed, and where one hasn't it
 * is checked again on what main now will be. Null where it ended
 * elsewhere since its turn began (AFK-2273).
 */
async function takeSeat(t: LandingTurn): Promise<TrainSeat | null> {
  const { car, keeping } = t;
  // Checked again for a hand-back ahead, those checked on it keep their place behind it (AFK-7991).
  setCar(t.qkey, car, { state: "rebasing", candidate: null, handedBack: keeping ? handBackFrom(car, null, keeping.handedBack.checks, keeping.handedBack.paths) : undefined });
  // A repo that lands through pull requests (AFK-10411) merges each on GitHub, in GitHub's order, never afk's train's: each is checked on main.
  const { onto, assumed } = t.repo.pullRequests ? { onto: null, assumed: [] as Assumed[] } : await ontoOf(t.train, car);
  car.assumed = assumed;
  // What its base carries (AFK-6351), so an attempt set aside names a landing that failed ahead of the one it was checked on.
  const nearest = assumed.find((a) => a.lands !== null)?.car;
  const carried = nearest ? [...(nearest.carries ?? []), nearest.id] : [];
  car.carries = carried;
  // Its place on the train goes on its row (AFK-8733), so a takeover puts it back there, and names what moved.
  const row = await getLanding(t.id);
  // Ended elsewhere since its turn began (AFK-2273): nothing here writes over it.
  if (!(await updateLanding(t.id, { state: "running", step: "rebasing", result: { ...(row?.result ?? {}), train: { joined: car.joinedAt ?? new Date().toISOString(), carries: carried } satisfies TrainPlace } }))) {
    settled(t.id);
    return null;
  }
  await noteTrainMoved(t, carried);
  return { onto, assumed, carried };
}

/** How its train moved across afk's restart, read once, at its first attempt after it (AFK-8733). */
async function noteTrainMoved(t: LandingTurn, carried: string[]): Promise<void> {
  if (!t.car.carriedBefore) return;
  t.trainMoved = await movedAcrossRestart(t.id, t.car.carriedBefore, carried);
  t.car.carriedBefore = undefined;
}

/** Whether a landing ahead it was checked on has ended other than it assumed, so it is set aside and checked again. */
async function setAsideByTrain(t: LandingTurn, seat: TrainSeat, tried: Attempt): Promise<boolean> {
  if (seat.assumed.length === 0) return false;
  await updateLanding(t.id, { step: TRAIN_WAIT_STEP });
  const standing = await stands(t.train, seat.assumed);
  if (standing.stands) return false;
  // Passed on a candidate that moved only by what its checks handed back: it keeps what those checks don't read (AFK-7991).
  if (standing.handedBack && "pass" in tried) t.keeping = { ...tried.pass.checked, handedBack: standing.handedBack };
  await setAside(t.id, { shas: t.attemptShas, carried: seat.carried, moved: standing.moved.id, ...(standing.handedBack ? { why: "handedBack" as const } : {}) });
  await updateLanding(t.id, { step: TRAIN_AGAIN_STEP });
  return true;
}

async function endTried(t: LandingTurn, end: LandingEnd): Promise<void | GaveUp> {
  // Its branch goes only once main carrying it stands.
  if (end.state === "nothing") await run("git", ["update-ref", "-d", `refs/heads/s/${t.req.ref}/${t.req.branch}`, t.landing.headSha], bareRepoPath(t.product.slug, t.repo.name));
  return (await requeueOrFinish(t.id, t.qkey, end)) ?? undefined;
}

type Passed = Extract<Attempt, { pass: unknown }>["pass"];

/** The journeys the landing completes: those still being built whose test passed here, and those the todo's own Accept of its recording covers (AFK-9584). */
function completesOf(t: LandingTurn, pass: Pick<Passed, "gate" | "results">): string[] {
  const { gate } = pass;
  if (!gate) return [];
  const covered = t.accepted ? acceptedComplete(t.accepted.accepts.owed, gate.branch ?? [], gate.journeys) : [];
  return [...new Set([...nowComplete(pass.results, gate.journeys), ...covered])];
}

/** Every gate has passed: it lands, by pull request or by the fast-forward and the push. */
async function landPassed(t: LandingTurn, pass: Passed, seat: TrainSeat): Promise<TurnStep> {
  const { id, req, product, repo, car, qkey, base } = t;
  // A repo that lands through pull requests (AFK-10411): every gate has passed, and in place of the
  // fast-forward and the push, afk pushes the branch to GitHub and opens its pull request.
  if (repo.pullRequests) {
    const { clone, bare, main, landedSha, checkedOn, regenerated } = pass;
    return { done: (await openPullRequest({ id, req, product, repo, car, qkey, base, clone, bare, main, landedSha, checkedOn, regenerated, switchStops: t.switchStops, completes: completesOf(t, pass), checkedSha: pass.checked.sha })) ?? undefined };
  }
  // A restart may have taken the checkout while the export's checks ran.
  const atFastForward = await giveUpTurn(t);
  if (atFastForward) return { done: atFastForward };
  const moved = await fastForwardAndPush(t, pass);
  if ("again" in moved) {
    await setAside(id, { shas: t.attemptShas, carried: seat.carried, moved: null, why: "newerMain" });
    return { again: true };
  }
  if ("error" in moved) return { done: await notMoved(t, moved) };
  return { done: await afterPush(t, { pass, seat, ...moved }) };
}

/** What moving main came to: check again on a newer main, an error before or at the push, or pushed. */
type Moved = { again: true } | { error: string; result?: Record<string, unknown> } | { pushed: Record<string, unknown>; before: string };

/** Main didn't move for good: its fast-forward or its push failed. */
async function notMoved(t: LandingTurn, moved: { error: string; result?: Record<string, unknown> }): Promise<void | GaveUp> {
  // Main wasn't fast-forwarded, or its push failed, so its candidate lands nothing now: one joining reads it so at once (AFK-10892).
  setCar(t.qkey, t.car, { state: "failing", candidate: null });
  const end: LandingEnd = { state: "failed", landedSha: null, result: { ...t.base, error: moved.error, ...(moved.result ?? {}) } };
  // A push every try of which met a server error runs again alone (AFK-4946).
  if (moved.result?.infrastructure) return (await requeueOrFinish(t.id, t.qkey, end)) ?? undefined;
  await finish(t.id, end);
}

/**
 * The checkout is held from here through the push (AFK-2280): a run's
 * restart builds in it, and must never see main move under it.
 */
async function fastForwardAndPush(t: LandingTurn, pass: Passed): Promise<Moved> {
  const building = checkoutHeld(t.repo.localPath);
  await updateLanding(t.id, { step: building ? "fast-forwarding main once the build in the workspace checkout ends" : "fast-forwarding main" });
  return withCheckout(t.repo.localPath, async (): Promise<Moved> => {
    if (building) await updateLanding(t.id, { step: "fast-forwarding main" });
    const ff = await fastForwardMain(t, pass);
    if (!("before" in ff)) return ff;
    return pushMain(t, pass, ff.before);
  });
}

/** Main fast-forwarded onto exactly what it was checked on, inside the checkout's hold: where main was before, or why it didn't move. */
async function fastForwardMain(t: LandingTurn, pass: Passed): Promise<{ again: true } | { error: string } | { before: string }> {
  const { repo } = t;
  const refused = await fastForwardRefusal(t, pass);
  if (refused) return { error: refused };
  // HEAD is on main, as the refusal above read it.
  const before = await mustGit(tipOf(repo.localPath, `refs/heads/${pass.main}`, path.join(/*turbopackIgnore: true*/ repo.localPath, ".git")), "rev-parse");
  // Only onto exactly what it was checked on (AFK-2437): a fast-forward
  // alone would also carry onto main the commits of a landing ahead
  // that never landed.
  const fetched = before === pass.checkedOn ? await run("git", ["fetch", "--quiet", "--no-tags", pass.clone, landingBranch(t.car.slot)], repo.localPath) : null;
  const ff = fetched?.ok ? await run("git", ["merge", "--ff-only", "--quiet", "FETCH_HEAD"], repo.localPath) : fetched;
  if (ff?.ok) return { before };
  // Main moved while the checks ran (a landing by hand, on a repo that
  // still takes them): rebase again and check again.
  if (t.attempt++ < FF_ATTEMPTS) return { again: true };
  return { error: `main kept moving under the landing: ${ff?.stderr ?? `main is at ${before.slice(0, 7)}, not ${pass.checkedOn.slice(0, 7)} as it was checked on`}` };
}

/** Why main isn't moved: the kill switch thrown while the checks ran, or while a restart's build held the checkout (AFK-2037), or a checkout off main. */
async function fastForwardRefusal(t: LandingTurn, pass: Passed): Promise<string | null> {
  const thrown = t.switchStops ? await killSwitchRefusal("This landing") : null;
  if (thrown) return thrown;
  const at = await headOf(t.repo.localPath, path.join(/*turbopackIgnore: true*/ t.repo.localPath, ".git"));
  if (at.ok && at.stdout === `refs/heads/${pass.main}`) return null;
  return `the workspace checkout is not on ${pass.main}, so the lander will not move it`;
}

/** Main has moved: it is stamped on the row and pushed to the git of record, and put back where the push fails. */
async function pushMain(t: LandingTurn, pass: Passed, before: string): Promise<Moved> {
  const { id, repo } = t;
  // Stamped as main moves, so a life of it after afk restarts knows main's
  // commit for its own (AFK-2273), and the main it moved from (AFK-11423).
  await updateLanding(id, { landedSha: pass.landedSha, movedFrom: before });
  await prepareBare(pass.bare, repo.localPath);
  await updateLanding(id, { step: "pushing" });
  const pushed = await pushOf(repo, pass.main, pass.route, t.shell, {
    key: t.qkey,
    id,
    // Thrown while a server error was tried again (AFK-4946): a retry never outlasts the switch.
    stops: async () => (t.switchStops ? await killSwitchRefusal("This landing") : null),
  });
  if (!pushed.pushError) return { pushed, before };
  const putBack = await putMainBack(id, repo.localPath, pass.bare, before);
  return pushRefused(pushed, putBack);
}

/** Why the push failed, with main put back at `putBack`. */
function pushRefused(pushed: Record<string, unknown>, putBack: string): { error: string; result: Record<string, unknown> } {
  const faults = pushed.pushFaults ? { pushFaults: pushed.pushFaults } : {};
  if (typeof pushed.thrown === "string") return { error: pushed.thrown, result: { main: putBack, ...faults } };
  if (typeof pushed.serverFault === "string") {
    const tries = (pushed.pushFaults as PushFault[] | undefined)?.length ?? 1;
    return {
      error: `the git of record answered the push with a server error on each of ${tries} tries (${pushed.serverFault}), its fault, not your change's, so nothing landed. Call land again with the same branch; there is nothing to fix: ${pushed.pushError}`,
      result: { main: putBack, infrastructure: "push", ...faults },
    };
  }
  return {
    error: `the git of record refused the push, so nothing landed: ${pushed.pushError}`,
    result: { main: putBack, ...faults },
  };
}

/** What a pushed landing goes on with: what passed, where it sat on its train, what the push said and the main it moved from. */
interface PushedTurn {
  pass: Passed;
  seat: TrainSeat;
  pushed: Record<string, unknown>;
  before: string;
}

/** Main has moved for good: the landing ends `landed`, and what follows a landing starts without holding it. */
async function afterPush(t: LandingTurn, p: PushedTurn): Promise<void> {
  const { id, req, product, repo, qkey } = t;
  const { landedSha } = p.pass;
  t.at.main = true;
  passed(qkey, "push");
  await run("git", ["update-ref", "-d", `refs/heads/s/${req.ref}/${req.branch}`, t.landing.headSha], p.pass.bare);
  // Main has moved for good: what waits behind it hears now if it can't
  // land (AFK-2279).
  void tryWaiting(product, repo);
  if (!p.pass.docs) startAfterLanding(t, p);
  // A release into a protected main is cut from what just landed, where none is open (AFK-1060).
  if (repo.releaseBranch && p.pass.route === "app-main") void releaseTick(product, repo).catch((e) => log.warn("lander", `release ${product.slug}/${repo.name}`, e));
  await finish(id, { state: "landed", landedSha, result: await landedResult(t, p) });
  // The landing behind it lands on it from now.
  endCar(qkey, t.car, landedSha);
  const completed = await completeTurnJourneys(t, p.pass);
  if (!p.pass.docs) markJourneysAfterLanding(t, p, completed);
  // The Do's own environment has proved what it was for (AFK-814), once its change is on main (AFK-2290).
  if (!p.pass.docs && req.todoRef) endTodoCopies(product, req.todoRef);
}

function startAfterLanding(t: LandingTurn, p: PushedTurn): void {
  const { product, repo } = t;
  const { landedSha } = p.pass;
  // afk's runner and a toolchain are rebuilt from what landed (AFK-641), never holding the landing.
  afterLanding(product, repo, landedSha);
  // A target whose files this changed is proposed to its ops manager (AFK-1925), never holding the landing.
  void import("./proposed-deliveries").then(({ proposeAfterLanding }) => proposeAfterLanding(product, repo, { from: p.before, to: landedSha })).catch((e) => log.warn("lander", `proposals ${product.slug}/${repo.name}`, e));
}

/**
 * Landed at the push: the queue takes the next landing now.
 * What it was checked on (AFK-2437): main as it stood just before it
 * landed, and the landing ahead whose candidate that was, where it was
 * checked while that one was still in flight.
 * And the commit its checks ran on, which tells its own runs from those of an attempt set aside (AFK-6351).
 */
async function landedResult(t: LandingTurn, p: PushedTurn): Promise<Record<string, unknown>> {
  const { pass } = p;
  const checked = { main: pass.checkedOn, ahead: p.seat.assumed.find((a) => a.lands !== null)?.car.id ?? null, sha: pass.checked.sha };
  // What the row keeps is carried in the result itself (AFK-6351).
  return { ...keptOf((await getLanding(t.id))?.result), ...t.base, ...p.pushed, checkedOn: checked, ...(t.recordUnread ? { recordUnread: t.recordUnread } : {}), ...(pass.regenerated ? { regenerated: pass.regenerated } : {}) };
}

/** A journey still being built whose test passed here is complete from now on (AFK-1852), as is one the todo's own Accept of its recording covers, where no landing runs its fast check (AFK-9584). */
async function completeTurnJourneys(t: LandingTurn, pass: Passed): Promise<string[]> {
  const complete = completesOf(t, pass);
  if (complete.length === 0) return [];
  return completeJourneys(t.product.id, complete).catch((e) => (log.warn("lander", `${t.product.slug}: ${complete.join(", ")} weren't marked complete`, e), []));
}

/**
 * A complete journey this changed is recorded once nothing naming it is in flight (AFK-1861), never holding the landing.
 * A todo's Accepts are carried to the landed commit first, and what they cover isn't recorded again after landing (AFK-5509).
 * Only its own branch's, once, where main hadn't changed the journey since (AFK-7032): what isn't carried isn't covered.
 */
function markJourneysAfterLanding(t: LandingTurn, p: PushedTurn, completed: string[]): void {
  const { req, product, repo, accepted } = t;
  const { landedSha, bare } = p.pass;
  void (accepted ? carriedRecordings(bare, accepted.todo, accepted.accepts, req.branch, p.before) : Promise.resolve([]))
    .then(async (carried) => {
      const ids = await carryTodoRecordings(carried, landedSha);
      return (accepted?.accepts.owed ?? []).filter((o) => o.kind === "journey" && o.recording && ids.includes(o.recording)).map((o) => o.ref);
    })
    // Not carried, so not covered: the landing marks those journeys to be recorded after it, as before.
    .catch((e) => (log.warn("lander", `${req.todoRef ?? req.ref}'s Accepts weren't carried to ${landedSha.slice(0, 7)}`, e), [] as string[]))
    .then(async (still) => (await import("./journey-record")).markAfterLanding(product, repo, { before: p.before, landed: landedSha, todoRef: req.todoRef, completed, covered: still }))
    .catch((e) => log.warn("lander", `${product.slug}/${repo.name}'s changed journeys weren't marked`, e));
}

/** The todo's own environment and its full copies, its Do's and its Verify's, end once it lands (AFK-814, AFK-3161). */
function endTodoCopies(product: Product, ref: string): void {
  void import("./environments/own").then(({ tearDownOwn }) => tearDownOwn(product, ref)).catch((e) => log.warn("environments", `${ref}'s own wasn't torn down: ${(e as Error).message}`));
  void import("./environments/full-copies").then(({ endFullCopiesOf }) => endFullCopiesOf(product, ref, `${ref} landed`)).catch((e) => log.warn("full-copies", `${ref}'s full copies weren't ended: ${(e as Error).message}`));
}

/** What one attempt has read and made so far, for each of its steps. */
interface AttemptAt {
  t: LandingTurn;
  clone: string;
  bare: string;
  main: string;
  route: RecordRoute;
  /**
   * What it is checked on (AFK-2437): main, or the candidate of the
   * landing ahead, as main will be once that lands. Every gate below
   * reads it as main, its checks file and guardrail manifest included,
   * so a change ahead to either acts on this landing as it would had
   * the one ahead landed first.
   */
  mainSha: string;
  /** Where `mainSha` is read: afk's copy, where the ask's reads of it are kept, for main; the clone, for a candidate ahead (AFK-14743). */
  mainIn: string;
  rebasedSha: string;
  /**
   * The change, read once (AFK-2557): every gate and finding below reads
   * it, with both sides of a rename, so moving a file out of what a gate
   * guards is seen as changing it.
   */
  change: LandingChange;
  docs: boolean;
}

/** An attempt's step that ends it, or what the attempt goes on with. */
type Step<T> = { end: LandingEnd } | { ok: T };

const ended = (end: LandingEnd): { end: LandingEnd } => ({ end });
const failedWith = (base: Record<string, unknown>, error: string): { end: LandingEnd } => ended({ state: "failed", result: { ...base, error } });

/**
 * One check of the landing on `onto`, a candidate of the landing ahead,
 * or on main where null (AFK-2437): how it ended, or, where it passed,
 * what lands.
 */
async function attemptOn(t: LandingTurn, onto: string | null, keeping: KeptCheck | null): Promise<Attempt> {
  t.recordUnread = null;
  t.attemptShas = [];
  const read = await readRecordOf(t);
  if ("end" in read) return read;
  const { fresh, route } = read.ok;
  const { clone, bare, main, mainSha: fetched } = fresh;
  const mainSha = onto ?? fetched;
  const head = await checkoutHead(t, clone);
  if (head) return head;
  // Past the checkout, but not yet at GitHub, where a `github` hold waits (AFK-10615).
  liftUnlessGitHub(t.qkey, `landing ${t.id}`);
  // Onto main, the branch's history is read in afk's copy, where its ask kept it; a candidate ahead is in the clone alone.
  const rebased = await rebaseTurn(t, clone, mainSha, onto === null ? bare : clone);
  if ("end" in rebased) return rebased;
  const rebasedSha = rebased.ok;
  t.attemptShas.push(rebasedSha);
  const nothing = await endedOnRebase(t, { clone, bare, mainSha, rebasedSha });
  if (nothing) return nothing;
  const change = await readChange(clone, mainSha, rebasedSha);
  const a: AttemptAt = { t, clone, bare, main, route, mainSha, mainIn: onto === null ? bare : clone, rebasedSha, change, docs: isDocsLanding(t.req) };
  return attemptGates(a, keeping);
}

/**
 * The lander's own steps before the rebase (AFK-4822): a throw here is
 * never the change's, so the landing runs again rather than go back. A
 * commit on the git of record's main that afk's main lacks ends it.
 */
async function readRecordOf(t: LandingTurn): Promise<Step<{ fresh: Awaited<ReturnType<typeof freshClone>>; route: RecordRoute }>> {
  let read: { fresh: Awaited<ReturnType<typeof freshClone>>; route: RecordRoute; drift: RecordDrift | null };
  try {
    read = await freshRecord(t);
  } catch (e) {
    // A host key that isn't its pin is no step of the lander's to retry (AFK-10007): only an Admin's confirm heals it.
    if (e instanceof HostKeyRefused) return ended(hostKeyRefused(t.base, e));
    return ended(landerStepFailed(t.base, e));
  }
  if (t.recordUnread) log.info("lander", `${t.qkey}: landing ${t.id} goes on with ${t.repo.name}'s git of record unread: ${t.recordUnread}`);
  const { drift, ...ok } = read;
  if (drift) return ended({ state: "failed", result: { ...t.base, error: driftError(drift), record: drift } });
  return { ok };
}

/**
 * The git of record's main first: a commit there afk's main lacks was
 * written by something other than afk's App. Stop on it, before any
 * check runs, rather than force over it or follow it (AFK-737).
 * On a repo that holds its push a person writes it, a release commit
 * say, so it is read by the Push button's route (AFK-7659), and one it
 * can't read is no reason to stop.
 */
async function freshRecord(t: LandingTurn): Promise<{ fresh: Awaited<ReturnType<typeof freshClone>>; route: RecordRoute; drift: RecordDrift | null }> {
  const { product, repo, shell } = t;
  let fresh = await freshClone(product, repo, t.car.slot);
  const route = await routeOf(product, repo);
  let drift: RecordDrift | null;
  if (repo.autoPush) drift = await recordDrift(repo, route, fresh.clone, fresh.main, fresh.mainSha, shell);
  else ({ drift, unread: t.recordUnread } = await heldDrift(product, repo, fresh.clone, fresh.main, fresh.mainSha, shell));
  // Through pull requests, afk's main follows main on GitHub first wherever it can fast-forward, recording each commit afk didn't
  // land (AFK-10413); a main it can't fast-forward to (a force-push there) stops the landing below, naming both tips.
  if (followsRecord(repo, drift)) {
    await followRecord(product, repo, fresh.clone, fresh.bare, fresh.main, fresh.mainSha, drift!.record);
    fresh = await freshClone(product, repo, t.car.slot);
    drift = await recordDrift(repo, route, fresh.clone, fresh.main, fresh.mainSha, shell);
  }
  return { fresh, route, drift };
}

function followsRecord(repo: ProductRepo, drift: RecordDrift | null): boolean {
  if (!repo.autoPush || !repo.pullRequests) return false;
  return !!drift?.catchUp;
}

/** Its own head: a commit missing there is the branch's, and goes back at once; a full disk holds the repo. */
async function checkoutHead(t: LandingTurn, clone: string): Promise<{ end: LandingEnd } | null> {
  try {
    await checkoutAt(clone, t.landing.headSha, landingBranch(t.car.slot));
    return null;
  } catch (e) {
    if (NO_ROOM.test((e as Error).message)) return ended(landerStepFailed(t.base, e));
    throw e;
  }
}

/** The branch rebased onto what it is checked on, signed and authored as the turn says: the rebased head, or how it ended. */
async function rebaseTurn(t: LandingTurn, clone: string, upstream: string, readsIn: string): Promise<Step<string>> {
  const reads = { gitDir: readsIn, head: t.landing.headSha };
  const rebased = await rebaseOnto(clone, upstream, t.trailers, t.key, t.author, { people: await theirAuthors(clone, upstream, "HEAD", t.pullTheirs), reads });
  // The key was wider than 0600 as the rebase copied it, and it signed all the same (AFK-5390).
  if (rebased.wideMode) t.base.signedPastKeyMode = rebased.wideMode;
  if (rebased.ok) return { ok: rebased.sha };
  if (rebased.conflict) return ended({ state: "conflict", result: conflictResult(t.base, rebased.conflict) });
  if (NO_ROOM.test(rebased.error)) return ended(landerStepFailed(t.base, new Error(`rebase failed: ${rebased.error}`)));
  const refused = signingRefusal("The rebase", rebased.error);
  if (refused) return ended(landerStepFailed(t.base, refused));
  return failedWith(t.base, `rebase failed: ${rebased.error}`);
}

/** Rebased onto what it is checked on: main already carrying every commit, or an Accept that made stale (AFK-5509), ends it. */
async function endedOnRebase(t: LandingTurn, on: { clone: string; bare: string; mainSha: string; rebasedSha: string }): Promise<{ end: LandingEnd } | null> {
  if (on.rebasedSha === on.mainSha) {
    return ended({ state: "nothing", landedSha: on.mainSha, result: { ...t.base, note: `main already carries every commit on the branch` } });
  }
  return staleAccepts(t, on);
}

/** An Accept that what it is checked on made stale is a conflict, at its turn as at land (AFK-5509). */
async function staleAccepts(t: LandingTurn, on: { clone: string; bare: string; mainSha: string }): Promise<{ end: LandingEnd } | null> {
  if (!t.accepted) return null;
  const stale = await staleOnMain(on.clone, on.bare, t.accepted.todo, t.accepted.accepts, on.mainSha);
  if (stale.length === 0) return null;
  return ended({ state: "conflict", result: conflictResult(t.base, journeysConflict(stale)) });
}

/** The context the lander's own scans and checks read the rebased change in. */
function checkContextOf(a: AttemptAt): CheckContext {
  const { t } = a;
  return { product: t.product, repo: t.repo, clone: a.clone, bare: a.bare, sha: a.rebasedSha, mainSha: a.mainSha, landingId: t.id, sessionId: t.req.sessionId, trigger: "land", shell: t.shell, changed: pathsOf(a.change) };
}

/** Every gate the rebased change meets, before main's checks and after them. */
async function attemptGates(a: AttemptAt, keeping: KeptCheck | null): Promise<Attempt> {
  const refused = await gatesBeforeChecks(a);
  if (refused) return refused;
  const files = await checksFiles(a);
  if ("end" in files) return files;
  const gate = await journeysGate(a);
  if ("end" in gate) return gate;
  const checked = await checkLanding(a, { ...files.ok, gate: gate.ok, keeping });
  if ("end" in checked) return checked;
  const { landedSha, regenerated, results, outcomes } = checked.ok;
  const { clone, bare, main, route, docs } = a;
  return { pass: { clone, bare, main, route, docs, gate: gate.ok, results, landedSha, regenerated, checkedOn: a.mainSha, checked: { sha: a.rebasedSha, outcomes } } };
}

/** The gates the change meets before any check of main's runs: the docs export's reach, a public repo's guard, the lander's own checks and the guardrail's judge. */
async function gatesBeforeChecks(a: AttemptAt): Promise<{ end: LandingEnd } | null> {
  const { t, change } = a;
  // afk's own export of the store (AFK-1463) lands only under docs/store/:
  // that is what lets it skip the checks, restarts and builds below.
  const outside = a.docs ? pathsOf(change).filter((p) => !p.startsWith(`${DOCS_PREFIX}`)) : [];
  if (outside.length > 0) return failedWith(t.base, `the docs export changes ${outside.join(", ")}, outside ${EXPORT_DIR}/`);
  const guarded = await guardPublicRepo(a);
  if (guarded) return guarded;
  // The lander's own checks on every landing (AFK-1146): gitleaks over
  // each commit refuses a secret, on a public repo inside its guard
  // above; the tests, dependencies, long-files, shape and code-health findings only record,
  // for the reviewers to weigh. Main's checks file can't turn them off.
  await updateLanding(t.id, { step: "checking: secrets, tests, dependencies, long files, shape, code-health" });
  const refusedOwn = await ownChecks(checkContextOf(a), change);
  if (refusedOwn) return ended({ state: "failed", result: { ...t.base, ...refusedOwn } });
  const refusedAsIs = await judge(a, change, null);
  return refusedAsIs ? ended(refusedAsIs) : null;
}

/**
 * A published repo publishes each landing (AFK-1050): refuse one whose
 * additions name another client or carry a secret, before any check.
 */
async function guardPublicRepo(a: AttemptAt): Promise<{ end: LandingEnd } | null> {
  const { t } = a;
  if (!t.repo.public) return null;
  await updateLanding(t.id, { step: "guarding a public repo" });
  const refused = await guardPublic(checkContextOf(a), a.change, t.landing.headSha);
  return refused ? ended({ state: "failed", result: { ...t.base, ...refused } }) : null;
}

/** The result's own words, beside what a check handed back where one did. */
function withRegenerated(base: Record<string, unknown>, regenerated: Regenerated | null): Record<string, unknown> {
  return { ...base, ...(regenerated ? { regenerated } : {}) };
}

/**
 * What may land, judged on the change exactly as it would land: its
 * paths against the confirming call's and the repo's route, then main's
 * guardrail manifest (AFK-1004, ADR 0081). Judged before main's checks
 * run (AFK-3286), so a held change waits for its verdict having run
 * none of them, and judged again where a check hands back a commit.
 */
async function judge(a: AttemptAt, asLanded: LandingChange, regenerated: Regenerated | null): Promise<LandingEnd | null> {
  const { t } = a;
  const base = withRegenerated(t.base, regenerated);
  const landingPaths = pathsOf(asLanded);
  const refused = pathsRefusal(a, landingPaths, regenerated);
  if (refused) return { state: "failed", result: { ...base, error: refused } };
  const guard = await guardrailVerdict({
    product: t.product,
    repoName: t.repo.name,
    ref: t.req.ref,
    todoId: t.req.todoRef ? ((await getTodo(t.req.todoRef))?.id ?? null) : null,
    sessionId: t.req.sessionId,
    branch: t.req.branch,
    landingId: t.id,
    what: t.req.confirm?.what ?? "",
    paths: landingPaths,
    manifest: async () => {
      const r = await run("git", ["show", `${a.mainSha}:${GUARDRAILS_PATH}`], a.clone);
      return r.ok ? r.stdout : null;
    },
    // Exactly the text `git diff --no-renames` printed before (AFK-2557), so a digest approved then still matches.
    diffOf: async (paths) => patchOf(asLanded, paths).trim(),
  });
  if (guard.kind === "error") return { state: "failed", result: { ...base, error: guard.error } };
  if (guard.kind === "held" || guard.kind === "declined") return guardrailEnd(base, guard);
  return null;
}

/** A rebase onto a main that moved may drop a path, never add one; and afk's App can't push a workflow change. */
function pathsRefusal(a: AttemptAt, landingPaths: string[], regenerated: Regenerated | null): string | null {
  const { req, repo } = a.t;
  const confirmed = req.confirm?.paths;
  const unconfirmed = confirmed ? landingPaths.filter((p) => !confirmed.includes(p) && !regenerated?.paths.includes(p)) : [];
  if (unconfirmed.length > 0) {
    return `the rebased landing changes ${unconfirmed.join(", ")}, which the confirming call didn't carry: call land again for a fresh preview`;
  }
  const refused = unpushable(a.route, landingPaths);
  if (refused.length === 0) return null;
  return `${repo.name} reaches its git of record through afk's App, which can't push a workflow change (${refused.join(", ")}): while workflows exist, changing one is the user's own act. Nothing landed, and main didn't move. Take the workflow change out of the branch, push again and call land.`;
}

/** A change the guardrail holds or declined ends the attempt so. */
async function guardrailEnd(base: Record<string, unknown>, guard: Extract<HoldVerdict, { kind: "held" | "declined" }>): Promise<LandingEnd> {
  // Nothing is judged before the standard's first acceptance (AFK-5356): the Do hears which draft it waits on.
  const unaccepted = guard.kind === "held" ? await unacceptedStandard(guard.hold.productId) : null;
  return {
    state: guard.kind,
    result: {
      ...base,
      guardrail: { hold: guard.hold.id, files: guard.hold.guarded },
      ...(unaccepted ? { firstDraft: unaccepted.draft?.ref ?? null } : {}),
      next: guard.kind === "held" ? heldNext(guard.hold, unaccepted) : declinedNext(guard.hold),
    },
  };
}

/** The checks files an attempt runs by: main's, and where a branch changes it, its own and the base's floor. */
interface ChecksFiles {
  file: ChecksFile | null;
  floor: ChecksFile | null;
  branchImages: ImagePull[] | null;
}

/** A checks file git read but that doesn't parse ends the attempt; one git couldn't read is the lander's step. */
async function checksFileAt(a: AttemptAt, sha: string, whose: string): Promise<Step<ChecksFile | null>> {
  try {
    return { ok: await checksAt(sha === a.mainSha ? a.mainIn : a.clone, sha) };
  } catch (e) {
    if (e instanceof ChecksUnreadError) return ended(landerStepFailed(a.t.base, e));
    return failedWith(a.t.base, `${whose} ${CHECKS_PATH} does not parse${whose === "main's" ? ", so nothing can be checked" : ""}: ${(e as Error).message}`);
  }
}

/**
 * The checks main declares, where the product holds no guardrail
 * change: a branch can't change what runs on its landing. One that
 * changes the file must still leave it parsing, and every check in it
 * one a cell will run, by the cell's own rule (AFK-9911), or every
 * landing after it would fail.
 */
async function checksFiles(a: AttemptAt): Promise<Step<ChecksFiles>> {
  const { t } = a;
  const mains = await checksFileAt(a, a.mainSha, "main's");
  if ("end" in mains) return mains;
  const touched = { ok: !changes(a, CHECKS_PATH) };
  const theirs = touched.ok ? { ok: null } : await branchChecksFile(a);
  if ("end" in theirs) return theirs;
  delete t.base.checksFile;
  const files = !touched.ok && (await holdOn(t.product.id)) ? floorOf(mains.ok, theirs.ok) : { ok: { file: mains.ok, floor: null, branchImages: null } };
  if ("end" in files) return failedWith(t.base, `your ${CHECKS_PATH} is refused: ${files.end}`);
  await keepChecksFile(t);
  return { ok: files.ok };

  /**
   * Where the product holds guardrail changes, the checks file among them
   * (ALWAYS_GUARDED), a branch that changes it runs each gating check as it
   * declares it, with its whole file, above the base's floor: a gating
   * check of the base's it drops runs as the base declares it, with the
   * base's whole file, in a run of its own (AFK-9937). Its result names
   * what the branch added, changed and dropped, on every write from here,
   * and a pull only the branch's file makes is the change's (AFK-10003).
   */
  function floorOf(file: ChecksFile | null, branch: ChecksFile | null): { end: string } | { ok: ChecksFiles } {
    const groups = landingGroups(file, branch);
    if ("refused" in groups) return { end: groups.refused };
    t.base.checksFile = groups.changed;
    return { ok: { file: groups.branch, floor: groups.floor, branchImages: groups.images } };
  }
}

/** On its row at once, so land names it while the checks run, and an end a takeover writes keeps it (keptOf). */
async function keepChecksFile(t: LandingTurn): Promise<void> {
  const { checksFile: was, ...rowResult } = (await getLanding(t.id))?.result ?? {};
  if (!was && !t.base.checksFile) return;
  await updateLanding(t.id, { result: { ...rowResult, ...(t.base.checksFile ? { checksFile: t.base.checksFile } : {}) } });
}

/** The branch's own checks file, where it changes it: parsing, and naming only checks a cell will run. */
async function branchChecksFile(a: AttemptAt): Promise<Step<ChecksFile | null>> {
  const theirs = await checksFileAt(a, a.rebasedSha, "your");
  if ("end" in theirs) return theirs;
  const unrunnable = (theirs.ok?.checks ?? []).map(notInCells).filter((why): why is string => why !== null);
  if (unrunnable.length > 0) return failedWith(a.t.base, `your ${CHECKS_PATH} is refused: ${unrunnable.join("; ")}`);
  return theirs;
}

type JourneysGate = Passed["gate"];

/**
 * Main's journeys file gates (AFK-1850), as main's checks run, so one
 * that changes it must leave it parsing and naming only the product's
 * own journeys and the checks it declares. A branch can't drop a
 * complete journey (AFK-1852): main's mapping gates, so removing its
 * entry or pointing it at another test is refused here, and switching
 * its test off after the checks run.
 */
async function journeysGate(a: AttemptAt): Promise<Step<JourneysGate>> {
  const { t } = a;
  const journeysTouched = changes(a, JOURNEYS_PATH);
  const wrong = journeysTouched ? await journeysWrongAt(a.clone, a.rebasedSha, t.product.id) : null;
  if (wrong) return failedWith(t.base, `your ${JOURNEYS_PATH} ${wrong}`);
  const gate = a.docs ? null : await journeysGateAt(a, journeysTouched);
  if (gate && "error" in gate) return failedWith(t.base, gate.error);
  const dropped = gate ? droppedJourneys(gate.main, gate.branch, gate.journeys) : [];
  if (dropped.length > 0) return failedWith(t.base, journeysRefusal(dropped));
  return { ok: gate };
}

/** What an attempt checks with: its checks files, its journeys' gate, and what its last check keeps. */
interface CheckWith extends ChecksFiles {
  gate: JourneysGate;
  keeping: KeptCheck | null;
}

/** What an attempt's checks came to, where none failed: what lands, and how each check ended. */
interface Checked {
  landedSha: string;
  regenerated: Regenerated | null;
  asLanded: LandingChange;
  results: JourneyRunResult[];
  outcomes: CheckOutcome[];
}

/** The gating checks it runs and those it skips. */
type Chosen = { run: Check[]; skipped: { check: Check; why: string }[] } | null;

/**
 * Nothing compiles, imports or tests the docs export, so main's checks don't run on it.
 * Of those, the ones whose declared paths the change touches (AFK-2435),
 * read from the rebased change alone. Each skip is recorded as a run in
 * state `skipped`, its output why, so `land`'s checks name it beside
 * the ones that ran, as does every place a landing's runs show. A
 * complete journey's fast check runs wherever the change touches its
 * test or its entry, whatever its paths (AFK-1852).
 */
function chooseChecks(a: AttemptAt, w: CheckWith): Chosen {
  const { file, gate } = w;
  const changed = pathsOf(a.change);
  const picked = file && !a.docs ? checksToRun(file, gatingChecks(file), changed) : null;
  if (!picked) return picked;
  const forced = gate ? forcedChecks(gate.main, gate.branch, gate.journeys, changed) : new Set<string>();
  if (forced.size === 0) return picked;
  // A forced check brings in what it needs, as any running check does (AFK-4127).
  const runs = withNeeds(gatingChecks(file!), [...forced, ...picked.run.map((c) => c.name)]);
  return { run: gatingChecks(file!).filter((c) => runs.has(c.name)), skipped: picked.skipped.filter((s) => !runs.has(s.check.name)) };
}

/** The context its checks run in, as the place that runs them reads it. */
function runContextOf(a: AttemptAt, w: CheckWith): CheckContext {
  const { t } = a;
  return { ...checkContextOf(a), branch: landingBranch(t.car.slot), ...(t.trainMoved ? { trainMoved: t.trainMoved } : {}), ...(w.branchImages ? { branchImages: w.branchImages } : {}) };
}

/** The checks an attempt runs, keeps and skips, and the runs it keeps from its last life. */
interface CheckPlan {
  gating: Check[];
  ctx: CheckContext;
  failedKept: CheckOutcome[] | null;
  kept: CheckOutcome[];
  running: Check[];
}

async function checkLanding(a: AttemptAt, w: CheckWith): Promise<Step<Checked>> {
  const plan = await planChecks(a, w);
  // The base's floor, where the branch dropped a gating check (AFK-9937): run beside the branch's checks, each stopping the other at its first failure on its code.
  const floorChecks = w.floor ? gatingChecks(w.floor) : [];
  const unchecked: Checked = { landedSha: a.rebasedSha, regenerated: null, asLanded: a.change, results: [], outcomes: plan.kept };
  if (!runsChecks(w, plan, floorChecks)) return { ok: unchecked };
  const ran = await runChecks(a, w, plan, floorChecks);
  // What it kept reads as passed beside what ran, for its journeys' results and the verdict.
  const outcomes = [...plan.kept, ...ran];
  const results = await readOutcomes(a, w.gate, { ran, outcomes, floorChecks });
  const verdict = await checksVerdict(a, w.gate, { outcomes, results });
  if (verdict) return verdict;
  const handed = handedOf(outcomes);
  if (handed.length === 0) return { ok: { ...unchecked, results, outcomes } };
  const back = await judgedHandBacks(a, plan, handed);
  if ("end" in back) return back;
  return { ok: { ...unchecked, ...back.ok, results, outcomes } };
}

/** What its checks handed back, landed, then judged again on the change as it lands with it. */
async function judgedHandBacks(a: AttemptAt, plan: CheckPlan, handed: { name: string; dir: string }[]): Promise<Step<Pick<Checked, "landedSha" | "regenerated" | "asLanded">>> {
  const back = await landHandBacks(a, plan, handed);
  if ("end" in back || !back.ok.regenerated) return back;
  const refusedAsLanded = await judge(a, back.ok.asLanded, back.ok.regenerated);
  return refusedAsLanded ? ended(refusedAsLanded) : back;
}

function runsChecks(w: CheckWith, plan: CheckPlan, floorChecks: Check[]): boolean {
  if (floorChecks.length > 0) return true;
  return !!w.file && plan.gating.length > 0;
}

/**
 * The runs its last life ended before afk restarted, asked for at once
 * where they can stand for this tree (AFK-5485). Where one failed, the
 * answers come before the landings behind take its candidate, so a
 * landing failing in its train comes back failing without being their base.
 */
async function planChecks(a: AttemptAt, w: CheckWith): Promise<CheckPlan> {
  const { t } = a;
  const chosen = chooseChecks(a, w);
  const gating = chosen?.run ?? [];
  const own = runContextOf(a, w);
  const failedKept = await failedKeptOf(a, own, { file: w.file, gating });
  if (!failedKept) seatCandidate(t, a.rebasedSha);
  const ctx = { ...own, train: seatOf(trainView(t.qkey), t.car) };
  for (const s of chosen?.skipped ?? []) await recordSkipped(ctx, s.check, s.why);
  return { gating, ctx, failedKept, ...(await keptFromAhead(a, ctx, w.keeping, gating)) };
}

/**
 * Checked last on the candidate ahead before what its checks handed
 * back was committed on it (AFK-7991): where this tree moved only by
 * that commit, only the checks it names, and those that need them, run again.
 */
async function keptFromAhead(a: AttemptAt, ctx: CheckContext, keeping: KeptCheck | null, gating: Check[]): Promise<{ kept: CheckOutcome[]; running: Check[] }> {
  const after = keeping && gating.length > 0 ? await keptAfter(a.clone, keeping, a.rebasedSha, gating) : null;
  if (!after) return { kept: [], running: gating };
  return { kept: await keptRuns(ctx, keeping!, after.kept), running: after.run };
}

/** The runs its last life ended failing on its code, which stand for this tree (AFK-5485). */
async function failedKeptOf(a: AttemptAt, own: CheckContext, w: { file: ChecksFile | null; gating: Check[] }): Promise<CheckOutcome[] | null> {
  if (!w.file || w.gating.length === 0) return null;
  const keptAsk = await placeFor(a.t.product).keptEnds?.(own, w.file, keptAcross(w.gating, pathsOf(a.change), CHECKS_PATH));
  if (!keptAsk?.failures) return null;
  const keptFirst = await keptAsk.settled;
  return keptFirst.some(failsOnCode) ? keptFirst : null;
}

/**
 * The landings behind it are checked on it from now (AFK-2437): only
 * once its own guard, secrets scan, guardrail judge and checks file have
 * passed it, so no landing behind is offered commits those are about to refuse.
 * Its move by a hand-back ahead is made, where it is checked again for one (AFK-7991).
 */
function seatCandidate(t: LandingTurn, sha: string): void {
  const handedBack = t.car.handedBack;
  setCar(t.qkey, t.car, { state: "candidate", candidate: sha, ...(handedBack?.to === null ? { handedBack: { ...handedBack, to: sha } } : {}) });
}

/** Each shard it ran as there is kept, with the report it read, so its journeys' results read the run it passed (AFK-7991). */
async function keptRuns(ctx: CheckContext, keeping: KeptCheck, checks: Check[]): Promise<CheckOutcome[]> {
  const kept: CheckOutcome[] = [];
  for (const c of checks) {
    for (const was of keeping.outcomes.filter((o) => o.name === c.name)) {
      const runId = await recordKept(ctx, c, keeping.sha, was.shard);
      kept.push({ name: c.name, state: "passed", output: was.output, reusedFrom: keeping.sha, runId, ...(was.shard ? { shard: was.shard } : {}), ...(was.report ? { report: was.report } : {}) });
    }
  }
  return kept;
}

/** Runs its gating checks, and the base's floor beside them; a run its last life ended failing stands, and what it would have stopped is stopped (AFK-5485). */
async function runChecks(a: AttemptAt, w: CheckWith, plan: CheckPlan, floorChecks: Check[]): Promise<CheckOutcome[]> {
  const { t } = a;
  const { running, ctx } = plan;
  const checking = `checking: ${[...running, ...floorChecks].map((c) => c.name).join(", ")}`;
  await updateLanding(t.id, { step: checking });
  // Kept runs are never asked for on a landing that changes the checks file, so never beside a floor.
  const ran = plan.failedKept ? [...plan.failedKept, ...(await stoppedByKept(ctx, running, plan.failedKept))] : await runPlaced(t, w, plan, { checking, floorChecks });
  // An answer held for a lane this attempt never reached is its last life's, never the next attempt's (AFK-5485).
  forgetKept(t.id);
  return ran;
}

/** The checks run in the product's place, the floor's beside the branch's. */
async function runPlaced(t: LandingTurn, w: CheckWith, plan: CheckPlan, o: { checking: string; floorChecks: Check[] }): Promise<CheckOutcome[]> {
  const { running, ctx } = plan;
  const { checking, floorChecks } = o;
  const stops = floorChecks.length > 0 ? new AbortController() : undefined;
  const runCtx = { ...ctx, onWait: (line: string | null) => updateLanding(t.id, { step: line ?? checking }), ...(stops ? { stops } : {}) };
  const place = placeFor(t.product);
  return (
    await Promise.all([
      running.length === 0 ? [] : place.run(runCtx, w.file!, running),
      floorChecks.length === 0 ? [] : place.run({ ...runCtx, floor: true }, w.floor!, floorChecks),
    ])
  ).flat();
}

/** Each declared report is read, passed or failed, and its flaky tests take their sightings (AFK-3086); each journey's result is recorded. */
async function readOutcomes(a: AttemptAt, gate: JourneysGate, o: { ran: CheckOutcome[]; outcomes: CheckOutcome[]; floorChecks: Check[] }): Promise<JourneyRunResult[]> {
  const flaky = await readReports(a, o.ran);
  if (!gate) return [];
  return recordJourneys(a, gate, { flaky, outcomes: o.outcomes, floorChecks: o.floorChecks });
}

/** A kept run's report was read on the candidate it passed on, so only what ran here is. */
async function readReports(a: AttemptAt, ran: CheckOutcome[]): Promise<{ file: string | null; name: string; todo: string }[]> {
  const { t } = a;
  if (!ran.some((o) => o.report)) return [];
  const reports = await recordReports(t.product, ran, { landingId: t.id, branch: `s/${t.req.ref}/${t.req.branch}`, todoRef: t.req.todoRef, at: new Date() });
  if (reports.flaky.length > 0) t.base.flaky = reports.flaky;
  if (reports.unread.length > 0) t.base.reportsUnread = reports.unread;
  return reports.flaky;
}

/** Each journey's result, by main's mapping, against the commit checked (AFK-1852). */
async function recordJourneys(a: AttemptAt, gate: NonNullable<JourneysGate>, o: { flaky: { file: string | null; name: string; todo: string }[]; outcomes: CheckOutcome[]; floorChecks: Check[] }): Promise<JourneyRunResult[]> {
  const { t } = a;
  const mapping = resultsMapping(gate.main, gate.branch);
  const results = journeyResults(mapping, journeyOutcomes(o.outcomes, o.floorChecks));
  if (results.length === 0) return results;
  // The hand-back names each result; its steps are the journey page's (AFK-3504).
  t.base.journeys = results.map(({ steps: _steps, ...r }) => r);
  // A flaky journey keeps the fix todo that took its test's sighting (AFK-3504).
  const tests = new Map(mapping.map((d) => [d.ref, d.test]));
  const kept = results.map((r) => ({ ...r, fix: r.result === "flaky" && tests.has(r.ref) ? fixTodoOf(tests.get(r.ref)!, o.flaky) : null }));
  await recordJourneyRuns(t.product.id, t.id, a.rebasedSha, kept).catch((e) => log.warn("lander", `${t.product.slug}: its journeys' results weren't recorded`, e));
  return results;
}

function handedOf(outcomes: CheckOutcome[]): { name: string; dir: string }[] {
  return outcomes.flatMap((o) => (o.handedBack ? [{ name: o.name, dir: o.handedBack }] : []));
}

/** How its checks ended the attempt, where they did: a check that failed, or a complete journey's test switched off. */
async function checksVerdict(a: AttemptAt, gate: JourneysGate, o: { outcomes: CheckOutcome[]; results: JourneyRunResult[] }): Promise<{ end: LandingEnd } | null> {
  const { t } = a;
  const failed = o.outcomes.filter((x) => x.state !== "passed");
  if (failed.length === 0) passed(t.qkey, "room", "network");
  const off = gate ? switchedOff(o.results, gate.journeys) : [];
  if (failed.length === 0 && off.length === 0) return null;
  for (const h of handedOf(o.outcomes)) await removeTree(h.dir);
  if (failed.length > 0) return ended(checksFailed(a, failed, gate ? failedJourneys(o.results, gate.journeys) : []));
  return ended({ state: "failed", landedSha: null, result: { ...t.base, error: journeysRefusal(off) } });
}

/**
 * The checks that failed lead, and those their failure stopped follow,
 * so the headline names the cause whichever finished first. Only where no
 * check failed on its code (failsOnCode, which also stopped the others at
 * the first, AFK-2483) is it not the code's fault.
 */
function checksFailed(a: AttemptAt, failed: CheckOutcome[], journeysFailed: string[]): LandingEnd {
  const { t } = a;
  const room = failed.find((f) => f.room);
  if (room) {
    return { state: "failed", landedSha: null, result: { ...t.base, infrastructure: "room", error: `${room.output} Call land again with the same branch; there is nothing to fix.` } };
  }
  const named = [...failed.filter((f) => f.state !== "stopped"), ...failed.filter((f) => f.state === "stopped")];
  const what = `${named.map((f) => `${checkLabel(f)} ${f.state.replace("_", " ")}`).join(", ")}${journeysFailed.length > 0 ? ` (failed: ${journeysFailed.join(", ")})` : ""}`;
  if (failed.some(failsOnCode)) return { state: "failed", landedSha: null, result: { ...t.base, error: `${what}: nothing landed. Fix it, push again and call land.` } };
  return {
    state: "failed",
    landedSha: null,
    result: {
      ...t.base,
      infrastructure: "network",
      networkErrors: failed.map((f) => `${checkLabel(f)}: ${f.network}`),
      error: `${what} on the network, not on your change: nothing landed. ${placeFor(t.product).network}, so call land again with the same branch; there is nothing to fix.`,
    },
  };
}

/**
 * What lands: the rebased change, and the lander's own commit of what
 * its checks handed back on top of it, where they did (AFK-2564).
 */
async function landHandBacks(a: AttemptAt, plan: CheckPlan, handed: { name: string; dir: string }[]): Promise<Step<Pick<Checked, "landedSha" | "regenerated" | "asLanded">>> {
  const { t } = a;
  await updateLanding(t.id, { step: `landing what ${handed.map((h) => h.name).join(", ")} handed back` });
  let made: Awaited<ReturnType<typeof commitHandBacks>>;
  try {
    made = await commitHandBacks(a.clone, plan.gating, handed, t.key, t.author, t.req.todoRef);
  } catch (e) {
    if (!(e instanceof SigningRefused)) throw e;
    return ended(landerStepFailed(t.base, e));
  }
  if ("wideMode" in made && made.wideMode) t.base.signedPastKeyMode = made.wideMode;
  if ("error" in made) {
    return ended({ state: "failed", landedSha: null, result: { ...t.base, error: `${made.error}. Fix the check's hand-back, push again and call land.` } });
  }
  if (!made.sha) return { ok: { landedSha: a.rebasedSha, regenerated: null, asLanded: a.change } };
  return handedBackCommit(a, plan, { sha: made.sha, checks: made.checks, paths: made.paths });
}

/** The lander's commit of what its checks handed back: it reached main without a branch, so what it adds is scanned as a branch's is. */
async function handedBackCommit(a: AttemptAt, plan: CheckPlan, regenerated: Regenerated): Promise<Step<Pick<Checked, "landedSha" | "regenerated" | "asLanded">>> {
  const { t } = a;
  const landedSha = regenerated.sha;
  t.attemptShas.push(landedSha);
  // A landing checked on its candidate runs again only what these checks read (AFK-7991).
  setCar(t.qkey, t.car, { candidate: landedSha, handedBack: handBackFrom(t.car, landedSha, regenerated.checks, regenerated.paths) });
  const asLanded = await readChange(a.clone, a.mainSha, landedSha);
  const refusedBack = await guardHandBack({ ...plan.ctx, sha: landedSha }, await readChange(a.clone, a.rebasedSha, landedSha));
  if (refusedBack) return ended({ state: "failed", landedSha: null, result: { ...t.base, regenerated, ...refusedBack } });
  return { ok: { landedSha, regenerated, asLanded } };
}

/* ---------- docs/store, kept in step with the store (AFK-1463) ---------- */

/**
 * A repo whose main carries `docs/store/` holds a copy of its product's
 * documents about its code (AFK-1047). Sessions change the store with
 * `edit_doc`, and a session that lands nothing, or forgets, left the copy
 * behind: 16 of 51 Dos missed it on 18 Oct 2026 (AFK-166, AFK-1407). So the
 * lander's sweep exports the store into main as it stands and, where that
 * changes anything, lands it as afk's own landing: `s/afk-docs/store`, by
 * the ordinary queue, so a public repo's guard and gitleaks judge it like
 * any other. It changes only `docs/store/`, so main's checks don't run on it,
 * and it restarts no run and rebuilds no image.
 *
 * It doesn't run while the kill switch is thrown: it isn't a person's. An
 * export the lander refused (a document naming a client, on a public repo)
 * isn't tried again until the store's export changes, so a bad document
 * costs one refused landing, not one every sweep. A refusal makes the
 * product's `docs_export` alert source, which reads bad until an export lands
 * again, so the ops manager hears of it (AFK-1728, `docs-export-alert.ts`).
 *
 * A private repo whose main declares `installation: true` in
 * `.afk/docs.yaml` gets one installation's fuller set instead (AFK-4411):
 * the documents the export leaves out of afk, and the tree of the client its
 * product belongs to, whatever the file says, so no other client's tree ever
 * goes. A public repo that declares it is refused, and keeps today's export.
 */
export { DOCS_BRANCH, DOCS_REF, docsRefusedKey };
const DOCS_PREFIX = `${EXPORT_DIR.split(path.sep).join("/")}/`;

/** Whether a landing is the lander's own export of the store. */
export function isDocsLanding(req: Pick<LandRequest, "sessionId" | "ref">): boolean {
  return req.sessionId === null && req.ref === DOCS_REF;
}

export type DocsSync =
  | { state: "off"; why: string }
  | { state: "in step" }
  | { state: "refused before"; hash: string }
  | { state: "landing"; landing: Landing };

/**
 * Export `product`'s documents into `repo`'s main and land what changed, if
 * anything. Resolves once the landing is queued, not landed: `holdLanding`
 * waits for it.
 */
export async function syncDocsStore(product: Product, repo: ProductRepo): Promise<DocsSync> {
  if (!repo.lander || !repo.cloned) return { state: "off", why: "the repo isn't on the lander" };
  if (await killSwitchEngaged()) return { state: "off", why: "the kill switch is thrown" };
  const listed = await listDocsFor({ productId: product.id });
  const installation = (await installationExport(product, repo)) ? await installationDocs(product) : null;
  // An empty store exports only an empty index, which would delete docs/store
  // wholesale (AFK-1715): a repo stops the sync by dropping docs/store/ itself.
  if (exportedSelection(listed, installation).length === 0) return { state: "off", why: "the store holds no documents" };
  const files = await exportDocs(
    product.name,
    listed,
    async (id) => {
      const doc = await getDoc(id);
      if (!doc) throw new Error(`document ${id} went while it was being exported`);
      return doc.content;
    },
    installation,
  );
  // One export in flight at a time: its branch is the one this would push.
  if (await activeLanding(product.id, repo.name, DOCS_REF, DOCS_BRANCH)) return { state: "off", why: "an export is already landing" };
  const hash = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  const refusedKey = docsRefusedKey(product.id, repo.name);
  // Staged in a clone of its own (AFK-4974), so it never waits on the repo's landings; one staging at a time.
  const key = queueKey(product.id, repo.name);
  if (docsStaging.has(key)) return { state: "off", why: "an export is already staging" };
  docsStaging.add(key);
  const staged = await readingClone(product, repo, async ({ clone, bare, sha }): Promise<DocsSync | null> => {
    if (!(await run("git", ["cat-file", "-e", `${sha}:${DOCS_PREFIX}README.md`], clone)).ok) {
      return { state: "off", why: `main carries no ${DOCS_PREFIX}` };
    }
    await checkoutAt(clone, sha);
    await writeExport(clone, files);
    await git(["add", "--all", "--", DOCS_PREFIX], clone);
    if ((await run("git", ["diff", "--cached", "--quiet"], clone)).ok) return { state: "in step" };
    if (readDocsRefusal(await getSetting(refusedKey))?.hash === hash) return { state: "refused before", hash };
    const message = `docs/store re-exported from the store\n\nThe lander's export of ${product.name}'s documents (AFK-1463).`;
    const made = await run("git", ["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", message], clone, gitIdentityEnv(DOCS_REF, await commitDomain()));
    if (!made.ok) throw new Error(`committing the docs export failed: ${made.stderr}`);
    // What its landing's end reads, wherever and whenever it ends (AFK-4469).
    const head = (await git(["rev-parse", "HEAD"], clone)).trim();
    await setSettingQuietly(docsStagedKey(product.id, repo.name), JSON.stringify({ hash, head }));
    // Fetched into afk's remote rather than pushed: its hook takes a push only with a session's token.
    await git(["fetch", "--quiet", "--no-tags", clone, `+refs/heads/afk-landing:refs/heads/s/${DOCS_REF}/${DOCS_BRANCH}`], bare);
    return null;
  }).finally(() => docsStaging.delete(key));
  if (staged) {
    if (staged.state === "in step") await deleteSetting(refusedKey);
    return staged;
  }
  const req: LandRequest = { productId: product.id, repoName: repo.name, sessionId: null, ref: DOCS_REF, todoRef: null, branch: DOCS_BRANCH };
  const first = await requestLanding(req);
  if ("landing" in first) return { state: "landing", landing: first.landing };
  const { paths, diff } = first.preview;
  const confirmed = await requestLanding({ ...req, confirm: { what: `${DOCS_PREFIX} re-exported from the store`, paths, diff } });
  if (!("landing" in confirmed)) throw new Error("the docs export's confirming call landed nothing");
  return { state: "landing", landing: confirmed.landing };
}

/**
 * A docs export's end, wherever it ends (AFK-4469): a refusal is remembered
 * with the hash staged at its head and the start of the run of refusals it
 * ends (AFK-9408), a landing spends any refusal before it,
 * and its branch goes. A failure on the lander's side remembers nothing, so
 * the same export is staged again.
 */
async function settleDocsLanding(landing: Landing, end: LandingEnd, hash: string | null): Promise<void> {
  const refusedKey = docsRefusedKey(landing.productId, landing.repoName);
  if (end.state === "landed" || end.state === "nothing") await deleteSetting(refusedKey);
  if (end.state === "failed" && !end.result?.infrastructure) await rememberDocsRefusal(landing, refusedKey, hash);
  const product = await getProduct(landing.productId);
  if (product) await run("git", ["update-ref", "-d", `refs/heads/s/${DOCS_REF}/${DOCS_BRANCH}`], bareRepoPath(product.slug, landing.repoName));
  if (end.state !== "landed") log.warn("lander", `docs export ${product?.slug ?? landing.productId}/${landing.repoName}: ${end.state}: ${JSON.stringify(end.result).slice(0, 500)}`);
}


/** A refused export, remembered with the start of the run of refusals it ends, so its alert outlasts the next export's try (AFK-9408). */
async function rememberDocsRefusal(landing: Landing, refusedKey: string, hash: string | null): Promise<void> {
  const prior = readDocsRefusal(await getSetting(refusedKey));
  const at = (await getLanding(landing.id))?.endedAt ?? new Date().toISOString();
  await setSettingQuietly(refusedKey, JSON.stringify(nextDocsRefusal(prior, hash, landing.id, at)));
  // Said where the ops manager reads it, not only on the console (AFK-1728).
  await ensureDocsExportSource(landing.productId).catch((e) => log.warn("lander", `docs export ${landing.productId}: its alert source wasn't made`, e));
}

/**
 * An installation's further documents (AFK-4411): the tree of the client
 * `product` belongs to, never another's, and each role's own documents on
 * `product` that `installationRoleDoc` keeps, under `roles/<role>/`.
 */
async function installationDocs(product: Product): Promise<InstallationDocs> {
  const roles: InstallationDocs["roles"] = [];
  for (const job of Object.keys(ROLE_DOCS) as RoleJob[]) {
    for (const d of await listDocsFor({ productId: product.id, roleJob: job })) {
      if (installationRoleDoc(job, d.title)) roles.push({ ...d, folder: path.posix.join(ROLES_FOLDER, job, d.folder) });
    }
  }
  return { client: await listDocsFor({ clientId: product.clientId }), roles };
}

/* ---------- a public repo's guard (AFK-1050) ---------- */

/** gitleaks as one check of its own, with no setup: a landing's, or a whole-tree scan's. */
function gitleaksCheck(on: "land" | "schedule"): { file: ChecksFile; check: Check } {
  const check: Check = {
    name: "secrets",
    run: GITLEAKS.command,
    image: GITLEAKS.image,
    build: null,
    repos: [],
    where: "image",
    on,
    lane: null,
    needs: [],
    keep: [],
    key: null,
    shards: null,
    paths: null,
    handsBack: null,
    report: null,
    everyMs: null,
    timeoutMs: GITLEAKS.timeoutMs,
    memoryBytes: GITLEAKS.memoryBytes,
    cpuMillis: null,
    env: {},
    services: [],
    mac: null,
  };
  return { check, file: { image: GITLEAKS.image, env: {}, memoryBytes: GITLEAKS.memoryBytes, cpuMillis: null, setup: [], shared: [], keep: [], checks: [check] } };
}

/** gitleaks as one check of its own over a landing's additions (AFK-1146), with no setup. */
function landingSecretsCheck(additionsBytes: number): { file: ChecksFile; check: Check } {
  const { file, check } = gitleaksCheck("land");
  // A landing's additions are small, so its scan asks for little room (AFK-2582).
  const memoryBytes = landingScanMemory(additionsBytes);
  // Its pod runs on a cell's own pool, which never waits for a node of the check pods' pool to start (AFK-5380).
  const c = { ...check, run: GITLEAKS_LANDING.command, memoryBytes, cellPool: true };
  return { check: c, file: { ...file, memoryBytes, checks: [c] } };
}

/**
 * gitleaks over what each of a landing's commits adds, under `<sha12>/`
 * (AFK-1146, `treeOfAdditions`): every commit lands on main, so a secret one
 * adds and a later one removes is published all the same. Only the landing's
 * own lines are read, so a leftover elsewhere never holds a landing up, and
 * no `gitleaks:allow` on them counts: only main's `.gitleaks.toml` allows.
 * Null when the landing adds nothing.
 */
/**
 * A secrets scan that stopped before it finished, neither passing nor
 * finding a secret (AFK-4822, AFK-2586): the lander's side, not the
 * change's. Its output goes with it, since a scan that stopped may have
 * printed findings first.
 */
function scanLost(secrets: CheckOutcome): Record<string, unknown> {
  return {
    infrastructure: "scan",
    secrets: secrets.output,
    error: `the lander's own secrets scan ${gitleaksStopped(secrets)}, on the lander's side rather than your change's: nothing landed. Its output is under \`secrets\`. Call land again with the same branch.`,
  };
}

/**
 * A secrets scan killed at its memory limit (AFK-2586), which a retry meets
 * again, so it carries no `infrastructure`: the change outgrew the scan.
 */
function scanKilled(secrets: CheckOutcome, of: string): Record<string, unknown> {
  return {
    secrets: secrets.output,
    error: `the lander's own secrets scan over ${of} ${gitleaksStopped(secrets)}, so nothing landed and main didn't move. Read its output under \`secrets\`, which may show findings from before it stopped; then land the change in smaller landings, each adding less, or put it to the tech lead.`,
  };
}

async function secretsOfChange(ctx: CheckContext): Promise<CheckOutcome | null> {
  const scratch = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, ctx.product.slug, ".trees", `secrets-${createHash("sha256").update(`${ctx.landingId}${Math.random()}`).digest("hex").slice(0, 8)}`);
  try {
    mkdirSync(path.dirname(scratch), { recursive: true });
    const tree = await treeOfAdditions(ctx.clone, ctx.mainSha, ctx.sha, scratch, `${scratch}.index`);
    if (!tree) return null;
    const landing = landingSecretsCheck(await treeBytes(ctx.clone, tree));
    // A public repo's scan reads its additions as the publication will too (AFK-14153).
    const check = ctx.repo.public ? { ...landing.check, run: GITLEAKS_PUBLIC_LANDING.command } : landing.check;
    const file = { ...landing.file, checks: [check] };
    const [outcome] = await placeFor(ctx.product).run({ ...ctx, tree: { sha: tree, dir: scratch } }, file, [check]);
    // A scan that ran to its verdict, a pass or gitleaks' finding: what a landing whose scan was lost waits on (AFK-4822, AFK-2586).
    if (outcome && (outcome.state === "passed" || gitleaksFound(outcome)) && !outcome.network) passed(queueKey(ctx.product.id, ctx.repo.name), "scan");
    return outcome;
  } finally {
    rmSync(`${scratch}.index`, { force: true });
    await removeTree(scratch);
  }
}

/**
 * gitleaks over a Do's branch before its Verify round opens (AFK-3541): the
 * scan `secretsOfChange` runs on a landing, over what each commit main's
 * head lacks adds and its message, with the `.gitleaks.toml` at main's head, in a
 * reading clone and at the product's check place, never in this process.
 * The lander still scans every landing. Null where the branch adds nothing.
 * Its pod evicts no Do, and `stop` ends it (AFK-14079).
 */
export function secretsOfBranch(product: Product, repo: ProductRepo, head: string, stop?: AbortController): Promise<CheckOutcome | null> {
  return readingClone(product, repo, async ({ clone, bare, sha }) =>
    secretsOfChange({ product, repo, clone, bare, sha: head, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule", shell: await checkShell(), ...beforeRound(stop) }),
  );
}

/** What a Verify ask's own run adds to its context (AFK-14079): its pods evict no Do, and `stop` ends them. */
function beforeRound(stop?: AbortController): Pick<CheckContext, "evictsNoDo" | "stops"> {
  return { evictsNoDo: true, ...(stop ? { stops: stop } : {}) };
}

/**
 * What a public repo's guard and gitleaks find in text that was never
 * committed (AFK-9597): a todo's title and body before a copy of it is
 * written on staging. The guard is the one a landing on `repo` meets
 * (`publicGuard`), read over each file's lines; gitleaks runs as
 * `secretsOfChange` runs it, with the `.gitleaks.toml` at main's head and
 * no `gitleaks:allow`, at the product's check place, never in this process.
 */
export function guardOfText(product: Product, repo: ProductRepo, files: { path: string; text: string }[]): Promise<{ findings: GuardFinding[]; secrets: CheckOutcome | null }> {
  return readingClone(product, repo, async ({ clone, bare, sha }) => {
    const guard = await publicGuard(product, repo, clone, sha);
    const findings = files.flatMap((f) => scanText(guard, f.path, f.text));
    return { findings, secrets: await secretsInClone({ product, repo, clone, bare, sha }, files) };
  });
}

/**
 * gitleaks over text that was never committed, as `guardOfText` runs it but
 * without the public guard (AFK-14486): an artefact's version before it is
 * sent for review, with the `.gitleaks.toml` at `repo`'s main and no
 * `gitleaks:allow`, at the product's check place, never in this process.
 */
export function secretsOfText(product: Product, repo: ProductRepo, files: { path: string; text: string }[]): Promise<CheckOutcome | null> {
  return readingClone(product, repo, async ({ clone, bare, sha }) => secretsInClone({ product, repo, clone, bare, sha }, files));
}

/** `files` written as a tree in a reading clone and read by the landing's gitleaks, with main's `.gitleaks.toml` at `sha`. */
async function secretsInClone(at: { product: Product; repo: ProductRepo; clone: string; bare: string; sha: string }, files: { path: string; text: string }[]): Promise<CheckOutcome | null> {
  const { product, repo, clone, bare, sha } = at;
  const scratch = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees", `text-${createHash("sha256").update(`${sha}${Math.random()}`).digest("hex").slice(0, 8)}`);
  try {
    const tree = await treeOfText(clone, sha, files, scratch, `${scratch}.index`);
    const { file, check } = landingSecretsCheck(await treeBytes(clone, tree));
    const ctx: CheckContext = { product, repo, clone, bare, sha, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule", shell: await checkShell() };
    const [secrets] = await placeFor(product).run({ ...ctx, tree: { sha: tree, dir: scratch } }, file, [check]);
    return secrets ?? null;
  } finally {
    rmSync(`${scratch}.index`, { force: true });
    await removeTree(scratch);
  }
}

/** What the public guard finds in one release's images (AFK-12416): each finding on its image and platform, and gitleaks' run. */
export interface ImageScan {
  /** Main's commit, whose `.gitleaks.toml` and `.afk/published` the guard read. */
  sha: string;
  findings: ImageFinding[];
  secrets: CheckOutcome | null;
  read: ImageRead;
  /** How many bytes of text the images' tree held. */
  bytes: number;
}

/**
 * The public guard over what one release's images carry (AFK-12416): `read`
 * writes the images into a directory (`readReleaseImages`), which is made a
 * tree in a reading clone of `repo`, read for other clients' names and the
 * product's private identifiers as `scan_public` reads main, and by gitleaks
 * at the product's check place, with main's `.gitleaks.toml`, as
 * `guardOfText` runs it. Each finding is put back on the images and
 * platforms holding it (`imageFindings`).
 */
export function guardOfImages(product: Product, repo: ProductRepo, read: (dir: string) => Promise<ImageRead>): Promise<ImageScan> {
  return readingClone(product, repo, async ({ clone, bare, sha }) => {
    const guard = await publicGuard(product, repo, clone, sha);
    // Beside the reading clone and named from it, so a restart's leftover is swept with the clone's (`removeLeftReads`).
    const scratch = `${clone}-images`;
    try {
      mkdirSync(scratch, { recursive: true });
      const got = await read(scratch);
      const tree = await treeOfDir(clone, sha, scratch, path.join(/*turbopackIgnore: true*/ clone, ".git", "afk-images.index"));
      // A file the tree lacks would pass unread, so the scan answers nothing where git left one out.
      const leftOut = await filesLeftOut(clone, tree, scratch);
      if (leftOut !== 0) throw new Error(`the images' tree holds ${leftOut} fewer files than the scan read, so git left some unread: nothing is called clean`);
      const bytes = await treeBytes(clone, tree);
      const { file, check } = landingSecretsCheck(bytes);
      const ctx: CheckContext = { product, repo, clone, bare, sha, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule", shell: await checkShell() };
      const [secrets] = await placeFor(product).run({ ...ctx, tree: { sha: tree, dir: scratch } }, file, [check]);
      const found = [...(await scanTree(clone, tree, guard)), ...(secrets && gitleaksFound(secrets) ? gitleaksFindings(secrets.output) : [])];
      return { sha, findings: await imageFindings(got, scratch, found), secrets: secrets ?? null, read: got, bytes };
    } finally {
      await removeTree(scratch);
    }
  });
}

/** A finding the lander works out itself and records as a check run that never refuses (AFK-1146). */
async function recordFinding(ctx: CheckContext, name: string, find: () => Promise<string>): Promise<void> {
  await recorded(ctx, name, async () => {
    try {
      return { name, state: "passed", output: await find() };
    } catch (e) {
      return { name, state: "error", output: `the lander couldn't work this out: ${(e as Error).message}` };
    }
  });
}

/**
 * The code-health reading over a change from `base` to `ctx.sha`
 * (AFK-10365), recorded as the run `code-health`: in a pod of its own at
 * the product's check place, never in this process nor in the secrets
 * scan's pod, its notes and wait for room on its row. It passes whatever it
 * finds, and a reading that can't finish ends its run in words, so it never
 * refuses. A landing's run keeps its counts as readings; a branch's, at a
 * Verify ask, keeps none, since only main's runs are read as a product's.
 * The one function both call (rule 2.8).
 */
async function codeHealthOfChange(ctx: CheckContext, base: string, keep: boolean): Promise<CheckOutcome> {
  // `readings` is a flag here: the reading's counts come back with its outcome, not from a file in the checkout.
  return await recorded(ctx, { name: CODE_HEALTH_CHECK, needs: [], readings: keep ? "code-health counts" : null }, async (rec, progress) => {
    // The read the secrets scan's additions take too (AFK-14743).
    const messages = ((await commitsIn(ctx.clone, base, ctx.sha)) ?? []).map((c) => c.message).filter(Boolean);
    const reading = await readCodeHealth(placeFor(ctx.product), ctx, ctx.sha, base, { row: { id: rec.id, progress, admitted: (at) => restartCheckRunClock(rec.id, at) }, ...(ctx.evictsNoDo && ctx.stops ? { signal: ctx.stops.signal } : {}) });
    return readingOutcome(reading, messages);
  });
}

/**
 * The code-health reading over a Do's branch before its Verify round opens
 * (AFK-10365): the run `codeHealthOfChange` records on a landing, from
 * where the branch leaves main to its head, in a reading clone. Handed to
 * `askVerify` as a `BranchScan`, as `secretsOfBranch` is, its pod evicting
 * no Do and ended by `stop` (AFK-14079).
 */
export function codeHealthOfBranch(product: Product, repo: ProductRepo, head: string, stop?: AbortController): Promise<CheckOutcome | null> {
  return readingClone(product, repo, async ({ clone, bare, sha }) => {
    const ctx: CheckContext = { product, repo, clone, bare, sha: head, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule", shell: await checkShell(), ...beforeRound(stop) };
    const merged = await run("git", ["merge-base", sha, head], clone);
    if (!merged.ok || !merged.stdout.trim()) return { name: CODE_HEALTH_CHECK, state: "error", output: `the branch at ${head.slice(0, 7)} shares no history with main, so the code-health reading had nothing to read it against` };
    return await codeHealthOfChange(ctx, merged.stdout.trim(), false);
  });
}

/**
 * The lander's own checks on a landing (AFK-1146): `secrets` on a repo the
 * public guard doesn't already scan, and the `tests`, `dependencies`,
 * `long-files` (AFK-2360), `shape` (AFK-2430) and `code-health` (AFK-10365) findings. Why the landing is refused, or null where it may go on: only a
 * secret, or on a private repo a value a public repo of its product already holds (AFK-14153), refuses, and the code-health reading never touches
 * its outcome.
 */
async function ownChecks(ctx: CheckContext, change: LandingChange): Promise<Record<string, unknown> | null> {
  const [secrets, meets] = await Promise.all([
    ctx.repo.public ? Promise.resolve(null) : secretsOfChange(ctx),
    privateChangeMeets(ctx.product, ctx.repo, ctx.clone, change),
    codeHealthOfChange(ctx, ctx.mainSha, true),
    recordFinding(ctx, "tests", async () => testsOfChange(change)),
    recordFinding(ctx, "dependencies", () => dependenciesOfChange(ctx.clone, change)),
    recordFinding(ctx, "long-files", () => longFilesOfChange(ctx.clone, change)),
    recordFinding(ctx, "shape", async () => describeShapeFinding(await shapeOfChange(ctx.clone, ctx.repo.name, ctx.product, change))),
  ]);
  if (!secrets || secrets.state === "passed") return meetsRefusal(ctx.repo, meets);
  if (secrets.network) {
    return { infrastructure: "network", networkErrors: [`secrets: ${secrets.network}`], error: "gitleaks couldn't run, on the network, not on your change: nothing landed. Call land again with the same branch; there is nothing to fix." };
  }
  if (secrets.killed) return scanKilled(secrets, "this landing's additions");
  if (!gitleaksFound(secrets)) return scanLost(secrets);
  return {
    error:
      "gitleaks found a secret in a file one of this landing's commits adds or changes (each path is under the first 12 hex digits of its commit), or in a commit's message (`<sha12>.message`, as rebased onto main: the landing's commits, oldest first, are listed under `commits`). Every commit lands on main and in the git of record, so removing it in a later commit isn't enough: rewrite the branch so no commit carries it, and rotate the secret if it is real. A deliberate fake is allowed only by main's `.gitleaks.toml` (paths match as `<sha12>/<path>`), never by a `gitleaks:allow` the landing adds, so land that first or build the fake so it doesn't match. Nothing landed, and main didn't move.",
    secrets: secrets.output,
    commits: await landedCommits(ctx),
  };
}

/**
 * Why a landing on a private repo is refused where what it adds meets a
 * public repo of its product (AFK-14153, `privateChangeMeets`), or null.
 * A secret's refusal comes first, since it says more.
 */
function meetsRefusal(repo: ProductRepo, meets: PublicMeeting[]): Record<string, unknown> | null {
  const words = meetingsWords(repo, meets);
  if (!words) return null;
  return { error: `${words} Nothing landed, and main didn't move. Push again and call land.`, meets: meets.flatMap((m) => describeFindings(m.findings).map((d) => `${m.repo}'s ${d}`)) };
}

/** The hands_back commit's refused signature, the lander's side rather than the change's (AFK-5390). */
class SigningRefused extends Error {}

/**
 * Write what the checks handed back into the clone and commit it on top of
 * the change, signed and committed by afk, with the todo's trailer and no
 * session's. Null `sha` where it changed nothing; why it can't land where a
 * check handed back what it doesn't own (`hand-back.ts`). Each directory is
 * removed once read, whatever became of it.
 */
/**
 * Which of a landing's checks run again on `sha` and which keep how they
 * ended on `keeping.sha` (AFK-7991): `afterHandBack`'s split, read from the
 * paths between the two trees. Null, so every check runs, where those can't
 * be read.
 */
async function keptAfter(clone: string, keeping: KeptCheck, sha: string, checks: Check[]): Promise<{ run: Check[]; kept: Check[] } | null> {
  const moved = await run("git", ["diff", "--name-only", "--no-renames", keeping.sha, sha], clone);
  if (!moved.ok) return null;
  const passed = new Set(keeping.outcomes.filter((o) => o.state === "passed").map((o) => o.name));
  return afterHandBack(checks, keeping.handedBack, moved.stdout.split("\n").filter(Boolean), passed);
}

async function commitHandBacks(
  clone: string,
  checks: Check[],
  handed: { name: string; dir: string }[],
  key: string,
  author: { name: string; email: string },
  todo: string | null,
): Promise<{ error: string } | (Regenerated & { wideMode: string | null }) | { sha: null }> {
  const backs: HandedBack[] = [];
  try {
    for (const h of handed) {
      const globs = checks.find((c) => c.name === h.name)?.handsBack;
      const back = globs ? readHandBack(h.dir, h.name, globs) : { error: `the check ${h.name} handed back files, and declares no hands_back:` };
      if ("error" in back) return back;
      backs.push(back);
    }
    // Each check's paths are judged against the tree before its files are
    // written; one refused fails the landing, and the clone with it.
    for (let i = 0; i < backs.length; i++) {
      const refused = applyHandBack(handed[i].dir, clone, backs[i]);
      if (refused) return refused;
    }
  } finally {
    for (const h of handed) await removeTree(h.dir);
  }
  const written = [...new Set(backs.flatMap((b) => b.written))];
  const removed = [...new Set(backs.flatMap((b) => b.removed))];
  if (written.length > 0) await git(["add", "-A", "--", ...written], clone);
  if (removed.length > 0) await git(["rm", "-q", "--cached", "--ignore-unmatch", "--", ...removed], clone);
  if ((await run("git", ["diff", "--cached", "--quiet"], clone)).ok) return { sha: null };
  const paths = (await git(["diff", "--cached", "--name-only", "--no-renames"], clone)).split("\n").filter(Boolean);
  const names = backs.map((b) => b.check);
  const message = [
    regenerateSubject(names, todo),
    "",
    `The lander's own commit (AFK-2564): what ${names.length === 1 ? "this check" : "these checks"} regenerated from the change beneath it, as .afk/checks.yaml's hands_back: owns it.`,
    ...(todo ? ["", `Afk-Todo: ${todo}`] : []),
  ].join("\n");
  const { value: made, wideMode } = await withPrivateKey(key, (copy) =>
    run("git", [...signingConfig(copy, author.email), "commit", "--quiet", "--no-verify", "-m", message], clone, {
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: AFK_COMMITTER,
      GIT_COMMITTER_EMAIL: author.email,
    }),
  );
  if (!made.ok) {
    const refused = signingRefusal(`Committing what ${names.join(", ")} handed back`, made.stderr);
    throw refused ? new SigningRefused(refused.message) : new Error(`committing what ${names.join(", ")} handed back failed: ${made.stderr}`);
  }
  return { sha: await git(["rev-parse", "HEAD"], clone), checks: names, paths, wideMode };
}

/**
 * The subject of the lander's commit of what was handed back: a statement
 * ending in the landing's ref, as afk's commit rule asks, held to the
 * subject cap (AFK-2218) however many checks hand back.
 */
export function regenerateSubject(checks: readonly string[], todo: string | null): string {
  const ref = todo ? ` (${todo})` : "";
  return cappedSubject(`What ${checks.join(" and ")} handed back is regenerated${ref}`, `What the checks handed back is regenerated${ref}`);
}

/**
 * Why the lander's commit of what was handed back can't land, or null: what
 * it adds over `back.base`, the change beneath it, is scanned as a branch's
 * is, by a public repo's guard or, on any other, gitleaks (AFK-2564).
 */
async function guardHandBack(ctx: CheckContext, back: LandingChange): Promise<Record<string, unknown> | null> {
  if (ctx.repo.public) return await guardPublic(ctx, back, ctx.sha, back.base);
  const secrets = await secretsOfChange({ ...ctx, mainSha: back.base });
  if (!secrets || secrets.state === "passed") return null;
  if (secrets.network) return { infrastructure: "network", networkErrors: [`secrets: ${secrets.network}`], error: "gitleaks couldn't run on what the checks handed back, on the network: nothing landed. Call land again with the same branch." };
  if (secrets.killed) return scanKilled(secrets, "what the checks handed back");
  if (!gitleaksFound(secrets)) return scanLost(secrets);
  return {
    error: "gitleaks found a secret in what the checks handed back, so nothing landed: what a check regenerates lands only as a branch's change would.",
    secrets: secrets.output,
  };
}

/** The first twelve hex digits of each of a landing's rebased commits, oldest first: what its `<sha12>/` paths name. */
async function landedCommits(ctx: CheckContext): Promise<string[]> {
  const out = await git(["rev-list", "--reverse", "--no-merges", `${ctx.mainSha}..${ctx.sha}`], ctx.clone).catch(() => "");
  return out.split("\n").filter(Boolean).map((s) => s.slice(0, 12));
}

/**
 * Why a public repo's landing is refused, or null where it may go on: what
 * its rebased change adds, and the messages of its commits as `pushed`
 * carries them, before the lander's trailers (AFK-1465).
 */
async function guardPublic(ctx: CheckContext, change: LandingChange, pushed: string, from?: string): Promise<Record<string, unknown> | null> {
  const guard = await publicGuard(ctx.product, ctx.repo, ctx.clone, ctx.mainSha);
  // From a commit of the lander's own (AFK-2564), only what it adds: its message is the lander's.
  const findings = [...scanChange(change, guard), ...(from ? [] : await scanMessages(ctx.clone, ctx.mainSha, pushed, guard))];
  const { names, identifiers, why, next: advice } = guardWords(findings);
  const secrets = await secretsOfChange(from ? { ...ctx, mainSha: from } : ctx);
  const leaked = secrets && secrets.state !== "passed" ? secrets : null;
  if (why.length === 0 && !leaked) return null;
  const nameless = names.length === 0 && identifiers.length === 0;
  const found = !!leaked && gitleaksFound(leaked);
  // Only the scan's own end is the lander's (AFK-4822): a network it couldn't reach, or a scan that stopped before it finished; a kill at its limit is the change's, since a retry meets it again (AFK-2586).
  if (leaked && !leaked.network && !found && !leaked.killed && nameless) return scanLost(leaked);
  if (leaked) why.push(leakWhy(leaked));
  const offline = !!leaked?.network && nameless;
  const next = offline ? "Nothing to fix: call land again with the same branch." : [...advice, ...leakAdvice(leaked)].join(" ");
  return {
    error: `${ctx.repo.name} is public, so its code reaches people outside its client, and ${why.join(", and ")}. Nothing landed, and main didn't move. ${next}`,
    public: {
      ...(names.length > 0 ? { names } : {}),
      ...(identifiers.length > 0 ? { identifiers } : {}),
      ...(leaked ? { secrets: leaked.output } : {}),
      ...(found ? { commits: await landedCommits(ctx) } : {}),
    },
    ...(offline ? { infrastructure: "network" } : {}),
  };
}

/** Why a public repo's scan refuses its landing, in words that follow "and": what gitleaks found, or how it ended (AFK-2586, AFK-14153). */
function leakWhy(leaked: CheckOutcome): string {
  if (leaked.network) return "gitleaks couldn't run, on the network";
  if (foundByPublicationReading(leaked)) {
    return "gitleaks, reading what it adds as the publication of main reads it (no `.gitleaks.toml`, each `gitleaks:allow` honoured), found a secret in a file it changes that main's `.gitleaks.toml` lets through";
  }
  return gitleaksFound(leaked) ? "gitleaks found a secret in a file it changes or a commit's message" : `gitleaks ${gitleaksStopped(leaked)}`;
}

/** What a public repo's landing does next about its scan's end, beside the guard's own advice (AFK-2586, AFK-14153). */
function leakAdvice(leaked: CheckOutcome | null): string[] {
  return [
    ...(leaked?.killed ? ["Read gitleaks' output, which may show findings from before it stopped, and land the change in smaller landings, each adding less."] : []),
    ...(leaked && foundByPublicationReading(leaked)
      ? ["A fake of a shape main's `.gitleaks.toml` allows still stops every publication of main unless its line also ends in `gitleaks:allow`, so add the marker to each line `public.secrets` names, or, where it is real, rewrite the branch so no commit carries it and rotate it."]
      : []),
    "A deliberate fake secret is allowed only by main's `.gitleaks.toml`, never by a `gitleaks:allow` the landing adds alone; on a public repo its line carries the marker as well. Push again and call land.",
  ];
}

/**
 * What `scan_public` finds on a repo's main: the guard's names, identifiers and
 * secrets over the whole tree, refusing nothing. Every finding, uncapped: the
 * tool pages them (AFK-1559).
 */
export interface PublicScan {
  sha: string;
  names: GuardFinding[];
  /** Where main carries an identifier from the product's private repos (AFK-1197). */
  identifiers: GuardFinding[];
  /** gitleaks' end: `exitCode` and `killed` tell a finding from a scan that stopped (AFK-2586). */
  secrets: { state: CheckOutcome["state"]; output: string; exitCode?: number; killed?: string };
  /** Each private text file too large for the identifier guard to read, by path and size (AFK-8985). */
  unread: UnreadFile[];
}

/**
 * The guard over a repo's whole main (AFK-1050), in a clone of its own
 * (AFK-4974): what a repo must pass before it is marked public, and what
 * AFK-1045 runs before publishing. Read-only: main never moves.
 */
export function scanPublic(product: Product, repo: ProductRepo, paths?: string[]): Promise<PublicScan> {
  return readingClone(product, repo, async ({ clone, bare, sha }) => {
    const guard = await publicGuard(product, repo, clone, sha);
    const findings = await scanTree(clone, sha, guard, paths);
    const names = findings.filter((f) => !f.identifier);
    const identifiers = findings.filter((f) => f.identifier);
    const shell = await checkShell();
    const spec: ScanSpec = { name: "secrets", image: GITLEAKS.image, command: GITLEAKS.command, timeoutMs: GITLEAKS.timeoutMs, memoryBytes: GITLEAKS.memoryBytes };
    const secrets = await placeFor(product).scan({ checkout: { product, repo, clone, bare, sha, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule", shell } }, spec);
    return { sha, names, identifiers, secrets, unread: guard.identifiers?.unread ?? [] };
  });
}

/** What the public guard finds in a publication (AFK-1652): its tree at the version, and the messages of the commits it carries. */
export interface PublicationScan extends PublicScan {
  /** Findings in the messages of the commits `from..sha`, the lander's own trailers left out. */
  messages: GuardFinding[];
}

/**
 * The guard over a publication of `sha` (AFK-1652): what `scan_public` runs,
 * over the whole tree at `sha` rather than main's head, and the commit-message
 * guard (AFK-1465) over each commit `from..sha` carries, every commit when
 * `from` is null, as landed but for the lander's own trailers. In a clone of
 * its own (AFK-4974), read-only: main never moves.
 */
export function guardPublication(product: Product, repo: ProductRepo, from: string | null, sha: string): Promise<PublicationScan> {
  return readingClone(product, repo, async ({ clone, bare }) => {
    const guard = await publicGuard(product, repo, clone, sha);
    const findings = await scanTree(clone, sha, guard);
    const messages = await scanMessages(clone, from, sha, guard, { landed: true });
    const shell = await checkShell();
    const spec: ScanSpec = { name: "secrets", image: GITLEAKS.image, command: GITLEAKS.command, timeoutMs: GITLEAKS.timeoutMs, memoryBytes: GITLEAKS.memoryBytes };
    const secrets = await placeFor(product).scan({ checkout: { product, repo, clone, bare, sha, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule", shell } }, spec);
    return { sha, names: findings.filter((f) => !f.identifier), identifiers: findings.filter((f) => f.identifier), secrets, messages, unread: guard.identifiers?.unread ?? [] };
  });
}

/* ---------- scheduled checks ---------- */

/**
 * Run one scheduled check on main, in a clone of its own so it never waits
 * on the repo's landings (AFK-4974). A second request while one runs is
 * dropped.
 */
export function queueScheduledCheck(product: Product, repo: ProductRepo, checkName: string): boolean {
  const key = `${product.id}/${repo.name}/${checkName}`;
  if (state.scheduled.has(key)) return false;
  state.scheduled.add(key);
  void readingClone(product, repo, async ({ clone, bare, main, sha }) => {
    const file = await checksAt(clone, `refs/remotes/origin/${main}`);
    const check = file?.checks.find((c) => c.name === checkName && c.on === "schedule");
    if (!file || !check) return;
    const shell = await checkShell();
    await placeFor(product).run({ product, repo, clone, bare, sha, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule", shell }, file, [check]);
  })
    .catch((e: unknown) => log.error("lander", `scheduled check ${checkName} on ${repo.name}`, e))
    .finally(() => state.scheduled.delete(key));
  return true;
}

/* ---------- the security lead's scans (AFK-992) ---------- */

/**
 * Run a scanner over a repo's main, in a clone of its own so it never waits
 * on or shares a clone with the repo's landings (AFK-4974), where the
 * product's checks run (`placeFor`), as one check of its own.
 */
export function scanMain(product: Product, repo: ProductRepo, spec: ScanSpec): Promise<ScanOutcome> {
  return readingClone(product, repo, async ({ clone, bare, sha }) => {
    const shell = await checkShell();
    return { sha, ...(await placeFor(product).scan({ checkout: { product, repo, clone, bare, sha, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule", shell } }, spec)) };
  });
}
