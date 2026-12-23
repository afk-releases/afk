import { sessionTells } from "./session-tells";
import { metWithOutcome } from "./session-reach";
import { log } from "./log";
import { BY_PLATFORM } from "./domain/todos";
import { getDoc, listDocsForProduct, policyDocsFor } from "./store/bound/docs";
import { getProduct, getTodo, stampVerifyWait } from "./store/bound/products";
import { recordVerifyAsk } from "./store/bound/verify-asks";
import { addClauseRefused, clauseRefusedOf, createVerification, endJudgedPass, endVerification, getVerification, requeueVerification, verificationOfSession, verificationsOf } from "./store/bound/verifications";
import { saveDoMessage, untoldDoMessagesFor } from "./store/bound/do-messages";
import { commitsDeclared, longSubjects, longSubjectsRefusal, subjectsOf, unrefSubjects, unrefSubjectsRefusal } from "./commit-subject";
import { commandSubjects, commandSubjectsRefusal, SUBJECT_FORM_MODEL, subjectForm } from "./subject-form";
import { addedLines, changeRead, DOC_HUB_AHEAD_MODEL, docHubAheadRefusal, readsAheadOfHub, sentencesAhead } from "./doc-hub-ahead";
import { carriesCommit } from "./place-carries";
import { installedVersion } from "./installs";
import { accountAtLevel } from "./session-pick";
import { recordClassifierSpend } from "./store/bound/spend";
import { readChange } from "./landing-change";
import { foundByPublicationReading, guardBranch, gitleaksFound, gitleaksStopped, meetingsWords, privateChangeMeets } from "./public-guard";
import { placeFor, tail, type CheckOutcome } from "./check-place";
import { bareOf } from "./delivery/verdicts";
import { verifyRulesBlock } from "./policies";
import { type ClauseRule, clauseNotesRefusal, unmetRules } from "./minor-notes";
import { criteriaOfTodos } from "./store/bound/journeys";
import { criteriaMapRefusal } from "./criteria-map";
import type { RulingAsk, Verification, VerifyCriterion, VerifyDispute, VerifyFinding } from "./domain/chrome-status";
import type { Product, ProductRepo } from "./domain/products";
import type { UnexplainedCounts, VerifyAskOutcome, VerifyGate } from "./domain/verify-asks";
import { type Todo, type TodoWait, type VerificationOutcome } from "./domain/todos";
import { askedEvalCases, askedHealth, askedListedFigures, askedTestTimes, branchFindings, type ChangeFindings } from "./verify-findings";
import { slowTestsRefusal, testTimesNotes, unexplainedTests, type ListedFile, type TestTimesRun, type TestTimesScan } from "./test-times";
import { endedWords, unexplainedRefusal } from "./code-health/record";
import { adoptsCodeHealth } from "./code-health/policies";
import { journeysRow } from "./journeys-gate";
import { journeysOfChange } from "./verify-journeys";
import { branchHead, changeOf, passHolds } from "./verify-gate";
import { MAIN_UNREAD, mainRefOf } from "./main-ref";
import { verifySaid, verifyUnstartedMessage } from "./wakes";
import { askRound, cappedWords, nextRound, verdictRefusal, type NextRound } from "./verify-rounds";
import { rulingsFromStore } from "./verify-rulings";
import { describeShapeGate, liftingRuling, shapeGateRefusal, shapeOfRound } from "./shape-gate";
import { describeShapeFinding } from "./landing-shape";
import { shapeNotice } from "./shape-notice";
import type { VerifyVerdict } from "./verify-types";
import { goneNote } from "./verify-idle";
import { removedNamesBefore } from "./removed-names";
import { listedTouches, TEST_SHAPE_LIST_TITLE, testShapeLine, testShapeRefusal, type ListedTouch } from "./test-shape-gate";
import { listedNotes, listedRefusal, unexplainedListed } from "./listed-times";
import { run as runCommand } from "./run-command";
import { docAnchorsBefore } from "./doc-anchors/gate";
import { suiteReachBefore, type SuiteTimes } from "./suite-reach/gate";
import { newestWholeTimes } from "./store/bound/line-speed";
import { evalCasesRefusal, type UncoveredCase } from "./eval-cases";
import { evalCasesOfBranch, type EvalCasesAsk, type EvalCasesRun } from "./eval-cases-run";
export type { VerifyVerdict } from "./verify-types";

/**
 * A Do's Verify (AFK-1746, T5 of AFK-1676's plan): a session of its own that
 * reviews the change a Do pushed, against the same inputs the Do had, before
 * `land` lets it through. This module holds the record's rules; the session's
 * start is the ready sweep's and its words are `wakes.ts`'s.
 *
 * - **A pass follows the change, not the commit.** It is recorded on the
 *   patch-id of the branch's diff against main (`git patch-id --verbatim`),
 *   so a rebase that leaves the diff as it was keeps it, and any other
 *   change to the diff, whitespace included (AFK-2103), needs a new round.
 *   A pass on the very head the branch is at holds as well, which keeps one
 *   recorded on a `--stable` id before AFK-2103. Since a Verify judges the
 *   commit messages too (AFK-2229), a pass also holds only for the messages
 *   it read (AFK-2716): a rebase keeps them, and a reword, a squash or an
 *   added commit needs a new round.
 * - **A finding the Do disputed that the next round raises again has been
 *   argued twice:** the Do asks it up the questions chain at once, and its
 *   answer binds the next round as a ruling. The Do names the question; the
 *   answer and who gave it are read from the store (AFK-2104,
 *   `verify-rulings.ts`). **The cap is per finding** (AFK-1754): one sent
 *   back three times needs a ruling before another round, and past the
 *   backstop of six send-backs every finding still standing does
 *   (`verify-rounds.ts`).
 * - **Only a pass opens the gate.** A ruling binds a Verify, never `land`.
 */

/** The proof a Do hands its Verify, at most: what it ran and what it saw, not a transcript. */
export const PROOF_MAX = 20_000;

/**
 * The Do asks for its Verify: a round queued on its branch head, and the
 * wait it parks on. Refused, with what to do instead, where its change
 * already passed, a round is under way, the cap is reached with a finding
 * unruled, or a dispute or ruling names no finding of the last round. And
 * on a closed todo (AFK-2010): nothing lands on its ref any more, so the
 * round would wait for good. Where the shape gate is unmet and no
 * person's ruling lifts it, the Do hears so beside the round (AFK-7110),
 * so it asks its architect now rather than after a send-back. `scan` is
 * the lander's gitleaks over the branch (`secretsOfBranch`), and `health`
 * its code-health reading (`codeHealthOfBranch`, AFK-10365), each handed in
 * from above, since the lander sits above this module (AFK-3541), and
 * `tests` its test-time run (`testTimesOfBranch`, AFK-11679), where one runs.
 */
