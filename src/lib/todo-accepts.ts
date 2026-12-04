import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES } from "./child-output";
import { promisify } from "node:util";
import type { Journey } from "./domain/journeys";
import type { Product } from "./domain/products";
import type { Todo } from "./domain/todos";
import { bareRepoPath } from "./git-remote";
import { criteriaOfTodos, journeysOnProduct } from "./store/bound/journeys";
import { queueTodoRecordings, todoRecordingsOf } from "./store/bound/journey-recordings";
import { acceptancesOfRecordings, askLetThrough as askLetThroughRow, letThroughsOf, redirectsOf } from "./store/bound/journey-answers";
import { answerOf, queueStill, stillsOfTodos } from "./store/bound/stills";
import { AFK_TODO_FORMAT, todoOfTrailer } from "./commit-todo";
import { declarationsAt, declaredIn, journeyChanges, rangeChanges, reasonLine, type JourneyReason } from "./journey-changes";
import { JOURNEYS_PATH } from "./journeys-spec";
import { lastWord } from "./journey-faults";
import { journeysNamed, stillLineOf } from "./journey-lines";
import type { JourneyDeclaration } from "./journeys-spec";
import type { LetThrough } from "./store/journey-answers";
import type { JourneyRecording } from "./store/journey-recordings";
import type { Still } from "./store/stills";

const exec = promisify(execFile);

/* ---------------------------------------------------------------------------
 * A todo's journeys and still, accepted before it lands (AFK-5505, part 1
 * of AFK-5244's plan).
 *
 * - **What is owed.** On a landing of a repo, each journey the todo's
 *   criteria name on a `Journey:` line that the branch head's
 *   `.afk/journeys.yaml` or main's declares, and isn't retired; and, where the
 *   criteria name `Still:`, the still the Do named in that repo with
 *   `name_still`, or one owed there where it named none in any repo. A todo
 *   that names neither owes nothing, and lands as it always has.
 * - **Dropped** (AFK-5863): a named journey main declares and the head
 *   doesn't can't be recorded there, so `land` refuses it: the branch drops
 *   its entry where their merge base declared it, and is behind main where
 *   it didn't. AFK-1852's gate holds a complete journey's entry already;
 *   this holds a being-built one's, whose test is off.
 * - **Recorded** at the head afk's remote holds for the branch, read by afk
 *   from its own copy, never from the session (the Security standard's
 *   *Staging, promotion and rollback*): `record_journeys` queues each, and
 *   the recordings and stills sweeps take them at that head.
 * - **Accepted** by a person's Accept of one of the todo's recordings, at
 *   any head of its branch, while nothing between that head and the head
 *   landing has changed the journey: its test file or its entry, as
 *   `journeyChanges` reads a change (AFK-5244's answer to this todo's Q3). A
 *   still is accepted by an Accept of one taken before landing.
 * - **Held** otherwise: `land` refuses, naming each line, and a Do parked on
 *   `wait_for({ accepted })` is revived once every line is accepted, or one
 *   is redirected, fails or changed.
 * - **Stale on main** (AFK-5509, part 2): an accepted journey that a
 *   commit on main the branch head lacks changed (its test file or entry,
 *   or another todo naming it landing, as `rangeChanges` reads them) ends
 *   the landing as a conflict, on the confirming `land` and again at its
 *   turn: the Do rebases, and the commits that brings in read as changing
 *   the journey from its recording to the head, the same reasons by the
 *   same reader (AFK-8020), so record_journeys records it again, and it
 *   lands again in its place.
 * - **Carried** once it lands: the lander stamps each counted recording
 *   of the branch landing with the landed commit (`carryTodoRecordings`),
 *   so production's `journeys-accepted` reads its Accept as one of main's
 *   there, and the recording after landing leaves those journeys alone. A
 *   recording is carried once, only by its own branch's landing, and only
 *   where nothing naming its journey reached main since it ran
 *   (`carriedRecordings`, AFK-7032): otherwise main records the journey
 *   after the landing, as after any change.
 * - **Let through** (AFK-5870, on the tech lead's terms): a line that ended
 *   `failed` in its place for a reason outside the branch. The Do asks
 *   (`wait_for({ accepted, let_through })`), only where every line not yet
 *   accepted failed at the head; the line reads `asked`, waiting on a
 *   person, until a person lets it through with a reason or sends it back
 *   to the Do with words, and a newer recording or still ends the ask. A
 *   let-through passes the gate as an Accept does, for the head its failed
 *   line ran at and later heads under the same rule, and `land` names each
 *   on the landing. It is no Accept: production's `journeys-accepted` never
 *   reads one.
 * ------------------------------------------------------------------------- */

