import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES } from "./child-output";
import { chmod, copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parseChecks, CHECKS_PATH, type Check } from "./checks";
import { checkShell, CLIP_FILE, placeFor, type RecordOutcome } from "./check-place";
import type { ClockSpec } from "./clock";
import { composeClip } from "./clip-compose";
import { blobEvents, failedStepOf, holdsOf, readBlobRun, readPlainFile, sourcesOf, stepsCutWords } from "./journey-blob";
import { endRecording, getRecording, journeysLastRecorded, markJourneysChanged, openRecordings, placeRecording, recordingClipDeleted, recordingClipsDue, requeueRecording, startRecording, startTodoRecording } from "./store/bound/journey-recordings";
import { journeysNeverRecorded } from "./store/bound/journey-replays";
import { getJourney, journeysOnProduct, todosNamingJourneys } from "./store/bound/journeys";
import { getProduct } from "./store/bound/products";
import type { Journey } from "./domain/journeys";
import type { Product, ProductRepo } from "./domain/products";
import { bareRepoPath } from "./git-remote";
import { HTTP_KIT_FILES, KIT_FILES, kitSource, recorderStamp, recordingCheck } from "./journey-kit";
import { journeysNamed } from "./journey-lines";
import { criteriaOf, declarationsAt, journeyChanges, reasonLine } from "./journey-changes";
import { JOURNEYS_PATH, recordKinds, unrecordable, type JourneyDeclaration, type JourneysFile, type RecordKinds } from "./journeys-spec";
import { POD_COPY_WAIT_S, podReplayCheck } from "./journey-replay";
import { exchangesOf, readExchanges, scrubbed, stepAt, toHar, walkThrough, type Exchange, type Placed } from "./http-record";
import { HTTP_LOG } from "./journey-surfaces";
import { redactText, type Rules } from "./redaction";
import { currentRules } from "./redaction-rules";
import { redactedBlob, redactedTerminal } from "./record-read";
import { removeTree } from "./remove-tree";
import { journeyClipPath, journeyClipsDir, LANDER_ROOT } from "./repo-path";
import type { JourneyRecording, JourneyRecordingStep } from "./store/journey-recordings";
import { plainText, readTerminal, retime, type TerminalRun } from "./terminal-cast";
import { acceptsMoved } from "./accepts-wait";
import { closeRecordingFix, keepMainFailure, markAfkFaults } from "./journey-fix-todos";
import { afkFaultOf, CLONE_FAILED, NOT_BACK, RECORDER_FAILED } from "./journey-faults";
import { PLACE_CHANGED, placeChanged, placeStamp } from "./journey-place";
import { log } from "./log";
import { recordingsKept } from "./journey-keep";

const exec = promisify(execFile);

/* ---------------------------------------------------------------------------
 * A changed journey, recorded (AFK-1861, P6 of AFK-1826's plan).
 *
 * - **Changed.** A landing that lands marks a journey main declares changed
 *   where it touched the journey's test file or its entry in
 *   `.afk/journeys.yaml`, where the landed todo's `Journey:` line names it, or
 *   where it made the journey complete (`changedJourneys`, by
 *   `journey-changes.ts`'s rule, AFK-3754). Only a complete
 *   journey is marked: one being built has its test switched off.
 *   A journey the landed todo's Accept covers, carried through its landing,
 *   isn't marked (AFK-5509): its Accept counts at the landed commit.
 * - **Recorded** by the recordings sweep, once no open todo naming it is on
 *   Activity (being built or verified), at main's newest commit, so landings
 *   that pile up are recorded once. A recording is handed to its cell only
 *   while nothing waits for room there (`recordRoom`, AFK-8989), one a cell
 *   a tick, since a run's need is known only once its pod asks; one whose pod
 *   found no room within its bound waits again in its place, as does one
 *   the line lost (its cell's agent restarted under it, its pod went with its
 *   node), once in a row (AFK-12806).
 * - **The slow run** is the journey's fast check run once more, its command
 *   swapped for the declaration's `slow` with a blob reporter appended, on a
 *   tree of its own at that commit (`CheckPlace.record`), with afk's kit
 *   (`plugin/afk/driving/preload.cjs`) preloaded from outside. Nothing in the
 *   product's test names afk. It runs on a Mac's Colima, or as a pod in a
 *   cell, which reads and composes it there and hands back only the clip
 *   (AFK-3519). A journey marked `replay: copy` (AFK-10901) is recorded as
 *   a round replays it, against a copy at that commit served in the same pod
 *   with `copy:`'s command, its base URL pointed there (`recordingCheckOf`).
 * - **A simulator journey** (AFK-1864) is one whose fast check is a Mac
 *   journey check: its slow run is that job run once more as a recording,
 *   where the Mac also records the simulator's screen, logs each idb tap and
 *   taps its sound, every stamp by the job Mac's one clock. The job composes
 *   the clip itself and hands back only that and what it came to
 *   (`job-compose.ts`, AFK-3651), on a hub and on a Mac's afk alike.
 * - **The clip** is composed by `composeRecording` (`journey-blob.ts`) from
 *   the recorded pages and the simulator, with a chapter at each of the
 *   test's top-level named steps, read from the blob report, and kept under
 *   `AFK_HOME/clips/journeys/<journey id>`.
 * - **A failed slow run** is a failed recording naming the step it failed
 *   in, a run the line lost a second time in a row among them, and is not
 *   run again until the journey changes again, or afk's recorder does
 *   (`queueRecorderChanged`), or, where `afkFaultOf` calls the failure
 *   afk's own, the place it ran in does (`queuePlaceChanged`, AFK-5607).
 *   Its journey
 *   keeps one fix todo, whose `Journey:` line names it, so landing the fix
 *   records it again; each further failure is a dated line on it.
 * - **A todo's recording** (AFK-5505) is queued by its Do's
 *   `record_journeys` at its branch head, and run at that head whatever is
 *   in flight, since that Do is the one in flight. Its end tells the Do
 *   (`acceptsMoved`) rather than filing a fix todo: the Do fixes its branch.
 * ------------------------------------------------------------------------- */

