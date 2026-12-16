import { listDeliveryChains } from "./store/bound/chains";
import { listDeliveries, listDeliveryTargets } from "./store/bound/deliveries";
import { listUpkeepScores, recordUpkeepScores } from "./store/bound/delivery-lead";
import { failedRecordingsSince, recordingsOf } from "./store/bound/journey-recordings";
import { claimRoundFix, unclaimRoundFix } from "./store/bound/journey-replays";
import { lastLandedOf } from "./store/bound/landings";
import { journeysByRefs, recorderTodoByLine, recordingFixesUnmarked, recordingFixTodos, replayFixTodos, repoRecordingFixTodo, todosNamingJourneys } from "./store/bound/journeys";
import { getProduct, getTodo, listProducts, setTodoAcceptance, todoPrefixFor } from "./store/bound/products";
import { setUpkeepPosition } from "./store/bound/roadmap";
import { appendTodoBody, createTodo, setTodoState } from "./store/bound/todo-writes";
import { BY_PLATFORM } from "./domain/todos";
import type { Delivery } from "./domain/declared-tools";
import { recordingFixLine, type Journey } from "./domain/journeys";
import type { Product } from "./domain/products";
import type { StagingStep } from "./delivery/staging";
import { descendsIn } from "./delivery/staging";
import type { Round } from "./delivery/rounds";
import { commitsBetween } from "./delivery/verdicts";
import { bareRepoPath } from "./git-remote";
import { workOffMain } from "./close-on-main";
import { afkFaultOf, afkFaultsLine, AFK_FAULTS_MARK, faultFailureLine, faultFiling, faultLine, type AfkFault } from "./journey-faults";
import { journeysNamed } from "./journey-lines";
import { isPlatformProduct } from "./history/reach";
import {
  heldPassLine,
  passedLine,
  recordedLine,
  recordingFixFiling,
  recordingFixRefs,
  recordingHoldOf,
  recordingLine,
  replayFixFiling,
  replayHoldOf,
  repoFixLine,
  roundLine,
  roundMarks,
  stagingFixLine,
  withJourney,
  type FixHold,
  type RoundFailure,
  utcMinute,
  errorWords,
} from "./journey-fixes";
import { log } from "./log";

/**
 * A failed journey's fix todo, kept by the journey recorder (AFK-7101): the
 * store's side of `journey-fixes.ts`. Each is upkeep (Plan keeps it out of
 * the journey's item), at the tier its failure holds, and closes itself.
 *
 * - **A round's refusal** on a staging step (`settleRoundFix`): the step's
 *   one open replay fix todo takes the round's dated line, or one is filed.
 *   A round in which every journey passes closes every open one as done,
 *   but one a Do on it holds work off main for (AFK-14238): that one takes
 *   the round's dated line and stays open for its Do to land and close.
 *   Called from the rounds' tick and as an attempt ends, so each round is
 *   settled once, under a claim on the attempt that ended it.
 * - **A recording of main that failed** (`keepRecordingFix`): the repo's one
 *   open recording fix todo takes its dated line, naming the journey where
 *   it didn't yet. Once every journey it names has recorded again
 *   (`closeRecordingFix`), it closes as done.
 * - **Tier 1** is scored by the recorder itself, with no session as scorer,
 *   and put first in upkeep's order (`frontTierOne`), so it starts while
 *   usage is paced; the Delivery lead may order it otherwise later. Tier 3
 *   is left for the lead to score.
 */

/** The closer a fix todo the recorder closed records. */
export const FIX_CLOSER = "journey recorder";

/** Score a fix todo tier 1 and put it first in upkeep's order, unless it is scored tier 1 already. */
export async function frontTierOne(productId: string, todoId: string): Promise<boolean> {
  if ((await listUpkeepScores(productId)).some((s) => s.todoId === todoId && s.tier === 1)) return false;
  await recordUpkeepScores(productId, null, [{ todoId, tier: 1, likelihood: "certain", belowFloorSince: null }]);
  await setUpkeepPosition(BY_PLATFORM, todoId, "front");
  return true;
}

/** File a fix todo as the recorder files one, at its tier. */
async function fileFix(product: Product, filing: { title: string; body: string; criteria: string }, hold: FixHold): Promise<string> {
  const todo = await createTodo(product.id, filing.title, { creator: "agent", part: "journey_recorder" }, filing.body);
  await setTodoAcceptance(BY_PLATFORM, todo.id, filing.criteria);
  if (hold.tier === 1) await frontTierOne(product.id, todo.id);
  return todo.ref;
}

