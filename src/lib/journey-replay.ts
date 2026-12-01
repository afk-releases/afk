import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES } from "./child-output";
import { chmod, copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { placeFor, checkShell, type RecordOutcome } from "./check-place";
import { CHECKS_PATH, parseChecks, type Check } from "./checks";
import { claimJourneyReplays, replaysUnderWay } from "./store/bound/journey-replay-queue";
import { endJourneyReplay, lastSlowTell, stampRoundTold, unclaimRoundTold } from "./store/bound/journey-replays";
import { getJourney, journeysOnProduct } from "./store/bound/journeys";
import { getProduct } from "./store/bound/products";
import { getDeliveryTarget } from "./store/bound/deliveries";
import type { Journey } from "./domain/journeys";
import { refusedForGood } from "./domain/sessions";
import type { Product } from "./domain/products";
import type { DeliveryTarget } from "./domain/releases";
import { bareRepoPath } from "./git-remote";
import { onHub } from "./hub";
import { blobEvents, failedStepOf, readBlobRun, stepTimes, type TimedStep } from "./journey-blob";
import { HTTP_KIT_FILES, kitSource, recordingCheck, SLOW_FLAGS } from "./journey-kit";
import { declarationsAt } from "./journey-changes";
import { JOURNEYS_PATH, recordKinds, unrecordable, type JourneyCopy, type JourneyDeclaration, type JourneysFile } from "./journeys-spec";
import { nudge } from "./live";
import { readQualityTargets } from "./quality-targets";
import { buildPlaces, overTarget, type BuildAsk } from "./delivery/journeys-gates";
import { attemptReason, LOST_RETRY_MS, NO_ROOM } from "./delivery/rounds";
import { keepStepFix } from "./delivery/candidate-rounds";
import { markWaiting } from "./replay-steps";
import { stepLines, targetWords } from "./replay-step-words";
import { readTerminal, terminalStepTimes } from "./terminal-cast";
import { redactedTerminal } from "./record-read";
import { redactText } from "./redaction";
import { currentRules } from "./redaction-rules";
import { removeTree } from "./remove-tree";
import { LANDER_ROOT } from "./repo-path";
import type { ReplayUnderWay } from "./store/journey-replay-queue";
import { log } from "./log";
import { withStamp } from "./told-stamp";
import { PEAK_FILES, PEAK_MARK, peakOf, peakWords } from "./memory-peak";
import { utcWords } from "./moment-words";

export { PEAK_MARK, peakOf } from "./memory-peak";

const exec = promisify(execFile);

/**
 * Journeys replayed against the build being delivered (AFK-3636, P9b of
 * AFK-1826's plan; decision 14): what writes `journey_replays`, the record
 * `journeys-replayed` reads (AFK-1867).
 *
 * - **Asked for** by a delivery's evaluating call on a step naming
 *   `journeys-replayed`, and by a delivery's wait on its replays: each
 *   complete journey the version declares, at the commit it runs, where no replay has
 *   run there. Nothing is asked while one of the product's replays against
 *   a copy is under way, so a moving tip is replayed one set at a time; a
 *   staging round's attempt holds no set (AFK-8989). A row is written `running` when asked, so the gate
 *   reads it as under way from then on. An evaluated delivery that found the
 *   slot taken is asked for again by the replays clock once it frees, with
 *   no further call (AFK-4477, `delivery/replay-waits.ts`).
 * - **Lost** (AFK-6522): a replay whose result never came back from its
 *   cell (a clone that failed, a pod that returned nothing, a test that
 *   never ran) or that afk's own error ended is `lost`, and is asked for
 *   once more {@link LOST_RETRY_MS} after it ended, as a round's lost
 *   attempt is; a second loss fails the gate.
 * - **Ended unfinished** where no evaluated delivery's build runs its commit
 *   any more, a refused or superseded one's did, and another evaluated
 *   delivery waits for the slot: its run is stopped, so that build never
 *   waits for a version nobody can deliver (`endUnwanted`). One ended
 *   before its run registered its stop never starts (AFK-4548).
 * - **Run** all at once, each a pod of its own that waits for room in its
 *   cell, which pool-room counts against the copies (AFK-8989). A server
 *   that restarts finds its rows still running and runs them again
 *   (`replaysClock`, in `journey-replay-sweep.ts`).
 * - **Where.** Against a copy of the product pinned to that commit, built as
 *   it ships and seeded for its journeys (P4's copies, decision 17), never the
 *   shared integration tier. A hub replays from the cell that serves the
 *   product's client (AFK-3703): the journey's fast check as a pod of its own, its
 *   command serving the product at the commit in its background, as
 *   `.afk/journeys.yaml`'s `copy:` says, and running the test against it.
 *   The pod reads its blob report where it ran, and only what it came to
 *   comes back (`replayInCell`). The dev server replays nothing; a Mac's afk
 *   replayed against a copy of itself it ran as a process, until AFK-2282.
 * - **How.** The journey's `slow` command with Playwright's blob reporter, no
 *   kit preloaded, and the variable `.afk/journeys.yaml`'s `base_url:` names
 *   set to the copy, so the product's config points the test at it rather
 *   than starting a server of its own. The result and the step it failed in
 *   are read from the blob report, as a recording's are.
 * - **A simulator or terminal journey** (AFK-4638) builds what it tests
 *   from the tree at its commit, so it serves no copy: it replays as its
 *   recording's slow run runs, through its Mac journey check or as a
 *   terminal under a pty in its cell, at the
 *   commit being delivered, and keeps only its steps' times
 *   (`replayAsRecorded`). What the infrastructure lost there is `lost`
 *   as a browser's is (AFK-6081): a failed clone, a run that came back
 *   with nothing read, a test that never ran.
 * - **Timed** (AFK-4637). A replay that passed keeps each step's time, from
 *   its start to the next step's start, the last to the run's end, and the
 *   Q2 target its steps are judged against (`endPassed`).
 * - **A round on staging** (AFK-5510): a row naming a staging `target` is
 *   one attempt of a round `delivery/staging-rounds.ts` asked for. It runs
 *   from the cell as above, but with no copy: `base_url:`'s variable is the
 *   staging place's URL, so the journey runs against the build that place
 *   runs. An attempt the infrastructure lost is ended `lost`; a journey's
 *   second failure at a step in a round refuses the candidate, and the
 *   step's one fix todo keeps it (`keepStepFix`, AFK-7101). An attempt
 *   for a journey marked `replay: copy` (AFK-10901) runs on a copy at the
 *   candidate's commit instead, as a replay outside a round does, and the
 *   round judges it as any other.
 */


const short = (sha: string) => sha.slice(0, 7);
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** Where a replay of afk ran, as its record and Releases name it. */
export const copyPlace = (sha: string) => `a copy pinned to ${short(sha)}`;

/** Where a journey replays, by its surfaces (AFK-4638): a simulator's Mac journey check, a terminal, or a copy. */
export function replayPlace(decl: Pick<JourneyDeclaration, "surfaces">, sha: string, hub = onHub()): string {
  const kinds = recordKinds(decl);
  if (kinds.simulator) return "its Mac journey check";
  if (kinds.terminal) return hub ? "a terminal in its cell" : "a terminal in a container";
  return copyPlace(sha);
}

async function git(args: string[], cwd: string): Promise<string | null> {
  return exec("git", args, { cwd, timeout: 30_000, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => r.stdout,
    () => null,
  );
}

/** A commit's journeys file, or null where it has none or it doesn't parse. */
async function journeysFileAt(bare: string, sha: string): Promise<JourneysFile | null> {
  const at = await declarationsAt(bare, sha);
  return at.state === "read" ? at.file : null;
}

/** What a replay is asked for: a build, as the journey gates judge it. */
export type ReplayAsk = BuildAsk;

/**
 * Ask for a replay of each complete journey the build declares, where none
 * has run against its commit, or the only one was lost at least
 * {@link LOST_RETRY_MS} ago (AFK-6522): the refs asked for. Asks nothing
 * while one of the product's replays is under way. Never throws.
 */
export async function askReplays(ask: ReplayAsk, now = Date.now()): Promise<string[]> {
  try {
    if (!/^[0-9a-f]{40}$/.test(ask.version)) return [];
    if ((await replaysUnderWay(ask.product.id)).some((r) => r.target === null)) return [];
    const complete = new Map((await journeysOnProduct(ask.product.id)).filter((j) => j.state === "complete").map((j) => [j.ref, j]));
    if (complete.size === 0) return [];
    // The git reads first; then the check and the writes as one claim, so two asks at once write one set.
    const wanted: { journeyId: string; repoName: string; sha: string; place: string }[] = [];
    const refOf = new Map<string, string>();
    // A build that can't be read is nothing to judge (AFK-3847): never one of the version's commit alone.
    const places = await buildPlaces(ask);
    if (typeof places === "string") {
      log.info("journeys", `no replays of ${ask.product.slug} asked against ${short(ask.version)}: ${places}`);
      return [];
    }
    for (const place of places) {
      const file = await journeysFileAt(place.bare, place.sha);
      for (const decl of file?.journeys ?? []) {
        const journey = complete.get(decl.ref);
        if (!journey) continue;
        complete.delete(decl.ref);
        refOf.set(journey.id, journey.ref);
        wanted.push({ journeyId: journey.id, repoName: place.repo, sha: place.sha, place: replayPlace(decl, place.sha) });
      }
    }
    if (wanted.length === 0) return [];
    const asked = (await claimJourneyReplays(ask.product.id, wanted, new Date(now - LOST_RETRY_MS).toISOString())).map((id) => refOf.get(id)!);
    if (asked.length) {
      log.info("journeys", `replaying ${asked.join(", ")} of ${ask.product.slug} against ${short(ask.version)}`);
      nudge();
      void runNext(ask.product.id);
    }
    return asked;
  } catch (e) {
    log.warn("journeys", `replays of ${ask.product.slug} at ${short(ask.version)} weren't asked for`, e);
    return [];
  }
}

/* ---------- the runner ---------- */

const g = globalThis as unknown as { __afkReplaysRunningV1?: Map<string, Promise<void>>; __afkReplayStopsV1?: Map<string, AbortController> };
/** Each replay this process runs, by its row (AFK-8989). On `globalThis`: the clocks and the routes are bundled apart. */
const running = (g.__afkReplaysRunningV1 ??= new Map());
/** What stops each replay running in this process, by its row (AFK-4477). */
const stops = (g.__afkReplayStopsV1 ??= new Map());

/**
 * End a running replay unfinished, failed with `why`, and stop its run where
 * this process runs it (AFK-4477): its cell pod is asked to stop, or its
 * command's group killed, and its run unwinds.
 */
export async function endUnwanted(r: Pick<ReplayUnderWay, "id" | "sha">, why: string): Promise<void> {
  await endJourneyReplay(r.id, { state: "failed", failedStep: null, error: why });
  stops.get(r.id)?.abort(why);
  log.info("journeys", `the replay ${r.id.slice(0, 8)} against ${short(r.sha)} ended unfinished: ${why.split("\n")[0]}`);
  nudge();
}

/**
 * Run each of the product's replays under way that this process doesn't run
 * yet, all at once (AFK-8989): each pod waits for room in its cell, and
 * pool-room counts the replays running there against the copies. One its
 * end didn't take runs once more at the next sweep.
 */
export function runNext(productId: string): Promise<void> {
  // Its read of the rows is held too, so a caller that settles the replays waits for what it starts; a call meanwhile reads again after it.
  const key = `start:${productId}`;
  const had = running.get(key);
  if (had) return had.then(() => runNext(productId));
  const p = (async () => {
    for (const r of await replaysUnderWay(productId)) {
      if (running.has(r.id)) continue;
      running.set(
        r.id,
        replayOne(r)
          .catch((e) => log.warn("journeys", `the replay ${r.id.slice(0, 8)} of product ${productId} stopped`, e))
          .finally(() => running.delete(r.id)),
      );
    }
  })()
    .catch((e) => log.warn("journeys", `replays of product ${productId} weren't started`, e))
    .finally(() => running.delete(key));
  running.set(key, p);
  return p;
}

/** Settles once every replay this server started has ended: for tests and scripts. */
export async function replaysSettled(): Promise<void> {
  while (running.size) await Promise.all([...running.values()]);
}

/**
 * What a round's attempt replays against: the staging place's URL, or, for
 * a journey marked `replay: copy`, a copy at the candidate's commit, judged
 * in the round as any other attempt (AFK-10901); why there is nothing to
 * replay against, where the place names no URL.
 */
async function roundPlace(productId: string, target: string, decl: JourneyDeclaration): Promise<{ staging?: { url: string } } | string> {
  if (decl.onCopy) return {};
  const staging = await getDeliveryTarget(productId, target);
  const url = staging?.spec.place?.url;
  if (url) return { staging: { url } };
  return `${target} ${staging ? "names no URL on its place" : "is no longer a delivery target"}, so there is nothing to replay against`;
}

/** Run one replay to its end. Never throws: whatever goes wrong is its failure. */
async function replayOne(r: ReplayUnderWay): Promise<void> {
  const [product, journey] = await Promise.all([getProduct(r.productId), getJourney(r.journeyId)]);
  const fail = async (failedStep: string | null, error: string, peakBytes: number | null = null, lost = false) => {
    // Ended unfinished already (`endUnwanted`): its row says why.
    if (stops.get(r.id)?.signal.aborted) return;
    // Playwright colours its errors; the record keeps the words.
    const said = redactText(error.replace(ANSI, ""), await currentRules()).text.slice(0, 4000);
    if (!(await endJourneyReplay(r.id, { state: "failed", failedStep, error: said, peakBytes, lost }))) return;
    log.info("journeys", `the replay of ${journey?.ref ?? r.journeyId} against ${short(r.sha)}${r.round ? ` (round ${r.round} on ${r.target}, attempt ${r.attempt})` : ""} ${lost ? "was lost" : "failed"}${failedStep ? ` at step ${failedStep}` : ""}: ${attemptReason(said)}`);
    nudge();
    if (!lost && r.target && r.round && product && journey) {
      await keepStepFix(product, r.target).catch((e) => log.warn("journeys", `${r.target}'s replay fix todo wasn't kept`, e));
    }
  };
  if (!product || !journey) return await fail(null, "its journey or product is gone");
  const stop = new AbortController();
  stops.set(r.id, stop);
  const scratch = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees", `replay-${r.id.slice(0, 8)}`);
  try {
    // Ended before its stop was registered (AFK-4548): nothing could stop what started now, so nothing starts.
    if (stop.signal.aborted || !(await replaysUnderWay(product.id)).some((x) => x.id === r.id)) return;
    const bare = bareRepoPath(product.slug, r.repoName);
    const file = await journeysFileAt(bare, r.sha);
    const decl = file?.journeys.find((d) => d.ref === journey.ref);
    if (!file || !decl) return await fail(null, `${JOURNEYS_PATH} at ${short(r.sha)} doesn't declare ${journey.ref}`);
    const kinds = recordKinds(decl);
    if (kinds.simulator || kinds.terminal) return await replayAsRecorded(product, journey, r, { bare, scratch, decl, signal: stop.signal }, (step, error, lost) => fail(step, error, null, lost));
    if (!file.baseUrl) return await fail(null, `${JOURNEYS_PATH} at ${short(r.sha)} names no base_url:, the variable its test config reads its base URL from, so its test can't be pointed at the build`);
    if (r.target) {
      // A round on staging (AFK-5510): what can't reach the place is lost, never the journey's failure.
      if (!onHub()) return await fail(null, `rounds on ${r.target} run only from a hub's cell`, null, true);
      const at = await roundPlace(product.id, r.target, decl);
      if (typeof at === "string") return await fail(null, at, null, true);
      return await replayInCell(product, journey, r, { bare, scratch, file, decl, baseUrl: file.baseUrl, signal: stop.signal, ...at }, fail);
    }
    // The dev server replays nothing (AFK-2282): a Mac's afk ran a copy of itself as a process for it.
    if (!onHub()) return await fail(null, "this afk is a dev server, which replays nothing: a replay runs in a cell, through a hub", null, true);
    return await replayInCell(product, journey, r, { bare, scratch, file, decl, baseUrl: file.baseUrl, signal: stop.signal }, fail);
  } catch (e) {
    // afk's own fault, not the journey's: lost, so it runs once more (AFK-6522).
    await fail(null, `afk's replay failed: ${(e as Error).message}`, null, true).catch(() => {});
  } finally {
    stops.delete(r.id);
    await removeTree(scratch).catch(() => {});
  }
}

/**
 * A replay that passed, ended with its steps timed and judged (AFK-4637):
 * each step `waiting:` doesn't name against the Q2 target the product's
 * accepted register signs now, kept on the row beside the steps so
 * `journeys-replayed` judges what was read here. Where any is over, Q2's
 * owner is told, under the replay's own key, unless the journey's last tell
 * named every step now over and is under a day old (`SLOW_TELL_HOLD_MS`,
 * AFK-6238, Verification standard 2.17). The tell is stamped on the replay
 * (`told_at`) and carried as a `replay-slow` stamp on its event, so a tell
 * no session heard is put back and the next replay tells again. A register
 * that signs no Q2 leaves the steps timed and unjudged.
 */
async function endPassed(product: Product, journey: Journey, r: ReplayUnderWay, decl: JourneyDeclaration, timed: TimedStep[] | null, peakBytes: number | null, how: string): Promise<void> {
  const steps = timed ? markWaiting(timed, decl.waiting) : null;
  const targets = steps ? await readQualityTargets(product.id).catch(() => null) : null;
  const targetMs = targets?.ok ? targets.targets.Q2 : null;
  await endJourneyReplay(r.id, { state: "passed", steps, targetMs, peakBytes });
  if (r.target && r.round) {
    // A round that has now passed every journey closes the step's fix todo (AFK-7101).
    await keepStepFix(product, r.target).catch((e) => log.warn("journeys", `${r.target}'s replay fix todo wasn't settled`, e));
  }
  const slow = overTarget(steps, targetMs);
  log.info("journeys", `${journey.ref} passed on ${r.place} against ${short(r.sha)}${r.round ? `, round ${r.round}` : ""}, ${how}${slow.length ? `, with ${slow.length} step${slow.length === 1 ? "" : "s"} over Q2's ${targetWords(targetMs!)}` : ""}`);
  nudge();
  if (slow.length === 0 || !steps || targetMs === null) return;
  const last = await lastSlowTell(journey.id);
  if (last?.toldAt && Date.now() - Date.parse(last.toldAt) < SLOW_TELL_HOLD_MS) {
    const named = new Set(overTarget(last.steps, last.targetMs).map((s) => s.title));
    if (slow.every((s) => named.has(s.title))) {
      log.info("journeys", `${journey.ref}'s slow steps were told at ${last.toldAt}, against ${short(last.sha)}, so nobody is told again`);
      return;
    }
  }
  const at = new Date().toISOString();
  if (!(await stampRoundTold(r.id, at))) return;
  const lines = stepLines(steps, targetMs, slow.map((s) => s.n)).filter((l) => l.over);
  // Loaded only to tell: Releases imports this module, and the role door reaches the session manager.
  const [{ tellRole }, { replaySlowTask }] = await Promise.all([import("./role-words"), import("./wakes")]);
  const told = { kind: "replay-slow" as const, replay: r.id, at };
  const payload = { ref: journey.ref, sha: r.sha, steps: slow.map((s) => ({ n: s.n, title: s.title, ms: s.ms })), targetMs };
  try {
    const said = await tellRole(
      { productId: product.id, job: "tech_lead" },
      `replay-slow:${r.id}`,
      { message: replaySlowTask({ product: product.name, ref: journey.ref, sha: r.sha, place: r.place, target: targetWords(targetMs), slow: lines }), event: withStamp("replay_slow", payload, told) },
      { wakeLabel: "Slow replay" },
    );
    // Dropped for good with the role off: a stamp stands only for words a session heard.
    if ("refused" in said && refusedForGood(said.refused)) await unclaimRoundTold(r.id, at);
  } catch (e) {
    log.warn("journeys", `the tech lead wasn't told of ${journey.ref}'s slow replay against ${short(r.sha)}`, e);
    await unclaimRoundTold(r.id, at).catch(() => {});
  }
}

/** How long a journey's tell of its slow steps holds, while the same steps stay over target (AFK-6238): a fix that leaves a step slow is told within it. */
export const SLOW_TELL_HOLD_MS = 24 * 60 * 60 * 1000;

/* ---------- from a cell, on a hub ---------- */

/** The port a replay's copy serves on, inside its own pod. */
export const POD_COPY_PORT = 41730;
/**
 * How long a replay's copy may take to build and answer, inside its pod. Of
 * 85 replays on a copy that passed, the whole replay, its pod's start and its
 * steps included, took 6 minutes at the median, 21.6 at the 95th percentile
 * and 40 at the longest (journey_replays, 30 Oct to 23 Nov 2026), and its
 * steps take seconds, so 35 minutes for the copy alone sits past nearly all.
 * The check that runs it is given its test's own time and this (`podReplayCheck`).
 */
export const POD_COPY_WAIT_S = 35 * 60;
/** How often a replay's pod says how long its copy has taken, while it waits. */
const POD_COPY_PROGRESS_S = 5 * 60;
/** How long a replay's pod sleeps between asks of its copy's health. */
export const POD_COPY_PROBE_S = 2;
/** How long a replay waits for room in its cell before it fails: settable, so a test needn't wait it out. Its cell's place does the waiting (AFK-4041). */
export const roomWaitMs = () => Number(process.env.AFK_REPLAY_ROOM_WAIT_MS) || 60 * 60_000;

/** Single-quoted for sh. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** How a replay's pod meters its memory: the limit it is held to, and where and how often it reads its peak. */
export interface PodMeter {
  limitBytes?: number | null;
  files?: string[];
  everyS?: number;
}

/**
 * A pod's meter (AFK-4230): where its cgroup keeps a peak, a background loop
 * reads it every two seconds and says it on {@link PEAK_MARK} each time it has
 * risen by a sixteenth of the limit, until the script ends; the script says it
 * once more as it exits. A line said before an OOM
 * kill or the pod's deadline stays in the log the cell's agent reads back, so
 * a kill near the limit can be told from one well below it.
 */
function meterLines({ limitBytes = null, files = PEAK_FILES, everyS = 2 }: PodMeter): string[] {
  const step = Math.max(64 * 1024 ** 2, Math.floor((limitBytes ?? 8 * 1024 ** 3) / 16));
  return [
    `peak=; for f in ${files.map(sq).join(" ")}; do if [ -r "$f" ]; then peak=$f; break; fi; done`,
    `peaked() { [ -n "$peak" ] && cat "$peak" 2>/dev/null; }`,
    `meter=`,
    `if [ -n "$peak" ]; then ( last=0; while kill -0 $$ 2>/dev/null && p=$(peaked); do if [ "$p" -ge $((last + ${step})) ] 2>/dev/null; then echo "${PEAK_MARK} $p"; last=$p; fi; sleep ${everyS} </dev/null >/dev/null 2>&1; done ) & meter=$!; fi`,
    // Called before each exit rather than trapped, so a trap of the command's own stands.
    `metered() { [ -n "$meter" ] && kill "$meter" 2>/dev/null; p=$(peaked) && echo "${PEAK_MARK} $p"; return 0; }`,
  ];
}


/**
 * What a replay's pod runs (AFK-3703): the copy's own command in the
 * background on {@link POD_COPY_PORT}, its log kept apart, unless something
 * there already answers; once its health
 * path answers (curl, wget or node, whichever the image has; any status
 * counts), the journey's slow command with a blob reporter, `base_url`'s
 * variable pointed at it. Exits as the test does, and with the copy's log
 * where the copy never served. Its meter says the pod's memory peak
 * throughout (AFK-4230). The wait is timed by the clock, probes included,
 * and says every `progressS` how long it has been and the copy's last line,
 * so a pod killed at its deadline still shows how far its copy got
 * (AFK-4890). It sleeps `probeS` between probes: a test's copy answers in
 * well under production's 2 s (AFK-3620). `flags` follow the slow command, a
 * blob reporter's unless a run that is no test's says otherwise, such as the
 * accessibility check's read of a copy (AFK-4511), whose command can name
 * the copy's own `$copy` (its process) and `$log`.
 */
export function podReplayRun(
  copy: JourneyCopy,
  baseUrl: string,
  slow: string,
  port = POD_COPY_PORT,
  waitS = POD_COPY_WAIT_S,
  meter: PodMeter = { limitBytes: copy.memoryBytes },
  progressS = POD_COPY_PROGRESS_S,
  probeS = POD_COPY_PROBE_S,
  flags: string = SLOW_FLAGS,
): string {
  const within = waitS % 60 === 0 ? `${waitS / 60} minutes` : `${waitS}s`;
  return [
    ...meterLines(meter),
    `export PORT=${port}`,
    `log=$(mktemp)`,
    `url=http://127.0.0.1:${port}`,
    `answers() { if command -v curl >/dev/null 2>&1; then curl -s -o /dev/null --max-time 5 "$1"; elif command -v wget >/dev/null 2>&1; then wget -q -T 5 -O /dev/null "$1"; rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 8 ]; else node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).then(() => process.exit(0), () => process.exit(1))' "$1"; fi; }`,
    // A pod's services share its network: a port something already serves would pass a test against the wrong build.
    `if answers "$url"/; then echo "[afk] something already serves on $url, so the copy can't"; metered; exit 96; fi`,
    `( ${copy.run} ) > "$log" 2>&1 &`,
    `copy=$!`,
    `started=$(date +%s)`,
    `said=0`,
    `until answers "$url"${sq(copy.health)}; do`,
    `  if ! kill -0 "$copy" 2>/dev/null; then echo "[afk] the copy exited before it served:"; tail -n 80 "$log"; metered; exit 97; fi`,
    `  waited=$(( $(date +%s) - started ))`,
    `  if [ "$waited" -ge ${waitS} ]; then echo "[afk] the copy didn't answer within ${within}, after \${waited}s:"; tail -n 80 "$log"; kill "$copy" 2>/dev/null; metered; exit 98; fi`,
    `  if [ $((waited - said)) -ge ${progressS} ]; then said=$waited; echo "[afk] the copy hasn't answered after \${waited}s; its last line: $(tail -n 1 "$log")"; fi`,
    `  sleep ${probeS}`,
    `done`,
    `echo "[afk] the copy answers on $url after $(( $(date +%s) - started ))s"`,
    `export ${baseUrl}="$url"`,
    flags ? `${slow} ${flags}` : slow,
    `code=$?`,
    `metered`,
    `[ "$code" -eq 0 ] || { echo "[afk] the copy's last lines:"; tail -n 40 "$log"; }`,
    `exit "$code"`,
  ].join("\n");
}

/** The journey's fast check as its replay from a cell runs it: the copy and the test in one pod, held to the copy's memory and CPU where it names them. */
export function podReplayCheck(fast: Check, copy: JourneyCopy, baseUrl: string, decl: JourneyDeclaration): Check {
  return {
    ...fast,
    run: podReplayRun(copy, baseUrl, decl.slow, POD_COPY_PORT, POD_COPY_WAIT_S, { limitBytes: copy.memoryBytes ?? fast.memoryBytes }),
    report: null,
    handsBack: null,
    paths: null,
    timeoutMs: fast.timeoutMs + POD_COPY_WAIT_S * 1000,
    memoryBytes: copy.memoryBytes ?? fast.memoryBytes,
    cpuMillis: copy.cpuMillis ?? fast.cpuMillis,
  };
}

/** The exit a round's pod takes where the staging place doesn't answer, before its test runs (AFK-5510). */
export const UNREACHED_EXIT = 95;
/** The words a round's pod says that with, before the URL (AFK-6080): read back as the lost attempt's reason. */
const UNANSWERED = "the staging place didn't answer at";

/**
 * What a round's pod runs on staging (AFK-5510): no copy, so nothing is
 * built or served in the pod. It first asks the staging place's URL once,
 * through whatever proxy the pod has (curl, wget or node, whichever the
 * image has), and where nothing answers, or the answer is a 5xx, says so and
 * exits {@link UNREACHED_EXIT} without running the test: the place's fault,
 * which comes back as a test that never ran, so the round counts it lost.
 * Otherwise `base_url:`'s variable is the place's URL, and the journey's
 * slow command runs against it with a blob reporter, exiting as the test
 * does. Its meter says the pod's memory peak throughout (AFK-4230). A soak's
 * load run (AFK-5515) runs its command the same way with no `flags`.
 *
 * With `roomWaits`, the path `.afk/journeys.yaml`'s `room_waits:` names
 * (AFK-8193), a test that exited other than 0 asks the place it for the
 * test's own run, from the moment before the test to the moment it exited,
 * and prints what it answered on one line after {@link ROOM_WAITED}, which
 * `replayInCell` reads. An answer that isn't its JSON prints nothing, so
 * the failure stays the journey's.
 */
export function podStagingRun(baseUrl: string, url: string, slow: string, meter: PodMeter = {}, flags: string = SLOW_FLAGS, roomWaits: string | null = null): string {
  return [
    ...meterLines(meter),
    `url=${sq(url)}`,
    // The status the place answers with, or 000 where nothing answers.
    `status() { if command -v curl >/dev/null 2>&1; then curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$1" || true; elif command -v wget >/dev/null 2>&1; then wget -S --spider -T 20 -t 1 "$1" 2>&1 | sed -nE 's#^ *HTTP/[0-9.]+ ([0-9]{3}).*#\\1#p' | tail -n 1; else NODE_USE_ENV_PROXY=1 node -e 'fetch(process.argv[1], { redirect: "manual", signal: AbortSignal.timeout(20000) }).then((r) => console.log(r.status), (e) => { console.error(String(e.cause ?? e)); console.log("000"); })' "$1"; fi; }`,
    `got=$(status "$url")`,
    `case "$got" in [1-4][0-9][0-9]) ;; *) echo "[afk] ${UNANSWERED} $url (status \${got:-none}), so its test didn't run"; metered; exit ${UNREACHED_EXIT} ;; esac`,
    `export ${baseUrl}="$url"`,
    ...(roomWaits ? [`began=$(date -u +%Y-%m-%dT%H:%M:%SZ)`] : []),
    flags ? `${slow} ${flags}` : slow,
    `code=$?`,
    ...(roomWaits ? roomWaitLines(roomWaits) : []),
    `metered`,
    `exit "$code"`,
  ].join("\n");
}

/** The words a round's pod prints what the place said waited for room with, before its JSON (AFK-8193). */
const ROOM_WAITED = "the staging place's room waits during the test:";

/** Where the test failed, the place's room waits over its run, asked once, printed on one line where they are its JSON. */
function roomWaitLines(path: string): string[] {
  return [
    `if [ "$code" -ne 0 ]; then`,
    `  ended=$(date -u +%Y-%m-%dT%H:%M:%SZ)`,
    `  at="\${url%/}"${sq(path)}"?since=$began&until=$ended"`,
    // The body the place answers with, or nothing where it doesn't.
    `  if command -v curl >/dev/null 2>&1; then waits=$(curl -s --max-time 20 "$at" || true); elif command -v wget >/dev/null 2>&1; then waits=$(wget -q -O - -T 20 -t 1 "$at" 2>/dev/null || true); else waits=$(NODE_USE_ENV_PROXY=1 node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(20000) }).then((r) => r.text()).then((t) => console.log(t), () => {})' "$at"); fi`,
    `  waits=$(printf '%s' "$waits" | tr -d '\\n' | head -c 4000)`,
    `  case "$waits" in '{"waits":'*) echo "[afk] ${ROOM_WAITED} $waits" ;; esac`,
    `fi`,
  ];
}

/** The room waits a round's pod printed (AFK-8193): each session's id and when its wait began, none where it printed none or they don't read. */
export function roomWaitsIn(output: string): { session: string; since: string }[] {
  const line = output.split("\n").find((l) => l.startsWith(`[afk] ${ROOM_WAITED} `));
  if (!line) return [];
  try {
    const said = JSON.parse(line.slice(`[afk] ${ROOM_WAITED} `.length)) as { waits?: unknown };
    if (!Array.isArray(said.waits)) return [];
    return said.waits.filter((w): w is { session: string; since: string } => typeof w?.session === "string" && typeof w?.since === "string").map((w) => ({ session: w.session, since: w.since }));
  } catch {
    return [];
  }
}

/** A test's error that says it couldn't reach the place, not that the journey failed: the browser's or Node's network errors (AFK-5510). */
export const UNREACHED = /net::ERR_(NAME_NOT_RESOLVED|CONNECTION_(REFUSED|RESET|CLOSED|TIMED_OUT)|ADDRESS_UNREACHABLE|TUNNEL_CONNECTION_FAILED|PROXY_CONNECTION_FAILED|TIMED_OUT|INTERNET_DISCONNECTED)|\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH)\b/;

/** The journey's fast check as a round on staging runs it: the test alone, at the check's own memory and timeout. */
export function podStagingCheck(fast: Check, baseUrl: string, url: string, decl: JourneyDeclaration, roomWaits: string | null = null): Check {
  return { ...fast, run: podStagingRun(baseUrl, url, decl.slow, { limitBytes: fast.memoryBytes }, SLOW_FLAGS, roomWaits), report: null, handsBack: null, paths: null };
}

/**
 * A replay on a hub (AFK-3703): the journey's fast check as a pod of its
 * own in the cell that serves the product's client, outside `check_runs`,
 * as a recording runs there (AFK-3519) but with no kit. Its command serves
 * the product at the commit beside the test (`copy:`), so the pod reaches
 * nothing a landing's check doesn't. `compose` reads the blob report in the
 * pod, and only what the run came to comes back: with no kit, a test that
 * passed records no page, `no-pages`, the one kind that passes here.
 */
async function replayInCell(
  product: Product,
  journey: Journey,
  r: ReplayUnderWay,
  at: { bare: string; scratch: string; file: JourneysFile; decl: JourneyDeclaration; baseUrl: string; signal: AbortSignal; staging?: { url: string } },
  failed: (failedStep: string | null, error: string, peakBytes?: number | null, lost?: boolean) => Promise<void>,
): Promise<void> {
  const { bare, scratch, file, decl, staging } = at;
  // Set once the pod has come back: each failure after that ends with its peak (AFK-4230).
  let peak: { bytes: number | null; limit: number | null } | null = null;
  // Last, so the error's own first line still leads; the record keeps 4000 characters.
  const fail = (failedStep: string | null, error: string, lost = false) =>
    peak ? failed(failedStep, `${error.slice(0, 3900)}\n${peakWords(peak.bytes, peak.limit)}`, peak.bytes, lost) : failed(failedStep, error, null, lost);
  // What the infrastructure lost (AFK-5510): it runs again and refuses nothing. Against a copy, once more, and a second loss fails (AFK-6522).
  const lose = (error: string) => fail(null, error, true);
  if (!staging && !file.copy) return await fail(null, `${JOURNEYS_PATH} at ${short(r.sha)} names no copy:, how a replay from a cell serves ${product.name} at its commit`);
  const checksText = await git(["show", `${r.sha}:${CHECKS_PATH}`], bare);
  let fast: Check | undefined;
  let checks: ReturnType<typeof parseChecks> | null = null;
  try {
    checks = checksText === null ? null : parseChecks(checksText);
    fast = checks?.checks.find((c) => c.name === decl.fast);
  } catch {
    checks = null;
  }
  if (!checks || !fast) return await fail(null, `${CHECKS_PATH} at ${short(r.sha)} declares no check ${decl.fast}, which its fast: names`);
  if (fast.where !== "image") return await fail(null, `its fast: check ${decl.fast} runs on a Mac, and a replay from a cell runs a check that runs in an image`);
  const clone = path.join(/*turbopackIgnore: true*/ scratch, "clone");
  const out = path.join(/*turbopackIgnore: true*/ scratch, "out");
  await removeTree(scratch);
  await mkdir(out, { recursive: true });
  // Whatever user the check's image runs as writes the blob report.
  await chmod(out, 0o777);
  if ((await git(["clone", "--quiet", "--shared", "--no-checkout", bare, clone], scratch)) === null) return await lose(`afk couldn't clone ${r.repoName} to replay it`);
  const check = staging ? podStagingCheck(fast, at.baseUrl, staging.url, decl, file.roomWaits) : podReplayCheck(fast, file.copy!, at.baseUrl, decl);
  const ctx = { product, repo: product.repos.find((x) => x.name === r.repoName) ?? product.repos[0], clone, bare, sha: r.sha, mainSha: r.sha, landingId: null, sessionId: null, trigger: "schedule" as const, shell: await checkShell() };
  // Ended since its stop was registered (AFK-10063): its row says why, and no await comes between this and the place.
  if (at.signal.aborted) return;
  // A pod the client's quota refuses waits for room, as a landing's checks may hold it, in
  // the one place every pod in its checks namespace waits (cell.ts, `withRoom`), up to the
  // replay's own bound (AFK-4041).
  const outcome = await placeFor(product)
    .record(ctx, checks, check, { kit: null, out, test: decl.test, roomMs: roomWaitMs(), signal: at.signal, ...(staging ? { replay: true } : {}) })
    .catch((e: Error) => ({ state: "error" as const, output: e.message, result: null }));
  // Its pod found no room in its cell within its bound (AFK-8989): its row stays under way, and the next sweep runs it again in its place.
  if ("room" in outcome && outcome.room) return log.info("journeys", `the replay ${r.id.slice(0, 8)} against ${short(r.sha)} found no room in its cell, and runs again at the next sweep`);
  peak = { bytes: peakOf(outcome.output), limit: check.memoryBytes };
  const ended = outcome.state.replace("_", " ");
  const tail = outcome.output.split("\n").slice(-40).join("\n");
  const result = outcome.result;
  if (!result) return await lose(`its replay didn't come back from its cell (it ${ended}):\n${tail}`);
  // Only a kind named here passes, so a kind added later fails the gate until it is judged here.
  switch (result.kind) {
    case "no-run": {
      // On staging, a place that didn't answer says so before its test runs: that is the reason, first (AFK-6080).
      const unanswered = staging ? outcome.output.split("\n").find((l) => l.startsWith(`[afk] ${UNANSWERED} `)) : undefined;
      if (unanswered) return await lose(`it couldn't reach ${staging!.url}: ${unanswered.slice("[afk] ".length)}\n${tail}`);
      return await lose(`its test ${decl.test.name} never ran (it ${ended}):\n${tail}`);
    }
    case "failed": {
      const error = result.error ?? `it ${ended}:\n${tail}`;
      // On staging, a test that couldn't reach the place is lost, never the journey's failure.
      if (staging && UNREACHED.test(error)) return await lose(`it couldn't reach ${staging.url}${result.failedStep ? ` at step ${result.failedStep}` : ""}: ${error}`);
      // On staging, a step that failed while what the test started there waited for room is the place's capacity, never the journey's failure (AFK-8193).
      // The first line, the reason a held round compares, names no session, so a hold for the same cause repeats quietly (AFK-6389).
      const waited = staging ? roomWaitsIn(outcome.output) : [];
      if (waited.length) {
        const named = waited.map((w) => `session ${w.session} waiting since ${Number.isNaN(Date.parse(w.since)) ? w.since : utcWords(w.since)}`).join(", ");
        return await lose(`it failed${result.failedStep ? ` at step ${result.failedStep}` : ""} while ${staging!.url} ${NO_ROOM}\nthe waits: ${named}\n${error}`);
      }
      return await fail(result.failedStep, error);
    }
    case "read":
      return await fail(null, `its replay came back read, as a terminal's or http's recording, which a replay never asks for`);
    case "recorded":
      return await fail(null, "its replay came back with a clip, though it runs no kit to record one");
    case "no-simulator":
      return await fail(null, "its replay came back as a recording that left no simulator, which a replay never asks for");
    case "no-pages":
      // No kit records no page: a test that passed, in a run that ended 0, comes back so, its steps timed (AFK-4637).
      return await endPassed(product, journey, r, decl, result.timed ?? null, peak.bytes, `in its cell; ${peakWords(peak.bytes, peak.limit).replace("[afk] ", "")}`);
    default: {
      const unknown: never = result;
      return await fail(null, `its replay came back as ${(unknown as { kind: string }).kind}, which a replay doesn't read as a pass`);
    }
  }
}

/* ---------- a simulator's or a terminal's, as its recording runs (AFK-4638) ---------- */

/**
 * A simulator or terminal journey's replay (AFK-4638): its fast check run
 * as its recording's slow run is (`recordingCheck`), wherever the product's
 * checks run, at the commit, with no copy and no `base_url:`, since what it
 * tests is built from that tree. A simulator's runs through its Mac journey
 * check, whose job composes a clip that is thrown away here: only each
 * step's time as the run took it comes back. A terminal's runs under a pty
 * with no kit, unless it records http, whose proxy is afk's; its steps are
 * the runner's named steps where it names them, else each command
 * `retime` would show, timed on the run's own clock.
 */
async function replayAsRecorded(
  product: Product,
  journey: Journey,
  r: ReplayUnderWay,
  at: { bare: string; scratch: string; decl: JourneyDeclaration; signal: AbortSignal },
  fail: (failedStep: string | null, error: string, lost?: boolean) => Promise<void>,
): Promise<void> {
  const { bare, scratch, decl } = at;
  // What the infrastructure lost, as a browser's replay counts it (AFK-6081): on a round, it runs again and refuses nothing; against the commit, once more (AFK-6522).
  const lose = (error: string) => fail(null, error, true);
  const kinds = recordKinds(decl);
  const unfit = unrecordable(kinds);
  if (unfit) return await fail(null, unfit);
  const checksText = await git(["show", `${r.sha}:${CHECKS_PATH}`], bare);
  let checks: ReturnType<typeof parseChecks> | null = null;
  try {
    checks = checksText === null ? null : parseChecks(checksText);
  } catch {
    checks = null;
  }
  const fast = checks?.checks.find((c) => c.name === decl.fast);
  if (!checks || !fast) return await fail(null, `${CHECKS_PATH} at ${short(r.sha)} declares no check ${decl.fast}, which its fast: names`);
  const sim = decl.surfaces.find((s) => s.kind === "simulator") ?? null;
  if (sim && !fast.mac?.journey) return await fail(null, `it runs on a simulator, and its fast: check ${decl.fast} isn't a Mac journey check (mac: kind: journey), which a simulator journey replays through`);
  const clone = path.join(/*turbopackIgnore: true*/ scratch, "clone");
  const out = path.join(/*turbopackIgnore: true*/ scratch, "out");
  const kit = path.join(/*turbopackIgnore: true*/ scratch, "kit");
  await removeTree(scratch);
  await mkdir(out, { recursive: true });
  // Whatever user the check's image runs as writes what it records.
  await chmod(out, 0o777);
  if (kinds.http) {
    await mkdir(kit, { recursive: true });
    for (const f of HTTP_KIT_FILES) await copyFile(path.join(/*turbopackIgnore: true*/ kitSource(), f), path.join(/*turbopackIgnore: true*/ kit, f));
  }
  if ((await git(["clone", "--quiet", "--shared", "--no-checkout", bare, clone], scratch)) === null) return await lose(`afk couldn't clone ${r.repoName} to replay it`);
  const check = recordingCheck(fast, decl, kinds);
  const browser = decl.surfaces.find((s) => s.kind === "browser") ?? null;
  const labels = { browser: browser ? browser.name : null, simulator: sim ? `${sim.name} · ${fast.mac!.journey!.device}` : null };
  const ctx = { product, repo: product.repos.find((x) => x.name === r.repoName) ?? product.repos[0], clone, bare, sha: r.sha, mainSha: r.sha, landingId: null, sessionId: null, trigger: "schedule" as const, shell: await checkShell() };
  // Ended since its stop was registered (AFK-10063): its row says why, and no await comes between this and the place.
  if (at.signal.aborted) return;
  const outcome: RecordOutcome = await placeFor(product)
    .record(ctx, checks, check, { kit: kinds.http ? kit : null, out, test: decl.test, labels, roomMs: roomWaitMs(), signal: at.signal }, { terminal: kinds.terminal, http: kinds.http, browser: kinds.browser })
    // Nothing read back, so a terminal's run that afk's own error ended is lost too.
    .catch((e: Error) => ({ state: "error" as const, output: e.message, result: null, read: null }));
  if (outcome.room) return log.info("journeys", `the replay ${r.id.slice(0, 8)} against ${short(r.sha)} found no room in its cell, and runs again at the next sweep`);
  const ended = outcome.state.replace("_", " ");
  const tail = outcome.output.split("\n").slice(-40).join("\n");
  if (kinds.terminal) {
    const rules = await currentRules();
    // A cell reads its run where it ran (AFK-3699); Colima hands back its chunks as they came.
    const read = outcome.read ?? null;
    if ("read" in outcome && !read?.terminal) return await lose(`its terminal's output didn't come back from its cell (it ${ended}):\n${tail}`);
    const term = redactedTerminal(read?.terminal ?? readTerminal(outcome.chunks ?? []), rules);
    const blob = read ? read.blob : readBlobRun(await blobEvents(out).catch(() => []), decl.test);
    const named = blob !== null && blob.steps.length > 0;
    if (outcome.state !== "passed" || (blob !== null && blob.status !== "passed")) {
      const commands = terminalStepTimes(term);
      const step = blob && named ? failedStepOf(blob) : commands.length > 0 ? `${commands.length}. ${commands.at(-1)!.title}` : null;
      const error = blob?.steps.find((st) => st.error)?.error ?? blob?.errors[0] ?? `it ${ended}:\n${tail}`;
      return await fail(step, error);
    }
    const timed = named ? stepTimes(blob) : terminalStepTimes(term);
    if (timed.length === 0) return await fail(null, "its run ran no command afk could time as a step");
    return await endPassed(product, journey, r, decl, timed.map((s) => ({ ...s, title: redactText(s.title, rules).text })), null, `a terminal in ${timed.length} steps`);
  }
  // A simulator's: its Mac job read and composed the run where it ran.
  const result = outcome.result;
  if (!result) return await lose(`its replay didn't come back from its Mac (it ${ended}):\n${tail}`);
  // Only a kind named here passes, so a kind added later fails the gate until it is judged here.
  switch (result.kind) {
    case "no-run":
      return await lose(`its test ${decl.test.name} never ran (it ${ended}):\n${tail}`);
    case "failed":
      return await fail(result.failedStep, result.error ?? `it ${ended}:\n${tail}`);
    case "no-simulator":
      return await fail(null, "its run on the Mac left no recording of the simulator");
    case "no-pages":
      return await fail(null, "its run on the Mac recorded no page of its browser");
    case "read":
      return await fail(null, "its replay came back read, as a terminal's or http's run, though it runs on a simulator");
    case "recorded":
      if (!result.timed) return await fail(null, "its Mac job's compose sent back no step times: it ran a kit before AFK-4638");
      return await endPassed(product, journey, r, decl, result.timed, null, `on ${labels.simulator} in ${result.timed.length} steps`);
    default: {
      const unknown: never = result;
      return await fail(null, `its replay came back as ${(unknown as { kind: string }).kind}, which a replay doesn't read as a pass`);
    }
  }
}