/** What a landing knows of a journey, for `changedJourneys`. */
export interface LandingFacts {
  /** Main's declarations before the landing; null where main had no file. */
  before: JourneyDeclaration[] | null;
  /** Main's declarations as landed. */
  after: JourneyDeclaration[];
  /** The paths the landing changed. */
  paths: string[];
  /** The landed todo, where it was one, and the journeys its `Journey:` line names. */
  todo: { ref: string; names: string[] } | null;
  /** The journeys this landing made complete. */
  completed: string[];
  /** The product's journeys, as they stand once the landing has landed. */
  journeys: Pick<Journey, "ref" | "state">[];
}

/**
 * The complete journeys a landing changed, each with why, as
 * `journeyChanges` decides it: it was made complete here, its test file or
 * its entry changed, or the landed todo names it, the first of those that
 * holds. A journey main doesn't declare once landed has nothing to record.
 */
export function changedJourneys(f: LandingFacts): { ref: string; reason: string }[] {
  const complete = new Set(f.journeys.filter((j) => j.state === "complete").map((j) => j.ref));
  const changes = journeyChanges({
    before: f.before,
    after: f.after,
    paths: f.paths,
    named: f.todo ? [{ todo: f.todo.ref, refs: f.todo.names }] : [],
    completed: f.completed,
  });
  return f.after.flatMap((d) => {
    const first = changes.get(d.ref)?.[0];
    return complete.has(d.ref) && first ? [{ ref: d.ref, reason: reasonLine(first) }] : [];
  });
}

