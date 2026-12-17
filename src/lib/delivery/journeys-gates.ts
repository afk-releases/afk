import { redirectsOf } from "../store/bound/journey-answers";
import { pendingRecordings, recordedJourneys, replaysAt, replaysChanged, roundRows } from "../store/bound/journey-replays";
import { acceptancesOf, carriedAcceptancesOf, journeysOnProduct, recordingFixTodos } from "../store/bound/journeys";
import { getProduct } from "../store/bound/products";
import type { EvidenceItem } from "../domain/declared-tools";
import type { Journey } from "../domain/journeys";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { onHub } from "../hub";
import { declarationsAt, declaredIn, rangeChanges, rangeLines } from "../journey-changes";
import { afkFaultOf, FAULT_WORDS } from "../journey-faults";
import { holdReadsOf, recordingHolders } from "../journey-holds";
import type { JourneyDeclaration } from "../journeys-spec";
import type { JourneyAcceptanceRow } from "../store/journeys";
import type { JourneyRedirect } from "../store/journey-answers";
import type { PendingRecording, RecordedJourney, ReplayAt, ReplayStep } from "../store/journey-replays";
import { slowReplayLine, stepDetail } from "../replay-step-words";
import { attemptReason, judgeRounds, lastEnded, LOST_MOST, LOST_RETRY_MS, type Round, type RoundJourney } from "./rounds";
import { run, tool } from "./exec";
import { allFull, keptGit } from "./git-kept";
import { imageCommits } from "./image-commits";
import { pinAt, targetSource } from "./source";
import { stagingFor } from "./staging";
import { isAncestor } from "./verdicts";
import { utcWords } from "../moment-words";

/**
 * Production's journey gates (AFK-1867, P9 of AFK-1826's plan; decision 14):
 * a chain step may name `journeys-accepted` and `journeys-replayed` beside
 * its other gates. They add to a production delivery's own sign-off and never
 * replace it (decision 27).
 *
 * - **Which journeys.** Every complete journey that the build's
 *   `.afk/journeys.yaml` declares, read in each repo the build runs: the
 *   version's own, and another repo's code at the commit its pin names (the
 *   hub's afk-deploy commit pins afk). Nothing to judge holds: with no
 *   complete journey, both read "no complete journey yet".
 * - **`journeys-accepted`.** A journey passes where its newest recording at
 *   or before the build's commit has a person's acceptance naming that
 *   recording and its commit, and nothing has changed the journey between
 *   that commit and the build's: not its test file, not its entry, and no
 *   landed todo whose `Journey:` line names it, as `journey-changes.ts`
 *   decides it for the Journeys pages too (AFK-3754). A redirected recording has
 *   no acceptance. Only a person's press writes one (AFK-1862). A todo's
 *   recording accepted before it landed counts as a recording of main at
 *   the commit that landed it, and from when it landed, once the lander
 *   has carried it (AFK-5509): the lander refused that landing where main
 *   had changed the journey since the recording. Only its own branch's
 *   landing carries it, once, so a landing above a version never moves the
 *   line there, and the todo's landing from another branch reads as a
 *   change after the last acceptance (AFK-7032).
 * - **Nothing to accept yet** (AFK-5906). Where the line asks for a new
 *   acceptance, or a first, and the journey's newest recording of main
 *   since its newest recorded one isn't recorded, the line says where that
 *   one stands: failed, when, and the open fix todo afk's recorder keeps
 *   for it; waiting, and the todos naming it on Activity that hold it; or
 *   recording now. The gate stays unmet, and an Override still lets a
 *   build through.
 * - **`journeys-replayed`.** A journey passes where its newest replay
 *   against the build's commit passed (`journey_replays`) with no step that
 *   its `waiting:` doesn't name over the Q2 target its replay read
 *   (AFK-4637). The line names the slowest such step, its time and the
 *   target, and its detail every step's time beside the target, slowest
 *   first where one is over. A replay its cell lost (AFK-6522) holds it
 *   as under way while it runs once more, {@link LOST_RETRY_MS} after it
 *   ended, and fails it once lost twice, naming both reasons.
 * - **`journeys-replayed` after a staging step** (AFK-5510): where the
 *   step's chain has a staging step before it, the gate reads that place's
 *   rounds against the build's commits instead (`rounds.ts`), never a copy:
 *   met once the newest round that ended passed in full; failed, until a new
 *   evaluation or an override, once a journey's second failure in a round
 *   refused the candidate; held while a round couldn't run, where a step
 *   of the newest round that ended ran over Q2's target (AFK-4637), while
 *   none has ended, where the place names no URL, and on a Mac's afk, where
 *   no round runs.
 */

