import { peerMessages } from "./peer-messages";
import { sessionTells } from "./session-tells";
import { getTodo, recordLostStart } from "./store/bound/products";
import { getSession, listSessionEvents, reconcileDeadSessions, sessionsDiedUnrevived, sessionsLostMidWork, sessionsWithRunner } from "./store/bound/sessions";
import { isRoleJob, type HarnessSession } from "./domain/sessions";
import type { SessionEvent } from "./domain/chrome-status";
import { RESTARTED_MID_TURN } from "./store/sessions";
import { peerExplorationBackWithoutMessage, peerExplorationLostMessage, peerRoleBackWithoutMessage, peerRoleLostMessage } from "./wakes";
import { firstTurnMissed, missedWords } from "./first-turn";
import { putBackLostTells } from "./lost-tells";
import { RUNNER_REVIVE, sessionRevives } from "./session-revives";
import { liveSessions } from "./live-sessions";
import { liveStatus } from "./live-status";
import { LOST_START_LINE } from "./start-failure";
import { log } from "./log";
import { startLostConversations } from "./start-again";
import { ADOPT_GRACE_MS, adoptionDeadline, adoptionSettled, adoptionUnheard, spareForAdoption } from "./adoption-grace";
export { adoptionSettled, awaitingAdoption, spareForAdoption } from "./adoption-grace";

/**
 * The correction the stored `sessions.status` column never gets on its own
 * (TODO-56). `LiveSession.setStatus` is the only writer, and it only ever
 * reaches `ended` from inside the same process — the CLI's stream closing,
 * or a human pressing End. A crash or a SIGKILL of a session's own process
 * takes it without touching the row, so every session that was `starting`,
 * `running`, `awaiting_permission`, `idle`, `retrying` or `compacting` at
 * that moment is stuck saying so forever: `liveSessions.listLive()` and
 * `withLiveStatus` already know better than to trust it, but nothing ever
 * corrects the row itself.
 *
 * A server restart is not one of those any more (AFK-659): a session runs in
 * a runner of its own, which outlives the server and is adopted by the next
 * one at its first hello. So a row whose runner is still running is spared
 * at boot, and looked at again once it has had {@link ADOPT_GRACE_MS} to be
 * adopted — by then it is live here, or its runner is not answering and the
 * row is reconciled like the rest. While no machine at all has reached it,
 * the grace runs on (`settleSpared`, AFK-5764).
 *
 * **What its process took with it is revived, not ended** (AFK-658). A row
 * that was mid-turn, or idle waiting on a background task whose wake died
 * with it, is revived under its row with a message saying what happened
 * (`sessionRevives.reviveLost`), so a release never costs a session its work
 * even when its runner does not come through. Only what cannot be revived — a retired
 * job, no resume handle — is ended as before, bar a conversation a person
 * opened whose first turn the restart took, which starts again under its row
 * with their first message (`startLostConversations`, AFK-5904). So is a row whose runner died
 * while the last server ran, left `error` because that server went before its
 * revive did (AFK-4414): {@link reviveDiedBeforeRestart} hands it on.
 *
 * Run at boot, but safe to run again inside the same process — a dev
 * recompile can re-run `register()`, the way `instrumentation.ts` warns
 * every clock there must tolerate. What makes a second run harmless isn't a
 * run-once flag; it's that `reconcileDeadSessions` only ever touches a row
 * `liveSessions.listLive()` doesn't claim, so a session genuinely mid-turn
 * in this process — including the one running this sweep — is never a
 * candidate no matter how stale its status briefly looks.
 */
export async function startSessionBootSweep(): Promise<void> {
  // A pulling runner's pid is its pod's, in a cell (AFK-639), and says
  // nothing here: it is spared like any runner still running, and is adopted
  // at its next hello or reconciled once its grace is out.
  const running = (await sessionsWithRunner()).filter((r) => r.pull || alive(r.pid));
  spareForAdoption(running.map((r) => r.id));
  await reconcile(running.map((r) => r.id));
  if (running.length > 0) setTimeout(() => void settleSpared(), ADOPT_GRACE_MS).unref?.();
}

/**
 * Reconcile the spared rows once their grace is out (AFK-659), and not
 * before: while no machine has reached this server since boot, the route
 * to it is what is down, as when it took over from a leader whose node was
 * being drained, so the grace runs on, looked at again every
 * {@link ADOPT_GRACE_MS}, until one does or `ADOPT_DEAF_MS` is out
 * (AFK-5764), and the log says so once. A runner that is still running is
 * then adopted at its hello rather than revived beside itself.
 */
