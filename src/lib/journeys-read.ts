import { acceptancesOfRecordings, journeysWaiting, redirectsOf } from "./store/bound/journey-answers";
import { getRecording, recordingsOf } from "./store/bound/journey-recordings";
import { replaysOf } from "./store/bound/journey-replays";
import { overTarget } from "./delivery/journeys-gates";
import { stepLines } from "./replay-step-words";
import { journeyRunsOf, journeysOnMain } from "./store/bound/journey-runs";
import { acceptancesOf, carriedAcceptancesOf, getJourney, journeysOnProduct, todosNamingJourneys } from "./store/bound/journeys";
import { getProduct, getTodo } from "./store/bound/products";
import { sessionsByIds } from "./store/bound/sessions";
import { stepMarks } from "./journey-review";
import { hrefsForSessions } from "./session-where";
import { checkoutHead } from "./git-head";
import { journeysNamed } from "./journey-lines";
import { declarationsAt, rangeChanges, rangeLines } from "./journey-changes";
import { keep, KEPT_MAX_MS, KEPT_WAIT_MS } from "./releases-kept";
import { productRepoPath } from "./repo-path";
import type { JourneyNamingRow } from "./store/journeys";
import type { JourneyRecording } from "./store/journey-recordings";
import type { JourneyReplay } from "./store/journey-replays";
import type { Journey, JourneyAcceptance, JourneyChange, JourneyDeclared, JourneyPagePayload, JourneyRecordingLine, JourneyRedirectLine, JourneyReplayFailed, JourneyReview, JourneyRow, JourneysPayload, JourneyStanding } from "./domain/journeys";
import type { Product } from "./domain/products";
import { recordingsKept } from "./journey-keep";

/**
 * How long a look waits for the first reading of main's declarations, and
 * of each range: a `git show` per repo takes milliseconds, so the first look
 * has them, and the route's memo never keeps an answer still reading them.
 * The read ahead (`releases-warm.ts`, AFK-14385) waits longer, so a server's
 * first look finds both kept.
 */
const COLD_WAIT_MS = 3000;

/** A look's cold wait: `COLD_WAIT_MS`, unless a test sets `__afkJourneysColdWaitMs` to wait less, so its stand-ins outwait a look in milliseconds (AFK-14385). */
const lookColdWaitMs = () => (globalThis as unknown as { __afkJourneysColdWaitMs?: number }).__afkJourneysColdWaitMs ?? COLD_WAIT_MS;

/* ---------------------------------------------------------------------------
 * The Journeys pages' reads (AFK-1856, P21 of AFK-1826's plan): a product's
 * journeys by row, and one journey's page.
 *
 * - **Its record** is the store's (`journeys`, AFK-1850).
 * - **What changed it** is every todo on its product whose criteria, or their
 *   epic's, name it on their `Journey:` line; one open and on Activity is
 *   changing it now.
 * - **Where it stands** follows from its state and a person's acceptances
 *   (`journey_acceptances`, written only by AFK-1862's Accept). An accepted
 *   journey reads changed where something changed it between the accepted
 *   recording's commit and main's head in the repo that declares it, as
 *   production's `journeys-accepted` reads it (`rangeChanges`, AFK-3754):
 *   kept by range, repo and acceptance commit, beside that repo's head, so
 *   the list and each page share one reading and a look forks nothing
 *   (AFK-14047). A journey waiting on a person reads waiting, so its range
 *   is never read.
 * - **What it runs on and its test** are main's `.afk/journeys.yaml`, read
 *   from each repo's workspace checkout and kept (`releases-kept.ts`) until
 *   a checkout's main moves, so a look forks nothing.
 * - **Both are read ahead** once a server starts, for each product with a
 *   complete journey (`releases-warm.ts`, AFK-14385), so its first look
 *   serves them kept rather than waiting on git cold.
 *
 * - **Its runs** are its test's results at landing (`journey_runs`,
 *   AFK-1852): the newest on main that passed only on a retry reads *passed
 *   on a retry* on its row, with the open fix todo that took its test's
 *   sighting (AFK-3504).
 * - **Its steps** are its test's named steps, kept on its newest run on main
 *   from that run's report (AFK-3504): none until its test runs.
 *
 * - **Its recording** is its newest clip (`journey_recordings`, AFK-1861),
 *   with a chapter per named step, and beside it a newer one waiting, under
 *   way or failed.
 *
 * - **Waiting for you** is a complete journey whose newest recording has
 *   neither an acceptance nor a redirect (AFK-1862): its Inbox item. Its
 *   page sets that recording against the one last accepted, step by step,
 *   with the todos that landed naming it since, and lists people's
 *   redirects beside their acceptances.
 *
 * - **Its replays** are its test run against a build being delivered, in
 *   that build's place (`journey_replays`, AFK-1867), listed among its runs;
 *   where its newest failed, its row reads *Failed on <place> at step N*.
 * ------------------------------------------------------------------------- */

