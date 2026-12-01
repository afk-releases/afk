import { branchLandings, checkRunTails, checkRunsForLandings, landingsForBoard, titlesInProduct } from "./store/bound/landings";
import { landingRepoWindows } from "./store/bound/line-speed";
import { getVerification } from "./store/bound/verifications";
import type { CheckRun, Landing, LandingOnCard, LandingView } from "./domain/chrome-status";
import type { Product } from "./domain/products";
import type { ListedTodo } from "./domain/todos";
import { landingGraphSteps, pickOutput, runOf, stepsDone, timeLeft, withLiveSince } from "./landing-graph";
import { usualTimes } from "./landing-usual";
import { landingsByRepoIn, type RepoLandingFigure } from "./line-speed";
import { currentRules } from "./redaction-rules";
import { redactValue } from "./redaction";
import { doingOf, placeIn, startsIn } from "./landing-words";
import { pullCard, pullGroup, pullPick, pullShown, pullView } from "./pull-landing";
import { pullOf } from "./pull-requests/record";

/**
 * What Activity reads of a landing (AFK-2291, L3 of AFK-2275's plan): the
 * board's cards whose Do sleeps on one, and one landing by its id, which its
 * page and Activity's right-hand region read (AFK-4951, AFK-4953). What they
 * say is `landing-words.ts`'s and `landing-page-words.ts`'s; this reads the
 * rows.
 *
 * The board reads every card's landing in at most three statements however
 * many cards it has (Quality register Q3), as `waitChainsFor` reads chains:
 * the landings its cards wait on with every landing in flight, the running
 * ones' checks, and their repos' week figures. The week is line speed's
 * (`landingsByRepoIn`, AFK-2559), so a queued landing's start and Speed count the same
 * landings. A landing's own
 * read is polled only while it is shown, so the board never carries a check's output.
 */

type BoardLanding = Landing & { paths: string[]; diff: string };

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const keyOf = (l: { productId: string; repoName: string }) => `${l.productId}/${l.repoName}`;

/**
 * Each of these repos' landings that ended in the trailing week, keyed
 * `<product id>/<repo>`: line speed's figure, in one statement whatever the
 * repos. A repo with no landing that ended in the week has none.
 */
async function weeksOf(repos: { productId: string; repoName: string }[], now: number): Promise<Map<string, RepoLandingFigure>> {
  if (repos.length === 0) return new Map();
  const productIds = [...new Set(repos.map((r) => r.productId))];
  const names = new Set(repos.map((r) => r.repoName));
  const scope = { productIds, repo: names.size === 1 ? [...names][0] : null };
  const [week] = await landingsByRepoIn({ landingRepoWindows }, [{ from: new Date(now - WEEK_MS), to: new Date(now) }], scope);
  const wanted = new Set(repos.map(keyOf));
  return new Map((week ?? []).filter((f) => wanted.has(`${f.productId}/${f.repo}`)).map((f) => [`${f.productId}/${f.repo}`, f]));
}

/**
 * Its repo's landings in flight: the running ones first, in their train's
 * order, the head first (AFK-4435), which is the order they started in;
 * then the queue's order, first asked, first served, a re-ask after a
 * conflict in its old place (AFK-5118).
 */
function queueOf(landing: Landing, rows: BoardLanding[]): BoardLanding[] {
  const mine = rows.filter((r) => keyOf(r) === keyOf(landing));
  const running = mine.filter((r) => r.state === "running").sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  return [...running, ...mine.filter((r) => r.state === "queued")];
}