export async function askVerify(
  product: Product,
  todo: Todo,
  doSessionId: string,
  input: { repo: string; branch: string; proof: string; criteria?: VerifyCriterion[]; uncovered?: UncoveredCase[]; disputes?: VerifyDispute[]; rulings?: RulingAsk[] },
  scan: BranchScan,
  health: BranchScan,
  tests?: TestTimesScan,
): Promise<{ verification: Verification; wait: Extract<TodoWait, { kind: "verify" }>; notice?: string } | string> {
  if (todo.state !== "open") return closedTodoLine(todo.ref);
  const repo = product.repos.find((r) => r.name === input.repo);
  if (!repo) return `${product.name} has no repo ${input.repo}`;
  if (!repo.lander) return `${input.repo} lands by hand, not through \`land\`, so no Verify gates it`;
  const at = await branchHead(product, input.repo, todo.ref, input.branch);
  if (typeof at === "string") return at;
  const noted = { productId: product.id, todoId: todo.id, repoName: repo.name, headSha: at.head };
  const change = await changeOf(at.git, at.head);
  // An unread main is the first gate before the round, read here first.
  if (change === MAIN_UNREAD) await noteAsk({ ...noted, outcome: "refused", refusedBy: ["main_unread"], unexplained: null });
  if (typeof change === "string") return change;
  // The gates that ask for a change to what a Verify judges sit before its
  // round, not after (AFK-2202's plan): a fix after a pass needs a new round.
  const settled = () => settledRound(todo, input.repo, { head: at.head, ...change });
  const before = await beforeTheRound(product, todo, repo, at.git, at.head, change.base, { scan, health, tests, settled }, input);
  if ("refused" in before) {
    await noteAsk({ ...noted, outcome: "refused", refusedBy: before.refusedBy, unexplained: before.unexplained });
    return before.refused;
  }
  const asked = await roundOf(product, todo, { doSessionId, input, change: { head: at.head, ...change }, scanNotice: before.notice, settled: before.settled });
  await noteAsk({ ...noted, outcome: asked.outcome, refusedBy: [], unexplained: null });
  return asked.answer;
}

type Asked = Awaited<ReturnType<typeof askVerify>>;

/**
 * What an ask that passed every gate before its round comes to: a round
 * opened, or the answer that keeps one from opening, each with the outcome
 * its record keeps (AFK-11277). A round found `settled` before the pods
 * answers as it was read then (AFK-14100); any other ask reads the rounds
 * again here, after the pods.
 */
async function roundOf(
  product: Product,
  todo: Todo,
  ask: { doSessionId: string; input: Parameters<typeof askVerify>[3]; change: { head: string; patchId: string; messagesId: string }; scanNotice?: string; settled?: Settled },
): Promise<{ outcome: VerifyAskOutcome; answer: Asked }> {
  const { doSessionId, input, change, scanNotice, settled } = ask;
  if (settled) return { outcome: NO_ROUND[settled.next.kind], answer: await noRoundAnswer(product, settled.next, { rounds: settled.rounds, head: change.head, scanNotice }) };
  const rounds = (await verificationsOf(todo.id)).filter((v) => v.repoName === input.repo);
  const disputes = input.disputes ?? [];
  // The gate's own match, so this never says "already passed" where `land` refuses.
  const next = await askRound(rounds, { disputes, rulings: input.rulings }, passHolds({ patchId: change.patchId, messagesId: change.messagesId, head: change.head }), (asks) =>
    rulingsFromStore({ todoId: todo.id }, asks, rounds, { kind: "change" }),
  );
  if (typeof next === "string") return { outcome: "ruling_refused", answer: next };
  if (next.kind !== "open") return { outcome: NO_ROUND[next.kind], answer: await noRoundAnswer(product, next, { rounds, head: change.head, scanNotice }) };
  const verification = await createVerification({
    productId: product.id,
    todoId: todo.id,
    doSessionId,
    repoName: input.repo,
    branch: input.branch,
    headSha: change.head,
    patchId: change.patchId,
    messagesId: change.messagesId,
    round: next.round,
    proof: input.proof.slice(0, PROOF_MAX),
    criteria: input.criteria ?? [],
    disputes,
    rulings: next.rulings,
  });
  nudgeReadySweep();
  return { outcome: "opened", answer: await withNotice(product, verification, rounds, { verification, wait: waitOn(verification) }, scanNotice) };
}

/** A round the ask can only be told already passed its change, or park on, with the repo's rounds it was read from. */
interface Settled {
  next: Extract<NextRound<Verification>, { kind: "passed" | "live" }>;
  rounds: Verification[];
}

/**
 * Whether the change already passed or a round on the repo is live, read
 * before any gate that runs a pod (AFK-14100): either answers the ask with
 * no round, so its pods would only take room and record runs nothing reads.
 * The decider is `roundOf`'s own, and like `askRound` it resolves no ruling
 * for either. Neither found, `roundOf` reads the rounds again after the pods.
 */
async function settledRound(todo: Todo, repoName: string, change: { head: string; patchId: string; messagesId: string }): Promise<Settled | null> {
  const rounds = (await verificationsOf(todo.id)).filter((v) => v.repoName === repoName);
  const next = nextRound(rounds, {}, passHolds(change));
  return next.kind === "passed" || next.kind === "live" ? { next, rounds } : null;
}

/** The outcome each answer that opens no round is recorded under. */
const NO_ROUND = { passed: "passed_already", live: "live", unknown: "unknown_finding", capped: "capped" } as const satisfies Record<string, VerifyAskOutcome>;

/** The Do's answer where an ask passed every gate and opened no round. */
async function noRoundAnswer(product: Product, next: Exclude<NextRound<Verification>, { kind: "open" }>, at: { rounds: Verification[]; head: string; scanNotice?: string }): Promise<Asked> {
  const { rounds, head, scanNotice } = at;
  switch (next.kind) {
    case "passed":
      return `your Verify already passed this change in round ${next.pass.round} (${next.pass.headSha.slice(0, 7)}, and ${head.slice(0, 7)} carries the same diff and commit messages) — carry on now: land it.`;
    case "live":
      // Asked again while one is under way (a revive by a message, say): park on it.
      return withNotice(product, next.round, rounds.filter((o) => o.round < next.round.round), { verification: next.round, wait: waitOn(next.round) }, scanNotice);
    case "unknown":
      return next.last
        ? `round ${next.last.round} raised no finding ${next.unknown.join(", ")}: dispute or rule on its findings by their ids (${next.ids.join(", ")})`
        : "there is no earlier round to dispute or rule on: leave disputes and rulings out";
    case "capped":
      return `${cappedWords(next, "your Verify", "this change", rounds)} Ask ${next.unruled.length === 1 ? "it" : "each"} up the questions chain with ask_questions (kind as the finding names it, and its id in the question), then pass each as a ruling: { finding, question }, the question exactly as you asked it. The platform reads the answer, and who gave it, from what was recorded.`;
  }
}

/** Records an ask's end; a record that can't be written is logged, and the Do's answer stands as it would without it. */
async function noteAsk(ask: Parameters<typeof recordVerifyAsk>[0]): Promise<void> {
  try {
    await recordVerifyAsk(ask);
  } catch (e) {
    log.warn("verify", `an ask on ${ask.todoId} wasn't recorded (${e instanceof Error ? e.message : String(e)})`);
  }
}

async function withNotice<T extends object>(product: Product, v: Verification, earlier: readonly Verification[], asked: T, scan?: string): Promise<T & { notice?: string }> {
  const notice = [await shapeNotice(product, v, earlier), scan].filter(Boolean).join("\n\n");
  return notice ? { ...asked, notice } : asked;
}