/** Main's declarations, by journey ref, across the product's repos. */
async function readDeclared(product: Product): Promise<Record<string, JourneyDeclared>> {
  const out: Record<string, JourneyDeclared> = {};
  for (const repo of product.repos) {
    const at = await declarationsAt(productRepoPath(product.slug, repo.name), "HEAD", 5000);
    // A file that doesn't parse declares nothing here: the lander refuses it.
    if (at.state !== "read") continue;
    for (const j of at.file.journeys) {
      out[j.ref] = { repo: repo.name, test: j.test, surfaces: j.surfaces.map((s) => ({ kind: s.kind, name: s.name })) };
    }
  }
  return out;
}

/**
 * Main's declarations, kept: served at once while every repo's main is
 * where it was when they were read (its HEAD read from its files), and read
 * again behind the page once one moves, or after the longest a kept reading
 * stands. Null until the first reading is in.
 */
async function declaredOn(product: Product, coldWaitMs = lookColdWaitMs()): Promise<Record<string, JourneyDeclared> | null> {
  const heads = await Promise.all(product.repos.map((r) => checkoutHead(productRepoPath(product.slug, r.name))));
  const kept = await keep({
    key: `journeys-declared:${product.id}`,
    ttlMs: KEPT_MAX_MS,
    read: () => readDeclared(product),
    beside: heads.join(" "),
  }, KEPT_WAIT_MS, coldWaitMs);
  return kept?.value ?? null;
}

/** An accepted journey, where main declares it: the repo, and the commit its newest acceptance names. */
interface AcceptedAt {
  ref: string;
  repo: string;
  version: string;
}

/** How long a range git couldn't read is answered as failed, without git. */
const RANGE_FAILURE_MS = 60_000;

/** Each range that failed, by checkout, acceptance commit and head, with when and why: read again at most once a minute (AFK-3754). */
const rangeFailures = () => ((globalThis as unknown as { __afkJourneyRangeFailuresV1?: Map<string, { at: number; why: string }> }).__afkJourneyRangeFailuresV1 ??= new Map());

/** Each product's range reads, chained, so they run one at a time (AFK-14047): on `globalThis`, since every bundle that reads journeys shares them (rule 2.15). */
const rangeTurns = () => ((globalThis as unknown as { __afkJourneyRangeTurnsV1?: Map<string, Promise<void>> }).__afkJourneyRangeTurnsV1 ??= new Map());

/** Runs `read` once every range read of the product already begun has ended, as one loop over its ranges did. */
function inTurn<T>(productId: string, read: () => Promise<T>): Promise<T> {
  const turns = rangeTurns();
  const mine = (turns.get(productId) ?? Promise.resolve()).then(read);
  const tail = mine.then(() => undefined, () => undefined);
  turns.set(productId, tail);
  void tail.then(() => {
    if (turns.get(productId) === tail) turns.delete(productId);
  });
  return mine;
}

/**
 * What changed each journey across one range, by ref, a line each, as
 * production's `journeys-accepted` reads it: from an acceptance's commit up
 * to main's head in the repo that declares it. Kept by the range alone
 * (AFK-14047), so the list and every journey's page share one reading, and
 * beside the repo's head, since a range between two commits never changes;
 * a new Accept names a new commit, so the look after it waits for a reading
 * of its own, as a cold look does. A range that can't be read fails the
 * reading, so the last good one answers, or none: an unread range never
 * reads as changed. Its failure stands a minute, so readers wait on one
 * read a minute rather than each forking it again. Null until the first
 * reading is in.
 */