async function git(args: string[], cwd: string): Promise<string | null> {
  return exec("git", args, { cwd, timeout: 30_000, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => r.stdout,
    () => null,
  );
}

/** A commit's declarations, or null where it has no journeys file that parses. */
async function declarationsOf(bare: string, sha: string): Promise<JourneyDeclaration[] | null> {
  return (await journeysFileOf(bare, sha))?.journeys ?? null;
}

/** A commit's journeys file, or null where it has none that parses. */
async function journeysFileOf(bare: string, sha: string): Promise<JourneysFile | null> {
  const at = await declarationsAt(bare, sha);
  return at.state === "read" ? at.file : null;
}

/** A commit's journeys file, null where it has none that parses, and the declaration in it of `ref`, undefined where it has none. */
async function declaredIn(bare: string, sha: string, ref: string): Promise<{ file: JourneysFile | null; decl: JourneyDeclaration | undefined }> {
  const file = await journeysFileOf(bare, sha);
  return { file, decl: file?.journeys.find((d) => d.ref === ref) };
}

/**
 * The check a journey's slow run runs as: its recording's, or, for a journey
 * marked `replay: copy` in a file whose `copy:` and `base_url:` serve it, the
 * copy and the test in one pod as a round's attempt runs them
 * (`podReplayCheck`), with a recording's time beside the copy's wait (AFK-10901).
 */
export function recordingCheckOf(fast: Check, decl: JourneyDeclaration, kinds: RecordKinds, file: Pick<JourneysFile, "copy" | "baseUrl">): Check {
  const check = recordingCheck(fast, decl, kinds);
  const served = decl.onCopy ? file.copy : null;
  if (!served || !file.baseUrl) return check;
  // The kit records the test's pages alone: the copy's server, and the browsers its sessions start, never see AFK_KIT_OUT.
  const copy = { ...served, run: `unset AFK_KIT_OUT; ${served.run}` };
  return { ...podReplayCheck(fast, copy, file.baseUrl, decl), timeoutMs: check.timeoutMs + POD_COPY_WAIT_S * 1000 };
}

/**
 * Mark the journeys a landing changed, once it has landed: the lander calls
 * this after main moved from `before` to `landed`. A journey the landed
 * todo's Accept `covered`, carried to `landed` (AFK-5509), is left alone:
 * that Accept is of a recording that already holds every change to it.
 * Never throws.
 */
export async function markAfterLanding(product: Product, repo: ProductRepo, at: { before: string; landed: string; todoRef: string | null; completed: string[]; covered?: string[] }): Promise<void> {
  try {
    const bare = bareRepoPath(product.slug, repo.name);
    const after = await declarationsOf(bare, at.landed);
    if (!after || after.length === 0) return;
    const [before, diff, journeys, criteria] = await Promise.all([
      declarationsOf(bare, at.before),
      git(["diff", "--name-only", at.before, at.landed], bare),
      journeysOnProduct(product.id),
      at.todoRef ? criteriaOf([at.todoRef]).then((c) => c.get(at.todoRef!) ?? null) : Promise.resolve(null),
    ]);
    const refs = after.map((d) => d.ref);
    const changed = changedJourneys({
      before,
      after,
      paths: (diff ?? "").split("\n").filter(Boolean),
      todo: at.todoRef ? { ref: at.todoRef, names: journeysNamed(criteria, refs) } : null,
      completed: at.completed,
      journeys,
    }).filter((c) => !at.covered?.includes(c.ref));
    if (changed.length === 0) return;
    await markJourneysChanged(product.id, repo.name, changed);
    log.info("journeys", `${changed.map((c) => `${c.ref} (${c.reason})`).join(", ")} changed at ${at.landed.slice(0, 12)}, to be recorded`);
  } catch (e) {
    log.warn("journeys", `${product.slug}/${repo.name}'s changed journeys weren't marked`, e);
  }
}

/* ---------- the blob report and what the slow run left ---------- */

export { blobEvents, failedStepOf, firstSampleOf, holdsOf, plainFilesIn, readBlobRun, readPlainFile, simulatorSurface, sourcesOf, tapsOf, type BlobRun } from "./journey-blob";
export { redactedTerminal } from "./record-read";

/* ---------- a recording's fix todo ---------- */

/** Once a recording of main is recorded, close its repo's fix todo where every journey it names has recorded again (AFK-7101). */
async function closeFixOnRecorded(product: Product, recordingId: string, ref: string): Promise<void> {
  if ((await getRecording(recordingId))?.state !== "recorded") return;
  await closeRecordingFix(product, ref).catch((e) => log.warn("journeys", `${ref}'s recording fix todo wasn't closed`, e));
}

/* ---------- a terminal's and http's recording (AFK-1865) ---------- */

/** A failed terminal run's last lines, as text, for its failure. */
function tailText(run: TerminalRun): string {
  return plainText(
    run.events
      .filter((e) => e.kind === "output")
      .map((e) => e.data)
      .join(""),
  ).slice(-2000);
}

/** The proxy's exchanges in `out`, read as untrusted, credentials dropped and the rest redacted, and how many past the kept ones it held. */
export async function exchangesIn(out: string, rules: Rules): Promise<{ exchanges: Exchange[]; cut: number }> {
  const text = await readPlainFile(path.join(/*turbopackIgnore: true*/ out, HTTP_LOG));
  const read = text ? exchangesOf(text.toString("utf8")) : { exchanges: [], cut: 0 };
  return { exchanges: read.exchanges.map((e) => scrubbed(e, rules)), cut: read.cut };
}

/** Exchanges placed on a recording's timeline, each where `offsetOf` says it falls. */
export function placeOnTimeline(exchanges: readonly Exchange[], offsetOf: (e: Exchange) => number, steps: readonly { offsetMs: number }[]): Placed[] {
  const starts = steps.map((s) => s.offsetMs);
  return exchanges.map((exchange) => {
    const offsetMs = offsetOf(exchange);
    return { exchange, offsetMs, step: stepAt(offsetMs, starts) };
  });
}

/** Keep a recording's exchanges as HAR beside its clip: the file's name. */
async function keepHar(journeyId: string, recordingId: string, placed: Placed[], cut: number): Promise<string> {
  const name = `${recordingId}.har`;
  await writeFile(journeyClipPath(journeyId, name), toHar(placed, 0, cut));
  return name;
}

/**
 * Run one recording to its end: a clone of the repo at its commit, the
 * journey's fast check run as its slow run, the clip composed and kept.
 * Never throws: whatever goes wrong is its failure.
 */
async function recordOne(product: Product, repo: ProductRepo, rec: JourneyRecording & { ref: string }, sha: string): Promise<void> {
  const journey = await getJourney(rec.journeyId);
  if (!journey) return;
  const bare = bareRepoPath(product.slug, repo.name);
  const scratch = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees", `record-${rec.id.slice(0, 8)}`);
  const clone = path.join(/*turbopackIgnore: true*/ scratch, "clone");
  const kit = path.join(/*turbopackIgnore: true*/ scratch, "kit");
  const out = path.join(/*turbopackIgnore: true*/ scratch, "out");
  const fail = async (failedStep: string | null, error: string, steps?: JourneyRecordingStep[]) => {
    const rules = await currentRules();
    const said = redactText(error, rules).text;
    await endRecording(rec.id, { state: "failed", failedStep, error: said, ...(steps ? { steps } : {}) });
    if (rec.todoId) {
      log.info("journeys", `${journey.ref}'s recording for a todo at ${sha.slice(0, 12)} failed${failedStep ? ` at step ${failedStep}` : ""}`);
      return;
    }
    // A failure in afk's own steps goes to afk's own list, never the recorded product's (AFK-5912).
    const fix = await keepMainFailure(product, journey, { recording: rec.id, repo: repo.name, sha, failedStep, error: said }).catch((e) => {
      log.warn("journeys", `${journey.ref}'s recording fix todo wasn't kept`, e);
      return null;
    });
    const kept = fix?.ref ? `; ${fix.ref} keeps it${fix.fault ? `, afk's own (${fix.fault})` : ""}` : "";
    log.info("journeys", `${journey.ref}'s recording at ${sha.slice(0, 12)} failed${failedStep ? ` at step ${failedStep}` : ""}${kept}`);
  };
  try {
    await removeTree(scratch);
    for (const d of [kit, out]) await mkdir(d, { recursive: true });
    // Whatever user the check's image runs as writes the recordings.
    await chmod(out, 0o777);
    for (const f of KIT_FILES) await copyFile(path.join(/*turbopackIgnore: true*/ kitSource(), f), path.join(/*turbopackIgnore: true*/ kit, f));
    if ((await git(["clone", "--quiet", "--shared", "--no-checkout", bare, clone], scratch)) === null) return await fail(null, `${CLONE_FAILED}${repo.name} to record it`);
    const { file: journeys, decl } = await declaredIn(bare, sha, journey.ref);
    if (!decl) return await fail(null, `main's ${JOURNEYS_PATH} at ${sha.slice(0, 12)} doesn't declare ${journey.ref}`);
    const kinds = recordKinds(decl);
    const unfit = unrecordable(kinds);
    if (unfit) return await fail(null, unfit);
    if (kinds.http) for (const f of HTTP_KIT_FILES) await copyFile(path.join(/*turbopackIgnore: true*/ kitSource(), f), path.join(/*turbopackIgnore: true*/ kit, f));
    const checksText = await git(["show", `${sha}:${CHECKS_PATH}`], bare);
    const file = checksText === null ? null : parseChecks(checksText);
    const fast = file?.checks.find((c) => c.name === decl.fast);
    if (!file || !fast) return await fail(null, `${CHECKS_PATH} at ${sha.slice(0, 12)} declares no check ${decl.fast}, which its fast: names`);
    // Where its slow run goes, beside afk's install, so a failure there is tried again once that place changes (AFK-5607).
    await placeRecording(rec.id, await placeStamp(product, fast.where === "mac" ? "mac" : "cell")).catch((e) => log.warn("journeys", `${journey.ref}'s recording's place wasn't kept`, e));
    const simSurface = decl.surfaces.find((s) => s.kind === "simulator") ?? null;
    if (simSurface && !fast.mac?.journey) return await fail(null, `it runs on a simulator, and its fast: check ${decl.fast} isn't a Mac journey check (mac: kind: journey), which a simulator journey is recorded from`);
    const check = recordingCheckOf(fast, decl, kinds, journeys!);
    const shell = await checkShell();
    // A journey on more than one surface names each by what a person calls it (AFK-1864).
    const browser = decl.surfaces.find((s) => s.kind === "browser") ?? null;
    const labels = { browser: browser ? browser.name : null, simulator: simSurface ? `${simSurface.name} · ${fast.mac!.journey!.device}` : null };
    const outcome: RecordOutcome = await placeFor(product).record(
      { product, repo, clone, bare, sha, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule", shell },
      file,
      check,
      { kit, out, test: decl.test, labels },
      { terminal: kinds.terminal, http: kinds.http, browser: kinds.browser },
    );
    if (await waitedAgain(outcome, rec, journey, sha)) return;
    const rules = await currentRules();
    // A cell's terminal or http run comes back read, as afk's own JSON (AFK-3699): its exchanges are scrubbed again here by every rule.
    const read = outcome.read ?? null;
    const exchangesRead = async () =>
      read ? { exchanges: readExchanges(read.exchanges.join("\n")).map((e) => scrubbed(e, rules)), cut: read.exchangesCut ?? 0 } : await exchangesIn(out, rules);
    // A cell's pod and a Mac job read and compose their run where it ran, and hand back only the clip and what it came to (AFK-3519, AFK-3651).
    if (outcome.result !== undefined && outcome.result?.kind !== "read") {
      const ended = outcome.state.replace("_", " ");
      const tail = outcome.output.slice(-2000);
      const result = outcome.result;
      // Its cause is the place's last word on it, which the todo's dated line shows from the first line alone.
      const said = outcome.output.split("\n").filter((l) => l.startsWith("[afk]")).at(-1)?.slice("[afk] ".length);
      if (!result) return await fail(null, `${NOT_BACK}${ended})${said ? `: ${said}` : ""}:\n${tail}`);
      if (result.kind === "no-run") return await fail(null, result.why ? `its slow run couldn't be read: ${result.why} (it ${ended}):\n${tail}` : `its slow run never ran the test ${decl.test.name} (it ${ended}):\n${tail}`);
      if (result.kind === "failed") return await fail(result.failedStep, result.error ?? `its slow run ${ended}:\n${tail}`, result.steps);
      if (result.kind === "no-pages") return await fail(null, "its slow run recorded no page: the kit didn't load into its Playwright run");
      if (result.kind === "no-simulator") {
        return await fail(null, `its slow run left no recording of the simulator: ${outcome.output.split("\n").filter((l) => l.startsWith("[afk]") || l.startsWith("✗")).at(-1) ?? "the Mac made no video"}`);
      }
      if (result.taps === 0) log.info("journeys", `${journey.ref}'s recording logged no taps: a simulator driven other than through idb's companion (Appium, XCUITest) has no marker yet`);
      const dir = journeyClipsDir(journey.id);
      await mkdir(dir, { recursive: true });
      const name = `${rec.id}.mp4`;
      // Copied, never renamed: on a hub the lander's scratch is a disk of its own, so a rename into afk's home fails EXDEV (AFK-5905); the finally removes the scratch.
      await copyFile(path.join(/*turbopackIgnore: true*/ out, CLIP_FILE), journeyClipPath(journey.id, name));
      // Beside a browser's clip, its exchanges fall where their step is in it, as on Colima, by the steps the cell read.
      let harFile: string | null = null;
      if (kinds.http && read?.blob) {
        const at = read.blob.steps.map((st) => st.at);
        const offsets = result.steps.map((st) => st.offsetMs);
        const clipAt = (t: number) => {
          const i = stepAt(t, at);
          return i === null ? 0 : Math.min((offsets[i] ?? 0) + (t - at[i]), offsets[i + 1] ?? result.durationMs);
        };
        const { exchanges, cut } = await exchangesRead();
        harFile = await keepHar(journey.id, rec.id, placeOnTimeline(exchanges, (e) => clipAt(e.started), result.steps), cut);
      }
      await endRecording(rec.id, { state: "recorded", file: name, harFile, durationMs: result.durationMs, steps: result.steps });
      const where = fast.where === "mac" ? "on its Mac" : "in its cell";
      log.info("journeys", `${journey.ref} recorded ${where} at ${sha.slice(0, 12)}, ${Math.round(result.durationMs / 1000)} s in ${result.steps.length} steps${result.taps !== undefined ? `, its simulator with ${result.taps} taps marked` : ""}`);
      return await pruneClips(journey.id);
    }
    if (outcome.result !== undefined && !read) return await fail(null, `its run came back from its cell without what it read (it ${outcome.state.replace("_", " ")}):\n${outcome.output.slice(-2000)}`);
    const { exchanges, cut } = kinds.http ? await exchangesRead() : { exchanges: [], cut: 0 };
    const run = read ? read.blob && redactedBlob(read.blob, rules) : readBlobRun(await blobEvents(out).catch(() => []), decl.test);
    // The chapters, ending on one that says how many steps past STEPS_MAX weren't kept (AFK-8998).
    const told = (chapters: { title: string; offsetMs: number }[]) => (run?.stepsCut ? [...chapters, { title: stepsCutWords(run.stepsCut), offsetMs: chapters.at(-1)?.offsetMs ?? 0 }] : chapters);
    const dir = journeyClipsDir(journey.id);
    if (kinds.terminal) {
      if (read && !read.terminal) return await fail(null, `its terminal's output didn't come back from its cell: an afk-cell before AFK-3699 gives its pod no pty (it ${outcome.state.replace("_", " ")}):\n${outcome.output.slice(-2000)}`);
      // A cell's terminal was redacted there by afk's patterns alone, so it is redacted again here, a stretch at a time.
      const term = redactedTerminal(read?.terminal ?? readTerminal(outcome.chunks ?? []), rules);
      const offset = term.clockOffsetMs ?? 0;
      // A runner that names its steps names them; otherwise each command run at depth one is one.
      const named = run && run.steps.length > 0 ? run.steps.map((st) => ({ title: st.title, at: st.at + offset })) : undefined;
      const cast = retime(term, { title: journey.title, named });
      if (cast.steps.length === 0 && outcome.state === "passed") return await fail(null, "its slow run ran no command afk could show as a step");
      const failed = outcome.state !== "passed" || (run !== null && run.status !== "passed");
      if (failed) {
        const step = run && named ? failedStepOf(run) : cast.steps.length > 0 ? `${cast.steps.length}. ${cast.steps.at(-1)!.title}` : null;
        const error = run?.steps.find((st) => st.error)?.error ?? run?.errors[0] ?? `its slow run ${outcome.state.replace("_", " ")}:\n${tailText(term)}`;
        return await fail(step, error, told(cast.steps));
      }
      await mkdir(dir, { recursive: true });
      const castFile = `${rec.id}.cast`;
      await writeFile(journeyClipPath(journey.id, castFile), cast.cast);
      const harFile = kinds.http ? await keepHar(journey.id, rec.id, placeOnTimeline(
            exchanges,
            // Where the proxy marked it in the stream, exactly among the commands; by the clocks only where it didn't.
            (e) => {
              const i = e.seq !== null ? term.exchanges.get(e.seq) : undefined;
              return i !== undefined ? cast.offsetOfEvent(i) : cast.offsetOf(e.started + offset);
            },
            cast.steps,
          ), cut) : null;
      await endRecording(rec.id, { state: "recorded", file: null, castFile, harFile, durationMs: cast.durationMs, steps: told(cast.steps) });
      log.info("journeys", `${journey.ref} recorded at ${sha.slice(0, 12)}, a terminal of ${Math.round(cast.durationMs / 1000)} s in ${cast.steps.length} steps${harFile ? `, with ${exchanges.length} HTTP exchanges` : ""}`);
      await pruneClips(journey.id);
      return;
    }
    if (!run) return await fail(null, `its slow run never ran the test ${decl.test.name} (it ${outcome.state.replace("_", " ")}):\n${outcome.output.slice(-2000)}`);
    const steps = (offsets: number[]) => run.steps.map((s, i) => ({ title: s.title, offsetMs: offsets[i] ?? 0 }));
    if (run.status !== "passed" || outcome.state !== "passed") {
      const error = run.steps.find((s) => s.error)?.error ?? run.errors[0] ?? `its slow run ${outcome.state.replace("_", " ")}:\n${outcome.output.slice(-2000)}`;
      return await fail(failedStepOf(run), error, told(steps(run.steps.map((s) => s.at - run.startTime))));
    }
    await mkdir(dir, { recursive: true });
    if (!kinds.browser && !kinds.simulator) {
      // HTTP alone: no clip to place it on, so a walk through the exchanges, step by step.
      const walk = walkThrough(exchanges, run.steps.map((s) => s.title), run.steps.map((s) => s.at));
      const harFile = await keepHar(journey.id, rec.id, walk.placed, cut);
      await endRecording(rec.id, { state: "recorded", file: null, harFile, durationMs: walk.durationMs, steps: told(walk.steps) });
      log.info("journeys", `${journey.ref} recorded at ${sha.slice(0, 12)}, ${exchanges.length} HTTP exchanges in ${run.steps.length} steps`);
      await pruneClips(journey.id);
      return;
    }
    // Only a browser journey's run is composed here, from Colima's container: a simulator journey's Mac job composed its own (AFK-3651).
    const sources = await sourcesOf(out, run);
    if (sources.length === 0) return await fail(null, "its slow run recorded no page: the kit didn't load into its Playwright run");
    const name = `${rec.id}.mp4`;
    const composed = await composeClip({
      video: sources.map((s) => ({ path: s.path, label: `${s.viewport.width}×${s.viewport.height}`, zero: s.zero, scale: s.scale })),
      audio: [],
      marks: run.steps.map((s, i) => ({ step: i + 1, at: s.at })),
      holds: await holdsOf(out, run),
      out: journeyClipPath(journey.id, name),
    });
    const offsets = run.steps.map((_, i) => composed.marks.find((m) => m.step === i + 1)?.offsetMs ?? 0);
    const chapters = steps(offsets);
    // An exchange falls where its step is in the clip, as far into it as it came into the step.
    const clipAt = (at: number) => {
      const i = stepAt(at, run.steps.map((s) => s.at));
      if (i === null) return 0;
      return Math.min(offsets[i] + (at - run.steps[i].at), offsets[i + 1] ?? composed.durationMs);
    };
    const harFile = kinds.http ? await keepHar(journey.id, rec.id, placeOnTimeline(exchanges, (e) => clipAt(e.started), chapters), cut) : null;
    await endRecording(rec.id, { state: "recorded", file: name, harFile, durationMs: composed.durationMs, steps: told(chapters) });
    log.info("journeys", `${journey.ref} recorded at ${sha.slice(0, 12)}, ${Math.round(composed.durationMs / 1000)} s in ${run.steps.length} steps`);
    await pruneClips(journey.id);
  } catch (e) {
    await fail(null, `${RECORDER_FAILED}${(e as Error).message}`).catch(() => {});
  } finally {
    await removeTree(scratch);
  }
}

/** A journey's clips past the newest the installation keeps (`recordingsKept`) that no acceptance names, deleted. */
async function pruneClips(journeyId: string): Promise<void> {
  for (const due of await recordingClipsDue(journeyId, await recordingsKept())) {
    for (const file of due.files) await rm(journeyClipPath(journeyId, file), { force: true });
    await recordingClipDeleted(due.id);
  }
}

/* ---------- the sweep ---------- */

/** The recordings this server is running, by id. */
const running = new Map<string, Promise<void>>();

/** The journeys whose last recording the line lost and that wait again for it (AFK-12806), by journey and the todo whose recording it was, if any. */
const lostOnce = new Set<string>();

/**
 * Whether a recording's run went back to waiting in its place rather than
 * ending: its pod found no room in its cell within its bound (AFK-8989), or
 * the line lost its run, as when its cell's agent restarted under it or its
 * pod went with its node (AFK-12806). A loss waits again once in a row for
 * its journey and todo; lost again, `last` or killed at its memory limit, it
 * ends as afk's own loss, and any end but a loss's wait clears the streak.
 */
async function waitedAgain(outcome: Pick<RecordOutcome, "room" | "lineLost">, rec: Pick<JourneyRecording, "id" | "todoId">, journey: { id: string; ref: string }, sha: string): Promise<boolean> {
  const why = outcome.room ? "found no room in its cell" : lostOnceWhy(outcome.lineLost, `${journey.id} ${rec.todoId ?? ""}`);
  if (!why) return false;
  await requeueRecording(rec.id);
  log.info("journeys", `${journey.ref}'s recording at ${sha.slice(0, 12)} ${why}, and waits again in its place`);
  return true;
}

/** Why a lost run waits again, the first loss in a row for `streak`, or null where it ends, the streak cleared (AFK-12806). */
function lostOnceWhy(lost: RecordOutcome["lineLost"], streak: string): string | null {
  const again = lost?.last === true ? null : lost?.oom === false ? lost : null;
  if (lostOnce.has(streak) || !again) {
    lostOnce.delete(streak);
    return null;
  }
  lostOnce.add(streak);
  return `was lost to the line: ${again.why}`;
}

/**
 * The cell a recording of the product would be handed to now, "" where it
 * has none, or null where it has no room or was handed one this tick
 * (AFK-8989).
 */
async function roomFor(product: Product, handed: ReadonlySet<string>): Promise<string | null> {
  const place = placeFor(product);
  const cell = place.recordRoom ? await place.recordRoom(product) : "";
  return cell === null || (cell && handed.has(cell)) ? null : cell;
}

/** Whether a todo naming the journey is being built or verified: open and on Activity. */
async function inFlight(productId: string, ref: string): Promise<boolean> {
  const rows = await todosNamingJourneys(productId, [ref]);
  return rows.some((r) => r.onActivity && journeysNamed(r.criteria, [ref]).length > 0);
}

/**
 * A complete journey that has never been recorded is due for one (AFK-1867):
 * one that became complete before recordings existed, or on a server that
 * didn't record, would otherwise wait for its next change, and production's
 * `journeys-accepted` holds until a person has accepted a recording. Marked
 * waiting in the repo whose main declares it; once marked, it has a row,
 * so a journey that can't be recorded is tried once, not every tick. One
 * that no repo's main declares stays due, and a repo whose main hasn't
 * moved since it was last read for those journeys isn't read again.
 */
const neverRead = new Map<string, string>();

async function queueNeverRecorded(only?: { productId: string }): Promise<void> {
  const due = (await journeysNeverRecorded()).filter((j) => !only || j.productId === only.productId);
  for (const productId of new Set(due.map((j) => j.productId))) {
    const product = await getProduct(productId);
    if (!product) continue;
    const refs = new Set(due.filter((j) => j.productId === productId).map((j) => j.ref));
    for (const repo of product.repos) {
      const bare = bareRepoPath(product.slug, repo.name);
      const head = (await git(["rev-parse", "HEAD"], bare))?.trim();
      const key = `${product.id}/${repo.name}`;
      const read = `${head} ${[...refs].sort().join(" ")}`;
      if (!head || neverRead.get(key) === read) continue;
      const declared = ((await declarationsOf(bare, head)) ?? []).filter((d) => refs.has(d.ref));
      if (declared.length === 0) {
        neverRead.set(key, read);
        continue;
      }
      await markJourneysChanged(product.id, repo.name, declared.map((d) => ({ ref: d.ref, reason: reasonLine({ kind: "never-recorded" }) })));
      for (const d of declared) refs.delete(d.ref);
      log.info("journeys", `${declared.map((d) => d.ref).join(", ")} never recorded, to be recorded`);
    }
  }
}

/** Main's declarations in a repo at its head, read again only once main moves. */
const declaredAt = new Map<string, { head: string; declared: JourneyDeclaration[] }>();

async function declaredAtHead(product: Product, repoName: string): Promise<{ head: string; declared: JourneyDeclaration[] } | null> {
  const bare = bareRepoPath(product.slug, repoName);
  const head = (await git(["rev-parse", "HEAD"], bare))?.trim();
  if (!head) return null;
  const key = `${product.id}/${repoName}`;
  const kept = declaredAt.get(key);
  if (kept?.head === head) return kept;
  const read = { head, declared: (await declarationsOf(bare, head)) ?? [] };
  declaredAt.set(key, read);
  return read;
}

/** The stamp of the recorder a declaration's surfaces are recorded by, read once a tick per kind. */
function stamps(): (decl: JourneyDeclaration) => Promise<string> {
  const read = new Map<string, Promise<string>>();
  return (decl) => {
    const kinds = recordKinds(decl);
    const key = JSON.stringify(kinds);
    if (!read.has(key)) read.set(key, recorderStamp(kinds));
    return read.get(key)!;
  };
}

/**
 * An unaccepted journey whose newest recording afk's recorder has changed
 * since is due for another (AFK-3738): a fix to the kit or the composer
 * reaches no journey otherwise until the journey itself changes. A recording
 * with no stamp, from before stamps, differs. One whose newest recording a
 * person accepted, or redirected, keeps it: only its own change records it again (decision
 * 10 of AFK-1847's plan). Marked in the repo whose main declares it, by
 * the stamp its surfaces there take, so a browser kit's change takes no
 * simulator journey's Mac. The stamp is written when its recording starts,
 * so one that fails is tried once per change of recorder, not every tick.
 */
async function queueRecorderChanged(only?: { productId: string }): Promise<void> {
  const due = (await journeysLastRecorded()).filter((j) => !only || j.productId === only.productId);
  const stampOf = stamps();
  for (const productId of new Set(due.map((j) => j.productId))) {
    const product = await getProduct(productId);
    if (!product) continue;
    const last = new Map(due.filter((j) => j.productId === productId).map((j) => [j.ref, j.recorder]));
    for (const repo of product.repos) {
      const at = await declaredAtHead(product, repo.name);
      if (!at) continue;
      const changed: string[] = [];
      for (const d of at.declared) {
        if (!last.has(d.ref)) continue;
        if ((await stampOf(d)) !== last.get(d.ref)) changed.push(d.ref);
        last.delete(d.ref);
      }
      if (changed.length === 0) continue;
      await markJourneysChanged(product.id, repo.name, changed.map((ref) => ({ ref, reason: reasonLine({ kind: "recorder" }) })));
      log.info("journeys", `${changed.join(", ")} recorded by an earlier recorder, to be recorded again`);
    }
  }
}

/**
 * An unjudged journey whose newest recording failed in afk's own steps or
 * place, as `afkFaultOf` reads its error (AFK-5912), is due for another once
 * that place has changed since (AFK-5607): afk's install, and the cell or
 * Macs its slow run went to (`journey-place.ts`). Its failure keeps no fix
 * todo on its product, so nothing else records it again. A failure the
 * classifier calls the product's waits for the product's fix. The place is
 * stamped as its recording starts, so one that fails again in the same
 * place is tried once per change of place, never every tick; a failure from
 * before stamps names none, and counts as changed once.
 */
async function queuePlaceChanged(only?: { productId: string }): Promise<void> {
  const due = (await journeysLastRecorded()).filter((j) => (!only || j.productId === only.productId) && j.state === "failed" && afkFaultOf(j.error) !== null);
  for (const productId of new Set(due.map((j) => j.productId))) {
    const product = await getProduct(productId);
    if (!product) continue;
    const last = new Map(due.filter((j) => j.productId === productId).map((j) => [j.ref, j.place]));
    for (const repo of product.repos) {
      const at = await declaredAtHead(product, repo.name);
      if (!at) continue;
      const changed: string[] = [];
      for (const d of at.declared) {
        if (!last.has(d.ref)) continue;
        if (await placeChanged(product, last.get(d.ref) ?? null)) changed.push(d.ref);
        last.delete(d.ref);
      }
      if (changed.length === 0) continue;
      await markJourneysChanged(product.id, repo.name, changed.map((ref) => ({ ref, reason: PLACE_CHANGED })));
      log.info("journeys", `${changed.join(", ")} failed in afk's own steps or place, which has changed since, to be recorded again`);
    }
  }
}

/**
 * One tick: afk's own faults on products' fix todos marked (`markAfkFaults`), a complete journey never recorded marked due, one an earlier recorder made marked again, one afk failed marked again once its place changed, a recording this server lost back to waiting, and,
 * oldest first, each waiting one whose journey is complete and in flight
 * nowhere started, where its cell has room (`roomFor`). Returns the first
 * ref it started, if any. `only` keeps it to one product's, for tests.
 */
export async function sweepRecordings(only?: { productId: string }): Promise<string | null> {
  if (!only) await markAfkFaults().catch((e) => log.warn("journeys", "afk's own faults on products' fix todos weren't marked", e));
  await queueNeverRecorded(only);
  await queueRecorderChanged(only);
  await queuePlaceChanged(only);
  const open = (await openRecordings()).filter((r) => !only || r.productId === only.productId);
  for (const r of open) if (r.state === "recording" && !running.has(r.id)) await requeueRecording(r.id);
  const handed = new Set<string>();
  let first: string | null = null;
  for (const r of open) {
    if (r.state === "queued") {
      if (await startQueued(r, handed)) first ??= r.ref;
      continue;
    }
    if (r.state !== "waiting") continue;
    const [product, journey] = await Promise.all([getProduct(r.productId), getJourney(r.journeyId)]);
    if (!product || journey?.state !== "complete") continue;
    const repo = product.repos.find((x) => x.name === r.repoName);
    if (!repo) continue;
    if (await inFlight(product.id, r.ref)) continue;
    const cell = await roomFor(product, handed);
    if (cell === null) continue;
    const at = await declaredAtHead(product, repo.name);
    if (!at) continue;
    const head = at.head;
    // Stamped as it starts, by the surfaces main declares, so an early failure carries the recorder too.
    const decl = at.declared.find((d) => d.ref === r.ref);
    const recorder = decl ? await recorderStamp(recordKinds(decl)) : null;
    if (!(await startRecording(r.id, head, recorder, await placeStamp(product, null)))) continue;
    if (cell) handed.add(cell);
    const id = r.id;
    running.set(
      id,
      recordOne(product, repo, r, head)
        .then(() => closeFixOnRecorded(product, id, r.ref))
        .finally(() => running.delete(id)),
    );
    log.info("journeys", `recording ${r.ref} at ${head.slice(0, 12)} (${r.reasons.join("; ")})`);
    first ??= r.ref;
  }
  return first;
}

/**
 * Start a todo's queued recording at the head it was queued at (AFK-5505),
 * where its journey isn't retired and the head still declares it. Whether it
 * started; one that can't is ended failed, saying why, so its Do hears.
 */
async function startQueued(r: JourneyRecording & { productId: string; ref: string }, handed: Set<string>): Promise<boolean> {
  const [product, journey] = await Promise.all([getProduct(r.productId), getJourney(r.journeyId)]);
  const repo = product?.repos.find((x) => x.name === r.repoName);
  if (!product || !journey || journey.state === "retired" || !repo || !r.sha || !r.todoId) return false;
  const cell = await roomFor(product, handed);
  if (cell === null) return false;
  const decl = ((await declarationsOf(bareRepoPath(product.slug, repo.name), r.sha)) ?? []).find((d) => d.ref === r.ref);
  const recorder = decl ? await recorderStamp(recordKinds(decl)) : null;
  if (!(await startTodoRecording(r.id, recorder, await placeStamp(product, null)))) return false;
  if (cell) handed.add(cell);
  const id = r.id;
  const todoId = r.todoId;
  running.set(
    id,
    recordOne(product, repo, r, r.sha)
      .then(async () => void (await acceptsMoved(todoId)))
      .finally(() => running.delete(id)),
  );
  log.info("journeys", `recording ${r.ref} for a todo at ${r.sha.slice(0, 12)}, its branch ${r.branch ?? "?"}`);
  return true;
}

/** The recordings' clock: every two minutes, so a journey is recorded within minutes of nothing naming it being in flight. */
export const journeyRecordingsClock: ClockSpec = {
  name: "journey recordings sweep",
  everyMs: 2 * 60_000,
  first: 60_000,
  tick: () => sweepRecordings(),
};

/** Settles once every recording this server started has ended: for tests. */
export async function recordingsSettled(): Promise<void> {
  await Promise.all([...running.values()]);
}