/**
 * Why the branch can't have a round yet, every reason at once so one push
 * mends them all, or a notice to open it with. The gates that need no pod
 * answer first (`podlessGates`), and only once none refuses do the gates
 * that run one start (`podGates`), so a refused ask makes no pod beside the
 * Do that asked (AFK-14079); nor do they start where the change already
 * passed or a round is live (`settled`, AFK-14100), whose answer is then
 * the podless gates' notices and the ask's settled round. Beside them, a
 * notice naming each store
 * document that still names a path or an identifier the branch removes
 * (AFK-12959), which never refuses.
 */
async function beforeTheRound(
  product: Product,
  todo: Todo,
  repo: ProductRepo,
  git: string,
  head: string,
  base: string,
  runs: { scan: BranchScan; health: BranchScan; tests?: TestTimesScan; settled: () => Promise<Settled | null> },
  asked: { branch: string; criteria?: VerifyCriterion[]; uncovered?: UncoveredCase[] },
): Promise<Refused | { notice?: string; settled?: Settled }> {
  const main = await mainRefOf(git);
  if (!main) return refusedBy([{ gate: "main_unread", words: MAIN_UNREAD }]);
  const named = removedNamed(product, todo, { git, base, head });
  const first = await podlessGates({ product, todo, repo, git, main, base, head }, asked.criteria);
  if (first.why.length > 0) return refusedBy(first.why);
  const settled = await runs.settled();
  if (settled) {
    const notice = [...[first.shape, first.anchored, first.reached].map((r) => ("notice" in r ? r.notice : undefined)), await named].filter(Boolean).join("\n\n");
    return notice ? { notice, settled } : { settled };
  }
  const pods = await podGates({ product, todo, repo, head, listed: listedFilesOf(first.shape) }, runs, asked);
  if (pods.why.length > 0) return refusedBy(pods.why);
  const { secrets, reading, evals, times } = pods.said;
  const notice = [...[secrets, reading, first.shape, first.anchored, first.reached, evals, times].map((r) => ("notice" in r ? r.notice : undefined)), await named].filter(Boolean).join("\n\n");
  return notice ? { notice } : {};
}

/**
 * The gates before the round that run no pod: the Do's criteria map against
 * the todo's numbered criteria (AFK-10641); the subject cap (AFK-2218);
 * where main's `.afk/commits.yaml` declares it, each subject ending with the
 * todo's ref, and each written as a statement, never a command (AFK-4572);
 * on a public repo, the guard's names and identifiers (AFK-3174), and on a
 * private one, a value it adds that a public repo of its product already
 * holds (AFK-14153); on afk's
 * own repo on a hub, the document lines the todo's sessions added that run
 * ahead of the hub (AFK-10308); a rise in the calls a file on the Test shape
 * files list asserts that no commit message explains (AFK-11532); and, where
 * main holds `scripts/doc-anchors.mts`, a doc comment the branch left above
 * a declaration it doesn't describe (AFK-12957); and, where a check of
 * main's checks file declares `tests:`, a run-time import that takes a module
 * past half the suite's time from a module already past it that no commit
 * message explains (AFK-14849), read beside the doc anchors. The lander keeps its own
 * copies of the cap and the guard, the backstop for a landing no Verify
 * gates.
 */
async function podlessGates(at: { product: Product; todo: Todo; repo: ProductRepo; git: string; main: string; base: string; head: string }, criteria: VerifyCriterion[] | undefined) {
  const { product, todo, repo, git, main, base, head } = at;
  const ref = todo.ref;
  const why: Refusal[] = [];
  const unmapped = criteriaMapRefusal(ref, (await criteriaOfTodos([ref])).get(ref) ?? null, criteria);
  if (unmapped) why.push({ gate: "criteria", words: unmapped });
  const ahead = docsAhead(product, todo, repo, git, base, head);
  const listed = testShapeBefore(product, git, base, head);
  const anchors = docAnchorsBefore({ git, main, base, head });
  const reach = suiteReachBefore({ git, main, base, head }, (check) => suiteTimesOf(product, repo, check));
  why.push(...(await subjectRefusals(product, ref, at)));
  const leaked = repo.public ? await guardBranch(product, repo, git, main, await readChange(git, base, head)) : await meetsBranch(at);
  if (leaked) why.push({ gate: "public_guard", words: leaked });
  const found = await ahead;
  if (found.length > 0) why.push({ gate: "documents_ahead", words: docHubAheadRefusal(found) });
  const [shape, anchored, reached] = await Promise.all([listed, anchors, reach]);
  const read: [VerifyGate, { refused: string } | { notice?: string }][] = [
    ["test_shape", shape],
    ["doc_anchors", anchored],
    ["suite_reach", reached],
  ];
  for (const [gate, r] of read) if ("refused" in r) why.push({ gate, words: r.refused });
  return { why, shape, anchored, reached };
}

/** A check's file times from its newest whole run of the repo, for the suite reach gate (AFK-14849), named for its refusal. */
async function suiteTimesOf(product: Product, repo: ProductRepo, check: string): Promise<SuiteTimes | null> {
  const run = await newestWholeTimes(product.id, repo.name, check);
  return run && { run: `the file times of \`${check}\`'s newest whole run, which ended at ${run.endedAt.slice(0, 16).replace("T", " ")} UTC`, times: run.files };
}

/**
 * Why a branch of private `repo` is refused before its round where what it
 * adds meets a public repo of its product (AFK-14153), as the lander would
 * refuse its landing, or null. Read only where the product has a public repo.
 */
async function meetsBranch(at: { product: Product; repo: ProductRepo; git: string; base: string; head: string }): Promise<string | null> {
  const { product, repo, git, base, head } = at;
  if (!product.repos.some((r) => r.public && r.name !== repo.name)) return null;
  const words = meetingsWords(repo, await privateChangeMeets(product, repo, git, await readChange(git, base, head)));
  return words ? `${words} No Verify was asked for. Push again and ask for your Verify again.` : null;
}

/** The subjects' refusals: past the cap, and where main's `.afk/commits.yaml` declares them, without the todo's ref or written as a command. */
async function subjectRefusals(product: Product, ref: string, at: { git: string; main: string; base: string; head: string }): Promise<Refusal[]> {
  const { git, main, base, head } = at;
  const why: Refusal[] = [];
  const long = await longSubjects(git, base, head);
  if (long.length > 0) why.push({ gate: "subject_length", words: longSubjectsRefusal(long, "verify") });
  const declared = await commitsDeclared(git, main);
  const unref = declared.subjectRef ? await unrefSubjects(git, base, head, ref) : [];
  if (unref.length > 0) why.push({ gate: "subject_ref", words: unrefSubjectsRefusal(unref, ref) });
  const commands = declared.subjectForm ? await commandSubjects(await subjectsOf(git, base, head), readerFor(product, ref)) : [];
  if (commands.length > 0) why.push({ gate: "subject_form", words: commandSubjectsRefusal(commands) });
  return why;
}