async function rangeRead(product: Product, { repo, version, head, coldWaitMs }: { repo: string; version: string; head: string; coldWaitMs: number }): Promise<Record<string, string[]> | null> {
  const path = productRepoPath(product.slug, repo);
  const kept = await keep({
    key: `journeys-range:${product.id}:${repo}:${version}`,
    ttlMs: KEPT_MAX_MS,
    read: () =>
      inTurn(product.id, async () => {
        const failedAt = `${path}\n${version}\n${head}`;
        const failed = rangeFailures().get(failedAt);
        // A range that failed in the last minute isn't read again (rule 2.14): every recompute of the memo would fork its git.
        if (failed && Date.now() - failed.at < RANGE_FAILURE_MS) throw new Error(failed.why);
        const range = await rangeChanges(path, version, head);
        if (range.unread.length > 0) {
          const why = `what changed in ${repo} since ${version.slice(0, 7)} couldn't be read: ${range.unread.join("; ")}`;
          rangeFailures().set(failedAt, { at: Date.now(), why });
          throw new Error(why);
        }
        rangeFailures().delete(failedAt);
        return Object.fromEntries([...range.changes.keys()].map((ref) => [ref, rangeLines(range, ref)]));
      }),
    beside: head,
  }, KEPT_WAIT_MS, coldWaitMs);
  return kept?.value ?? null;
}

/**
 * What changed each accepted journey since its newest acceptance, by ref:
 * a reading per range (`rangeRead`), all begun at once, so a look waits for
 * them together rather than one after another (rule 2.33), while their git
 * runs one range at a time. A journey whose range isn't read yet reads
 * unchanged.
 */
async function changedSince(product: Product, accepted: AcceptedAt[], coldWaitMs = lookColdWaitMs()): Promise<Record<string, string[]>> {
  if (accepted.length === 0) return {};
  const heads = new Map(await Promise.all(product.repos.map(async (r) => [r.name, await checkoutHead(productRepoPath(product.slug, r.name))] as const)));
  const ranges = new Map<string, AcceptedAt[]>();
  for (const a of accepted) ranges.set(`${a.repo}\n${a.version}`, [...(ranges.get(`${a.repo}\n${a.version}`) ?? []), a]);
  const read = await Promise.all(
    [...ranges.values()].map(async (group) => {
      const { repo, version } = group[0];
      const head = heads.get(repo);
      const lines = head ? await rangeRead(product, { repo, version, head, coldWaitMs }) : null;
      return lines ? group.map((a) => [a.ref, lines[a.ref] ?? []] as const) : [];
    }),
  );
  return Object.fromEntries(read.flat());
}

