import { BY_PLATFORM } from "./domain/todos";
import { format } from "date-fns/format";
import type { KillSwitchAct, KillSwitchStep } from "./domain/delivery-chains";
import type { Actor } from "./domain/jobs";
import { gatewayReach, notReachedLine, type GatewayReach, type QuietCell } from "./kill-switch-reach";
import { log } from "./log";
import { stopLocalResearch } from "./research/running";
import { killSwitchEngaged } from "./kill-switch-engaged";
import { KillSwitchRefused } from "./kill-switch-refused";
export * from "./kill-switch-engaged";

/**
 * The kill switch (AFK-1062, ADR 0092): one act that stops the line at
 * once, and a second that lets it go again. It is what stops the line, so
 * it is guardrail code (`.afk/guardrails.yaml`).
 *
 * **Engaged is a row.** The switch is engaged exactly where the newest row of
 * `kill_switch_acts` is an engagement. The Settings card and the board-down
 * command (`scripts/kill-switch.mts`) write the same row, so a server acts on
 * either: at the write's NOTIFY where it's running (`watchKillSwitch`), and
 * at boot where it wasn't. Every gate reads the same cached row, so until
 * the switch is used it costs the line one cached read per start, landing,
 * delivery and cell poll, and nothing else.
 *
 * **Engaging it, in this order**, each step timed against
 * `KILL_SWITCH_STATED_MS`:
 * 1. The gateway: every cell's orders say `stopped`, so its gateway refuses
 *    every request, and every token issued until now is revoked, each
 *    session's own too, for an agent older than `stopped`. Every cell is
 *    woken so the orders go now rather than at its next poll. The step holds
 *    once every cell's agent reports every replica of its gateway serves
 *    them, or, from an agent that can't say so, that it applied them
 *    (AFK-1710, AFK-3229: `kill-switch-reach.ts`), and is waited on beside
 *    the next step rather than before it. A gateway cell whose agent is
 *    quiet counts too, not reached until its agent reports the stop
 *    (AFK-2339).
 * 2. Sessions: every live session stops. A Do on a todo rests there, due
 *    now, so the ready sweep revives it once the switch is released;
 *    anything else is ended, its history kept, to come back on its next
 *    message or wake. Starting or reviving one is refused meanwhile. Only a
 *    cell's agent deletes a Sandbox, so the step holds only once each quiet
 *    gateway cell's agent reports none Running.
 * 3. Landings and deliveries a session asks for are refused. A person's own
 *    (Install now's landing and delivery) still go, so the fix can be installed.
 *
 * A step a quiet cell kept from holding within the stated time turns held at
 * that cell's report, timed to it, while the engagement stands, so its row
 * is written again then. A gateway step that a cell not quiet kept from
 * holding stays not held, since the stated time was missed, and records when
 * that cell was reached all the same (`reachedMs`, AFK-11176): each such cell
 * is still woken every `GATEWAY_WAKE_MS` while the engagement stands, so the
 * time falls within one wake of its replicas serving the stop.
 *
 * Releasing it is a second act, by an Admin. Every act is recorded with
 * who, when and why, in `kill_switch_acts` and as an Audit decision, which
 * the SIEM export carries.
 */

/** The time the switch states: engaged to every step holding, end to end. */
export const KILL_SWITCH_STATED_MS = 60_000;

/** How often a step's wait looks again. */
const STEP_POLL_MS = 100;
/** How often the gateway step wakes a cell it still waits on (AFK-3229), as a session's start does its cell's. */
const GATEWAY_WAKE_MS = 5_000;

/**
 * "Ada Okafor: a leaked key", for a refusal, a rested Do's line and a log
 * line. It names no time (AFK-8973): each is kept and read later beside a
 * time of its own, and Settings' card draws the act's moment in the
 * reader's zone.
 */
export function engagementLine(a: KillSwitchAct): string {
  return `${a.personName || "an operator"}${a.why ? `: ${a.why}` : ""}`;
}

/** What a gate says while the switch is engaged: `what` and why it's refused. */
export function refusalLine(what: string, a: KillSwitchAct): string {
  return `${what} is refused while the kill switch is engaged (${engagementLine(a)}). An Admin releases it on Settings.`;
}

/** A gate's refusal, or null where the switch is released. */
export async function killSwitchRefusal(what: string): Promise<string | null> {
  const a = await killSwitchEngaged();
  return a ? refusalLine(what, a) : null;
}

