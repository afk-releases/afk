import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "../child-output";
import { mkdtemp, open as openFile, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { bareRepoPath } from "../git-remote";
import { withinRecordRead } from "../record-deadline";
import { mainRefOf } from "../main-ref";
import { nudge } from "../live";
import { log } from "../log";
import type { OpenShellRequest, PlaceOutcome, PlaceRequest, ShellSummary } from "../shell-host";
import { DATA_FRAME, dataFrame, FrameReader, jsonFrame, MAX_FRAME, type Frame } from "../shell-wire";
import { execInPod, type Exec } from "./exec";
import { ensurePod, podName, podState, PIPE_COMMAND, shellNamespace, sweepEnded } from "./pods";
import { removeTree } from "../remove-tree";
import { cutDue, cutOf, cutTried, noteWanted, wantedRepos, type Wanted } from "./cuts";
import { keptClause, leftWords, NO_MAIN, noteWith, refusedClause, tooBigClause, type LeftRepo } from "../terminal-note-words";

const run = promisify(execFile);

/**
 * The terminal on a hub (AFK-1124, ADR 0083): each person's shells live in
 * their own shell pod (`pods.ts`), and this is the hub's server's side of
 * them. Every call is one Kubernetes exec running the pod agent's `pipe`, and
 * speaks `shell-wire.ts`'s frames over it.
 *
 * What it keeps in memory is only a view: each person's shell list as their
 * pod's agent last pushed it, over one `watch` exec held while the pod runs,
 * which is also what nudges the browser (ADR 0032). The shells, their
 * scrollback and their placements are the agent's, so a release or a second
 * replica of the server loses nothing but this view, and rebuilds it.
 */

/** What the drawer is told about a person's shell pod, beside the list. */
export interface ShellPod {
  /** `starting` while the pod is being made or is booting; `none` with no pod. */
  state: "none" | "starting" | "ready";
  /** When this server last saw the person's pod end for an hour idle, for the drawer's line. */
  idleClosedAt: string | null;
}

/**
 * Where an open is (AFK-4624): making the pod, waiting for room for it in the
 * shells' quota (AFK-8997), bringing a named repo up to main, or opening the
 * shell itself. Null before the first step.
 */
export type OpenStep = { kind: "pod" } | { kind: "room" } | { kind: "repo"; repo: string } | { kind: "shell" };

/**
 * An open the hub carries on with after it has answered (AFK-4624), as GET
 * lists it: the page follows it by `id`, and knows its own press of that id
 * by `startedAt`. `failed` is the reason in words once it has failed, and
 * `shellId` the shell once it has opened. An open that has ended stays listed
 * for ten minutes, or until the same id opens again.
 */
export interface CloudOpen {
  id: string;
  startedAt: string;
  step: OpenStep | null;
  failed: string | null;
  shellId: string | null;
}

/** How long an ended open stays listed. */
const OPEN_KEPT_MS = 10 * 60 * 1000;

interface PersonView {
  shells: ShellSummary[];
  watch: Exec | null;
  starting: number;
  idleClosedAt: string | null;
  /** The one pod start under way, which every open arriving meanwhile waits on. */
  pod: Promise<void> | null;
  /** Checkouts under way, by `slug/repo`, which an open of the same repo shares. */
  checkouts: Map<string, Promise<Checked>>;
  /** Opens carried on in the background, with when each ended. */
  opens: Map<string, { open: CloudOpen; endedAt: number | null }>;
  /** The one read of an unwatched pod's list under way, which every look meanwhile shares. */
  listing: Promise<{ shells: ShellSummary[]; cloud: ShellPod }> | null;
  /** When the person last read their terminals' list, or started an open or a warm-up (AFK-9955). */
  readAt: number;
  /** Each open whose request waits for its shell, true while that request is still there (AFK-9955). */
  asking: Set<() => boolean>;
}

/**
 * How long a wait for room goes on with nobody reading the person's list
 * (AFK-9955). It keeps the shells' quota from a pod nobody will open: the
 * drawer reads the list only while it is open, at least once a minute
 * (`POLL_MS` in `client-data.ts`) and at each nudge, so three of those
 * missed means the drawer is closed or the page gone, while one or two
 * missed never end a wait a person still watches.
 */
export const UNWATCHED_MS = 3 * 60_000;

/** Whether anyone still waits for the person's pod: a read of their list within `UNWATCHED_MS`, or a request still waiting. */
function wanted(v: PersonView): boolean {
  if (Date.now() - v.readAt < UNWATCHED_MS) return true;
  for (const held of v.asking) if (held()) return true;
  return false;
}

const g = globalThis as unknown as { __afkTerminals?: Map<string, PersonView> };
const views = (g.__afkTerminals ??= new Map<string, PersonView>());

function view(personId: string): PersonView {
  let v = views.get(personId);
  if (!v) {
    views.set(personId, (v = { shells: [], watch: null, starting: 0, idleClosedAt: null, pod: null, checkouts: new Map(), opens: new Map(), listing: null, readAt: Date.now(), asking: new Set() }));
  }
  return v;
}

function noteEnded(personId: string, idle: boolean): void {
  const v = view(personId);
  v.shells = [];
  if (idle) v.idleClosedAt = new Date().toISOString();
  nudge();
}

/**
 * How long a person's look at their terminals waits on a pod this server
 * isn't watching, from the request's arrival: the pod's state, the list from
 * its agent and the state again after, together. A close waits as long.
 * Well inside the door's 15 s cut (rule 2.33, AFK-5442).
 */
export const LIST_WAIT_MS = 8_000;

/**
 * How long a background open waits on the agent's answer to a short ask, a
 * repo's head or the shell's open: well past a healthy one, which is quick,
 * so a silent agent fails the open rather than holding the pod at
 * `starting` until the server restarts (AFK-5442). A checkout's bundle has
 * no such bound, since its size sets its time.
 */
export const ASK_WAIT_MS = 30_000;

/** What a request says once its deadline passes first. */
function noAnswer(ms: number): string {
  return `no answer came from your terminals within ${Math.round(ms / 1000)} s`;
}

/** `work`, or a refusal in `words` once `deadline` passes first. */
function by<T>(work: Promise<T>, deadline: number, words: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(words)), Math.max(0, deadline - Date.now()));
    timer.unref?.();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Stream a bundle's file down an exec a frame at a time, each sent only once
 * the last has gone to the socket (AFK-7572), so the server holds a frame or
 * two of it, never the whole, and gives its thread back between frames.
 * Stops early once `stopped` says the request has ended.
 */