/**
 * The gates before the round that run a pod, each a Verify ask's own, which
 * evicts no Do (AFK-14079): gitleaks over what the branch's commits add and
 * say (AFK-3541), as the lander scans a landing; the code-health reading
 * over the branch (AFK-10365), which its Verify's brief carries and which,
 * where the product's Verification standard has a Code health section,
 * refuses a finding no commit message on the branch explains (AFK-10366);
 * the eval-cases gate (AFK-12226), each eval case whose briefing the branch
 * changes run through `run_eval` at the same text or named in `uncovered`;
 * and the test-time run over the test files the branch changes
 * (AFK-11679), stopped once another of them refuses, since its refusal
 * then changes nothing. Each that can't answer within its bound has its pod
 * stopped and opens the round with a notice.
 */
async function podGates(
  at: { product: Product; todo: Todo; repo: ProductRepo; head: string; listed: ListedFile[] },
  runs: { scan: BranchScan; health: BranchScan; tests?: TestTimesScan },
  asked: { branch: string; uncovered?: UncoveredCase[] },
) {
  const { product, todo, repo, head, listed } = at;
  const why: Refusal[] = [];
  const scanned = scanBefore(product, repo, head, runs.scan);
  const read = healthBefore(product, repo, head, runs.health);
  const cases = casesBefore({ product, repo, head, todoId: todo.id, uncovered: asked.uncovered }, asked.branch);
  const stop = new AbortController();
  const timed = testsBefore({ product, repo, head, listed }, runs.tests, stop);
  const [secrets, reading, evals] = await Promise.all([scanned, read, cases]);
  if ("refused" in secrets) why.push({ gate: "secrets", words: secrets.refused });
  if ("refused" in reading) why.push({ gate: "code_health", words: reading.refused, unexplained: reading.unexplained });
  if ("refused" in evals) why.push({ gate: "eval_cases", words: evals.refused });
  const times = await testsAfter(why, timed, stop);
  return { why, said: { secrets, reading, evals, times } };
}

/**
 * The store documents of the product and its client that still name a path
 * or an identifier the branch removes (AFK-12959), as a notice the round
 * opens with, never a refusal. A read that fails gives no notice, as it
 * fails open.
 */
async function removedNamed(product: Product, todo: Todo, { git, base, head }: { git: string; base: string; head: string }): Promise<string | undefined> {
  try {
    return await removedNamesBefore({ productId: product.id, clientId: product.clientId }, git, base, head);
  } catch (e) {
    log.warn("removed-names", `${todo.ref}: the documents naming what the branch removes couldn't be read (${e instanceof Error ? e.message : String(e)}), so its round opens without them`);
    return undefined;
  }
}

/** One gate's refusal before a round: its words to the Do, and on code health the unexplained counts. */
interface Refusal {
  gate: VerifyGate;
  words: string;
  unexplained?: UnexplainedCounts;
}

/** The gates' refusals, joined for the Do, with what the ask's record keeps of them (AFK-11277). */
interface Refused {
  refused: string;
  refusedBy: VerifyGate[];
  unexplained: UnexplainedCounts | null;
}

function refusedBy(why: readonly Refusal[]): Refused {
  return { refused: why.map((r) => r.words).join("\n\n"), refusedBy: why.map((r) => r.gate), unexplained: why.find((r) => r.unexplained)?.unexplained ?? null };
}

/**
 * A lander's run over what a branch's commits change up to `head`, as it
 * runs one on a landing: gitleaks, null where they add nothing, or the
 * code-health reading. Its pod evicts no Do, and `stop` ends it (AFK-14079).
 */
export type BranchScan = (product: Product, repo: ProductRepo, head: string, stop?: AbortController) => Promise<CheckOutcome | null>;

/**
 * How long a round's ask waits on its gitleaks scan (AFK-3541): the bound
 * protects the Do's `wait_for` call, which holds for the scan, from a cell
 * with no room or a scan that hangs. The scan's median was 11 s and its p90
 * 19 s over the week to 22 Nov 2026; past the bound the round opens with a
 * notice, since the lander scans the landing all the same. A public repo's
 * scan reads its additions twice (AFK-14153), which took the pinned
 * gitleaks from 0.26 to 0.53 s at 0.3 MB and from 0.65 to 1.33 s at 51 MB
 * on 15 Dec 2026, so the bound still holds it many times over.
 */
export const SCAN_BEFORE_ROUND_MS = 2 * 60_000;

/**
 * The lander's gitleaks scan over the branch (`scan`), before its
 * round: only a finding refuses, in the lander's words on rewriting the
 * branch. A scan that stops, can't be placed or outlasts its bound opens the
 * round with a notice, and past its bound its pod is stopped (AFK-14079). A
 * dev server, where no check runs, scans nothing.
 */
async function scanBefore(product: Product, repo: ProductRepo, head: string, scan: BranchScan): Promise<{ refused: string } | { notice?: string }> {
  // A dev server runs no checks and lands nothing (AFK-2282), so there is nothing to scan ahead of.
  if (placeFor(product).where === "none") return {};
  const outcome = await stoppedPastBound((stop) => scan(product, repo, head, stop));
  if (outcome === null || (!(outcome instanceof Error) && outcome !== "bound" && outcome.state === "passed")) return {};
  if (outcome !== "bound" && !(outcome instanceof Error) && gitleaksFound(outcome)) return { refused: secretFound(repo, outcome) };
  const how =
    outcome === "bound"
      ? `gave no answer within ${SCAN_BEFORE_ROUND_MS / 60_000} minutes`
      : outcome instanceof Error
        ? `couldn't run: ${outcome.message}`
        : outcome.network
          ? `couldn't run, on the network: ${outcome.network}`
          : outcome.state === "error"
            ? `couldn't run: ${tail(outcome.output, 500)}`
            : gitleaksStopped(outcome);
  return { notice: `gitleaks over your branch ${how}, so this round opened unscanned. The lander scans your landing all the same, and a secret it finds there needs a new round.` };
}

/**
 * The scan's refusal of a branch it found a secret in, in the lander's words:
 * where a public repo's second step, the publication's reading, found it,
 * that a fake main's config allows needs `gitleaks:allow` too (AFK-14153).
 */
function secretFound(repo: ProductRepo, outcome: CheckOutcome): string {
  if (foundByPublicationReading(outcome)) {
    return `gitleaks, reading what this branch's commits add as the publication of main reads it (no \`.gitleaks.toml\`, each \`gitleaks:allow\` honoured), found a secret in a file one of them adds or changes (each path is under the first 12 hex digits of its commit) that main's \`.gitleaks.toml\` lets through, as the lander's scan of ${repo.name}, a public repo, would at landing. No Verify was asked for. A fake of a shape main's \`.gitleaks.toml\` allows still stops every publication of main unless its line also ends in \`gitleaks:allow\`, so add the marker to each line named below; a deliberate fake is allowed only by main's \`.gitleaks.toml\`, never by the marker alone. Where it is real, rewrite the branch so no commit carries it and rotate it. Push again and ask for your Verify again. gitleaks said:\n${tail(outcome.output, 4_000)}`;
  }
  return `gitleaks found a secret in a file one of this branch's commits adds or changes (each path is under the first 12 hex digits of its commit), or in a commit's message (\`<sha12>.message\`), as the lander's scan would at landing. No Verify was asked for. Every commit lands on main and in the git of record, so removing it in a later commit isn't enough: rewrite the branch so no commit carries it, and rotate the secret if it is real. A deliberate fake is allowed only by main's \`.gitleaks.toml\` (paths match as \`<sha12>/<path>\`), never by a \`gitleaks:allow\` the branch adds alone, and on a public repo its line carries the marker as well. Push again and ask for your Verify again. gitleaks said:\n${tail(outcome.output, 4_000)}`;
}