/** One complete journey a build declares, and where: the repo's bare and the commit of it the build runs. */
interface Declared {
  journey: Journey;
  decl: JourneyDeclaration;
  repo: string;
  git: string;
  commit: string;
}

/** What the gates read of the store, once per judgement. */
interface Reads {
  recorded: RecordedJourney[];
  acceptances: JourneyAcceptanceRow[];
  redirects: JourneyRedirect[];
  replays: ReplayAt[];
  /** Each journey's newest recording of main that isn't recorded (AFK-5906). */
  pending: PendingRecording[];
  /** The recorder's open fix todo of each journey whose pending recording failed, by journey ref. */
  fixes: Map<string, string>;
  /** The open todos on Activity naming each journey whose pending recording waits, by journey ref. */
  holders: Map<string, string[]>;
}

export interface JourneyGatesInput {
  product: Product;
  /** The target judged: its name finds the staging step its chain has before it, where none is given. */
  target: Pick<DeliveryTarget, "spec"> & { name?: string };
  /** The staging target whose rounds `journeys-replayed` reads (AFK-5510); null for none; absent to read it from the target's chain. */
  staging?: Pick<DeliveryTarget, "name" | "spec"> | null;
  /** The chain's repo, whose commit the version is. */
  repo: string;
  git: string;
  version: string;
}

const short = (sha: string) => sha.slice(0, 7);

const NONE_YET = "no complete journey yet";

/** What a build is judged for: a version of the chain's repo, delivered to a target. */
export interface BuildAsk {
  product: Product;
  /** The repo whose commit the version is, and its bare. */
  repo: string;
  git: string;
  /** The full commit being delivered. */
  version: string;
  /** The target it is delivered to: a pin there names the commit of another repo the build runs, and its images the commit they are built at. */
  target?: Pick<DeliveryTarget, "spec"> | null;
}

/** One repo's commit a build runs, and its bare. */
export interface BuildPlace {
  repo: string;
  bare: string;
  sha: string;
  /** Where the commit its images are built at stands in for the one its pin names: the pin's commit and file, and where the images' are named. */
  pinned?: { sha: string; pin: string; from: string[] };
}

/** Where a target's version names the commits its images are built at: a Kubernetes target's (AFK-1080), a helm target's (AFK-1912) or a registry target's (AFK-12419). */
function imagesOf(target: Pick<DeliveryTarget, "spec">): { repo: string; from: Record<string, string> } | null {
  return "images" in target.spec ? (target.spec.images ?? null) : null;
}

/**
 * The commits of each repo a build runs (AFK-3847), the one answer the
 * journey gates, the replay ask, the replays clock and the staging rounds
 * read: the version's own, and a pin's. Where the target runs images of a
 * repo it judges, that repo is judged at the commit the images are built
 * at, read as `imageCommits` reads it for the delivery, and the oldest of
 * several, since a target carries a commit only once every image does. A
 * target with no images keeps its pin, as do images whose values all name
 * nothing. Why it can't be read where a pin reads no commit, whether its
 * read failed or it names none (AFK-4548), or an image's can't be: the gates
 * hold with it, and the rest read the build as unread, never as a build of
 * the version's commit alone.
 *
 * Read once for a full version and what the target runs from (AFK-10005),
 * so the journey gates, the soak's load file and its rounds share it: an
 * answer is kept for good, while why it can't be read is asked again, since
 * an image commit off main may land.
 */
export async function buildPlaces(ask: BuildAsk): Promise<BuildPlace[] | string> {
  const key = allFull(ask.version) ? `${ask.git}\n${ask.repo}\n${ask.version}\n${JSON.stringify(ask.target ? [targetSource(ask.target), imagesOf(ask.target)] : null)}` : null;
  const had = key ? builds.get(key) : undefined;
  if (had) return had;
  const read = await readBuildPlaces(ask);
  if (key && typeof read !== "string") {
    if (builds.size >= MAX_BUILDS) builds.delete(builds.keys().next().value!);
    builds.set(key, read);
  }
  return read;
}