async function sendBundle(exec: Exec, file: string, stopped: () => boolean): Promise<void> {
  const handle = await openFile(/*turbopackIgnore: true*/ file, "r");
  try {
    for (;;) {
      if (stopped()) return;
      const frame = Buffer.allocUnsafe(5 + MAX_FRAME);
      const { bytesRead } = await handle.read(frame, 5, MAX_FRAME, null);
      if (bytesRead === 0) break;
      frame[0] = DATA_FRAME;
      frame.writeUInt32BE(bytesRead, 1);
      await new Promise<void>((resolve, reject) => exec.write(frame.subarray(0, 5 + bytesRead), (e) => (e ? reject(e) : resolve())));
    }
  } finally {
    await handle.close();
  }
  if (!stopped()) exec.write(jsonFrame({ type: "end" }));
}

/**
 * One request to a person's pod: a JSON frame, then any bundle, streamed
 * from its file, and an `end`, answered by one JSON frame. A pod whose agent
 * hasn't bound its socket yet fails the exec at once, so that is retried for
 * a few seconds. With a `within`, it ends by that deadline in its words,
 * closing the exec it holds, retries included.
 */
async function request(
  personId: string,
  message: Record<string, unknown>,
  bundle?: string,
  within?: { deadline: number; words: string },
): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt++) {
    const answer = await new Promise<Record<string, unknown> | { retry: string }>((resolve, reject) => {
      let done = false;
      let held: Exec | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const end = () => {
        done = true;
        clearTimeout(timer);
        held?.close();
      };
      if (within) {
        timer = setTimeout(() => {
          if (done) return;
          end();
          reject(new Error(within.words));
        }, Math.max(0, within.deadline - Date.now()));
        timer.unref?.();
      }
      execInPod(shellNamespace(), podName(personId), PIPE_COMMAND).then((exec) => {
        if (done) {
          exec.close();
          return;
        }
        held = exec;
        const reader = new FrameReader();
        exec.onData((chunk) => {
          let frames: Frame[];
          try {
            frames = reader.push(chunk);
          } catch (e) {
            end();
            reject(e);
            return;
          }
          const reply = frames.find((f) => f.kind === "json");
          if (reply && reply.kind === "json" && !done) {
            end();
            resolve(reply.message);
          }
        });
        exec.onClose(({ error, stderr }) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve({ retry: stderr.trim() || error || "the connection to it closed" });
        });
        exec.write(jsonFrame(message));
        if (bundle) {
          sendBundle(exec, bundle, () => done).catch((e: unknown) => {
            if (done) return;
            end();
            reject(e);
          });
        }
      }, (e) => {
        if (done) return;
        end();
        reject(e);
      });
    });
    if (!("retry" in answer)) return answer;
    if (attempt >= 10) throw new Error(`it didn't answer: ${String(answer.retry)}`);
    if (within && Date.now() + 500 >= within.deadline) throw new Error(within.words);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Hold the person's watch: the agent pushes the list on every change, and the browser is nudged. */