/** Where one owed journey or still stands. */
export type OwedState = "unrecorded" | "unnamed" | "dropped" | "pending" | "waiting" | "accepted" | "let_through" | "asked" | "redirected" | "failed" | "changed";

export interface Owed {
  kind: "journey" | "still";
  /** The journey's ref, or the todo's for its still. */
  ref: string;
  title: string;
  state: OwedState;
  /** The commit the line's recording or still ran at, where it has one. */
  sha: string | null;
  /** One line on where it stands, in the words `land` and the revival give it. */
  line: string;
  /** The recording whose Accept counts, on an accepted journey. */
  recording?: string;
  /** A redirect's step (journeys only) and words, for the Do to act on. */
  redirect?: { step: number | null; stepTitle: string | null; words: string; by: string | null };
  /** The failed recording's or still's id, on a `failed` or `asked` line: what a let-through names (AFK-5870). */
  failed?: string;
  /** A let-through (AFK-5870): who let the failed line through, their reason, and the failed recording or still. */
  letThrough?: LetThroughLine;
}

/** One failed line a person let through, as `land` records it on the landing (AFK-5870). */
export interface LetThroughLine {
  kind: "journey" | "still";
  ref: string;
  /** The failed recording's id, or the failed still's. */
  line: string;
  sha: string;
  by: string | null;
  reason: string;
  at: string;
}

export interface TodoAccepts {
  /** The commit of the branch these were read at. */
  head: string;
  owed: Owed[];
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "?");

/**
 * What a failed recording or still came to, in a line: the last line afk
 * wrote of its tail (`[afk] …`) where it has one, with the log it
 * introduces (`lastWord`, AFK-12358), since a run that passed and failed to
 * compose leads with where it ran, else its first line.
 */