/** A landing as its card carries it, from the board's rows. */
function onCard(landing: Landing, rows: BoardLanding[], runs: CheckRun[], week: RepoLandingFigure | null, product: Product | null, now: number): LandingOnCard {
  const queue = queueOf(landing, rows);
  const running = queue.find((r) => r.state === "running") ?? null;
  const train = queue.filter((r) => r.state === "running").length;
  const at = queue.findIndex((r) => r.id === landing.id);
  // Its place counts the queue alone (AFK-4435): however deep the train, the first queued is next, as its card marks it.
  const ahead = placeIn(queue, landing.id);
  const queuedAhead = landing.state === "queued" && at >= 0 ? queue.slice(0, at).filter((r) => r.state === "queued").length : 0;
  const { doing, since } = doingOf(landing, runs.filter((r) => r.landingId === landing.id));
  const restart = (landing.result?.restart ?? null) as { state?: LandingOnCard["restart"] } | null;
  return {
    id: landing.id,
    repo: landing.repoName,
    state: landing.state,
    ahead,
    train: landing.state === "running" && at >= 0 ? at : null,
    startsInMs:
      landing.state === "queued"
        ? startsIn({
            runningFor: running?.startedAt ? now - Date.parse(running.startedAt) : null,
            queuedAhead,
            medianRun: week?.runMs ?? null,
            running: train,
          })
        : null,
    doing,
    doingSince: since,
    landed: landing.state === "landed" ? landing.landedSha : null,
    restart: restart?.state ?? null,
    pull: pullCard(landing),
  };
}

/**
 * Each card's landing, by todo id: an open todo whose Do sleeps on its
 * landing, or on one that has just ended, until the Do wakes and its wait
 * goes. A landing whose row has gone is absent.
 */
export async function landingsOnBoard(todos: ListedTodo[], productOf: (id: string) => Product | null, now = Date.now()): Promise<Map<string, LandingOnCard>> {
  const out = new Map<string, LandingOnCard>();
  const waiting = todos.flatMap((t) => (t.state === "open" && t.waitOn?.kind === "landing" ? [{ todo: t, id: t.waitOn.landingId }] : []));
  if (waiting.length === 0) return out;
  const rows = await landingsForBoard(waiting.map((w) => w.id));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const theirs = waiting.flatMap((w) => byId.get(w.id) ?? []);
  const repos = [...new Map(theirs.map((l) => [keyOf(l), { productId: l.productId, repoName: l.repoName }])).values()];
  const runningIds = rows.filter((r) => r.state === "running" && repos.some((k) => keyOf(k) === keyOf(r))).map((r) => r.id);
  const [runs, weeks] = await Promise.all([checkRunsForLandings(runningIds), weeksOf(repos, now)]);
  for (const { todo, id } of waiting) {
    const landing = byId.get(id);
    if (landing) out.set(todo.id, onCard(landing, rows, runs, weeks.get(keyOf(landing)) ?? null, productOf(landing.productId), now));
  }
  return out;
}

/** A check's output as the browser may see it: afk's current redaction rules, applied on read (AFK-994). */
async function redacted(text: string): Promise<string> {
  return redactValue(text, await currentRules()).value;
}

/** Where a repo pushes, as a landing's steps name it. */
function pushToOf(product: Product | null, repoName: string): string {
  const remote = product?.repos.find((r) => r.name === repoName)?.remoteUrl ?? "";
  return /github\.com/.test(remote) ? "GitHub" : "the git of record";
}

/**
 * One landing by its id, in any state and whatever became of its Do
 * (AFK-4951): `GET /api/landings/[id]`, the page's read. Its head, the
 * landings ahead of it while queued, its steps as `landing-graph.ts` draws
 * them, how many are done and about how long is left, and the output of the
 * step `asked` names or else the one the page opens first, redacted on
 * read. Titles are read among the landing's own product's todos alone, so
 * its answer holds only what its gate checked. A look costs the same
 * statements however many landings, steps or checks there are (Q3): the
 * landing with every one in flight, its runs, the running output's tail,
 * its Verify, the titles, and the repo's week while it queues; the usual
 * times are kept a minute (`landing-usual.ts`). On a repo that lands
 * through pull requests, one more reads the branch's rows, and the rows of
 * its pull request read as one landing, the newest driving the steps
 * (`pull-landing.ts`, AFK-10415). Null where no landing has the id.
 */