export async function settleSpared(now = () => Date.now(), told = false): Promise<void> {
  try {
    const until = adoptionDeadline();
    if (until !== null && now() < until && !adoptionSettled(liveSessions.listLive().map((s) => s.id), now())) {
      const unheard = adoptionUnheard();
      if (unheard && !told) log.warn("session-boot-sweep", `no runner or cell agent has reached this server since it booted, so the runners it spared keep their grace until ${new Date(until).toISOString()}`);
      setTimeout(() => void settleSpared(now, told || unheard), Math.min(until - now(), ADOPT_GRACE_MS)).unref?.();
      return;
    }
    await reconcile([]);
  } catch (e) {
    // The store may still be moving just after a leader change; the ready
    // sweep revives what this would have once it answers.
    log.error("session-boot-sweep", "could not reconcile the runners this boot spared once their grace was out", e);
  }
}

async function reconcile(spared: string[]): Promise<void> {
  const liveIds = [...liveSessions.listLive().map((s) => s.id), ...spared];
  const revived: string[] = [];
  const cameBack: CarriedPeerMessages[] = [];
  for (const { id, kind } of await sessionsLostMidWork(liveIds)) {
    // Read before the revive writes a new life over it (AFK-8353).
    const carried = await peerMessagesCarried(id).catch(() => null);
    // A runner still running that never said hello is not answering: a new
    // runner's token refuses its calls, which makes it shut itself down.
    if (await sessionRevives.reviveLost(id, kind)) {
      revived.push(id);
      if (carried) cameBack.push(carried);
    }
  }
  const { ended, errored } = await reconcileDeadSessions([...liveIds, ...revived]);
  const handed = await reviveDiedBeforeRestart(liveIds);
  const lost = await recordLostStarts(errored);
  // A person's conversation the restart took before its first turn starts again with their words (AFK-5904).
  const again = await startLostConversations(errored);
  // Its tells reach senders that may wait out adoption, so never awaited here.
  void tellLostPeerMessages(errored).catch((e) => log.error("session-boot-sweep", "could not tell senders whose messages a lost start took", e));
  void tellPeersCameBackWithout(cameBack).catch((e) => log.error("session-boot-sweep", "could not tell senders whose messages a revived start dropped", e));
  // What a role session the restart took before its first turn was told goes untold again (AFK-5305).
  const putBack = await putBackLostTells([...ended, ...errored]).catch((e) => {
    log.error("session-boot-sweep", "could not put back the stamps of words no session heard", e);
    return 0;
  });
  if (revived.length || ended.length || errored.length || handed) {
    log.info("session-boot-sweep", `session boot sweep: ${revived.length} session(s) revived after their process was lost, ` +
        `${ended.length} idle row(s) marked ended, ${errored.length} mid-turn row(s) marked error, ` +
        `${handed} session(s) whose runner died before the restart being revived, ` +
        `${lost.length} Do start(s) lost before their first turn left for the ready sweep to try again, ` +
        `${again.started.length} conversation(s) a person opened started again with their first message, ` +
        `${again.offered.length} offered Start again, ` +
        `${putBack} stamp(s) of words told to a role session that never reached its first turn put back`);
  }
}

/**
 * Hand on the sessions whose runner died while an earlier server ran, inside
 * the revive's window, which that server's revive had not brought back
 * before afk restarted (AFK-4414). Each is marked in flight before this
 * returns, so before the boot starts its clocks; its tries run on, never
 * awaited here. One already in flight or live here is left, so a second
 * sweep in the same process hands on nothing twice.
 */
export async function reviveDiedBeforeRestart(liveIds: Iterable<string>, now = Date.now()): Promise<number> {
  const live = new Set(liveIds);
  const since = new Date(now - RUNNER_REVIVE.forMs).toISOString();
  let handed = 0;
  for (const row of await sessionsDiedUnrevived(since)) {
    if (live.has(row.id) || sessionRevives.reviving(row.id)) continue;
    void sessionRevives.reviveDiedAfterRestart(row);
    handed++;
  }
  return handed;
}

/**
 * A Do the restart took before its first turn (AFK-3841): with no resume
 * handle it cannot be revived, and nothing else would start it again, so its
 * todo waited for a person's Start. Where that todo is open, on Activity and
 * not stopped by a person, the lost start goes on it as a failed start that
 * names the restart, and the ready sweep's retry pass starts it again once
 * adoption has settled. Any other job's row, and a Do with a handle, are
 * left as `reconcileDeadSessions` left them.
 */
export async function recordLostStarts(errored: string[]): Promise<string[]> {
  const recorded: string[] = [];
  for (const id of errored) {
    const row = await getSession(id);
    if (!row || row.altitude !== "todo" || row.mode !== "do" || row.cliSessionId) continue;
    const todo = await getTodo(row.attachId);
    if (!todo || todo.state !== "open" || todo.onActivityAt === null || todo.stoppedAt !== null) continue;
    await recordLostStart(todo.id, LOST_START_LINE);
    recorded.push(todo.id);
  }
  return recorded;
}

/** A peer's message a role's or an exploration's start was handed, as its `peer_message_revived` event records it. */
interface CarriedPeerMessage {
  session?: string;
  from: string;
  text: string;
}