export function failureCause(error: string | null): string {
  const said = lastWord(error ?? "");
  if (said !== null) return said;
  return ((error ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "").slice(0, 300);
}

/** A failed recording's line, as land, the revival and the Inbox word it. */
export function recordingFailedLine(ref: string, r: { sha: string | null; failedStep: string | null; error: string | null }): string {
  return `${ref}'s recording at ${short(r.sha)} failed${r.failedStep ? ` at step ${r.failedStep}` : ""}: ${failureCause(r.error)}`;
}

const letLine = (kind: "journey" | "still", ref: string, l: LetThrough): LetThroughLine => ({
  kind,
  ref,
  line: l.line,
  sha: l.sha,
  by: l.personName,
  reason: l.words ?? "",
  at: l.answeredAt ?? l.askedAt,
});

/** A Do's ask waiting on a person, or sent back, in the words its line ends with. */
const askedSaid = (l: LetThrough | undefined): string =>
  !l ? "" : l.answer === "sent_back" ? `; sent back by ${l.personName ?? "someone"}: ${l.words ?? ""}` : l.answer === null ? "; asked to be let through, and waits for a person in the Inbox" : "";

async function git(cwd: string, args: string[]): Promise<string | null> {
  return exec("git", args, { cwd, timeout: 30_000, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => r.stdout,
    () => null,
  );
}

/** The commit afk's remote holds for a todo's branch, or null where it holds none. */
export async function branchHead(product: Product, repoName: string, ref: string, branch: string): Promise<string | null> {
  const out = await git(bareRepoPath(product.slug, repoName), ["rev-parse", "--verify", "--quiet", `refs/heads/s/${ref}/${branch}^{commit}`]);
  return out?.trim() || null;
}

/** The journeys the todo owes at a head: named on its criteria's `Journey:` lines, declared there or on main (AFK-5863), and not retired. */
async function owedJourneys(product: Product, criteria: string | null, declared: JourneyDeclaration[]): Promise<Journey[]> {
  if (!criteria || declared.length === 0) return [];
  const named = new Set(journeysNamed(criteria, declared.map((d) => d.ref)));
  if (named.size === 0) return [];
  return (await journeysOnProduct(product.id)).filter((j) => named.has(j.ref) && j.state !== "retired");
}

/** A named journey main declares and the head doesn't (AFK-5863): dropped by the branch where their merge base declared it, else main's since the branch forked. */
async function droppedOwed(bare: string, journey: Journey, head: string): Promise<Owed> {
  const base = (await git(bare, ["merge-base", "HEAD", head]))?.trim();
  const before = base ? declaredIn(await declarationsAt(bare, base)) : [];
  const dropped = !base || before.some((d) => d.ref === journey.ref);
  const line = dropped
    ? `${journey.ref} is named on a Journey: line, and this branch drops its entry from ${JOURNEYS_PATH} at ${short(head)}: put the entry back, then record_journeys`
    : `${journey.ref} is named on a Journey: line, and main declares it since this branch forked, so ${short(head)} lacks its entry: rebase onto main, then record_journeys`;
  return { kind: "journey", ref: journey.ref, title: journey.title, state: "dropped", sha: null, line };
}

/**
 * Why a journey changed between two commits of the repo, a line each: its
 * test file or its entry, or a commit `to` carries and `from` lacks landing
 * another todo naming it (AFK-8020), as `rangeChanges` reads them and as
 * `staleOnMain` counts them, so a rebase that brings such a commit in reads
 * `changed` and record_journeys records again. The todo's own landings
 * don't count. What can't be read is a line too, so the gate fails closed.
 */
async function changedBetween(bare: string, todo: string, ref: string, from: string, to: string): Promise<string[]> {
  const range = await rangeChanges(bare, from, to);
  if (range.unread.length > 0) return range.unread.map((u) => `what changed from ${short(from)} to ${short(to)} couldn't be read (${u})`);
  return (range.changes.get(ref) ?? []).filter((r) => r.kind !== "named" || r.todo !== todo).map(reasonLine);
}

/** Where one journey the todo owes stands, from its recordings for the todo. */
async function journeyOwed(
  bare: string,
  todo: string,
  journey: Journey,
  head: string,
  recordings: JourneyRecording[],
  accepted: Map<string, { version: string; personName: string | null }>,
  redirected: Map<string, { step: number; stepTitle: string; words: string; personName: string | null }>,
  lets: Map<string, LetThrough>,
): Promise<Owed> {
  const base = { kind: "journey" as const, ref: journey.ref, title: journey.title };
  const mine = recordings.filter((r) => r.journeyId === journey.id);
  // An Accept at any head of the branch counts while the journey is unchanged since (AFK-5244's Q3), and so does a let-through of a failed one (AFK-5870).
  let stale: { sha: string; why: string[] } | null = null;
  for (const r of mine) {
    const a = accepted.get(r.id);
    const l = r.state === "failed" && lets.get(r.id)?.answer === "let_through" ? lets.get(r.id)! : undefined;
    if ((!a && !l) || !r.sha) continue;
    const why = await changedBetween(bare, todo, journey.ref, r.sha, head);
    if (why.length === 0) {
      const since = r.sha === head ? "" : ", unchanged since";
      if (l) {
        return { ...base, state: "let_through", sha: r.sha, line: `${journey.ref}'s failed recording at ${short(r.sha)} let through by ${l.personName ?? "someone"}${since}: ${l.words ?? ""}`, letThrough: letLine("journey", journey.ref, l) };
      }
      return { ...base, state: "accepted", sha: r.sha, recording: r.id, line: `${journey.ref} accepted by ${a!.personName ?? "someone"} as recorded at ${short(r.sha)}${since}` };
    }
    stale ??= { sha: r.sha, why };
  }
  const newest = mine[0];
  if (!newest) {
    return stale
      ? { ...base, state: "changed", sha: stale.sha, line: `${journey.ref} changed since it was accepted at ${short(stale.sha)}: ${stale.why.join("; ")}, so it needs recording again` }
      : { ...base, state: "unrecorded", sha: null, line: `${journey.ref} has no recording for this todo yet: call record_journeys` };
  }
  if (newest.state === "queued" || newest.state === "recording") {
    return { ...base, state: "pending", sha: newest.sha, line: `${journey.ref} is ${newest.state === "queued" ? "queued to be recorded" : "being recorded"} at ${short(newest.sha)}` };
  }
  if (newest.state === "failed") {
    const ask = lets.get(newest.id);
    return { ...base, state: ask && ask.answer === null ? "asked" : "failed", sha: newest.sha, line: `${recordingFailedLine(journey.ref, newest)}${askedSaid(ask)}`, failed: newest.id };
  }
  const d = redirected.get(newest.id);
  if (d) {
    return {
      ...base,
      state: "redirected",
      sha: newest.sha,
      line: `${journey.ref}'s recording at ${short(newest.sha)} was redirected at step ${d.step} (${d.stepTitle}) by ${d.personName ?? "someone"}: ${d.words}`,
      redirect: { step: d.step, stepTitle: d.stepTitle, words: d.words, by: d.personName },
    };
  }
  if (stale && accepted.has(newest.id)) {
    return { ...base, state: "changed", sha: stale.sha, line: `${journey.ref} changed since it was accepted at ${short(stale.sha)}: ${stale.why.join("; ")}, so it needs recording again` };
  }
  return { ...base, state: "waiting", sha: newest.sha, line: `${journey.ref}'s recording at ${short(newest.sha)} waits for a person's Accept in the Inbox` };
}

/** Where the todo's still stands in this repo, or null where it owes none there. */
async function stillOwed(todo: Pick<Todo, "id" | "ref" | "title">, repoName: string, criteria: string | null, stills: Still[], lets: Map<string, LetThrough>): Promise<Owed | null> {
  if (!stillLineOf(criteria)) return null;
  const base = { kind: "still" as const, ref: todo.ref, title: todo.title };
  const here = stills.filter((s) => s.repoName === repoName).sort((a, b) => b.namedAt.localeCompare(a.namedAt));
  if (here.length === 0) {
    // Named in another repo: owed on that repo's landing, not this one's.
    if (stills.length > 0) return null;
    return { ...base, state: "unnamed", sha: null, line: `${todo.ref}'s criteria name a Still:, and no still is named: call name_still, then record_journeys` };
  }
  const before = here.filter((s) => s.branch !== null);
  const answers = new Map(await Promise.all(before.filter((s) => s.state === "taken").map(async (s) => [s.id, await answerOf(s.id)] as const)));
  const ok = before.find((s) => answers.get(s.id)?.how === "accepted");
  if (ok) return { ...base, state: "accepted", sha: ok.sha, line: `${todo.ref}'s still accepted by ${answers.get(ok.id)?.personName ?? "someone"} as taken at ${short(ok.sha)}` };
  // A failed still let through before landing counts as an Accept of one does (AFK-5870).
  const let_ = before.find((s) => s.state === "failed" && lets.get(s.id)?.answer === "let_through");
  if (let_) {
    const l = lets.get(let_.id)!;
    return { ...base, state: "let_through", sha: let_.sha, line: `${todo.ref}'s failed still at ${short(let_.sha)} let through by ${l.personName ?? "someone"}: ${l.words ?? ""}`, letThrough: letLine("still", todo.ref, l) };
  }
  const newest = here[0];
  if (newest.state === "named") return { ...base, state: "unrecorded", sha: null, line: `${todo.ref}'s still is named and not yet taken: call record_journeys` };
  if (newest.state === "queued" || newest.state === "taking") {
    return { ...base, state: "pending", sha: newest.sha, line: `${todo.ref}'s still is ${newest.state === "queued" ? "queued to be taken" : "being taken"} at ${short(newest.sha)}` };
  }
  if (newest.state === "failed") {
    const ask = newest.branch ? lets.get(newest.id) : undefined;
    return { ...base, state: ask && ask.answer === null ? "asked" : "failed", sha: newest.sha, line: `${todo.ref}'s still at ${short(newest.sha)} wasn't taken: ${failureCause(newest.error)}${askedSaid(ask)}`, ...(newest.branch ? { failed: newest.id } : {}) };
  }
  if (!newest.branch) return { ...base, state: "unrecorded", sha: null, line: `${todo.ref}'s still has no screenshot taken before landing: call record_journeys` };
  const answer = answers.get(newest.id);
  if (answer?.how === "redirected") {
    return {
      ...base,
      state: "redirected",
      sha: newest.sha,
      line: `${todo.ref}'s still at ${short(newest.sha)} was redirected by ${answer.personName ?? "someone"}: ${answer.words ?? ""}`,
      redirect: { step: null, stepTitle: null, words: answer.words ?? "", by: answer.personName },
    };
  }
  return { ...base, state: "waiting", sha: newest.sha, line: `${todo.ref}'s still at ${short(newest.sha)} waits for a person's Accept in the Inbox` };
}

/** What a todo's landing of a repo owes at a head, and where each stands. */
export async function todoAccepts(product: Product, repoName: string, todo: Pick<Todo, "id" | "ref" | "title">, head: string): Promise<TodoAccepts> {
  const bare = bareRepoPath(product.slug, repoName);
  const [criteria, at, onMain] = await Promise.all([criteriaOfTodos([todo.ref]).then((m) => m.get(todo.ref) ?? null), declarationsAt(bare, head), declarationsAt(bare, "HEAD")]);
  const after = declaredIn(at);
  const atHead = new Set(after.map((d) => d.ref));
  const named = await owedJourneys(product, criteria, [...after, ...declaredIn(onMain).filter((d) => !atHead.has(d.ref))]);
  const journeys = named.filter((j) => atHead.has(j.ref));
  const [recordings, stills, redirects, letThroughs] = await Promise.all([
    journeys.length > 0 ? todoRecordingsOf(todo.id) : Promise.resolve([]),
    stillLineOf(criteria) ? stillsOfTodos([todo.id]) : Promise.resolve([]),
    journeys.length > 0 ? redirectsOf(journeys.map((j) => j.id)) : Promise.resolve([]),
    journeys.length > 0 || stillLineOf(criteria) ? letThroughsOf([todo.id]) : Promise.resolve([]),
  ]);
  const lets = new Map(letThroughs.map((l) => [l.line, l]));
  const ids = recordings.map((r) => r.id);
  const accepted = new Map((await acceptancesOfRecordings(journeys.map((j) => j.id), ids)).map((a) => [a.recording, a]));
  const redirected = new Map(redirects.filter((d) => ids.includes(d.recording)).map((d) => [d.recording, d]));
  const owed: Owed[] = [];
  for (const j of named) owed.push(atHead.has(j.ref) ? await journeyOwed(bare, todo.ref, j, head, recordings, accepted, redirected, lets) : await droppedOwed(bare, j, head));
  const still = await stillOwed(todo, repoName, criteria, stills, lets);
  if (still) owed.push(still);
  return { head, owed };
}

/** Whether every line is accepted, or let through (AFK-5870): the landing may go ahead. */
export function allAccepted(a: TodoAccepts): boolean {
  return a.owed.every((o) => o.state === "accepted" || o.state === "let_through");
}

/** The lines let through, as `land` records them on the landing (AFK-5870). */
export function letThroughLines(a: TodoAccepts): LetThroughLine[] {
  return a.owed.flatMap((o) => (o.letThrough ? [o.letThrough] : []));
}

/** Whether a Do waiting on these should be revived: all accepted, or one needs the Do (redirected, failed, changed, dropped, or never recorded). */
export function acceptsSettled(a: TodoAccepts): boolean {
  return allAccepted(a) || a.owed.some((o) => o.state === "redirected" || o.state === "failed" || o.state === "changed" || o.state === "unrecorded" || o.state === "unnamed" || o.state === "dropped");
}

/** The longest a Do's words asking for a let-through may run. */
export const LET_THROUGH_WORDS_MAX = 2000;

/**
 * The Do's ask to let its failed lines through (AFK-5870): taken only where
 * every line not yet accepted or let through ended `failed` at the head,
 * and then each is asked about, with the Do's words on why the failure is
 * outside its branch, and reads `asked` until a person answers. Refused,
 * with why, otherwise. Where every line then stands.
 */
export async function askLetThrough(product: Product, repoName: string, todo: Pick<Todo, "id" | "ref" | "title">, head: string, words: string, sessionId: string | null): Promise<TodoAccepts> {
  const said = words.trim().slice(0, LET_THROUGH_WORDS_MAX);
  if (!said) throw new Error("say why each failure is outside your branch: let_through takes your words");
  const read = await todoAccepts(product, repoName, todo, head);
  const open = read.owed.filter((o) => o.state !== "accepted" && o.state !== "let_through");
  const unfit = open.filter((o) => !((o.state === "failed" || o.state === "asked") && o.sha === head && o.failed));
  if (open.length === 0) throw new Error(`nothing ${todo.ref} owes on ${repoName} at ${short(head)} is failed, so there is nothing to let through`);
  if (unfit.length > 0) {
    throw new Error(`a let-through is asked only once every line not yet accepted failed at ${short(head)}, and these didn't:\n${unfit.map((o) => `- ${o.line}`).join("\n")}`);
  }
  const journeys = new Map((await journeysOnProduct(product.id)).map((j) => [j.ref, j.id]));
  for (const o of open) {
    await askLetThroughRow({ todoId: todo.id, kind: o.kind, journeyId: o.kind === "journey" ? (journeys.get(o.ref) ?? null) : null, line: o.failed!, repoName, sha: head, words: said, sessionId });
  }
  return await todoAccepts(product, repoName, todo, head);
}

/**
 * Queue a recording of each journey the todo owes at the head, and its
 * still, where it named one (`record_journeys`). Those already accepted and
 * unchanged since are left alone. What it queued, then where every line stands.
 */
export async function recordTodo(product: Product, repoName: string, todo: Pick<Todo, "id" | "ref" | "title">, branch: string, head: string): Promise<{ queued: string[]; accepts: TodoAccepts }> {
  const before = await todoAccepts(product, repoName, todo, head);
  const queued: string[] = [];
  const due = before.owed.filter((o) => o.state !== "accepted" && o.state !== "let_through" && o.state !== "unnamed" && o.state !== "dropped" && !(o.state === "pending" && o.sha === head) && !(o.state === "waiting" && o.sha === head));
  const journeys = (await journeysOnProduct(product.id)).filter((j) => due.some((o) => o.kind === "journey" && o.ref === j.ref));
  if (journeys.length > 0) {
    await queueTodoRecordings({ todoId: todo.id, repoName, branch, sha: head, journeyIds: journeys.map((j) => j.id), reason: `${todo.ref} asked for it before landing, at ${short(head)}` });
    queued.push(...journeys.map((j) => j.ref));
  }
  if (due.some((o) => o.kind === "still")) {
    const still = await queueStill({ todoId: todo.id, repoName, branch, sha: head });
    if (still) queued.push(`${todo.ref}'s still`);
  }
  return { queued, accepts: await todoAccepts(product, repoName, todo, head) };
}

/** One accepted journey that main changed since its recording: why, a line each, and the commits on main that did. */
export interface StaleJourney {
  ref: string;
  title: string;
  /** The commit its accepted recording ran at. */
  sha: string;
  lines: string[];
  /** The journey's own files main changed: its test, or `.afk/journeys.yaml` for its entry. */
  files: string[];
  commits: { sha: string; subject: string; todo: string | null }[];
}

/** Commits from `from` to `to` in `repo`, touching `paths` where given, each with the todo its trailer names. */
async function commitsOn(repo: string, from: string, to: string, paths: string[] = []): Promise<{ sha: string; subject: string; todo: string | null }[]> {
  const out = await git(repo, ["log", `--format=%H%x09${AFK_TODO_FORMAT}%x09%s`, `${from}..${to}`, ...(paths.length ? ["--", ...paths] : [])]);
  return (out ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, todos, ...subject] = line.split("\t");
      return { sha, subject: subject.join("\t"), todo: todoOfTrailer(todos) };
    });
}