/** The todos naming each journey, in-flight ones first, then the landed newest first. */
function changesByJourney(journeys: Journey[], rows: JourneyNamingRow[]): Map<string, JourneyChange[]> {
  const refs = journeys.map((j) => j.ref);
  const out = new Map<string, JourneyChange[]>(refs.map((r) => [r, []]));
  for (const row of rows) {
    for (const ref of journeysNamed(row.criteria, refs)) {
      out.get(ref)!.push({ ref: row.ref, title: row.title, closedAt: row.closedAt, inFlight: row.onActivity });
    }
  }
  for (const list of out.values()) {
    list.sort((a, b) => Number(b.inFlight) - Number(a.inFlight) || (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  }
  return out;
}

/** Where a journey stands, from its state, its newest acceptance, when a recording began waiting on a person, and what changed it since that acceptance (`changedSince`). */
export function standingOf(journey: Journey, newest: JourneyAcceptance | null, waitingSince: string | null = null, changedSinceAccepted: readonly string[] = []): JourneyStanding {
  if (journey.state === "retired") return { kind: "retired", at: journey.updatedAt };
  if (journey.state === "being_built") return { kind: "being_built" };
  if (waitingSince) return { kind: "waiting", at: waitingSince };
  if (!newest) return { kind: "complete" };
  return changedSinceAccepted.length > 0 ? { kind: "changed", since: newest.at } : { kind: "accepted", at: newest.at };
}

/**
 * The accepted complete journeys main declares, each with the commit its
 * newest acceptance names: never one whose newest recording waits on a
 * person, which reads waiting whatever changed it (AFK-14047).
 */
function acceptedAt(journeys: Journey[], acceptances: Map<string, JourneyAcceptance[]>, declared: Record<string, JourneyDeclared> | null, waitingSince: Map<string, string>): AcceptedAt[] {
  return journeys.flatMap((j) => {
    const newest = acceptances.get(j.id)?.[0];
    const decl = declared?.[j.ref];
    return j.state === "complete" && newest && decl && !waitingSince.has(j.id) ? [{ ref: j.ref, repo: decl.repo, version: newest.version }] : [];
  });
}

/**
 * Every todo naming them, and every acceptance of them, main's and the
 * todos' a landing carried (AFK-5509), in a statement each
 * whatever their number. Their steps are read only for a journey's own page,
 * since the list never draws them (AFK-3539).
 */
async function evidence(product: Product, journeys: Journey[], steps = false) {
  const ids = journeys.map((j) => j.id);
  const [rows, own, carried, onMain, waiting, replays] = await Promise.all([
    todosNamingJourneys(product.id, journeys.map((j) => j.ref)),
    acceptancesOf(ids),
    carriedAcceptancesOf(ids),
    journeysOnMain(product.id, journeys.map((j) => j.ref), { steps }),
    journeysWaiting([product.id]),
    replaysOf(journeys.map((j) => j.id), 1),
  ]);
  // A todo's Accept a landing carried reads as main's at the landed commit, as production's gate reads it (AFK-5509).
  const acceptances = [...own, ...carried].sort((a, b) => b.at.localeCompare(a.at));
  const byJourney = new Map<string, JourneyAcceptance[]>();
  for (const a of acceptances) {
    const list = byJourney.get(a.journeyId) ?? [];
    list.push({ version: a.version, recording: a.recording, at: a.at, by: a.personName });
    byJourney.set(a.journeyId, list);
  }
  // A flaky newest result names its fix todo while that is open (AFK-3504).
  const retried = new Map([...onMain.values()].filter((r) => r.result === "flaky").map((r) => [r.ref, r.fixRef]));
  const waitingSince = new Map(waiting.map((w) => [w.journeyId, w.at]));
  const failed = new Map(replays.flatMap((r) => { const f = replayFailed(r); return f ? [[r.journeyId, f] as const] : []; }));
  return { changes: changesByJourney(journeys, rows), acceptances: byJourney, retried, onMain, waitingSince, failed };
}

/** Where a replay failed, from its numbered step ("7. The till charges it"); null where it didn't fail, or the infrastructure lost it (AFK-5510). */
export function replayFailed(r: Pick<JourneyReplay, "state" | "place" | "failedStep"> & { lost?: boolean }): JourneyReplayFailed | null {
  if (r.state !== "failed" || r.lost) return null;
  const n = /^(\d+)\./.exec(r.failedStep ?? "");
  return { place: r.place, step: n ? Number(n[1]) : null };
}

/**
 * A product's journeys, by row; null where there is no such product. A cold
 * reading of main's declarations or of a range is waited for up to
 * `coldWaitMs`, a look's own (`lookColdWaitMs`) unless the read ahead names
 * its own.
 */
export async function readJourneys(productId: string, opts: { coldWaitMs?: number } = {}): Promise<JourneysPayload | null> {
  const product = await getProduct(productId);
  if (!product) return null;
  const journeys = await journeysOnProduct(product.id);
  const [{ changes, acceptances, retried, waitingSince, failed }, declared] = await Promise.all([evidence(product, journeys), declaredOn(product, opts.coldWaitMs)]);
  const changed = await changedSince(product, acceptedAt(journeys, acceptances, declared, waitingSince), opts.coldWaitMs);
  const rows: JourneyRow[] = journeys.map((j) => {
    const named = changes.get(j.ref) ?? [];
    const decl = declared?.[j.ref];
    return {
      ref: j.ref,
      title: j.title,
      roles: j.roles,
      standing: standingOf(j, acceptances.get(j.id)?.[0] ?? null, waitingSince.get(j.id) ?? null, changed[j.ref]),
      inFlight: named.filter((c) => c.inFlight).length,
      retried: retried.has(j.ref),
      fix: retried.get(j.ref) ?? null,
      lastChange: named[0] ?? null,
      runsOn: declared === null ? null : (decl?.surfaces.map((s) => s.name) ?? []),
      replayFailed: failed.get(j.id) ?? null,
    };
  });
  return { productName: product.name, productSlug: product.slug, journeys: rows };
}

/** One journey's page; null where the product has no journey by that ref. */
export async function readJourneyPage(productId: string, ref: string, opts: { recording?: string } = {}): Promise<JourneyPagePayload | null> {
  const [product, journey] = await Promise.all([getProduct(productId), getJourney(ref)]);
  if (!product || !journey || journey.productId !== product.id) return null;
  const [{ changes, acceptances, retried, onMain, waitingSince, failed }, declared, runs, recordings, redirects, replays] = await Promise.all([
    evidence(product, [journey], true),
    declaredOn(product),
    journeyRunsOf(journey.id),
    recordingsOf(journey.id, 10),
    redirectsOf([journey.id]),
    replaysOf([journey.id], 10),
  ]);
  // A todo's recording before it lands, where the Inbox names one (AFK-5505): played in place of main's, and answered for that todo alone.
  const forTodo = opts.recording ? await todoRecordingShown(journey.id, opts.recording) : null;
  // The newest recording that still has something to play: a clip, a terminal or its exchanges.
  const shown = forTodo?.recording ?? recordings.find((r) => r.state === "recorded" && (r.file || r.castFile || r.harFile)) ?? null;
  const newest = recordings[0] ?? null;
  const named = changes.get(journey.ref) ?? [];
  const accepted = acceptances.get(journey.id) ?? [];
  const changed = await changedSince(product, acceptedAt([journey], acceptances, declared, waitingSince));
  return {
    productName: product.name,
    productSlug: product.slug,
    ref: journey.ref,
    title: journey.title,
    roles: journey.roles,
    why: journey.why,
    standing: standingOf(journey, accepted[0] ?? null, waitingSince.get(journey.id) ?? null, changed[journey.ref]),
    declared: declared === null ? "reading" : (declared[journey.ref] ?? null),
    changes: named,
    acceptances: accepted,
    runs: runs.map((r) => ({ todoRef: r.todoRef, result: r.result, sha: r.sha, check: r.check, at: r.recordedAt, landed: r.landed })),
    // The newest replay alone lists its steps' times (AFK-4637).
    replays: replays.map((r, i) => ({
      place: r.place,
      sha: r.sha,
      state: r.state,
      failedStep: r.failedStep,
      error: r.error,
      ...(r.lost ? { lost: true } : {}),
      at: r.endedAt ?? r.startedAt,
      steps: i === 0 && r.steps ? stepLines(r.steps, r.targetMs, overTarget(r.steps, r.targetMs).map((s) => s.n)) : null,
    })),
    replayFailed: failed.get(journey.id) ?? null,
    retried: retried.has(journey.ref),
    fix: retried.get(journey.ref) ?? null,
    steps: onMain.get(journey.ref)?.steps ?? null,
    recording: shown ? recordingLine(product.id, journey.ref, shown) : null,
    recordingsKept: await recordingsKept(),
    pending: !forTodo && newest && newest !== shown && newest.state !== "recorded" ? recordingLine(product.id, journey.ref, newest) : null,
    review: shown ? await reviewOf(shown, accepted, redirects, named, product.rolesOn.includes("product_manager"), forTodo) : null,
    todo: forTodo ? forTodo.todo : null,
    redirects: await redirectLines(redirects, recordings),
  };
}

/**
 * The recording played, set against the one last accepted (AFK-1862): each
 * step changed, added or as it was, the todos that landed naming it since,
 * and how this recording was answered, if it was.
 */
async function reviewOf(
  shown: JourneyRecording,
  accepted: JourneyAcceptance[],
  redirects: Awaited<ReturnType<typeof redirectsOf>>,
  named: JourneyChange[],
  productManager: boolean,
  forTodo: { own: JourneyAcceptance | null } | null = null,
): Promise<JourneyReview> {
  const last = accepted.find((a) => a.recording !== shown.id) ?? null;
  const before = last?.recording ? await getRecording(last.recording) : null;
  const titles = shown.steps.map((s) => s.title);
  const own = forTodo ? forTodo.own : accepted.find((a) => a.recording === shown.id);
  const redirect = redirects.find((r) => r.recording === shown.id);
  const answered = own
    ? { how: "accepted" as const, at: own.at, by: own.by }
    : redirect
      ? { how: "redirected" as const, at: redirect.at, by: redirect.personName }
      : null;
  return {
    recording: shown.id,
    // Against an acceptance whose recording is gone or never named, every step reads as it was: nothing says otherwise.
    marks: stepMarks(titles, last ? (before ? before.steps.map((s) => s.title) : titles) : null),
    accepted: last ? { at: last.at, by: last.by } : null,
    since: named.filter((c) => c.closedAt !== null && (!last || c.closedAt > last.at)),
    answered,
    redirectTo: forTodo ? "do" : productManager ? "product_manager" : "exploration",
  };
}

/**
 * A todo's recording of this journey (AFK-5505), where it is one with
 * something to play: with the todo, and the Accept made of it, which counts
 * for that todo alone.
 */
async function todoRecordingShown(journeyId: string, recordingId: string): Promise<{ recording: JourneyRecording; todo: { ref: string; title: string }; own: JourneyAcceptance | null } | null> {
  const recording = await getRecording(recordingId);
  if (!recording || recording.journeyId !== journeyId || !recording.todoId || recording.state !== "recorded") return null;
  const [todo, accepted] = await Promise.all([getTodo(recording.todoId), acceptancesOfRecordings([journeyId], [recording.id])]);
  if (!todo) return null;
  const a = accepted[0];
  return { recording, todo: { ref: todo.ref, title: todo.title }, own: a ? { version: a.version, recording: a.recording, at: a.at, by: a.personName } : null };
}

/** People's redirects as the page lists them, each with its recording's commit and the exploration it started. */
async function redirectLines(redirects: Awaited<ReturnType<typeof redirectsOf>>, recordings: JourneyRecording[]): Promise<JourneyRedirectLine[]> {
  const ids = redirects.flatMap((r) => (r.sessionId ? [r.sessionId] : []));
  const sessions = ids.length > 0 ? [...(await sessionsByIds(ids)).values()] : [];
  const hrefs = sessions.length > 0 ? await hrefsForSessions(sessions) : new Map<string, string | null>();
  const sha = new Map(recordings.map((r) => [r.id, r.sha]));
  return redirects.map((r) => ({
    step: r.step,
    stepTitle: r.stepTitle,
    words: r.words,
    sha: sha.get(r.recording) ?? null,
    sentTo: r.sentTo,
    session: r.sessionId ? { id: r.sessionId, href: hrefs.get(r.sessionId) ?? null } : null,
    at: r.at,
    by: r.personName,
  }));
}

/** A recording as the page shows it, with where its clip, its terminal and its exchanges are served. */
function recordingLine(productId: string, ref: string, r: JourneyRecording): JourneyRecordingLine {
  const at = `/api/products/${encodeURIComponent(productId)}/journeys/${encodeURIComponent(ref)}/recordings/${encodeURIComponent(r.id)}`;
  return {
    id: r.id,
    state: r.state === "queued" ? "waiting" : r.state,
    reasons: r.reasons,
    sha: r.sha,
    at: r.endedAt ?? r.changedAt,
    durationMs: r.durationMs,
    steps: r.steps,
    failedStep: r.failedStep,
    error: r.error,
    clip: r.file ? at : null,
    terminal: r.castFile ? `${at}?part=terminal` : null,
    http: r.harFile ? `${at}?part=http` : null,
  };
}