export async function landingView(id: string, productOf: (productId: string) => Promise<Product | null>, asked: string | null = null, now = Date.now()): Promise<LandingView | null> {
  const rows = await landingsForBoard([id]);
  const opened = rows.find((r) => r.id === id);
  if (!opened) return null;
  const product = await productOf(opened.productId);
  // A landing through a pull request (AFK-10415): its pull request's rows read as one landing, the newest driving the page.
  const throughPulls = !!product?.repos.find((r) => r.name === opened.repoName)?.pullRequests || pullOf(opened.result) !== null;
  const group = throughPulls ? pullGroup(await branchLandings(opened.productId, opened.repoName, opened.ref, opened.branch), id) : null;
  const landing = group && group.live.id !== id ? (rows.find((r) => r.id === group.live.id) ?? { ...group.live, paths: [], diff: "" }) : opened;
  const pull = group ? redactValue(pullView(group), await currentRules()).value : null;
  const queue = queueOf(landing, rows);
  const at = queue.findIndex((r) => r.id === landing.id);
  const ahead = landing.state === "queued" && at > 0 ? queue.slice(0, at) : [];
  const [runs, usual, verification, titles, weeks] = await Promise.all([
    (async () => (landing.state === "queued" ? ([] as CheckRun[]) : await checkRunsForLandings([landing.id])))(),
    usualTimes(landing.productId, landing.repoName, now),
    (async () => (landing.verificationId ? await getVerification(landing.verificationId) : null))(),
    titlesInProduct(landing.productId, [landing.ref, ...ahead.map((r) => r.ref)], landing.id),
    (async () => (landing.state === "queued" ? await weeksOf([landing], now) : new Map<string, RepoLandingFigure>()))(),
  ]);
  const steps = landingGraphSteps({ landing, runs, usual, pushTo: pushToOf(product, landing.repoName), now, pull: throughPulls ? { view: pull } : null });
  const shown = (asked && steps.some((s) => s.id === asked) ? asked : pull ? pullPick(landing.state, pull, steps) : null) ?? pickOutput(landing, steps, runs, asked);
  const run = shown ? runOf({ id: shown }, landing, runs) : null;
  const live = run?.state === "running" ? ((await checkRunTails([run.id])).get(run.id)?.output ?? null) : null;
  const text = run ? (run.state === "running" ? live : run.output) : null;
  const result = landing.result ?? {};
  const conflict = (result.conflict ?? null) as { files?: string[]; met?: { sha: string; subject: string; todo: string | null }[] } | null;
  const { done, total } = stepsDone(steps);
  return {
    id: landing.id,
    productId: landing.productId,
    state: landing.state,
    repo: landing.repoName,
    ref: landing.ref,
    title: titles.get(landing.ref)?.title ?? null,
    doSleeps: titles.get(landing.ref)?.sleeps ?? false,
    branch: `s/${landing.ref}/${landing.branch}`,
    headSha: landing.headSha,
    createdAt: landing.createdAt,
    startedAt: landing.startedAt,
    endedAt: landing.endedAt,
    landedSha: landing.landedSha,
    verifyRound: verification?.state === "passed" ? verification.round : null,
    queue:
      landing.state === "queued"
        ? {
            ahead: ahead.map((r) => ({ id: r.id, ref: r.ref, title: titles.get(r.ref)?.title ?? null, state: r.state })),
            startsInMs: onCard(landing, rows, [], weeks.get(keyOf(landing)) ?? null, product, now).startsInMs,
          }
        : null,
    done,
    total,
    leftMs: timeLeft(landing, steps, now),
    waitingForRoom: steps.filter((s) => s.state === "room").length,
    steps: withLiveSince(steps, shown, live),
    output: shown ? { step: shown, text: text === null ? null : await redacted(text), live: run?.state === "running" } : null,
    conflict: landing.state === "conflict" && conflict ? { files: conflict.files ?? [], met: (conflict.met ?? []).map((m) => ({ sha: m.sha, subject: m.subject, todo: m.todo })) } : null,
    error: landing.state !== "landed" && typeof result.error === "string" ? await redacted(result.error) : null,
    // GitHub's words for the shown step alone, as its output is.
    pull: pull ? pullShown(pull, shown) : null,
  };
}