/** How each journey's test and entry differ from one commit to another, by content alone; null where that can't be read. */
async function changedFrom(repo: string, from: string, to: string): Promise<Map<string, JourneyReason[]> | null> {
  if (from === to) return new Map();
  const [before, after, diff] = await Promise.all([declarationsAt(repo, from), declarationsAt(repo, to), git(repo, ["diff", "--name-only", from, to])]);
  if (before.state === "unread" || after.state === "unread" || diff === null) return null;
  return journeyChanges({ before: declaredIn(before), after: declaredIn(after), paths: diff.split("\n").filter(Boolean), named: [] });
}

/**
 * The accepted journeys main changed since their recordings (AFK-5509):
 * read in `repo` (the bare, or the lander's clone, which fetches a
 * recording's commit and the head from `bare` where it lacks them) against
 * `mainSha`, the commit the landing goes onto. Only the commits on main
 * that `accepts.head`, the head `todoAccepts` read, lacks are counted
 * (AFK-8020): what the head already carries is that reading's, from the
 * recording to the head, so a rebase onto main ends this refusal and
 * record_journeys reads what it brought in, however often main moves after.
 * A change by the todo's own earlier landing counts as main's like any
 * other, but the todo naming the journey doesn't. A change to its test or
 * entry counts only where main's still differs from the recording's, as
 * record_journeys reads it, so the todo's own landing rebased onto main
 * leaves a second landing alone (AFK-6432). What can't be read is stale
 * too, so the Do records again where it can be.
 */