/** What `run` gave within the scan's bound, its pod stopped where it outlasted it (AFK-14079), so it holds no room after its notice. */
async function stoppedPastBound<T>(run: (stop: AbortController) => Promise<T>): Promise<T | Error | "bound"> {
  const stop = new AbortController();
  const out = await withinBound(run(stop));
  if (out === "bound") stop.abort("past its bound before the round");
  return out;
}

/** What `run` gave within `ms`, `SCAN_BEFORE_ROUND_MS` unless named: its outcome, the error it threw, or "bound" where it outlasted it. */
async function withinBound<T>(run: Promise<T>, ms = SCAN_BEFORE_ROUND_MS): Promise<T | Error | "bound"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"bound">((resolve) => {
    timer = setTimeout(() => resolve("bound"), ms);
  });
  return await Promise.race([run.catch((e: unknown) => e as Error), bound]).finally(() => clearTimeout(timer));
}

/**
 * The code-health reading over the branch (`health`, AFK-10365), before its
 * round, within the scan's bound: it records its run, which the Verify's
 * brief reads. Where it finished with findings no commit message on the
 * branch explains, it refuses the ask, listing each, on a product whose
 * Verification standard has a Code health section (AFK-10366, the plan's
 * Decided 5); a finding a message explains goes to the Verify, which judges
 * it. One that gave no answer in time or couldn't run opens the round with a
 * notice, and past its bound its pod is stopped (AFK-14079). A dev server
 * reads nothing.
 */
async function healthBefore(product: Product, repo: ProductRepo, head: string, health: BranchScan): Promise<{ refused: string; unexplained: UnexplainedCounts } | { notice?: string }> {
  if (placeFor(product).where === "none") return {};
  const outcome = await stoppedPastBound((stop) => health(product, repo, head, stop));
  if (outcome === null) return {};
  if (!(outcome instanceof Error) && outcome !== "bound" && outcome.state === "passed") {
    const left = outcome.unexplained;
    if (!left || left.functions + left.files + left.duplicates === 0) return {};
    return (await codeHealthAdopted(product)) ? { refused: unexplainedRefusal(left), unexplained: { functions: left.functions, files: left.files, duplicates: left.duplicates } } : {};
  }
  const how = outcome === "bound" ? `gave no answer within ${SCAN_BEFORE_ROUND_MS / 60_000} minutes` : outcome instanceof Error ? `couldn't run: ${outcome.message}` : endedWords(outcome.output);
  return { notice: `afk's code-health reading over your branch ${how}, so this round opened unread. The lander reads your landing all the same.` };
}

/**
 * How long a round's ask waits on its test-time run (AFK-11679): a check
 * pod spent 45 to 74 s before its command on 3 to 5 Nov 2026 and 27 to 28%
 * of suite pods waited 3.5 to 7 minutes for the checks quota on 26 and 27
 * Nov, then setup's install runs, so past this the round opens with a
 * notice and the pod is stopped. It protects the Do's `wait_for` call. A
 * listed file the branch touches runs at the merge base too (AFK-14731),
 * which adds the base's fetch and a second run of those files: 13 to 15 s
 * for two listed files, under the `tests:` command at 2 CPUs on 22 Dec 2026.
 */
export const TESTS_BEFORE_ROUND_MS = 6 * 60_000;

/**
 * The test-time run over the branch (`tests`, AFK-11679), before its round,
 * within its own bound: a slow new test no commit message explains refuses
 * the ask, and so does a listed file it makes dearer at both ends that none
 * explains (AFK-14731); one a message explains goes to the Verify, which judges it from
 * the run's record. One that gave no answer in time, or couldn't run, opens
 * the round with a notice, and past the bound `stop` ends its pod. A dev
 * server runs nothing.
 */
async function testsBefore(at: { product: Product; repo: ProductRepo; head: string; listed: ListedFile[] }, tests: TestTimesScan | undefined, stop: AbortController): Promise<{ refused: string } | { notice?: string }> {
  if (!tests || placeFor(at.product).where === "none") return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"bound">((resolve) => {
    timer = setTimeout(() => resolve("bound"), TESTS_BEFORE_ROUND_MS);
  });
  const run = tests(at.product, at.repo, at.head, { signal: stop.signal, listed: at.listed }).catch((e: unknown) => ({ failed: e instanceof Error ? e.message : String(e) }));
  const out = await Promise.race([run, bound]).finally(() => clearTimeout(timer));
  // Past its bound its pod is stopped, so it holds no room after its notice.
  if (out === "bound") stop.abort("past its bound before the round");
  return testsSaid(out);
}

/** What a test-time run that answered, or outlasted its bound, says before the round: a refusal, a notice, or nothing. */
function testsSaid(out: TestTimesRun | "bound"): { refused: string } | { notice?: string } {
  if (out === "bound") return { notice: `afk's test-time run over your branch gave no answer within ${TESTS_BEFORE_ROUND_MS / 60_000} minutes, so this round opened with no test's time read and its pod was stopped. Give your Verify the times of the tests you added.` };
  if (out === null) return {};
  if ("failed" in out) return { notice: `afk's test-time run over your branch couldn't run: ${out.failed.slice(0, 500)}. This round opened with no test's time read: give your Verify the times of the tests you added.` };
  const left = unexplainedTests(out.slow, out.messages);
  const dearer = unexplainedListed(out.listed, out.messages);
  const refused = [left.length > 0 ? slowTestsRefusal(left) : null, dearer.length > 0 ? listedRefusal(dearer) : null].filter((r): r is string => r !== null);
  if (refused.length > 0) return { refused: refused.join("\n\n") };
  const notice = [testTimesNotes(out), listedNotes(out.listed)].filter(Boolean).join("\n\n");
  return notice ? { notice } : {};
}

/** The listed files a change touches and keeps, by their paths at the merge base and the head, for the test-time run to time at both ends (AFK-14731). */
function listedFilesOf(shape: { touches?: ListedTouch[] }): ListedFile[] {
  return (shape.touches ?? []).flatMap((t) => (t.headPath ? [{ path: t.row.path, headPath: t.headPath }] : []));
}

/**
 * The test-time run's part once every other gate has answered: where one
 * refused, its pod is stopped, holding no room for an ask already refused,
 * and it says nothing; otherwise its refusal joins `why`, and its notice is
 * what it returns.
 */
async function testsAfter(why: Refusal[], timed: Promise<{ refused: string } | { notice?: string }>, stop: AbortController): Promise<{ notice?: string }> {
  if (why.length > 0) {
    stop.abort("another gate refused the ask");
    return {};
  }
  const times = await timed;
  if (!("refused" in times)) return times;
  why.push({ gate: "test_times", words: times.refused });
  return {};
}