/** Each journey with a failure at a step in the round, the one that refused it among them. */
function failuresOf(round: Round): RoundFailure[] {
  return round.journeys.flatMap(({ journey, at }) => {
    const failed = at.attempts.filter((a) => a.state === "failed" && !a.lost);
    const last = failed.at(-1);
    return last ? [{ ref: journey.ref, refused: at.state === "refused", failedStep: last.failedStep, error: last.error }] : [];
  });
}

/**
 * The open todos whose criteria, or their epic's, name one of `refs` and
 * that landed between the version the step after staging runs and the
 * candidate: the work already on the fix. Where that step runs the
 * candidate or past it, or has run nothing, the range starts at staging's
 * delivery before the candidate.
 */
export async function workOnFix(product: Product, step: Pick<StagingStep, "chain" | "staging" | "next">, candidate: Pick<Delivery, "version">, refs: string[]): Promise<string[]> {
  if (refs.length === 0) return [];
  const descends = descendsIn(product, step.chain);
  let from = step.next ? ((await listDeliveries(product.id, { target: step.next, state: "delivered", limit: 1 }))[0]?.version ?? null) : null;
  if (from && (await descends(candidate.version, from))) from = null;
  from ??= (await listDeliveries(product.id, { target: step.staging.name, state: "delivered", notVersion: candidate.version, limit: 1 }))[0]?.version ?? null;
  if (!from) return [];
  const landed = new Set((await commitsBetween(bareRepoPath(product.slug, step.chain.repo), from, candidate.version, 1000)).map((c) => c.todo).filter(Boolean));
  return (await todosNamingJourneys(product.id, refs)).filter((t) => t.open && landed.has(t.ref) && journeysNamed(t.criteria, refs).length > 0).map((t) => t.ref);
}