export async function staleOnMain(repo: string, bare: string, todo: Pick<Todo, "ref">, accepts: TodoAccepts, mainSha: string): Promise<StaleJourney[]> {
  const out: StaleJourney[] = [];
  const fetched = async (sha: string) => {
    if ((await git(repo, ["cat-file", "-e", `${sha}^{commit}`])) === null && repo !== bare) await git(repo, ["fetch", "--quiet", "--no-tags", bare, sha]);
  };
  let base: string | undefined;
  for (const o of accepts.owed) {
    if (o.kind !== "journey" || o.state !== "accepted" || !o.sha) continue;
    const at = o.sha;
    await fetched(at);
    if (base === undefined) {
      await fetched(accepts.head);
      base = (await git(repo, ["merge-base", accepts.head, mainSha]))?.trim() ?? "";
    }
    if (!base) {
      out.push({ ref: o.ref, title: o.title, sha: at, lines: [`what main changed since ${short(accepts.head)} couldn't be read`], files: [], commits: [] });
      continue;
    }
    const range = await rangeChanges(repo, base, mainSha);
    const fromAt = await changedFrom(repo, at, mainSha);
    const differs = (r: JourneyReason) =>
      fromAt === null || (fromAt.get(o.ref) ?? []).some((d) => (r.kind === "test" ? d.kind === "test" && d.file === r.file : d.kind === "entry"));
    const reasons: JourneyReason[] = (range.changes.get(o.ref) ?? []).filter((r) => (r.kind === "named" ? r.todo !== todo.ref : r.kind === "test" || r.kind === "entry" ? differs(r) : true));
    const unread = fromAt === null ? [...range.unread, `what differs from ${short(at)} to ${short(mainSha)} couldn't be read`] : range.unread;
    if (reasons.length === 0 && unread.length === 0) continue;
    const commits: StaleJourney["commits"] = [];
    const files = [...new Set(reasons.flatMap((r) => (r.kind === "test" ? [r.file] : r.kind === "entry" ? [JOURNEYS_PATH] : [])))];
    const add = (cs: StaleJourney["commits"]) => cs.forEach((c) => commits.some((x) => x.sha === c.sha) || commits.push(c));
    for (const r of reasons) {
      if (r.kind === "test") add(await commitsOn(repo, base, mainSha, [r.file]));
      else if (r.kind === "entry") add(await commitsOn(repo, base, mainSha, [JOURNEYS_PATH]));
      else if (r.kind === "named") add((await commitsOn(repo, base, mainSha)).filter((c) => c.todo === r.todo));
    }
    out.push({ ref: o.ref, title: o.title, sha: at, lines: [...reasons.map(reasonLine), ...unread], files, commits });
  }
  return out;
}