/**
 * How long a round's ask waits on the eval-cases gate's pod (AFK-12226),
 * as long as on the test-time run's, for the same pod's wait and setup;
 * past it the round opens with a notice and the pod is stopped.
 */
export const EVAL_CASES_BEFORE_ROUND_MS = TESTS_BEFORE_ROUND_MS;

/**
 * The eval-cases gate (AFK-12226), before the round, within its bound: a
 * case whose briefing the branch changes, with no run at the same text and
 * no reason in `uncovered`, refuses the ask, naming the `run_eval` call.
 * One that gave no answer in time, or couldn't run, opens the round with a
 * notice, and its record tells the Verify's brief so. A dev server, and a
 * repo with no eval suite, runs nothing.
 */
async function casesBefore(asked: Omit<EvalCasesAsk, "uncovered"> & { uncovered?: UncoveredCase[] }, branch: string): Promise<{ refused: string } | { notice?: string }> {
  if (placeFor(asked.product).where === "none") return {};
  const stop = new AbortController();
  const out = await withinBound(evalCasesOfBranch({ ...asked, uncovered: asked.uncovered ?? [] }, stop.signal), EVAL_CASES_BEFORE_ROUND_MS);
  if (out === "bound") {
    // Its pod is stopped, so it holds no room after the notice, and its record says the cases went unread.
    stop.abort("past its bound before the round");
    return { notice: `afk's regeneration of the eval suite at your head gave no answer within ${EVAL_CASES_BEFORE_ROUND_MS / 60_000} minutes, so this round opened with no eval case read and its pod was stopped. Give your Verify each \`run_eval\` run of a case whose briefing your change touches (rule 1.2.1).` };
  }
  return casesAnswer(out, branch);
}

/** What the gate's run answered within its bound comes to: nothing, a refusal, or a notice where it couldn't judge. */
function casesAnswer(out: EvalCasesRun | Error, branch: string): { refused: string } | { notice?: string } {
  if (out === null) return {};
  if (out instanceof Error || "failed" in out) {
    const why = out instanceof Error ? out.message : out.failed;
    return { notice: `afk couldn't regenerate the eval suite at your head (${why.slice(0, 500)}), so this round opened with no eval case read. Give your Verify each \`run_eval\` run of a case whose briefing your change touches (rule 1.2.1).` };
  }
  return out.judged.missing.length > 0 ? { refused: evalCasesRefusal(out.judged.missing, branch, out.byCommandOnly) } : {};
}

/**
 * Whether the product's Verification standard has adopted Code health, as
 * `adoptsCodeHealth` decides it for Metrics too (AFK-11279). A standard that
 * can't be read refuses nothing.
 */
async function codeHealthAdopted(product: Product): Promise<boolean> {
  try {
    const standard = (await policyDocsFor(product.id)).find((d) => d.title.toLowerCase() === "verification standard");
    return standard ? adoptsCodeHealth(standard.content) : false;
  } catch (e) {
    log.warn("verify", `${product.slug}'s Verification standard couldn't be read, so its code-health findings refuse nothing (${e instanceof Error ? e.message : String(e)})`);
    return false;
  }
}

/**
 * The product's Test shape files list (AFK-11532): its document titled
 * exactly so, with the rows of each part whose title begins with it, or
 * null where the product has none.
 */
async function testShapeListOf(productId: string): Promise<string | null> {
  const metas = (await listDocsForProduct(productId)).filter((d) => d.title.startsWith(TEST_SHAPE_LIST_TITLE));
  if (!metas.some((d) => d.title === TEST_SHAPE_LIST_TITLE)) return null;
  const docs = await Promise.all(metas.map((d) => getDoc(d.id)));
  return docs.map((d) => d?.content ?? "").join("\n");
}

/** The listed files the change from `base` to `head` touches, with their rows and counts, or null where the product keeps no list. */
async function touchesOfChange(productId: string, git: string, base: string, head: string) {
  const list = await testShapeListOf(productId);
  if (list === null) return null;
  const names = await runCommand("git", ["diff", "--no-renames", "--name-only", "-z", base, head], git);
  if (!names.ok) throw new Error(`the paths from ${base.slice(0, 7)} to ${head.slice(0, 7)} couldn't be read: ${names.stderr.slice(0, 300)}`);
  return listedTouches(git, { base, head }, names.stdout.split("\0").filter(Boolean), list);
}

/**
 * Rule 5.7's guard on asserted calls (AFK-11532), before the round: where
 * the change adds to the calls a listed test file asserts and no commit
 * message on the branch explains it, the ask is refused, naming each file,
 * its row and both counts. A list that can't be read opens the round with
 * a notice. It hands on the listed files the change touches, which the
 * test-time run times at both ends (AFK-14731).
 */
async function testShapeBefore(product: Product, git: string, base: string, head: string): Promise<({ refused: string } | { notice?: string }) & { touches?: ListedTouch[] }> {
  try {
    const touches = (await touchesOfChange(product.id, git, base, head)) ?? [];
    const refused = testShapeRefusal(touches);
    return refused ? { refused, touches } : { touches };
  } catch (e) {
    return { notice: `The ${TEST_SHAPE_LIST_TITLE} over your branch couldn't be read (${e instanceof Error ? e.message : String(e)}), so this round opened without its guard on asserted calls. Your Verify reads the list all the same.` };
  }
}

/** The brief's Test shape line (AFK-11532): each listed file the round's change touches, with its row, read from where the branch leaves main. */
async function testShapeOfRound(product: Product, v: Verification): Promise<string | undefined> {
  const git = await bareOf(product, v.repoName);
  const main = await mainRefOf(git);
  const mb = main ? await runCommand("git", ["merge-base", main, v.headSha], git) : null;
  if (!mb?.ok || !mb.stdout) throw new Error(main ? `${v.headSha.slice(0, 7)} shares no history with main` : MAIN_UNREAD);
  const touches = await touchesOfChange(product.id, git, mb.stdout, v.headSha);
  return (touches && testShapeLine(touches, await askedListedFigures(product.id, v.repoName, v.headSha))) ?? undefined;
}

/**
 * How a subject's form is read for `product`: on the account its pick gives
 * the reading's model, each call's spend booked to the product as the other
 * one-turn readers book theirs. No account, and the reading says nothing.
 */
function readerFor(product: Product, ref: string): (subject: string) => Promise<"command" | "statement" | null> {
  let account: ReturnType<typeof accountAtLevel> | null = null;
  return async (subject) => {
    const a = await (account ??= accountAtLevel({ kind: "product", id: product.id }, { model: SUBJECT_FORM_MODEL }).catch(() => null));
    if (!a) return null;
    return subjectForm(subject, {
      account: a,
      todo: ref,
      onSpend: (cost) =>
        void recordClassifierSpend({ classifier: "subject-form", model: cost.model, productId: product.id, accountId: a.id, cumUsd: cost.cumUsd, modelUsage: cost.modelUsage }).catch(() => undefined),
    });
  };
}

/**
 * The sentences the todo's sessions added to the tree's documents that run
 * ahead of the hub (AFK-10308): read only for afk's own repo on a hub, since
 * only afk's code is the hub's, and only while the commit this server runs
 * doesn't carry the branch's head, which before a landing it never does.
 * Empty wherever the reading can't say, as it fails open.
 */