/** Throw where the switch is engaged. */
export async function refuseOnKillSwitch(what: string): Promise<void> {
  const why = await killSwitchRefusal(what);
  if (why) throw new KillSwitchRefused(why);
}

// ---------------------------------------------------------------------------
// What engaging it does, as seams a test replaces.

export interface LiveOne {
  id: string;
  /** A Do on a todo that has run, which rests rather than ends: its todo's id. */
  restsOn: string | null;
}

export interface KillSwitchActs {
  /** Every session live in this process. */
  live(): Promise<LiveOne[]>;
  /** Rest a Do on its todo, due now, then end it; end anything else. */
  stop(one: LiveOne, line: string, by: Actor | null): Promise<void>;
  /**
   * Revoke the gateway tokens of every session a cell runs, and wake every
   * cell for its orders: the gateway cells woken, and those whose agent is
   * quiet (AFK-2339).
   */
  cutGateway(now: number): Promise<{ cells: string[]; quiet?: QuietCell[]; revoked: number }>;
  /** Which cells running a gateway the stop at `since` hasn't reached, and which were read by what their agent applied (`gatewayReach`). */
  cellsNotReached(since: number): GatewayReach;
  /** How many Sandboxes a cell's agent last reported Running; null where none was kept. */
  sandboxesRunning(cellId: string): number | null;
  /** Call `fn` at each cell's report; the call that stops it. */
  onReport(fn: (cellId: string) => void): () => void;
  /** Wake these cells, so each polls for its orders and reports what its gateway serves now. */
  wakeCells(cellIds: string[]): void;
  /** Abort every local research turn, which runs as no session of its own: how many. */
  stopResearch(): Promise<number>;
}

/** What engaging it does to the cells, as this server does it: a test drives it against the real coordinator. */
export async function cellActs(): Promise<Pick<KillSwitchActs, "cutGateway" | "cellsNotReached" | "sandboxesRunning" | "onReport" | "wakeCells">> {
  const coordinator = await import("./cells/coordinator");
  const cellSessions = await import("./cells/sessions");
  const { revokeGatewayTokens } = await import("./gateway/revocations");
  let cut: { cells: string[]; quiet: QuietCell[] } = { cells: [], quiet: [] };
  return {
    async cutGateway(now) {
      const ids = cellSessions.reportedSandboxSessions();
      for (const id of ids) await revokeGatewayTokens(id, now);
      cut = { cells: coordinator.wakeAllCells(), quiet: await coordinator.quietGatewayCells() };
      return { ...cut, revoked: ids.length };
    },
    // The cells the cut found, quiet ones with them, however their agents report since.
    cellsNotReached: (since) => gatewayReach(coordinator.gatewayViews(cut.cells, cut.quiet), since),
    sandboxesRunning: (id) => cellSessions.sandboxesRunningIn(id),
    onReport: (fn) => coordinator.onCellReport(fn),
    wakeCells: (ids) => ids.forEach((id) => coordinator.wakeCell(id)),
  };
}

async function defaultActs(): Promise<KillSwitchActs> {
  const { liveSessions } = await import("./live-sessions");
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/kill-switch")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  return {
    async live() {
      const out: LiveOne[] = [];
      for (const s of liveSessions.listLive()) {
        if (s.status === "ended" || s.status === "error") continue;
        const row = await db.getSession(s.id);
        out.push({ id: s.id, restsOn: row?.altitude === "todo" && row.mode === "do" && row.cliSessionId ? row.attachId : null });
      }
      return out;
    },
    async stop(one, line, by) {
      if (one.restsOn) await db.setTodoRest(BY_PLATFORM, one.restsOn, { at: new Date().toISOString(), why: line, for: "blocked" });
      await liveSessions.get(one.id)?.endByHand({ by, killSwitch: true });
    },
    ...(await cellActs()),
    stopResearch: async () => stopLocalResearch(),
  };
}

// ---------------------------------------------------------------------------
// Engaging, releasing and drilling.

interface Shared {
  /** The engagements this process has carried out, by id. */
  enforced: Set<string>;
  /** The one being carried out now, so a nudge mid-way doesn't start a second. */
  running: Promise<KillSwitchStep[]> | null;
  watching: boolean;
}
const g = globalThis as unknown as { __afkKillSwitch?: Shared };
const shared: Shared = (g.__afkKillSwitch ??= { enforced: new Set(), running: null, watching: false });