async function watch(personId: string): Promise<void> {
  const v = view(personId);
  if (v.watch) return;
  const exec = await execInPod(shellNamespace(), podName(personId), PIPE_COMMAND);
  if (v.watch) {
    exec.close();
    return;
  }
  v.watch = exec;
  const reader = new FrameReader();
  exec.onData((chunk) => {
    try {
      for (const frame of reader.push(chunk)) {
        if (frame.kind === "json" && frame.message.type === "shells") {
          v.shells = frame.message.shells as ShellSummary[];
          nudge();
        }
      }
    } catch {
      exec.close();
    }
  });
  exec.onClose(() => {
    if (v.watch === exec) v.watch = null;
    // The agent ended (an hour idle) or the stream dropped: which, the pod says.
    void podState(personId).then(
      (state) => {
        if (state.state === "ended") void sweep();
        else if (state.state === "ready") setTimeout(() => void watch(personId).catch(() => {}), 2000).unref?.();
        else noteEnded(personId, false);
      },
      () => {},
    );
  });
  exec.write(jsonFrame({ op: "watch" }));
}

/**
 * The person's shells and their pod's state: the drawer's list on a hub. It
 * answers within `LIST_WAIT_MS` of `arrived`, or refuses in words; one read
 * of an unwatched pod is in flight per person, which every look meanwhile
 * shares, so a nudge to many tabs holds one exec into a silent pod, not one
 * each (AFK-5442).
 */
export async function ownTerminals(personId: string, arrived = Date.now()): Promise<{ shells: ShellSummary[]; cloud: ShellPod; opens: CloudOpen[] }> {
  const v = view(personId);
  v.readAt = Date.now();
  const deadline = arrived + LIST_WAIT_MS;
  const words = noAnswer(LIST_WAIT_MS);
  const reading = (v.listing ??= listed(personId, deadline, words).finally(() => {
    v.listing = null;
  }));
  return { ...(await by(reading, deadline, words)), opens: opensOf(v) };
}

/** The opens still listed: those under way, and those that ended in the last ten minutes. */
function opensOf(v: PersonView): CloudOpen[] {
  const now = Date.now();
  for (const [id, { endedAt }] of v.opens) if (endedAt !== null && now - endedAt > OPEN_KEPT_MS) v.opens.delete(id);
  return [...v.opens.values()].map(({ open }) => ({ ...open }));
}

async function listed(personId: string, deadline: number, words: string): Promise<{ shells: ShellSummary[]; cloud: ShellPod }> {
  const v = view(personId);
  if (v.starting > 0) return { shells: v.shells, cloud: { state: "starting", idleClosedAt: v.idleClosedAt } };
  if (v.watch) return { shells: v.shells, cloud: { state: "ready", idleClosedAt: v.idleClosedAt } };
  const state = await podState(personId);
  if (state.state === "ended") noteEnded(personId, state.idle);
  if (state.state !== "ready") {
    v.shells = [];
    return { shells: [], cloud: { state: state.state === "starting" ? "starting" : "none", idleClosedAt: v.idleClosedAt } };
  }
  // A pod this server isn't watching: one made before it started.
  let listed: Record<string, unknown>;
  try {
    listed = await request(personId, { op: "list" }, undefined, { deadline, words });
  } catch (e) {
    // Its agent may be ending this very moment, for an hour idle.
    const now = await podState(personId);
    if (now.state !== "ended") throw e;
    noteEnded(personId, now.idle);
    return { shells: [], cloud: { state: "none", idleClosedAt: v.idleClosedAt } };
  }
  v.shells = (listed.shells as ShellSummary[]) ?? [];
  void watch(personId).catch(() => {});
  return { shells: v.shells, cloud: { state: "ready", idleClosedAt: v.idleClosedAt } };
}

/**
 * Where a hub's shell opens: home, or a product's repos checked out from main
 * as it opens. `pinning` names every repo of the product, whose pins a
 * checkout's history reaches back to (AFK-8513); `repos` where it's absent.
 * `record` reads what a repo that holds its push has on its git of record,
 * which its checkout's history reaches back to as well (AFK-9150): null
 * where there's nothing afk can read.
 */
export type CloudWhere =
  | { kind: "home" }
  | { kind: "product"; slug: string; repos: string[]; repo: string | null; pinning?: string[]; record?: (repo: string) => Promise<string | null> };