async function docsAhead(product: Product, todo: Todo, repo: ProductRepo, git: string, base: string, head: string) {
  if (!readsAheadOfHub(product, repo.name)) return [];
  try {
    // A hub's install always names its release's commit, which `runningCommit` in await-sweep.ts reads first.
    const running = installedVersion();
    if (running && (await carriesCommit(running, head, [git]))) return [];
    const docs = await addedLines(todo.id);
    if (docs.length === 0) return [];
    const account = await accountAtLevel({ kind: "product", id: product.id }, { model: DOC_HUB_AHEAD_MODEL }).catch(() => null);
    const found = await sentencesAhead(await changeRead(git, base, head), docs, {
      account,
      todo: todo.ref,
      onSpend: (cost) =>
        void recordClassifierSpend({ classifier: "doc-hub-ahead", model: cost.model, productId: product.id, accountId: account!.id, cumUsd: cost.cumUsd, modelUsage: cost.modelUsage }).catch(() => undefined),
    });
    return found ?? [];
  } catch (e) {
    log.warn("doc-hub-ahead", `${todo.ref}: the added lines couldn't be read (${e instanceof Error ? e.message : String(e)}), so its round opens unread`);
    return [];
  }
}

/** Why a Verify is refused on a closed todo, and what to do with the change instead. */
export function closedTodoLine(ref: string): string {
  return `${ref} is closed, so no Verify runs on it and nothing more lands under its ref: a change found after a todo has closed is filed as a todo of its own (add_todo), or, where you are its filer answering a loose end, handed back as \`not mine\`.`;
}

function waitOn(v: Verification): Extract<TodoWait, { kind: "verify" }> {
  return { kind: "verify", verificationId: v.id, repo: v.repoName, branch: v.branch, round: v.round };
}

/**
 * A Verify records its verdict, once. A finding its Do disputed last round
 * and this one raises again is marked argued twice. The Do's wait is met at
 * once, with the verdict as it will hear it, and the ready sweep revives it;
 * a Do not parked on this round is told it as a message instead.
 */
export async function recordVerify(sessionId: string, verdict: VerifyVerdict): Promise<{ verification: Verification; outcome: VerificationOutcome } | string> {
  const v = await verificationOfSession(sessionId);
  if (!v) return "this session is not a Verify";
  if (v.state !== "running") return `round ${v.round} already ended (${v.state.replace("_", " ")}): this session records nothing more`;
  const refused = verdictRefusal(verdict, { sendBack: "send the change back", aSendBack: "a send-back" });
  if (refused) return refused;
  // The views are a licence: read again now, so an amendment accepted mid-round counts (AFK-2430).
  const judged = verdict.verdict === "pass" ? await passGates(v, verdict) : undefined;
  if (typeof judged === "string") return judged;
  const disputed = new Set(v.disputes.map((d) => d.finding));
  const findings: VerifyFinding[] = verdict.findings.map((f) => (disputed.has(f.id) ? { ...f, arguedTwice: true } : f));
  const outcome: VerificationOutcome = verdict.verdict === "pass" ? "passed" : "sent_back";
  const wrote = judged ? await endJudgedPass(v.id, findings, verdict.note ?? null, judged) : await endVerification(v.id, outcome, findings, verdict.note ?? null);
  if (!wrote) return await unrecorded(v, judged);
  const ended = { ...v, state: outcome, findings, note: verdict.note ?? null };
  await tellDo(ended, outcome);
  return { verification: ended, outcome };
}

/**
 * What a pass meets before it is recorded: the however-small clause's
 * reasons (`clauseOwed`), then the shape gate. The refusal, or the refused
 * rules the pass was judged against, for `endJudgedPass`'s guard.
 */
async function passGates(v: Verification, verdict: VerifyVerdict): Promise<ClauseRule[] | string> {
  const judged = await clauseOwed(v.id, v.productId, verdict);
  if (typeof judged === "string") return judged;
  const earlier = (await verificationsOf(v.todoId)).filter((o) => o.repoName === v.repoName && o.round < v.round);
  return (await shapeGateRefusal(v, earlier)) ?? judged;
}

/**
 * A pass a rule sends back however small can't carry silently (AFK-10568,
 * AFK-13126): each rule an earlier call in the round was refused for, and
 * each its own minor notes name so, needs a reason in `meets`. Where one
 * lacks it, the refusal, after the round keeps the rules this call is
 * refused for; otherwise the refused rules the pass was judged against.
 */
async function clauseOwed(id: string, productId: string, verdict: VerifyVerdict): Promise<ClauseRule[] | string> {
  const refused = await clauseRefusedOf(id);
  const notes = verdict.minorNotes ?? [];
  if (refused.length === 0 && notes.length === 0) return refused;
  const { found, owed } = unmetRules(notes, verdict.meets ?? [], refused, await policyDocsFor(productId));
  if (found.length === 0 && owed.length === 0) return refused;
  const fresh = found.flatMap((f) => f.rules);
  if (fresh.length) await addClauseRefused(id, fresh);
  return clauseNotesRefusal(found, owed);
}

/** Why a verdict wasn't written: a refusal recorded while a pass was judged (AFK-13126), which the pass is judged again for, or a round already ended. */
async function unrecorded(v: Verification, judged: ClauseRule[] | undefined): Promise<string> {
  if (judged && (await getVerification(v.id))?.state === "running") {
    return "another `record_verify` call in this round was refused while this pass was judged, so it isn't recorded: call it again, and give in `meets` why the change meets each rule the round has refused a pass for";
  }
  return `round ${v.round} already ended: this session records nothing more`;
}

/** A round whose session ended without a verdict: it counts for nothing, and its Do asks again. Its note says where afk ended the session idle (AFK-11200). */
export async function lapseVerify(v: Verification): Promise<boolean> {
  if (!(await endVerification(v.id, "lapsed", [], await goneNote(v.sessionId)))) return false;
  await tellDo({ ...v, state: "lapsed" }, "lapsed");
  return true;
}

/** The event a round's unstarted note is saved under (AFK-5298): one per round, however often its start fails. */
export const VERIFY_UNSTARTED_EVENT = "verify_unstarted";

/**
 * A round whose session never reached its first turn (AFK-5298), whether its
 * start failed in this process or a restart cut it: queued again for the
 * ready sweep, never lapsed, since it never ran, with the failure counted
 * on the round for the sweep's backoff (AFK-4781). Its Do stays parked, as
 * nothing is its to do while a cell places no pod, and hears why at its next
 * wake, once per round: a note saved beside the verdict, not a revive.
 */
export async function requeueUnstartedVerify(v: Verification, why: string): Promise<void> {
  const counted = await requeueVerification(v.id, why);
  const todo = await getTodo(v.todoId);
  // One line for each failed start (AFK-4781), as a Do's has: the sweep tries it again after its backoff.
  if (counted) log.error("verify", `${todo?.ref ?? v.todoId}'s Verify, round ${v.round}, didn't start, so the sweep tries it again after its backoff: ${why}`);
  if (!todo || todo.state !== "open") return;
  const noted = (await untoldDoMessagesFor(todo.id)).some(
    (m) => m.event.type === VERIFY_UNSTARTED_EVENT && (m.event.payload as { verificationId?: string } | null)?.verificationId === v.id,
  );
  if (noted) return;
  await saveDoMessage(todo.id, null, verifyUnstartedMessage(v.round, why), {
    type: VERIFY_UNSTARTED_EVENT,
    payload: { verificationId: v.id, round: v.round, why },
  });
}