/** What a lost row's last start was carrying, read before a revive writes a new life over it. */
export interface CarriedPeerMessages {
  row: HarnessSession;
  reader: "role" | "explore";
  messages: CarriedPeerMessage[];
}

/** Whose reader a row is, for a peer's message: a role's session or an exploration, each at product altitude. */
function peerReaderKind(row: HarnessSession): "role" | "explore" | null {
  if (row.altitude !== "product") return null;
  if (isRoleJob(row.job)) return "role";
  return row.job === "explore" ? "explore" : null;
}

/**
 * The events of a row's last start: where it began, and each peer's message
 * it was handed since its last life's first turn, the wake's own words
 * included, which come before its start. A revived row's earlier lives,
 * which did come up, are not read.
 */
function lastStart(events: SessionEvent[]): { starting: number; messages: CarriedPeerMessage[] } {
  const starting = events.findLastIndex((e) => e.type === "status" && (e.payload as { status?: string } | null)?.status === "starting");
  const heard = events.slice(0, Math.max(starting, 0)).findLastIndex(isInit);
  const messages: CarriedPeerMessage[] = [];
  for (const e of events.slice(heard + 1)) {
    if (e.type !== "peer_message_revived") continue;
    const p = e.payload as { session?: string; from?: string; text?: string } | null;
    if (p?.from && p.text) messages.push({ session: p.session, from: p.from, text: p.text });
  }
  return { starting, messages };
}

function isInit(e: SessionEvent): boolean {
  return e.type === "sdk" && (e.payload as { type?: string; subtype?: string } | null)?.subtype === "init";
}

/**
 * The peers' messages a role's or an exploration's lost start was carrying
 * (AFK-8353): read off a row the boot finds lost mid-work, before
 * `reviveLost` brings it back on its handle with only the restart's words,
 * so those messages are not in what it resumes. Null where the row is
 * neither, its last start reached its first turn, or it carried none.
 * `firstTurnMissed` can't say so here, since nothing has failed yet.
 */
export async function peerMessagesCarried(id: string): Promise<CarriedPeerMessages | null> {
  const row = await getSession(id);
  const reader = row && peerReaderKind(row);
  if (!row || !reader) return null;
  const events = await listSessionEvents(id);
  const { starting, messages } = lastStart(events);
  if (starting < 0 || events.slice(starting + 1).some(isInit) || messages.length === 0) return null;
  return { row, reader, messages };
}

/**
 * The peers whose messages a role's session or an exploration the restart
 * took before its first turn was carrying (AFK-5298, an exploration's since
 * AFK-8353): each `peer_message_revived` it was handed, woken with or told
 * while it started, reached nobody, and the closure that would have said so
 * died with the last server. Each sender is told, with why and its
 * message's opening, to send it again, in the words its reader's kind
 * takes. Returns how many were told.
 */
export async function tellLostPeerMessages(errored: string[]): Promise<number> {
  let told = 0;
  for (const id of errored) {
    const row = await getSession(id);
    const reader = row && peerReaderKind(row);
    if (!row || !reader) continue;
    const events = await listSessionEvents(id);
    const { starting, messages } = lastStart(events);
    const since = starting > 0 ? events[starting - 1].createdAt : undefined;
    const missed = await firstTurnMissed(id, since);
    if (!missed) continue;
    const words = reader === "explore" ? peerExplorationLostMessage : peerRoleLostMessage;
    const why = await missedWords(missed);
    for (const m of messages) {
      const asker = await sessionTells.askerNamed(m.from);
      if (!asker) continue;
      // The runner's resend of a call the restart cut carries it again, and answers for it (AFK-10898).
      if (peerMessages.carriedAgain(asker.sessionId, m.text, why)) continue;
      await peerMessages.tellPeerLost(asker, m.session ?? row.ref ?? row.title, why, m.text, words);
      told++;
    }
  }
  return told;
}

/**
 * The peers whose messages a start the boot revived on its handle was
 * carrying (AFK-8353): the reader is back, but resumed without them, so
 * each sender is told, as `tellLostPeerMessages` tells, in words that say
 * it came back rather than that it never came up. Returns how many were told.
 */
export async function tellPeersCameBackWithout(carried: CarriedPeerMessages[]): Promise<number> {
  let told = 0;
  for (const { row, reader, messages } of carried) {
    const words = reader === "explore" ? peerExplorationBackWithoutMessage : peerRoleBackWithoutMessage;
    for (const m of messages) {
      const asker = await sessionTells.askerNamed(m.from);
      if (!asker) continue;
      if (peerMessages.carriedAgain(asker.sessionId, m.text, RESTARTED_MID_TURN)) continue;
      await peerMessages.tellPeerLost(asker, m.session ?? row.ref ?? row.title, RESTARTED_MID_TURN, m.text, (to, _why, text) => words(to, text));
      told++;
    }
  }
  return told;
}

function alive(pid: number, kill: (pid: number, signal: 0) => void = (p, sig) => process.kill(p, sig)): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