/** Each build read, by its bare, repo, version and what its target runs from: on `globalThis`, as `isAncestor`'s answers are. */
const builds = ((globalThis as unknown as { __afkBuildPlacesV1?: Map<string, BuildPlace[]> }).__afkBuildPlacesV1 ??= new Map());
/**
 * Builds kept, which bounds the heap they hold (each a few commits): Releases
 * read whole at afk's size and judged again after a move of three places
 * read 7 (24 Nov 2026), about two a moved version, so 2,000 hold the builds
 * of about a thousand moves, weeks of afk-deploy's, and a dropped one is
 * read again once.
 */
const MAX_BUILDS = 2_000;

async function readBuildPlaces(ask: BuildAsk): Promise<BuildPlace[] | string> {
  const out: BuildPlace[] = [{ repo: ask.repo, bare: ask.git, sha: ask.version }];
  const source = ask.target ? targetSource(ask.target) : null;
  if (source) {
    const pinned = await pinAt(ask.git, source, ask.version);
    if (!pinned) return `${source.pin} at ${short(ask.version)} names no commit of ${source.repo}, so its journeys can't be read`;
    out.push({ repo: source.repo, bare: bareRepoPath(ask.product.slug, source.repo), sha: pinned });
  }
  const images = ask.target ? imagesOf(ask.target) : null;
  const i = images ? out.findIndex((p) => p.repo === images.repo) : -1;
  if (!images || i < 0) return out;
  const place = out[i];
  // Each values file once, however many images name it, as a delivery reads them.
  const files = new Map<string, string | null>();
  for (const at of Object.values(images.from)) {
    const file = at.split("#")[0];
    if (files.has(file)) continue;
    const show = ["show", `${ask.version}:${file}`];
    const shown = allFull(ask.version) ? await keptGit(ask.git, show) : await run(tool("git"), show, { cwd: ask.git });
    files.set(file, shown.ok ? shown.stdout : null);
  }
  let commits: Record<string, string>;
  try {
    commits = await imageCommits((file) => files.get(file) ?? null, images.from, place.bare, images.repo);
  } catch (e) {
    return `the commit ${images.repo}'s images are built at can't be read at ${short(ask.version)}: ${(e as Error).message}`;
  }
  const shas = [...new Set(Object.values(commits))];
  if (shas.length === 0) return out;
  // The oldest by ancestry, never by date: every image's commit is on main, so one is an ancestor of the rest.
  let oldest: string | null = null;
  for (const sha of shas) {
    let all = true;
    for (const other of shas) if (!(await isAncestor(place.bare, sha, other))) all = false;
    if (all) {
      oldest = sha;
      break;
    }
  }
  if (!oldest) return `${images.repo}'s images at ${short(ask.version)} are built at ${shas.map(short).join(", ")}, and none is an ancestor of the rest`;
  if (oldest !== place.sha) out[i] = { ...place, sha: oldest, ...(source?.repo === place.repo ? { pinned: { sha: place.sha, pin: source.pin, from: Object.values(images.from) } } : {}) };
  return out;
}

/** The line a gate's evidence opens with where an image's commit stands in for the pin's (AFK-3847), so a held gate says why its commit isn't the pin's. */
function swapLine(p: BuildPlace): string | null {
  if (!p.pinned) return null;
  const from = [...new Set(p.pinned.from)].join(", ");
  return `${p.repo} judged at ${short(p.sha)}, the commit its images are built at (${from}), not ${short(p.pinned.sha)}, which ${p.pinned.pin} names`;
}

/** The complete journeys the build declares, in the order declared; or why what it declares can't be read. */
async function declared(input: JourneyGatesInput): Promise<{ all: Declared[]; swaps: string[] } | string> {
  const journeys = new Map((await journeysOnProduct(input.product.id)).map((j) => [j.ref, j]));
  const built = await buildPlaces(input);
  if (typeof built === "string") return built;
  const places = built.map((p) => ({ repo: p.repo, git: p.bare, commit: p.sha }));
  const out: Declared[] = [];
  for (const place of places) {
    const at = await declarationsAt(place.git, place.commit);
    // A file that doesn't parse declares nothing: the lander refuses such a file.
    if (at.state === "unread") return `${place.repo} at ${at.why}, so the journeys it declares can't be read`;
    for (const decl of declaredIn(at)) {
      const journey = journeys.get(decl.ref);
      if (journey?.state === "complete" && !out.some((d) => d.journey.id === journey.id)) out.push({ journey, decl, ...place });
    }
  }
  return { all: out, swaps: built.flatMap((p) => swapLine(p) ?? []) };
}