/**
 * Open a shell in the person's pod, making the pod first where there's none.
 * A product's or a repo's tab brings each repo it names up to main first, as
 * a git bundle from this hub's own copy of afk's remote: the pod has no
 * network path to it and holds no credential, and its checkout has no remote.
 *
 * One pod start per person at a time (AFK-4624): an open arriving while
 * another is making the pod waits for that one's, since `ensurePod` racing
 * itself is a 409 from the cluster, and shares a checkout of the same repo
 * already in flight. It still checks out its own repos where they differ,
 * and opens and places its own shell. `onStep` hears each step as it starts,
 * and the hub logs one line per open with each step's time, marking beside
 * a repo which bundle it was sent (AFK-9087).
 *
 * A wait for room in the quota goes on while anyone waits for the pod
 * (AFK-9955): while `signal`, the request waiting for this shell, hasn't
 * aborted, or while the person reads their list.
 */
export async function openTerminal(
  personId: string,
  where: CloudWhere,
  req: Omit<OpenShellRequest, "cwd">,
  onStep: (step: OpenStep) => void = () => {},
  openId: string | null = null,
  signal: AbortSignal | null = null,
): Promise<ShellSummary> {
  return await openIn(personId, where, req, onStep, openId, () => !signal?.aborted);
}

/** An open, held for its pod's wait by `held` (AFK-9955): a request's, or nobody's for an open carried on in the background. */
async function openIn(
  personId: string,
  where: CloudWhere,
  req: Omit<OpenShellRequest, "cwd">,
  onStep: (step: OpenStep) => void,
  openId: string | null,
  held: () => boolean,
): Promise<ShellSummary> {
  const v = view(personId);
  v.asking.add(held);
  const times: string[] = [];
  let mark = Date.now();
  const began = mark;
  let current = "";
  const marks = new Map<string, string>();
  const timed = (now: number) => `${current} ${seconds(now - mark)}${marks.has(current) ? ` (${marks.get(current)})` : ""}`;
  const step = (next: OpenStep) => {
    const now = Date.now();
    if (current) times.push(timed(now));
    mark = now;
    current = next.kind === "repo" ? next.repo : next.kind;
    onStep(next);
  };
  let left: LeftRepo[] = [];
  const said = (outcome: string) => {
    if (current) times.push(timed(Date.now()));
    const alone = left.length ? `; ${leftWords(left)}` : "";
    log.info("terminal", `open ${openId ?? req.requestId ?? "by hand"} ${outcome} in ${seconds(Date.now() - began)}: ${times.join(", ") || "no step"}${alone}`);
  };
  v.starting++;
  nudge();
  try {
    left = await ready(personId, where, step, (repo, how) => marks.set(repo, how));
    const cwd = where.kind === "product" ? (where.repo ? `${where.slug}/${where.repo}` : where.slug) : ".";
    step({ kind: "shell" });
    const note = noteWith(req.note, left);
    const answer = await request(personId, { op: "open", ...req, note, cwd }, undefined, asked());
    if (typeof answer.error === "string") throw new Error(answer.error);
    void watch(personId).catch(() => {});
    said("opened");
    return answer.shell as ShellSummary;
  } catch (e) {
    said(`failed (${e instanceof Error ? e.message : String(e)})`);
    throw e;
  } finally {
    v.asking.delete(held);
    v.starting--;
    nudge();
  }
}

/**
 * Make the person's pod and bring a place's repos up to main, through the one
 * pod start per person and the checkouts in flight that every open and
 * warm-up shares. Returns each repo left alone, with why.
 */
async function ready(
  personId: string,
  where: CloudWhere,
  step: (next: OpenStep) => void,
  sent: (repo: string, how: string) => void = () => {},
): Promise<LeftRepo[]> {
  const v = view(personId);
  step({ kind: "pod" });
  const room = (waiting: boolean) => step(waiting ? { kind: "room" } : { kind: "pod" });
  await (v.pod ??= ensurePod(personId, (idle) => noteEnded(personId, idle), room, () => wanted(v)).finally(() => {
    v.pod = null;
  }));
  const kept: LeftRepo[] = [];
  if (where.kind === "product") {
    for (const repo of where.repos) {
      step({ kind: "repo", repo });
      const key = `${where.slug}/${repo}`;
      let shared = v.checkouts.get(key);
      if (!shared) {
        shared = checkout(personId, where.slug, repo, where.pinning ?? where.repos, where.record).finally(() => v.checkouts.delete(key));
        v.checkouts.set(key, shared);
      }
      const { left, sent: how } = await shared;
      if (how) sent(repo, how);
      if (left) kept.push({ repo, ...left });
    }
  }
  return kept;
}