/** The line a rested Do's todo reads while the switch holds it; its release tells it again (`RELEASED_REST_LINE`). */
export function restLine(a: KillSwitchAct): string {
  return `Stopped by the kill switch (${engagementLine(a)}). It's revived once an Admin releases the switch.`;
}

/** The line a Do rested before AFK-8973 reads, with the engagement's clock time in the process's zone, as it was written. */
function formerRestLine(a: KillSwitchAct): string {
  const who = `${a.personName || "an operator"} at ${format(new Date(a.at), "HH:mm 'on' d MMM")}${a.why ? `: ${a.why}` : ""}`;
  return `Stopped by the kill switch (${who}). It's revived once an Admin releases the switch.`;
}

/** The line a Do the switch rested reads once it is released, until it is revived (AFK-14619). */
export const RELEASED_REST_LINE = "The kill switch is released. It's revived when there's room.";

/**
 * The rests an engagement left say the switch is released (AFK-14619), both
 * its lines, as `killSwitchView` reads them, where no engagement stands by
 * the time the store reads it. Written whichever way it was released: Settings,
 * the command with the board down, or a drill.
 */
async function retellReleasedRests(engaged: KillSwitchAct): Promise<void> {
  const { retellRests } = await import("./store/bound/products");
  await retellRests(BY_PLATFORM, [restLine(engaged), formerRestLine(engaged)], RELEASED_REST_LINE, { released: true }).catch((e: unknown) =>
    log.error("kill-switch", "the rests the kill switch left couldn't be told it is released", e),
  );
}

/**
 * Write the act's row and, for a release, tell the rests the engagement it
 * ends left again (AFK-14619). That engagement is read before the row is
 * written, since afterwards the switch reads released. Null where the store
 * refused the act.
 */
async function recordActRetelling(args: Parameters<(typeof import("./store/bound/kill-switch"))["recordKillSwitchAct"]>[0]): Promise<KillSwitchAct | null> {
  const { recordKillSwitchAct } = await import("./store/bound/kill-switch");
  const ended = args.act === "release" ? await killSwitchEngaged() : null;
  const a = await recordKillSwitchAct(args);
  if (a && ended) await retellReleasedRests(ended);
  return a;
}