/** What changed a journey between two commits of its repo, as `rangeChanges` decides it, and what of that couldn't be read. */
export async function changesBetween(d: Pick<Declared, "git" | "decl">, from: string, to: string): Promise<{ changed: string[]; unread: string[] }> {
  const range = await rangeChanges(d.git, from, to);
  return { changed: rangeLines(range, d.decl.ref), unread: range.unread };
}

/** One journey's line under `journeys-accepted`, and whether it is met. */
async function acceptedLine(d: Declared, reads: Reads): Promise<{ met: boolean; line: string }> {
  const ref = d.journey.ref;
  let newest: RecordedJourney | null = null;
  for (const r of reads.recorded.filter((x) => x.journeyId === d.journey.id)) {
    if (await isAncestor(d.git, r.sha, d.commit)) {
      newest = r;
      break;
    }
  }
  if (!newest) return { met: false, line: `${ref} has no recording at or before ${short(d.commit)} for a person to accept${pendingClause(d, reads)}` };
  const at = short(newest.sha);
  const accepted = reads.acceptances.find((a) => a.journeyId === d.journey.id && a.recording === newest.recording && a.version === newest.sha);
  if (!accepted) {
    const redirect = reads.redirects.find((r) => r.journeyId === d.journey.id && r.recording === newest.recording);
    return {
      met: false,
      line: redirect
        ? `${ref}'s recording at ${at} was redirected at step ${redirect.step} by ${redirect.personName ?? "someone"}, so it has no acceptance`
        : `${ref}'s recording at ${at} waits for a person's acceptance`,
    };
  }
  const { changed, unread } = await changesBetween(d, newest.sha, d.commit);
  if (changed.length) return { met: false, line: `${ref} changed after it was accepted at ${at}: ${changed.join("; ")}, so it needs a new acceptance${pendingClause(d, reads)}` };
  // Git, not the journey, is what needs fixing: the line never says it changed (AFK-3754).
  if (unread.length) return { met: false, line: `${ref} was accepted at ${at}, but what changed since couldn't be read: ${unread.join("; ")}` };
  return { met: true, line: `${ref} accepted by ${accepted.personName ?? "someone"} at ${at}${newest.sha === d.commit ? "" : `, unchanged since`}` };
}

/** "2026-11-08 21:40 UTC", the gate lines' one form (AFK-12231). */
const onDay = (at: string): string => utcWords(at);

/** The journey's recording of main newer than any recorded one that isn't recorded, as `pendingRecordings` read it; null where there is none. */
function pendingOf(journeyId: string, reads: Pick<Reads, "recorded" | "pending">): PendingRecording | null {
  const p = reads.pending.find((x) => x.journeyId === journeyId);
  if (!p || p.state !== "failed") return p ?? null;
  // A failed one counts only after the newest recorded one, which is then the one to accept.
  const recorded = reads.recorded.find((r) => r.journeyId === journeyId);
  return recorded && p.endedAt && Date.parse(p.endedAt) <= Date.parse(recorded.endedAt) ? null : p;
}

const listed = (refs: readonly string[]) => (refs.length < 2 ? refs.join("") : `${refs.slice(0, -1).join(", ")} and ${refs.at(-1)}`);

/** Where a journey's newest recording stands while it has nothing for a person to accept (AFK-5906), as a clause for the line that asks for one; empty where it has none pending. */
function pendingClause(d: Declared, reads: Reads): string {
  const p = pendingOf(d.journey.id, reads);
  const ref = d.journey.ref;
  const none = "so there is nothing to accept yet";
  if (!p) return "";
  if (p.state === "recording") return `; its new recording is being recorded now, ${none}`;
  if (p.state === "waiting") {
    const by = reads.holders.get(ref) ?? [];
    return by.length
      ? `; its new recording waits to be recorded while ${listed(by)}, which ${by.length === 1 ? "names it, is" : "name it, are"} on Activity with work off main, ${none}`
      : `; its new recording waits its turn to be recorded, ${none}`;
  }
  const failed = `; its new recording failed${p.endedAt ? ` on ${onDay(p.endedAt)}` : ""}`;
  // afk's own fault is afk's to fix, so nobody on the product files one (AFK-5912).
  const fault = afkFaultOf(p.error);
  if (fault) return `${failed} in afk's own steps, not this product's (${FAULT_WORDS[fault]}), ${none}`;
  const fix = reads.fixes.get(ref);
  return `${failed}${p.failedStep ? ` at step ${p.failedStep}` : ""}, ${none}${fix ? `, and ${fix} is its fix` : ""}`;
}