/**
 * The recordings whose Accepts a landing of `branch` carries to the commit
 * it landed (AFK-5509), read in `bare` against `before`, main just before
 * it landed. Only a recording of that branch is carried, and only once: a
 * landing of the todo from another branch never ran it, and a later one
 * doesn't move it (AFK-7032). Nor is one carried where anything naming its
 * journey reached main between the recording's merge base with `before`
 * and `before`, the todo's own earlier landings counted, or where that
 * can't be read: main's recording after the landing covers it instead.
 */
export async function carriedRecordings(bare: string, todo: Pick<Todo, "id">, accepts: TodoAccepts, branch: string, before: string): Promise<string[]> {
  const counted = accepts.owed.filter((o) => o.kind === "journey" && o.state === "accepted" && o.recording);
  if (counted.length === 0) return [];
  const recordings = new Map((await todoRecordingsOf(todo.id)).map((r) => [r.id, r]));
  const out: string[] = [];
  for (const o of counted) {
    const r = recordings.get(o.recording!);
    if (!r?.sha || r.branch !== branch || r.landedSha) continue;
    const base = (await git(bare, ["merge-base", r.sha, before]))?.trim();
    if (!base) continue;
    const range = await rangeChanges(bare, base, before);
    if (range.unread.length === 0 && (range.changes.get(o.ref) ?? []).length === 0) out.push(r.id);
  }
  return out;
}