async function waitUntil(test: () => boolean | Promise<boolean>, since: number, limitMs: number): Promise<{ ms: number; held: boolean }> {
  for (;;) {
    const ms = Math.max(0, Date.now() - since);
    if (await test()) return { ms, held: true };
    if (ms >= limitMs) return { ms, held: false };
    await new Promise((r) => setTimeout(r, STEP_POLL_MS));
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Carry out an engagement in this process: the three steps, in order, each
 * timed from the engagement's own time. Its timings are written to its row.
 */
export async function carryOut(a: KillSwitchAct, acts?: KillSwitchActs, limitMs = KILL_SWITCH_STATED_MS, wakeMs = GATEWAY_WAKE_MS): Promise<KillSwitchStep[]> {
  const x = acts ?? (await defaultActs());
  // Timed from the act's row, which the store stamps on its own clock; a
  // store whose clock runs ahead of this one's would time a step from the
  // future, so never later than now.
  const since = Math.min(Date.parse(a.at), Date.now());
  const steps: KillSwitchStep[] = [];
  // 1. The gateway: its orders go now, and it holds once they have reached
  // every cell (AFK-1710). Sessions stop meanwhile rather than after, so a
  // cell that can't confirm never holds them back.
  const cut = await x.cutGateway(since);
  const quiet = cut.quiet ?? [];
  // A cell is reached once every replica of its gateway serves the stop
  // (AFK-3229), or, where its agent says nothing of its replicas, once its
  // agent has applied it; the note says which it read. An agent says so only
  // when it polls, and the hub holds a quiet cell's poll, so each cell still
  // waited on is woken every `wakeMs`, as a session's start wakes its cell.
  // A cell whose agent is quiet (AFK-2339) holds no poll to wake, and is
  // reached only once it reports again.
  let wokeAt = since;
  // The cells the stated time didn't reach, as the step gave up on them.
  let notReachedAtLimit: string[] = [];
  const gatewayNote = () => {
    const { notReached, byApplied } = x.cellsNotReached(since);
    if (cut.cells.length === 0 && quiet.length === 0) return "no cell runs a gateway";
    const read = byApplied.length === 0 ? "read by what every replica serves" : `read by what its agent applied on ${byApplied.join(", ")}`;
    return `${plural(cut.cells.length, "cell")} sent orders to refuse every request${cut.revoked ? `, ${plural(cut.revoked, "session's token", "sessions' tokens")} revoked` : ""}; ${read}${notReached.length ? `; not reached: ${notReached.map(notReachedLine).join(", ")}` : ""}`;
  };
  const reached = waitUntil(
    () => {
      const { notReached } = x.cellsNotReached(since);
      if (notReached.length > 0 && Date.now() - wokeAt >= wakeMs) {
        wokeAt = Date.now();
        x.wakeCells(notReached.map((c) => c.id));
      }
      return notReached.length === 0;
    },
    since,
    limitMs,
  ).then((gw) => {
    if (!gw.held) notReachedAtLimit = x.cellsNotReached(since).notReached.map((c) => c.id);
    return { step: "gateway", ...gw, note: gatewayNote() } satisfies KillSwitchStep;
  });
  // 2. Sessions, and each quiet gateway cell's Sandboxes, which only its
  // agent deletes: confirmed once it reports none Running (AFK-2339).
  const unconfirmed = () => quiet.map((c) => ({ id: c.id, running: x.sandboxesRunning(c.id) })).filter((c) => c.running !== 0);
  const research = await x.stopResearch();
  const live = await x.live();
  const line = restLine(a);
  for (const one of live) {
    await x.stop(one, line, a.person).catch((e) => log.error("kill-switch", `session ${one.id} didn't stop`, e));
  }
  const confirmed = waitUntil(() => unconfirmed().length === 0, since, limitMs);
  // 3. Landings and deliveries: refused from the row on, so waited on beside the others; what was in flight runs to its end.
  const ld = waitUntil(async () => (await killSwitchRefusal("a landing")) !== null, since, limitMs);
  const ss = await waitUntil(async () => (await x.live()).length === 0, since, limitMs);
  const cs = await confirmed;
  const rested = live.filter((l) => l.restsOn).length;
  const stoppedLine = `${plural(live.length, "session")} stopped${rested ? `, ${plural(rested, "Do")} rested on ${rested === 1 ? "its todo" : "their todos"}` : ""}${research ? `, ${plural(research, "research turn")} aborted` : ""}`;
  const sessionsNote = async () => {
    const left = (await x.live()).length;
    const cells = unconfirmed().map((c) =>
      c.running === null ? `sessions in ${c.id} unknown: this hub holds no report from its agent` : `${plural(c.running, "session")} in ${c.id} couldn't be confirmed stopped: its agent is quiet`,
    );
    return `${stoppedLine}${left ? `; ${left} still live` : ""}${cells.length ? `; ${cells.join("; ")}` : ""}`;
  };
  steps.push(await reached);
  steps.push({ step: "sessions", ms: Math.max(ss.ms, cs.ms), held: ss.held && cs.held, note: await sessionsNote() });
  steps.push({ step: "landings", ...(await ld), note: "sessions' landings and deliveries refused; any already past their checks run to their end" });
  const { setKillSwitchSteps } = await import("./store/bound/kill-switch");
  await setKillSwitchSteps(a.id, steps);
  // A step a quiet cell kept from holding turns held at its report, timed to
  // it, while this engagement stands; a gateway step a cell not quiet kept
  // from holding records when it was reached, and stays not held (AFK-11176).
  const quietIds = new Set(quiet.map((c) => c.id));
  const late = notReachedAtLimit.filter((id) => !quietIds.has(id));
  const watchSessions = quiet.length > 0 && !steps[1].held;
  if (!steps[0].held || watchSessions) {
    await watchAtReports({ a, x, since, steps, late, watchSessions, gatewayNote, sessionsNote, unconfirmed, limitMs, wakeMs });
  }
  return steps;
}

/** What `watchAtReports` reads and writes of an engagement carried out. */
interface LateWatch {
  a: KillSwitchAct;
  x: KillSwitchActs;
  since: number;
  steps: KillSwitchStep[];
  /** The cells not quiet that the stated time didn't reach. */
  late: string[];
  watchSessions: boolean;
  gatewayNote: () => string;
  sessionsNote: () => Promise<string>;
  unconfirmed: () => { id: string; running: number | null }[];
  limitMs: number;
  wakeMs: number;
}

/**
 * Watch each cell's report for a step that didn't hold within the stated
 * time, while the engagement stands, and write the steps again at the report
 * that settles one: the gateway step turns held where only quiet cells kept
 * it from holding, and otherwise records `reachedMs`, staying not held; the
 * sessions step turns held once no session is live and each quiet cell's
 * agent reports none Running. A late cell is woken every `wakeMs` until it is
 * reached, as the step's wait woke it.
 */
async function watchAtReports(w: LateWatch): Promise<void> {
  const { a, x, since, steps, late } = w;
  const [gw, sess] = steps;
  const { setKillSwitchSteps } = await import("./store/bound/kill-switch");
  const { outsideRequest } = await import("./request-note");
  const { outsideCall } = await import("./call-via");
  const { outsideCount } = await import("./store/connection");
  const gatewayDone = () => gw.held || gw.reachedMs !== undefined;
  const sessionsDone = () => !w.watchSessions || sess.held;
  const stillEngaged = async () => (await killSwitchEngaged())?.id === a.id;
  // A report while a look runs is looked at once it ends, so none is dropped.
  let looking = false;
  let again = false;
  let stopped = false;
  let unwatch = () => {};
  let waking: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    stopped = true;
    unwatch();
    if (waking) clearTimeout(waking);
  };
  const reachGateway = (at: number): boolean => {
    if (gatewayDone() || x.cellsNotReached(since).notReached.length > 0) return false;
    const ms = Math.max(0, at - since);
    if (late.length === 0) Object.assign(gw, { held: true, ms, note: w.gatewayNote() });
    else Object.assign(gw, { reachedMs: ms, note: `${w.gatewayNote()}; reached at ${(ms / 1000).toFixed(1)} s, after the ${w.limitMs / 1000} s limit` });
    return true;
  };
  const sessionsStopped = async () => (await x.live()).length === 0 && w.unconfirmed().length === 0;
  const holdSessions = async (at: number): Promise<boolean> => {
    if (sessionsDone()) return false;
    if (!(await sessionsStopped())) return false;
    Object.assign(sess, { held: true, ms: Math.max(0, at - since), note: await w.sessionsNote() });
    return true;
  };
  const look = async (at: number) => {
    if (!(await stillEngaged())) return stop();
    const reached = reachGateway(at);
    const held = await holdSessions(at);
    if (reached || held) await setKillSwitchSteps(a.id, steps);
    if (gatewayDone() && sessionsDone()) stop();
  };
  // A late cell reports only when it polls, so it is woken as the wait woke it, until it is reached or the engagement ends.
  const wake = async () => {
    if (stopped || gatewayDone()) return;
    if (!(await stillEngaged())) return stop();
    const ids = x.cellsNotReached(since).notReached.map((c) => c.id);
    if (ids.length > 0) x.wakeCells(ids);
    wakeLater();
  };
  const wakeLater = () => {
    if (stopped) return;
    // Armed outside the call that engaged it, which has long answered by the next wake (2.44).
    waking = outsideRequest(() =>
      outsideCount(() => outsideCall(() => setTimeout(() => void wake().catch((e) => log.error("kill-switch", "a late gateway cell couldn't be woken", e)), w.wakeMs))),
    );
    waking.unref?.();
  };
  const onReport = (at = Date.now()) => {
    if (looking) {
      again = true;
      return;
    }
    looking = true;
    // Called from a cell's poll, so its work is no part of that request, its count or its call (2.44).
    void outsideRequest(() => outsideCount(() => outsideCall(() => look(at))))
      .catch((e) => log.error("kill-switch", "a step couldn't be written held at a cell's report", e))
      .finally(() => {
        looking = false;
        if (again) {
          again = false;
          onReport();
        }
      });
  };
  unwatch = x.onReport(() => onReport());
  if (late.length > 0) wakeLater();
  // And once now, for a report between the waits' end and the watch.
  onReport();
}

/**
 * Carry out the engagement in force, where this process hasn't yet. Called
 * at engagement, at boot and on every store write's nudge, so a command run
 * against the store with the board down reaches a running server in seconds.
 */
export async function enforceKillSwitch(acts?: KillSwitchActs): Promise<KillSwitchStep[] | null> {
  if (shared.running) return shared.running;
  const a = await killSwitchEngaged();
  if (!a || shared.enforced.has(a.id)) return null;
  shared.enforced.add(a.id);
  log.warn("kill-switch", `the kill switch is engaged (${engagementLine(a)}): stopping the line`);
  shared.running = carryOut(a, acts).finally(() => {
    shared.running = null;
  });
  return shared.running;
}

/** Act on an engagement written by another process (the board-down command) as soon as its NOTIFY arrives. */
export async function watchKillSwitch(): Promise<void> {
  if (shared.watching) return;
  shared.watching = true;
  const { onNudge } = await import("./live");
  onNudge(() => {
    void enforceKillSwitch().catch((e) => log.error("kill-switch", "the kill switch couldn't be carried out", e));
  });
  await enforceKillSwitch();
}

export class KillSwitchConflict extends Error {}

/** Record an act, and its Audit decision, without carrying it out: the board-down command's write, which a server carries out. */
export async function recordKillSwitch(args: { act: "engage" | "release"; drill?: boolean; person: Actor | null; personName?: string; why: string }): Promise<KillSwitchAct> {
  const why = args.why.trim();
  if (!why) throw new KillSwitchConflict(`say why you're ${args.act === "engage" ? "engaging" : "releasing"} the kill switch`);
  const a = await recordActRetelling({ ...args, why });
  if (!a) throw new KillSwitchConflict(args.act === "engage" ? "the kill switch is already engaged" : "the kill switch isn't engaged");
  const what = `${args.drill ? "Drill: " : ""}${args.act === "engage" ? "engaged" : "released"} the kill switch: ${why}`;
  if (args.person) {
    const { recordDecision } = await import("./approvals");
    await recordDecision({ person: args.person, kind: "kill_switch", what, scope: { kind: "all" } });
  } else {
    // A command's operator has no person row: Audit names them as the command does.
    const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/kill-switch")), ...(await import("./store/bound/products")) };
    await db
      .recordDecision({
        person: null,
        personName: args.personName || "an operator",
        asRole: "Operator",
        asSource: "the kill-switch command",
        kind: "kill_switch",
        verdict: null,
        what,
        on: null,
        clientId: null,
        productId: null,
        gate: null,
        group: null,
        policyDocId: null,
        policyAcceptedAt: null,
      })
      .catch((e) => log.error("kill-switch", `could not record the decision "${what}"`, e));
  }
  return a;
}

/** Engage it and carry it out here, returning the engagement with its timings. */
export async function engageKillSwitch(args: { person: Actor | null; personName?: string; why: string; acts?: KillSwitchActs; drill?: boolean }): Promise<KillSwitchAct> {
  const a = await recordKillSwitch({ act: "engage", ...args });
  shared.enforced.add(a.id);
  const steps = await carryOut(a, args.acts);
  return { ...a, steps, enforcedAt: new Date().toISOString() };
}

/** Release it. Dos it rested are revived by the ready sweep, their line saying the switch is released until then (`recordKillSwitch`). */
export async function releaseKillSwitch(args: { person: Actor | null; personName?: string; why: string; drill?: boolean }): Promise<KillSwitchAct> {
  const a = await recordKillSwitch({ act: "release", ...args });
  log.warn("kill-switch", `the kill switch is released (${engagementLine(a)})`);
  return a;
}

/**
 * A drill (AFK-1062): a real engagement released at once, on a quiet
 * installation only, so it never stops work. Its engagement carries the
 * timings, as a real one does.
 */
export async function drillKillSwitch(args: { person: Actor | null; personName?: string; acts?: KillSwitchActs }): Promise<KillSwitchAct> {
  const acts = args.acts ?? (await defaultActs());
  const live = await acts.live();
  if (live.length > 0) throw new KillSwitchConflict(`a drill runs only on a quiet installation, and ${plural(live.length, "session is", "sessions are")} live: pause the cells, or wait`);
  const engaged = await engageKillSwitch({ ...args, why: "a drill", acts, drill: true });
  await releaseKillSwitch({ ...args, why: "the drill's release", drill: true });
  return engaged;
}

/** What the Settings card and the command show. */
export interface KillSwitchView {
  engaged: KillSwitchAct | null;
  /** The Dos it rested that wait for its release, so a suspect one can be ended first. */
  rested: { ref: string; title: string; todoId: string }[];
  history: KillSwitchAct[];
  statedMs: number;
}

export async function killSwitchView(): Promise<KillSwitchView> {
  const db = { ...(await import("./store/bound/kill-switch")), ...(await import("./store/bound/products")) };
  const engaged = await killSwitchEngaged();
  const rested: KillSwitchView["rested"] = [];
  if (engaged) {
    const lines = new Set([restLine(engaged), formerRestLine(engaged)]);
    for (const t of await db.listDueRests(new Date().toISOString())) {
      if (t.restWhy && lines.has(t.restWhy)) rested.push({ ref: t.ref, title: t.title, todoId: t.id });
    }
  }
  return { engaged, rested, history: await db.listKillSwitchActs(20), statedMs: KILL_SWITCH_STATED_MS };
}