/**
 * Warm a person's terminal for a place (AFK-4625): a command card on their
 * screen asks for it, so the press that follows finds the pod made and the
 * checkouts up to main. It makes the pod where there's none and brings the
 * place's repos up to main, and opens no shell and places nothing. While it
 * runs the shell pod reads `starting`, as during an open, and an open
 * arriving meanwhile waits for its pod and shares its checkouts. It answers
 * nobody, so a failure is only logged: the press opens afresh and says its
 * own. A warmed pod ends after an hour idle like any other. A wait for room
 * goes on only while the person reads their list (AFK-9955).
 */
export function warmTerminal(personId: string, where: CloudWhere): void {
  const v = view(personId);
  const began = Date.now();
  v.readAt = began;
  v.starting++;
  nudge();
  void ready(personId, where, () => {}).then(
    () => log.info("terminal", `warm-up done in ${seconds(Date.now() - began)}`),
    (e) => log.warn("terminal", `warm-up failed in ${seconds(Date.now() - began)}: ${e instanceof Error ? e.message : String(e)}`),
  ).finally(() => {
    v.starting--;
    nudge();
  });
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Start an open and answer at once (AFK-4624): the open goes on in the
 * background, and GET's `opens` lists it under `id`, nudging at each step,
 * until it has a shell or a reason it failed. The same id opening again
 * replaces the last open listed under it. The list is this server's memory,
 * so a takeover loses it; the page gives up after four minutes, and the new
 * leader's `ensurePod` finds the pod already made. Nobody's request waits for
 * it, so a wait for room goes on only while the person reads their list, and
 * ends, making no pod, once they haven't for `UNWATCHED_MS` (AFK-9955).
 */
export function startTerminal(personId: string, where: CloudWhere, req: Omit<OpenShellRequest, "cwd">, id: string): CloudOpen {
  const v = view(personId);
  const open: CloudOpen = { id, startedAt: new Date().toISOString(), step: null, failed: null, shellId: null };
  const entry = { open, endedAt: null as number | null };
  v.opens.set(id, entry);
  v.readAt = Date.now();
  nudge();
  void openIn(personId, where, req, (step) => {
    open.step = step;
    nudge();
  }, id, () => false).then(
    (shell) => {
      open.shellId = shell.id;
      entry.endedAt = Date.now();
      nudge();
    },
    (e) => {
      open.failed = e instanceof Error ? e.message : String(e);
      entry.endedAt = Date.now();
      nudge();
    },
  );
  return { ...open };
}

/**
 * Bring one repo's checkout in the pod up to this hub's main: on a first
 * checkout, main with only as much history as it needs, and after that only
 * what the checkout hasn't received. Main is the branch the bare's HEAD
 * names, as the lander reads it (AFK-4232). An agent that doesn't say it
 * takes a branch predates that and clones only `main`, so a repo whose line
 * is another branch keeps today's note there rather than failing the whole
 * open. Returns why it was left alone, where it was, and whether it had a
 * checkout before.
 *
 * The history a first checkout needs (AFK-8513) reaches back to the oldest
 * commit of this repo that another of the product's repos pins on its main,
 * in a `<repo>.commit` at its root, as afk-deploy's `afk.commit` pins afk:
 * its `afk.sh` clones afk from the shell's own checkout and checks the pin
 * out. For a repo that holds its push it reaches back to what the git of
 * record holds too, where that is on main (AFK-9150), so a person's push from
 * the shell is a fast-forward git can see: from main's last commit alone,
 * which lacks the record's head, git refuses it with `fetch first`. With
 * neither it's main's last commit alone. A shallow checkout whose
 * history stops after a pin that has since moved back is sent that history
 * again from the pin. An agent that doesn't list where its checkout's
 * history stops predates this, and takes the whole of main.
 *
 * A shallow checkout holds nothing older than its stops (AFK-9087), so it's
 * sent only what's new where that bundle needs nothing but its head: the
 * range's boundary is the head alone, and the bundle is made with the bare's
 * bitmap off, since with one git takes as a delta's base any object the head
 * reaches, however old. Otherwise, as where a merge brings a side that forks
 * before the stops, it's sent the whole of main from a shallow cut reaching
 * back to its head as well as to the pin, so main fast-forwards from it.
 * A cut is the hub's kept one where it has it (AFK-10830, `cuts.ts`), and
 * each checkout that takes shallow history notes what it wanted, so the
 * shell pod sweep makes the repo's next cut ahead of the open.
 */
async function checkout(
  personId: string,
  slug: string,
  repo: string,
  pinning: string[],
  record?: (repo: string) => Promise<string | null>,
): Promise<Checked> {
  const bare = bareRepoPath(slug, repo);
  const git = (...args: string[]) => run("git", ["-C", bare, ...args], { cwd: os.tmpdir(), maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  const dir = `${slug}/${repo}`;
  const answer = await request(personId, { op: "head", dir }, undefined, asked());
  const have = (answer.head as string | null) ?? null;
  const alone = (why: string) => ({ left: { had: have !== null, why } });
  const main = await mainRefOf(bare);
  if (!main?.startsWith("refs/heads/")) return alone(NO_MAIN);
  const branch = main.slice("refs/heads/".length);
  let tip: string;
  try {
    tip = (await git("rev-parse", "--verify", "-q", `${main}^{commit}`)).stdout.trim();
  } catch {
    return alone(NO_MAIN);
  }
  if (branch !== "main" && answer.branches !== true) return alone(NO_MAIN);
  if (have === tip) return { left: null };
  const stops = Array.isArray(answer.shallow) ? answer.shallow.map(String) : null;
  const isAncestor = ancestorIn(bare);
  const behind = have && (await isAncestor(have, tip)) ? await countBetween(bare, tip, have) : null;
  let base = behind !== null ? have : null;
  // An unread or late record leaves the checkout as the pins alone make it.
  const recorded = stops && record ? await withinRecordRead(record(repo)).catch(() => null) : null;
  const back = stops ? await reachBack(slug, repo, pinning, tip, isAncestor, recorded ? [recorded] : []) : null;
  const shallowHere = !!stops?.length;
  if (base && shallowHere && back) {
    let reached = false;
    for (const stop of stops) if ((reached = await isAncestor(stop, back.commit))) break;
    if (!reached) base = null;
  }
  if (base && shallowHere) {
    const boundary = (await git("rev-list", "--boundary", tip, `^${base}`)).stdout.split("\n").filter((line) => line.startsWith("-"));
    if (boundary.length !== 1 || boundary[0] !== `-${base}`) base = null;
  }
  // The cut reaches the checkout's head too, so main has a path to fast-forward from it.
  if (!base && back && behind !== null && behind + 1 > back.depth) back.depth = behind + 1;
  if (stops) await noteWanted(slug, { repo, pinning, recorded }).catch(() => {});
  const bundle = await bundleFor({ slug, repo, bare, branch, tip, base, back, bitmapsOff: shallowHere });
  const first: Sent = have === null ? "first checkout" : base ? "only what's new" : "whole shallow bundle";
  return await sendCheckout(personId, { dir, branch, room: answer.room, had: have !== null, sent: first }, bundle);
}

/**
 * Send a checkout its bundle, or leave it out where the pod hasn't the room
 * (AFK-7572), and say what came of it; the bundle is done with either way.
 */
async function sendCheckout(
  personId: string,
  to: { dir: string; branch: string; room: unknown; had: boolean; sent: Sent },
  bundle: Bundle,
): Promise<Checked> {
  const alone = (why: string) => ({ left: { had: to.had, why } });
  try {
    const tooBig = beyondRoom((await stat(/*turbopackIgnore: true*/ bundle.file)).size, to.room);
    if (tooBig) return alone(tooBig);
    const shallow = bundle.shallow ? { shallow: bundle.shallow } : {};
    const taken = await request(personId, { op: "checkout", dir: to.dir, branch: to.branch, ...shallow }, bundle.file);
    const sent = bundle.cut ? `${to.sent}, cut ${bundle.cut}` : to.sent;
    // The agent couldn't take it (AFK-7572): the tab still opens, saying why.
    if (typeof taken.error === "string") return { ...alone(refusedClause(taken.error)), sent };
    return typeof taken.kept === "string" ? { ...alone(keptClause(taken.kept)), sent } : { left: null, sent };
  } finally {
    await bundle.done();
  }
}

/** A bundle to send: its file, where its history stops if it's a cut, whether the hub kept the cut or made it, and `done` once sent. */
interface Bundle {
  file: string;
  shallow?: string[];
  cut?: "kept" | "made";
  done: () => Promise<void>;
}

/**
 * The bundle a checkout is sent: what's new since `base`, or the whole of
 * main where there's neither a base nor a cut to reach back to, made here;
 * otherwise main's shallow cut reaching back `back.depth`, the one the hub
 * keeps where it has it (AFK-10830), with where its history stops. `done`
 * once it is sent.
 */
async function bundleFor(at: {
  slug: string;
  repo: string;
  bare: string;
  branch: string;
  tip: string;
  base: string | null;
  back: { depth: number } | null;
  bitmapsOff: boolean;
}): Promise<Bundle> {
  if (!at.base && at.back) {
    const cut = await cutOf({ slug: at.slug, repo: at.repo, bare: at.bare, branch: at.branch, tip: at.tip, depth: at.back.depth });
    return { file: cut.file, shallow: cut.shallow, cut: cut.kept ? "kept" : "made", done: async () => cut.done() };
  }
  const tmp = await mkdtemp(path.join(/*turbopackIgnore: true*/ os.tmpdir(), "afk-shell-bundle-"));
  const file = path.join(/*turbopackIgnore: true*/ tmp, "main.bundle");
  try {
    const off = at.bitmapsOff ? ["-c", "pack.useBitmaps=false"] : [];
    await run("git", ["-C", at.bare, ...off, "bundle", "create", file, at.branch, ...(at.base ? [`^${at.base}`] : [])], { cwd: os.tmpdir(), maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  } catch (e) {
    await removeTree(tmp);
    throw e;
  }
  return { file, done: () => removeTree(tmp) };
}

/**
 * What a checkout brought: why the repo was left alone, if it was, and which
 * bundle it was sent, if any, which the open's line marks beside the repo's
 * time (AFK-9087).
 */
interface Checked {
  left: Omit<LeftRepo, "repo"> | null;
  /** Which bundle, and for a cut whether the hub had it kept or made it for this open. */
  sent?: string;
}

type Sent = "first checkout" | "only what's new" | "whole shallow bundle";

/** How many commits `tip` has that `base` doesn't. */
async function countBetween(bare: string, tip: string, base: string): Promise<number> {
  return Number((await run("git", ["-C", bare, "rev-list", "--count", tip, `^${base}`], { cwd: os.tmpdir() })).stdout.trim());
}

/** Megabytes, as a tab's note says a size. */
function mb(bytes: number): string {
  const n = bytes / 1e6;
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} MB`;
}

/**
 * Why a bundle of `bytes` is left out, where the pod's agent says it hasn't
 * the room (AFK-7572): the repo it unpacks into takes about as much in home,
 * memory the pod's limit counts. The agent streams it into git there and
 * says home's room alone (AFK-10829); one before that wrote it whole to the
 * pod's `/tmp` first, and says `/tmp`'s room too, so it's checked against
 * the smaller. An agent that doesn't say its room predates both, and is sent
 * the bundle as before.
 */
function beyondRoom(bytes: number, room: unknown): string | null {
  if (!room || typeof room !== "object") return null;
  const { tmp, home } = room as { tmp?: unknown; home?: unknown };
  const least = Math.min(typeof tmp === "number" ? tmp : Infinity, typeof home === "number" ? home : Infinity);
  return bytes < least ? null : tooBigClause(mb(bytes), mb(least));
}

/**
 * How far back a checkout of `repo` reaches: the oldest commit on its main
 * that another of the product's repos pins, or that `also` names (the git of
 * record's head, AFK-9150), or main's tip where none does, and the depth of
 * a shallow clone that holds it.
 */
async function reachBack(
  slug: string,
  repo: string,
  pinning: string[],
  tip: string,
  isAncestor: (older: string, newer: string) => Promise<boolean>,
  also: string[] = [],
): Promise<{ commit: string; depth: number }> {
  const pins: string[] = [...also];
  for (const other of pinning) {
    if (other === repo) continue;
    const otherBare = bareRepoPath(slug, other);
    const otherMain = await mainRefOf(otherBare).catch(() => null);
    if (!otherMain) continue;
    try {
      pins.push((await run("git", ["-C", otherBare, "show", `${otherMain}:${repo}.commit`], { cwd: os.tmpdir() })).stdout.trim());
    } catch {
      continue;
    }
  }
  let back = { commit: tip, depth: 1 };
  for (const pin of pins) {
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(pin) || !(await isAncestor(pin, tip))) continue;
    const behind = await countBetween(bareRepoPath(slug, repo), tip, pin);
    if (behind + 1 > back.depth) back = { commit: pin, depth: behind + 1 };
  }
  return back;
}

/** A short ask's deadline in a background open, from now. */
function asked(): { deadline: number; words: string } {
  return { deadline: Date.now() + ASK_WAIT_MS, words: noAnswer(ASK_WAIT_MS) };
}

/** Close one of the person's shells, within `LIST_WAIT_MS` of `arrived`, or refuse in words (AFK-5442). */
export async function closeTerminal(personId: string, id: string, arrived = Date.now()): Promise<boolean> {
  const within = { deadline: arrived + LIST_WAIT_MS, words: noAnswer(LIST_WAIT_MS) };
  return await by(
    (async () => {
      if ((await podState(personId)).state !== "ready") return false;
      return (await request(personId, { op: "close", id }, undefined, within)).closed === true;
    })(),
    within.deadline,
    within.words,
  );
}

/**
 * Place a command card's text into one of the person's shells already open
 * (AFK-6420), within `LIST_WAIT_MS` of `arrived`, or refuse in words. The
 * pod's agent places only while that shell is free, at that moment, so the
 * answer is placed, or `busy` or `gone`. An agent from before this answers
 * that it has no such request, which reads as a refusal in words.
 */
export async function placeTerminal(personId: string, id: string, req: PlaceRequest, arrived = Date.now()): Promise<PlaceOutcome> {
  const within = { deadline: arrived + LIST_WAIT_MS, words: noAnswer(LIST_WAIT_MS) };
  return await by(
    (async () => {
      if ((await podState(personId)).state !== "ready") return { placed: false, why: "gone" } as const;
      const answer = await request(personId, { op: "place", id, ...req }, undefined, within);
      if (typeof answer.error === "string") throw new Error(answer.error);
      return answer as unknown as PlaceOutcome;
    })(),
    within.deadline,
    within.words,
  );
}

/** A browser's websocket on one of the person's shells, piped to the pod's agent until either end closes. */
export async function attachTerminal(personId: string, id: string, ws: import("ws").WebSocket): Promise<void> {
  let exec: Exec;
  try {
    exec = await execInPod(shellNamespace(), podName(personId), PIPE_COMMAND);
  } catch {
    ws.send(JSON.stringify({ type: "gone" }));
    ws.close();
    return;
  }
  const reader = new FrameReader();
  exec.onData((chunk) => {
    let frames: Frame[];
    try {
      frames = reader.push(chunk);
    } catch {
      exec.close();
      return;
    }
    for (const frame of frames) {
      if (frame.kind === "data") ws.send(frame.data, { binary: true });
      else ws.send(JSON.stringify(frame.message));
    }
  });
  exec.onClose(() => ws.close());
  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      exec.write(dataFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)));
      return;
    }
    try {
      const message = JSON.parse(data.toString());
      if (message?.type === "resize") exec.write(jsonFrame({ type: "resize", cols: message.cols, rows: message.rows }));
    } catch {
      // A text frame that is not our JSON is not a keystroke either.
    }
  });
  ws.on("close", () => exec.close());
  ws.on("error", () => exec.close());
  exec.write(jsonFrame({ op: "attach", id }));
}

/** Delete every ended shell pod: once at boot, and every minute after on a hub. */
export async function sweep(): Promise<void> {
  await sweepEnded((personId, idle) => noteEnded(personId, idle));
}

/**
 * Make, ahead of the next open, the cut each repo's first checkout will want
 * (AFK-10830): for every repo a checkout wanted a cut of this week, main's
 * cut at the depth its pins and its git of record's head, as that checkout
 * last read it, reach back to now. A cut already kept costs a look; main or
 * a pin moved costs one cut, and the repo's older cut goes. A record head
 * that moved since leaves the next open's depth unlike this one's, and that
 * open makes its own cut, as before. A repo whose cut failed is tried again
 * only once a gap has passed, a minute at first and doubling to an hour
 * (rule 2.35), and a cut that comes up clears it.
 */
export async function freshenCuts(now: number = Date.now()): Promise<void> {
  for (const { slug, wanted } of await wantedRepos(now)) {
    const key = `${slug}/${wanted.repo}`;
    if (!cutDue(key, now)) continue;
    const ok = await freshenCut(slug, wanted).then(
      () => true,
      (e: unknown) => {
        log.warn("terminal", `the cut of ${key} wasn't made ahead: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      },
    );
    cutTried(key, now, ok);
  }
}

async function freshenCut(slug: string, wanted: Wanted): Promise<void> {
  const bare = bareRepoPath(slug, wanted.repo);
  const main = await mainRefOf(bare);
  if (!main?.startsWith("refs/heads/")) return;
  const tip = (await run("git", ["-C", bare, "rev-parse", "--verify", "-q", `${main}^{commit}`], { cwd: os.tmpdir() })).stdout.trim();
  const back = await reachBack(slug, wanted.repo, wanted.pinning, tip, ancestorIn(bare), wanted.recorded ? [wanted.recorded] : []);
  const began = Date.now();
  const cut = await cutOf({ slug, repo: wanted.repo, bare, branch: main.slice("refs/heads/".length), tip, depth: back.depth });
  cut.done();
  if (!cut.kept) log.info("terminal", `cut ${slug}/${wanted.repo} at ${tip.slice(0, 7)}, ${back.depth} deep, made ahead in ${seconds(Date.now() - began)}`);
}

/** Whether `older` is an ancestor of `newer` in `bare`. */
function ancestorIn(bare: string): (older: string, newer: string) => Promise<boolean> {
  return async (older, newer) => {
    try {
      await run("git", ["-C", bare, "merge-base", "--is-ancestor", older, newer], { cwd: os.tmpdir() });
      return true;
    } catch {
      return false;
    }
  };
}