/**
 * The open todos that say where pending recordings stand (AFK-5906), one
 * statement each and only where one is pending: the recorder's fix todo of
 * each journey whose recording failed, and the todos naming each journey
 * whose recording waits that hold it back, on Activity with work off main.
 */
async function pendingTodos(product: Pick<Product, "id" | "slug" | "repos">, journeys: readonly Pick<Journey, "id" | "ref">[], pending: readonly PendingRecording[]): Promise<Pick<Reads, "fixes" | "holders">> {
  const refsIn = (state: PendingRecording["state"]) => journeys.filter((j) => pending.some((p) => p.journeyId === j.id && p.state === state)).map((j) => j.ref);
  const [failed, waiting] = [refsIn("failed"), refsIn("waiting")];
  // Held as the recordings sweep holds them (AFK-14355), so the clause names only what the sweep waits for.
  const [fixes, holders] = await Promise.all([recordingFixTodos(product.id, failed), recordingHolders(waiting, holdReadsOf(product))]);
  return { fixes: new Map(fixes.map((f) => [f.journeyRef, f.ref])), holders };
}

/** A step over the target, with its number in the run. */
export interface SlowStep extends ReplayStep {
  n: number;
}

/**
 * The steps of a replay over the Q2 target it read that the journey's
 * `waiting:` doesn't name, slowest first (AFK-4637): any holds
 * `journeys-replayed`. None where it kept no steps or read no target.
 */
export function overTarget(steps: readonly ReplayStep[] | null, targetMs: number | null): SlowStep[] {
  if (!steps || targetMs === null) return [];
  return steps
    .map((s, i) => ({ ...s, n: i + 1 }))
    .filter((s) => !s.waiting && s.ms > targetMs)
    .sort((a, b) => b.ms - a.ms || a.n - b.n);
}

/**
 * A `journeys-replayed` label whose first line is a replay lost once and
 * running again (AFK-6522), with when: `utcWords`' whole moment (AFK-12231),
 * or the bare "13:00 UTC" a line stored before it names.
 */
export const LOST_ONCE = /^journeys replayed: \S+'s replay on .+? was lost, and runs again at ((?:\d{4}-\d\d-\d\d )?\d\d:\d\d UTC)/;

/** When a replay its cell lost once runs again (AFK-6522), or null where it isn't one: a second loss, or anything else, runs nothing more. */
export function retryAt(r: Pick<ReplayAt, "state" | "lost" | "tries" | "endedAt">): number | null {
  return r.state === "failed" && r.lost && r.tries === 1 ? (r.endedAt ? Date.parse(r.endedAt) : 0) + LOST_RETRY_MS : null;
}

/** One journey's line under `journeys-replayed`: met, under way, failed, slow or missing, with its steps' times beneath where it kept them. */
function replayedLine(d: Declared, reads: Reads): { state: "passed" | "running" | "again" | "failed" | "none"; line: string; steps?: string[] } {
  const ref = d.journey.ref;
  const at = short(d.commit);
  // Exactly the commit: versions and pins are full shas, and a replay names the one it ran against.
  const r = reads.replays.find((x) => x.journeyId === d.journey.id && x.sha === d.commit);
  if (!r) return { state: "none", line: `no replay of ${ref} against ${at} yet` };
  if (r.state === "running") return { state: "running", line: `${ref} is replaying on ${r.place} against ${at}` };
  const again = retryAt(r);
  const reason = (error: string | null) => (attemptReason(error) ?? "no reason recorded").slice(0, 200);
  if (again !== null) return { state: "again", line: `${ref}'s replay on ${r.place} was lost, and runs again at ${utcWords(again)}: ${reason(r.error)}` };
  // `failed on` keeps it a failure to `waitingLine`, so nothing is asked for a third time.
  if (r.state === "failed" && r.lost && r.tries > 1) return { state: "failed", line: `${ref} failed on ${r.place}, lost twice: 1. ${reason(r.earlierError)}; 2. ${reason(r.error)}` };
  if (r.state === "failed") return { state: "failed", line: `${ref} failed on ${r.place}${r.failedStep ? ` at step ${r.failedStep}` : ""}${r.error ? `: ${r.error.split("\n")[0].slice(0, 200)}` : ""}` };
  const slow = overTarget(r.steps, r.targetMs);
  const steps = r.steps ? stepDetail(r.steps, r.targetMs, slow.map((s) => s.n)) : undefined;
  const [slowest, ...more] = slow;
  if (slowest) return { state: "failed", line: slowReplayLine(ref, slowest, more.length, r.place, at, r.targetMs!), steps };
  return { state: "passed", line: `${ref} passed on ${r.place} against ${at}`, steps };
}