/** Meet the Do's wait on this round with what it will hear, or tell it so where it isn't parked on it. */
async function tellDo(v: Verification, outcome: VerificationOutcome): Promise<void> {
  const todo = await getTodo(v.todoId);
  if (!todo) return;
  const wait = todo.waitOn;
  if (wait?.kind === "verify" && wait.verificationId === v.id) {
    await meetVerifyWait(todo, v, outcome);
    return;
  }
  const { verifyToldMessage } = await import("./wakes");
  const said = verifySaid(todo.ref, v, outcome, await roundsBeside(v));
  await sessionTells.tellDoOnTodo(todo.id, verifyToldMessage(todo.ref, said), { type: "verify_recorded", payload: { verificationId: v.id, outcome } });
}

/** Every round on `v`'s repo, `v` as given in its place. */
async function roundsBeside(v: Verification): Promise<Verification[]> {
  return (await verificationsOf(v.todoId)).filter((o) => o.repoName === v.repoName).map((o) => (o.id === v.id ? v : o));
}

/**
 * Meet a Do's wait on round `v` with its outcome and what the Do hears, in
 * one conditional write (`stampVerifyWait`): only a wait still on this round
 * and unmet is written, so neither `tellDo` nor the park sweep's backstop
 * undoes the other, or a Start's clear. The room and the nudge follow only
 * where it wrote. Whether it wrote.
 */
async function meetVerifyWait(todo: Todo, v: Verification, outcome: VerificationOutcome): Promise<boolean> {
  const said = verifySaid(todo.ref, v, outcome, await roundsBeside(v));
  if (!(await stampVerifyWait(BY_PLATFORM, todo.id, v.id, { outcome, said }))) return false;
  nudgeReadySweep();
  return true;
}

/** How long after a round ends the park sweep leaves its Do's wait to `tellDo`, which a live server is still running (AFK-8526). */
export const ENDED_ROUND_GRACE_MS = 60_000;

/**
 * The park sweep's backstop (AFK-8526): a parked Do's verify wait, still
 * unmet, on a round that has ended — a server that stopped between
 * `endVerification` and `tellDo`, or inside `tellDo` — is met now with the
 * round's outcome and the words `tellDo` would have given. The guard is
 * `meetVerifyWait`'s conditional write, so a wait a Start cleared, or that
 * `tellDo` met, is left as it stands, while one stamped only for answers
 * owed is met as an unmet one is; the grace only keeps the sweep off a
 * round a live server is still telling. A round still queued or running is
 * left alone. Its ids, for the sweep's `met`.
 */
export async function meetEndedVerifyWaits(todos: Pick<Todo, "id" | "ref" | "waitOn" | "waitMetAt">[], now = Date.now()): Promise<string[]> {
  const met: string[] = [];
  for (const parked of todos) {
    const wait = parked.waitOn;
    if (wait?.kind !== "verify" || metWithOutcome(parked)) continue;
    try {
      const v = await getVerification(wait.verificationId);
      if (!v || v.state === "queued" || v.state === "running") continue;
      if (v.endedAt && now - Date.parse(v.endedAt) < ENDED_ROUND_GRACE_MS) continue;
      const todo = await getTodo(parked.id);
      if (todo && (await meetVerifyWait(todo, v, v.state))) met.push(todo.id);
    } catch (e) {
      log.error("verify", `the park sweep could not read ${parked.ref}'s Verify round`, e);
    }
  }
  return met;
}

function nudgeReadySweep(): void {
  (globalThis as unknown as { __afkNudgeReadySweep?: () => void }).__afkNudgeReadySweep?.();
}

/**
 * The product and todo a round is on, every earlier round on its repo, and
 * the lander's findings over the head it reads (AFK-1980), for its brief.
 */
export async function briefOf(
  v: Verification,
): Promise<{ product: Product; todo: Todo; earlier: Verification[]; findings: ChangeFindings; rules: string[] } | null> {
  const [product, todo] = await Promise.all([getProduct(v.productId), getTodo(v.todoId)]);
  if (!product || !todo) return null;
  const [earlier, findings, policies] = await Promise.all([
    verificationsOf(v.todoId).then((all) => all.filter((o) => o.repoName === v.repoName && o.round < v.round && o.state !== "lapsed")),
    bareOf(product, v.repoName)
      .then((git) => branchFindings(git, v.headSha))
      .catch((e: Error): ChangeFindings => {
        const why = `couldn't be worked out: ${e.message.slice(0, 300)}`;
        return { tests: why, dependencies: why, longFiles: why, paths: null, unread: why };
      }),
    policyDocsFor(product.id),
  ]);
  // The journeys it touches, and their last results on main (AFK-1852).
  findings.journeys = await bareOf(product, v.repoName)
    .then((git) => journeysOfChange(product, todo, git, v.headSha, findings.paths ?? null))
    .catch((e: Error) => journeysRow(e.message.slice(0, 300)));
  // The shape finding, and the gate on it against the accepted Architecture (AFK-2430).
  const shape = await shapeOfRound(v).catch((e: Error) => e);
  if (shape instanceof Error) findings.shape = `couldn't be worked out: ${shape.message.slice(0, 300)}`;
  else if (shape) {
    findings.shape = describeShapeFinding(shape.finding);
    findings.shapeGate = describeShapeGate(shape.gate, liftingRuling(v.rulings, earlier));
  }
  // The code-health reading its ask took over this head (AFK-10365).
  findings.codeHealth = await askedHealth(product.id, v.repoName, v.headSha).catch((e: Error) => `couldn't be read: ${e.message.slice(0, 300)}`);
  // The Test shape files list's rows for the listed files it touches (AFK-11532).
  findings.testShape = await testShapeOfRound(product, v).catch((e: Error) => `- The ${TEST_SHAPE_LIST_TITLE}'s rows for this change couldn't be read (${e.message.slice(0, 300)}): read the list yourself for each test file the change touches.`);
  // The slow new tests its test-time run named (AFK-11679), where one ran.
  const times = await askedTestTimes(product.id, v.repoName, v.headSha).catch((e: Error) => `couldn't be read: ${e.message.slice(0, 300)}`);
  if (times !== null) findings.testTimes = times;
  // The eval cases whose briefing it rewrites, each with its run or the Do's reason (AFK-12226).
  const cases = await askedEvalCases(product.id, v.repoName, v.headSha).catch((e: Error) => `- The eval-cases gate's record couldn't be read (${e.message.slice(0, 300)}): read rule 1.2.1 against the change by hand.`);
  if (cases !== null) findings.evalCases = cases;
  // The rules the change meets, quoted from the store as the round starts (AFK-3345).
  const rules = verifyRulesBlock(policies, v.repoName, findings.paths ?? null, findings.unread);
  return { product, todo, earlier, findings, rules };
}