/** The attempt that ended a round, the newest to end (by id where two ended together): where its fix todo's settling is claimed. */
function endingAttempt(round: Round): string | null {
  const ends = round.journeys.flatMap(({ at }) => at.attempts).filter((a) => a.endedAt);
  ends.sort((a, b) => Date.parse(b.endedAt!) - Date.parse(a.endedAt!) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return ends[0]?.id ?? null;
}

/**
 * Settle a staging step's fix todo by the candidate's newest ended round,
 * once: a refused one adds its dated line to the step's open fix todo, or
 * files one; a passed one closes each open one filed before it ended,
 * unless a Do on it holds work off main (`heldOffMain`). The
 * tick and the attempt that ended the round both call it, so the claim on
 * that attempt (`fix_settled_at`) is taken first, and put back where the
 * write failed. The ref written, or null where nothing was.
 */
export async function settleRoundFix(product: Product, step: Pick<StagingStep, "chain" | "staging" | "next">, candidate: Pick<Delivery, "version">, rounds: readonly Round[], now = new Date()): Promise<string | null> {
  const round = [...rounds].reverse().find((r) => r.state !== "running");
  if (!round || (round.state !== "refused" && round.state !== "passed")) return null;
  const ending = endingAttempt(round);
  const at = now.toISOString();
  if (!ending || !(await claimRoundFix(ending, at))) return null;
  try {
    return await settleClaimed(product, step, candidate, round, now);
  } catch (e) {
    await unclaimRoundFix(ending, at);
    throw e;
  }
}

async function settleClaimed(product: Product, step: Pick<StagingStep, "chain" | "staging" | "next">, candidate: Pick<Delivery, "version">, round: Round, now: Date): Promise<string | null> {
  const staging = step.staging.name;
  const open = await replayFixTodos(product.id, stagingFixLine(staging), `on ${staging} at \``);
  if (round.state === "passed") return await settlePassed(product, open, round, { staging, sha: candidate.version, now });
  // A per-journey fix todo from before AFK-7101 may already say this round.
  const marks = roundMarks(staging, candidate.version, round.round);
  if (open.some((t) => marks.some((m) => t.body.includes(m)))) return null;
  const failures = failuresOf(round);
  const refs = failures.map((f) => f.ref);
  const hold = replayHoldOf(step.chain, staging);
  const onIt = await workOnFix(product, step, candidate, refs).catch((e) => {
    log.warn("journeys", `the work already on ${staging}'s refusal wasn't read`, e);
    return [] as string[];
  });
  const line = roundLine(now, { staging, sha: candidate.version, round: round.round, hold, failures, onIt });
  const [kept] = open;
  if (kept) {
    await appendTodoBody(BY_PLATFORM, kept.id, line);
    const criteria = refs.reduce((c, ref) => withJourney(c, ref), kept.criteria ?? "");
    if (criteria !== kept.criteria) await setTodoAcceptance(BY_PLATFORM, kept.id, criteria);
    if (hold.tier === 1) await frontTierOne(product.id, kept.id);
    log.info("journeys", `round ${round.round} on ${staging} refused ${candidate.version.slice(0, 7)}: ${kept.ref} keeps the fix`);
    return kept.ref;
  }
  const refused = failures.find((f) => f.refused) ?? failures[0];
  if (!refused) return null;
  const journey = (await journeysByRefs([refused.ref])).get(refused.ref);
  const { prefix } = await todoPrefixFor(product.id);
  const filing = replayFixFiling({ staging, journey: { ref: refused.ref, title: journey?.title ?? refused.ref }, hold, line, prefix });
  const ref = await fileFix(product, { ...filing, criteria: refs.reduce((c, r) => withJourney(c, r), filing.criteria) }, hold);
  log.info("journeys", `round ${round.round} on ${staging} refused ${candidate.version.slice(0, 7)} at tier ${hold.tier}: ${ref} keeps the fix`);
  return ref;
}

/**
 * A passing round's settling: each open fix todo filed before it ended
 * closes as done, but one a Do holds work off main for (`heldOffMain`),
 * which takes the round's dated line and stays open. The first ref written.
 */
async function settlePassed(product: Product, open: readonly { id: string; ref: string; createdAt: string }[], round: Round, at: { staging: string; sha: string; now: Date }): Promise<string | null> {
  const { staging, sha, now } = at;
  const ended = Date.parse(round.endedAt ?? "");
  const closing = open.filter((t) => Date.parse(t.createdAt) < ended);
  for (const t of closing) {
    const off = await heldOffMain(product, t);
    if (off.length > 0) {
      await appendTodoBody(BY_PLATFORM, t.id, heldPassLine(now, { staging, sha, round: round.round, off }));
      log.info("journeys", `round ${round.round} on ${staging} passed every journey against ${sha.slice(0, 7)}: ${t.ref} stays open, its Do's work off main`);
      continue;
    }
    await appendTodoBody(BY_PLATFORM, t.id, passedLine(now, staging, sha, round.round));
    await setTodoState(BY_PLATFORM, t.id, "closed", "done", FIX_CLOSER);
    log.info("journeys", `round ${round.round} on ${staging} passed every journey against ${sha.slice(0, 7)}: ${t.ref} closes as done`);
  }
  return closing[0]?.ref ?? null;
}

/**
 * What of a fix todo's namespace is off main while a Do is on it (AFK-14238):
 * on Activity, so a Do is live or parked there, read as close_todo reads a
 * Do's work. A todo nobody is on runs no git, and holds nothing.
 */
async function heldOffMain(product: Product, t: { id: string; ref: string }) {
  if (!(await getTodo(t.id))?.onActivityAt) return [];
  return await workOffMain(product, t.ref, (repo) => lastLandedOf(product.id, repo, t.ref));
}

/** What a failed recording of main holds, read from the product's chains. */
async function recordingHold(productId: string): Promise<FixHold> {
  const [chains, targets] = await Promise.all([listDeliveryChains(productId), listDeliveryTargets(productId)]);
  return recordingHoldOf(chains, targets);
}

/**
 * Keep the repo's one open fix todo for main's recordings (AFK-1861,
 * AFK-7101): a dated line on the one naming this journey, or on the repo's,
 * which then names it too, or a new one. The ref kept.
 */
export async function keepRecordingFix(product: Product, journey: Pick<Journey, "ref" | "title">, rec: { repo: string; sha: string; failedStep: string | null; error: string }, now = new Date()): Promise<string> {
  const line = recordingLine(now, { ref: journey.ref, sha: rec.sha, failedStep: rec.failedStep, error: rec.error });
  const hold = await recordingHold(product.id);
  // Found as journeys-accepted finds it, to name it (AFK-5906).
  const [named] = await recordingFixTodos(product.id, [journey.ref]);
  if (named) {
    await appendTodoBody(BY_PLATFORM, named.id, line);
    if (hold.tier === 1) await frontTierOne(product.id, named.id);
    return named.ref;
  }
  const repos = await repoRecordingFixTodo(product.id, repoFixLine(rec.repo), rec.repo);
  if (repos) {
    await appendTodoBody(BY_PLATFORM, repos.id, `${recordingFixLine(journey.ref)}\n${line}`);
    await setTodoAcceptance(BY_PLATFORM, repos.id, withJourney(repos.criteria, journey.ref));
    if (hold.tier === 1) await frontTierOne(product.id, repos.id);
    return repos.ref;
  }
  const { prefix } = await todoPrefixFor(product.id);
  return await fileFix(product, recordingFixFiling({ repo: rec.repo, journey, hold, line, prefix }), hold);
}

/**
 * Once a journey has recorded on main again, close its open recording fix
 * todo where every journey it names has: its newest recording of main that
 * ended is recorded, or it is gone. The ref closed, or null.
 */
export async function closeRecordingFix(product: Product, ref: string, now = new Date()): Promise<string | null> {
  const [fix] = await recordingFixTodos(product.id, [ref]);
  if (!fix) return null;
  const todo = await getTodo(fix.id);
  if (todo?.state !== "open") return null;
  const refs = recordingFixRefs(todo.body);
  const journeys = await journeysByRefs(refs);
  for (const r of refs) {
    const j = journeys.get(r);
    if (!j || j.state === "retired") continue;
    const ended = (await recordingsOf(j.id, 10)).find((x) => x.state === "recorded" || x.state === "failed");
    if (ended?.state !== "recorded") return null;
  }
  await appendTodoBody(BY_PLATFORM, fix.id, recordedLine(now, refs));
  await setTodoState(BY_PLATFORM, fix.id, "closed", "done", FIX_CLOSER);
  log.info("journeys", `${refs.join(", ")} recorded again: ${fix.ref} closes as done`);
  return fix.ref;
}


/**
 * Where a failed recording of main goes (AFK-5912): one whose cause is
 * afk's own (`afkFaultOf`) to afk's own todo for that cause, never the
 * recorded product's list; any other to the repo's fix todo, as before.
 * The ref kept, null where afk's own product isn't on this installation,
 * and the cause where it was afk's.
 */
export async function keepMainFailure(
  product: Product,
  journey: Pick<Journey, "ref" | "title">,
  rec: { recording: string; repo: string; sha: string; failedStep: string | null; error: string },
  now = new Date(),
): Promise<{ ref: string | null; fault: AfkFault | null }> {
  const fault = afkFaultOf(rec.error);
  if (!fault) return { ref: await keepRecordingFix(product, journey, rec, now), fault: null };
  return { ref: await keepAfkFault(product, journey, { ...rec, fault }, now), fault };
}

/** afk's own one open todo for a cause takes the failure's dated line, or is filed; null where this installation has no afk product to file it on. */
async function keepAfkFault(product: Product, journey: Pick<Journey, "ref">, rec: { recording: string; repo: string; sha: string; error: string; fault: AfkFault }, now: Date): Promise<string | null> {
  // afk's own product, as `afkOf` finds it, read here rather than imported:
  // `afkOf` sits in route-timings.ts, the server's request hooks, which the recorder has no need to load.
  const afk = isPlatformProduct(product) ? product : ((await listProducts("active")).find((p) => isPlatformProduct(p)) ?? null);
  if (!afk) {
    log.warn("journeys", `a recording failed in afk's own steps (${rec.fault}), and this installation has no afk product to keep it on: recording ${rec.recording}`);
    return null;
  }
  const own = isPlatformProduct(product) ? { ref: journey.ref, sha: rec.sha } : null;
  const line = faultFailureLine(now, { fault: rec.fault, recording: rec.recording, error: rec.error, own, names: [product.slug ?? "", product.name, rec.repo] });
  // Tiered by what the recorded product's chains hold, worded without its targets.
  const { tier } = await recordingHold(product.id);
  const kept = await recorderTodoByLine(afk.id, faultLine(rec.fault));
  if (kept) {
    await appendTodoBody(BY_PLATFORM, kept.id, line);
    if (tier === 1) await frontTierOne(afk.id, kept.id);
    return kept.ref;
  }
  const filing = faultFiling(rec.fault, tier, line, (await todoPrefixFor(afk.id)).prefix);
  const todo = await createTodo(afk.id, filing.title, { creator: "agent", part: "journey_recorder" }, filing.body);
  await setTodoAcceptance(BY_PLATFORM, todo.id, filing.criteria);
  if (tier === 1) await frontTierOne(afk.id, todo.id);
  return todo.ref;
}

/** A fix todo's dated failure line, as `recordingLine` writes it, or with no journey ref, as lines were kept before AFK-7101. */
const FAILURE_LINE = /^- \d{4}-\d\d-\d\d \d\d:\d\d UTC: (?:\S+ )?at `[0-9a-f]{12}`/;

/** Fix todos read and found to hold none of afk's faults, by id, with their body's length then. */
const heldNone = new Map<string, number>();

/** Whether a failure line is the one kept for a journey's recording: its sha and its error's words, at the minute it ended or one of the two after. */
function keptAs(line: string, ref: string, r: { sha: string; endedAt: string; error: string | null }): boolean {
  const at = Date.parse(r.endedAt);
  if (!line.endsWith(`: ${errorWords(r.error)}`)) return false;
  const sha = `at \`${r.sha.slice(0, 12)}\``;
  return [0, 1, 2].some((m) => {
    const minute = `- ${utcMinute(new Date(at + m * 60_000))}: `;
    return line.startsWith(`${minute}${ref} ${sha}`) || line.startsWith(`${minute}${sha}`);
  });
}

/**
 * The platform's line on each open recording fix todo of a product other
 * than afk that holds a failure of afk's own (AFK-5912), kept before afk's
 * faults went to its own list: when each was, its cause and what mends it.
 * Only failures the todo holds count: a failed recording of main is read
 * as the todo's only where a dated line of its body names its sha and
 * error at the minute it ended or just after, and its journey where the
 * line names one: `recordingLine` writes the ref since AFK-7101, and the
 * lines kept before it, one journey to a todo, name none. A fault of
 * afk's since, kept on afk's own list, has no such line, so it never
 * reaches a product's todo. Where every failure the
 * todo holds was afk's, it then closes: as done where each journey it
 * names has recorded again (`closeRecordingFix`), else as won't do.
 * Written once: the line carries `AFK_FAULTS_MARK`. The refs marked.
 */
export async function markAfkFaults(now = new Date()): Promise<string[]> {
  const marked: string[] = [];
  for (const fix of await recordingFixesUnmarked(AFK_FAULTS_MARK)) {
    // Read again only once a line is added, so a todo of the product's own failures costs one read a line.
    if (heldNone.get(fix.id) === fix.body.length) continue;
    const product = await getProduct(fix.productId);
    if (!product || isPlatformProduct(product)) continue;
    const refs = recordingFixRefs(fix.body);
    const journeys = [...(await journeysByRefs(refs)).values()];
    const lines = fix.body.split("\n").filter((l) => FAILURE_LINE.test(l));
    const held = new Set<string>();
    // A failure ends its recording just before it files or adds its line.
    const since = Date.parse(fix.createdAt) - 60_000;
    // Each failure since the fix was filed, asked for alone, however many recordings came between (AFK-8983).
    const afk = (await Promise.all(journeys.map(async (j) => (await failedRecordingsSince(j.id, new Date(since).toISOString())).map((r) => ({ r, ref: j.ref })))))
      .flat()
      .filter(({ r }) => r.endedAt && r.sha)
      .sort((a, b) => Date.parse(a.r.endedAt!) - Date.parse(b.r.endedAt!))
      .flatMap(({ r, ref }) => {
        const fault = afkFaultOf(r.error);
        const line = fault ? lines.find((l) => !held.has(l) && keptAs(l, ref, { sha: r.sha!, endedAt: r.endedAt!, error: r.error })) : undefined;
        if (!fault || !line) return [];
        held.add(line);
        return [{ endedAt: r.endedAt!, fault, error: r.error ?? "" }];
      });
    if (afk.length === 0) {
      heldNone.set(fix.id, fix.body.length);
      continue;
    }
    const all = afk.length === lines.length;
    await appendTodoBody(BY_PLATFORM, fix.id, afkFaultsLine(now, afk, all));
    marked.push(fix.ref);
    log.info("journeys", `${fix.ref} held ${afk.length} of afk's own recording failures: marked${all ? ", and closed" : ""}`);
    if (!all) continue;
    const [first] = refs;
    if (first && (await closeRecordingFix(product, first, now))) continue;
    await setTodoState(BY_PLATFORM, fix.id, "closed", "wont_do", FIX_CLOSER);
  }
  return marked;
}