/** Main's acceptances, and the todos' Accepts a landing carried (AFK-5509), each at the commit it counts at. */
async function acceptancesWithCarried(ids: string[]): Promise<JourneyAcceptanceRow[]> {
  const [own, carried] = await Promise.all([acceptancesOf(ids), carriedAcceptancesOf(ids)]);
  return [...own, ...carried];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The evidence for the journey gates a step names, one item each, read once
 * for both. `accepted`/`replayed` say which the step names.
 */
export async function journeyGatesEvidence(input: JourneyGatesInput, names: { accepted: boolean; replayed: boolean }): Promise<EvidenceItem[]> {
  const out: EvidenceItem[] = [];
  const read = await declared(input);
  const swaps = typeof read === "string" ? [] : read.swaps;
  const item = (key: string, label: string, met: boolean, lines?: string[]): EvidenceItem => {
    const detail = [...swaps, ...(lines ?? [])];
    return { key, label, met, overridable: true, ...(detail.length ? { detail } : {}) };
  };
  if (typeof read === "string") {
    if (names.accepted) out.push(item("journeys-accepted", `journeys accepted: ${read}`, false));
    if (names.replayed) out.push(item("journeys-replayed", `journeys replayed: ${read}`, false));
    return out;
  }
  const all = read.all;
  if (all.length === 0) {
    if (names.accepted) out.push(item("journeys-accepted", `journeys accepted: ${NONE_YET}`, false));
    if (names.replayed) out.push(item("journeys-replayed", `journeys replayed: ${NONE_YET}`, false));
    return out;
  }
  const ids = all.map((d) => d.journey.id);
  // Five statements whatever the journeys' number, read whichever of the two gates the step names: the replays only those against the commits judged, and none where the step names no replay.
  // `journeys-accepted` adds one for recordings not recorded, and two for the todos that say where they stand only where one is (AFK-5906).
  const [recorded, acceptances, redirects, replays, pending] = await Promise.all([
    recordedJourneys(ids),
    acceptancesWithCarried(ids),
    redirectsOf(ids),
    names.replayed ? replaysAt(ids, [...new Set(all.map((d) => d.commit))]) : Promise.resolve([]),
    names.accepted ? pendingRecordings(ids) : Promise.resolve([]),
  ]);
  const shown = all.flatMap((d) => (pendingOf(d.journey.id, { recorded, pending }) ? [d.journey] : []));
  const todos = shown.length ? await pendingTodos(input.product, shown, pending) : { fixes: new Map(), holders: new Map() };
  const reads: Reads = { recorded, acceptances, redirects, replays, pending, ...todos };
  const n = all.length;
  if (names.accepted) {
    const lines = [];
    for (const d of all) lines.push(await acceptedLine(d, reads));
    const unmet = lines.filter((l) => !l.met);
    out.push(
      item(
        "journeys-accepted",
        unmet.length === 0
          ? `journeys accepted: ${n === 1 ? "the complete journey is" : `all ${n} complete journeys are`} accepted, with nothing changed since`
          : `journeys accepted: ${unmet.length} of ${plural(n, "complete journey")} not accepted: ${unmet[0].line}${unmet.length > 1 ? `, and ${plural(unmet.length - 1, "more")}` : ""}`,
        unmet.length === 0,
        lines.map((l) => l.line),
      ),
    );
  }
  const staging = !names.replayed ? null : input.staging !== undefined ? input.staging : input.target.name ? await stagingFor(input.product.id, input.target.name) : null;
  if (names.replayed && staging) out.push(await roundsItem(all, staging, swaps));
  else if (names.replayed) {
    const lines = all.map((d) => replayedLine(d, reads));
    const failed = lines.filter((l) => l.state === "failed");
    const running = lines.filter((l) => l.state === "running");
    const again = lines.filter((l) => l.state === "again");
    const none = lines.filter((l) => l.state === "none");
    const at = short(all[0].commit);
    const label =
      failed.length > 0
        ? `journeys replayed: ${failed[0].line}${failed.length > 1 ? `, and ${plural(failed.length - 1, "more")}` : ""}`
        : none.length > 0
          ? `journeys replayed: no replay yet of ${none.length === n ? (n === 1 ? "the complete journey" : `any of ${n} complete journeys`) : `${none.length} of ${plural(n, "complete journey")}`} against ${at}`
          : again.length > 0
            ? `journeys replayed: ${again[0].line}${again.length > 1 ? `, and ${plural(again.length - 1, "more")}` : ""}`
            : running.length > 0
            ? `journeys replayed: ${plural(running.length, "journey")} replaying against ${at}`
            : `journeys replayed: ${n === 1 ? "the complete journey" : `all ${n} complete journeys`} passed against ${at}`;
    const replayed = item("journeys-replayed", label, failed.length + running.length + again.length + none.length === 0, lines.flatMap((l) => [l.line, ...(l.steps ?? [])]));
    // A failed replay is lifted only by a new evaluation's, at another build, or an override (AFK-4489).
    out.push(failed.length > 0 ? { ...replayed, untilReevaluated: true } : replayed);
  }
  return out;
}


/** One journey's line in a round, as `journeys-replayed`'s detail says it. */
function roundLine(ref: string, staging: string, round: Round, at: Round["journeys"][number]["at"]): string {
  const last = at.attempts.at(-1);
  const reason = attemptReason(last?.error);
  const why = reason ? `: ${reason.slice(0, 200)}` : "";
  switch (at.state) {
    case "passed":
      return `${ref} passed in round ${round.round} on ${staging}`;
    case "running":
      return `${ref} is replaying in round ${round.round} on ${staging}, attempt ${last?.attempt ?? 1}`;
    case "waiting":
      return `${ref} waits its turn in round ${round.round} on ${staging}`;
    case "failed-once":
      return `${ref} failed once in round ${round.round} on ${staging}${last?.failedStep ? ` at step ${last.failedStep}` : ""}, and runs once more${why}`;
    case "lost":
      return `${ref}'s attempt ${last?.attempt ?? 1} in round ${round.round} on ${staging} was lost, and runs again at ${utcWords(at.retryAt)}${why}`;
    case "held":
      // Each attempt's reason, since each was lost on its own (AFK-6080).
      return `${ref} was lost ${LOST_MOST} times in round ${round.round} on ${staging}, so the round couldn't run: ${at.attempts.map((a, i) => `${i + 1}. ${(attemptReason(a.error) ?? "no reason recorded").slice(0, 200)}`).join("; ")}`;
    case "refused":
      return `${ref} failed twice in round ${round.round} on ${staging}${last?.failedStep ? ` at step ${last.failedStep}` : ""}${why}`;
  }
}

/**
 * `journeys-replayed` on a step after a staging step (AFK-5510): the
 * staging place's rounds against the build's commits, judged by the newest
 * round that ended, with each journey's line in the newest round as detail.
 */
async function roundsItem(all: Declared[], staging: Pick<DeliveryTarget, "name" | "spec">, swaps: string[]): Promise<EvidenceItem> {
  const item = (label: string, met: boolean, lines?: string[]): EvidenceItem => {
    const detail = [...swaps, ...(lines ?? [])];
    return { key: "journeys-replayed", label: `journeys replayed: ${label}`, met, overridable: true, ...(detail.length ? { detail } : {}) };
  };
  const name = staging.name;
  if (!onHub()) return item(`rounds on ${name} run only from a hub's cell, and this afk is a dev server`, false);
  if (!staging.spec.place?.url) return item(`${name}'s place names no URL, so no round runs there`, false);
  const journeys: RoundJourney[] = all.map((d) => ({ journeyId: d.journey.id, ref: d.journey.ref, repo: d.repo, sha: d.commit }));
  const rounds = judgeRounds(journeys, await roundRows(name, journeys.map((j) => j.journeyId), [...new Set(journeys.map((j) => j.sha))]));
  const at = short(all[0].commit);
  const latest = rounds.at(-1);
  const detail = latest ? latest.journeys.map((e) => roundLine(e.journey.ref, name, latest, e.at)) : [];
  const ended = lastEnded(rounds);
  if (!ended) return item(latest ? `round ${latest.round} replaying on ${name} against ${at}` : `no round yet on ${name} against ${at}`, false, detail);
  const n = journeys.length;
  if (ended.state === "refused") {
    const e = ended.journeys.find((x) => x.at.state === "refused")!;
    // Only a new evaluation, at another build, or an override lifts a refusal (AFK-4489).
    return { ...item(roundLine(e.journey.ref, name, ended, e.at), false, detail), untilReevaluated: true };
  }
  if (ended.state === "held") {
    const e = ended.journeys.find((x) => x.at.state === "held")!;
    return item(`round ${ended.round} on ${name} couldn't run against ${at}: ${roundLine(e.journey.ref, name, ended, e.at)}`, false, detail);
  }
  // A round whose journeys all passed still holds where a step ran over Q2's target (AFK-4637); the next round reads afresh.
  const slow = ended.journeys
    .map((e) => ({ ref: e.journey.ref, r: e.at.attempts.find((a) => a.state === "passed") }))
    .flatMap(({ ref, r }) => (r ? [{ ref, r, over: overTarget(r.steps, r.targetMs) }] : []))
    .filter((x) => x.over.length > 0)
    .sort((a, b) => b.over[0].ms - a.over[0].ms);
  if (slow[0]) {
    const [slowest, ...more] = slow[0].over;
    return item(`round ${ended.round} on ${name} held against ${at}: ${slowReplayLine(slow[0].ref, slowest, more.length, name, at, slow[0].r.targetMs!)}`, false, detail);
  }
  return item(`round ${ended.round} on ${name} passed against ${at}: ${n === 1 ? "the complete journey" : `all ${n} complete journeys`}${latest && latest.round > ended.round ? `, and round ${latest.round} is under way` : ""}`, true, detail);
}

/**
 * What the journey gates read of the store, as one value (AFK-1672):
 * Releases keeps a judgement while this and the chain's other reads stay
 * the same.
 */
export async function journeyGateReads(productId: string): Promise<unknown> {
  const journeys = await journeysOnProduct(productId);
  const ids = journeys.map((j) => j.id);
  const [recorded, acceptances, redirects, replays, pending] = await Promise.all([recordedJourneys(ids), acceptancesWithCarried(ids), redirectsOf(ids), replaysChanged(ids), pendingRecordings(ids)]);
  // What `journeys-accepted` names of a recording not recorded (AFK-5906): its state, and, only where one is shown, its fix todo and what holds it.
  // Those two read `todos`, so a judgement keeps watching it only while a line names a fix or a holder.
  const shown = journeys.filter((j) => pendingOf(j.id, { recorded, pending }));
  const product = shown.length ? await getProduct(productId) : null;
  const todos = product ? await pendingTodos(product, shown, pending) : null;
  return [
    journeys.map((j) => [j.ref, j.state]),
    recorded.map((r) => r.recording),
    acceptances.map((a) => [a.recording, a.version]),
    redirects.map((r) => r.id),
    // Every replay's newest start or end, and their number: any replay starting or ending moves it.
    replays,
    pending.filter((p) => shown.some((j) => j.id === p.journeyId)).map((p) => [p.recording, p.state]),
    todos && [[...todos.fixes], [...todos.holders]],
  ];
}

/**
 * The journey gates on a product's production step, for the release train
 * (AFK-1867): the last step of a chain that names either, judged for a
 * build; null where no step names them. The judge says what holds a build,
 * the gates' unmet lines, or null once both are met.
 */
export async function journeyHold(productId: string): Promise<((build: string) => Promise<string | null>) | null> {
  const { listDeliveryChains } = await import("../store/bound/chains");
const { listDeliveryTargets } = await import("../store/bound/deliveries");
  for (const chain of await listDeliveryChains(productId)) {
    const step = [...chain.spec.steps].reverse().find((s) => s.gates.some((g) => g.gate === "journeys-accepted" || g.gate === "journeys-replayed"));
    if (!step) continue;
    const [product, targets] = await Promise.all([getProduct(productId), listDeliveryTargets(productId)]);
    const target = targets.find((t) => t.name === step.target);
    if (!product || !target) continue;
    const names = { accepted: step.gates.some((g) => g.gate === "journeys-accepted"), replayed: step.gates.some((g) => g.gate === "journeys-replayed") };
    return async (build) => {
      const unmet = (await journeyGatesEvidence({ product, target, repo: chain.repo, git: bareRepoPath(product.slug, chain.repo), version: build }, names)).filter((e) => !e.met);
      return unmet.length ? unmet.map((e) => e.label).join("; ") : null;
    };
  }
  return null;
}
