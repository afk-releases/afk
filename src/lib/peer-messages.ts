import { needsHolding } from "./activity";
import type { RoleJob } from "./domain/jobs";
import { PEER_MESSAGE_LOST_EVENT } from "./domain/peer-outcomes";
import type { HarnessSession } from "./domain/sessions";
import { isLiveStatus, isMidTurn, isRoleJob } from "./domain/sessions";
import { JOB_PROFILE } from "./job-profiles";
import { failedStartWords } from "./first-turn";
import type { LiveSessionFace } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { relayAmbiguousReason, relayDeliveredReason, relayHeldForEndReason, relayNoPeerReason, relayRoster, relayTarget, type RelayPeer } from "./peer-relay";
import { callerFor, mayEdit } from "./reach";
import { reachRun, roleWarm } from "./reach-run";
import { liveRoles } from "./role-sessions";
import { endedForGood } from "./start-failure";
import { isReviving } from "./revives-in-flight";
import { currentName, withinScope } from "./session-name";
import { waitsOnItsOwnEnd } from "./session-reach";
import { sessionTells } from "./session-tells";
import { WOKEN_TEXT_LIMIT } from "./session-turn-ends";
import { getProduct, getTodo } from "./store/bound/products";
import { getSessionByRef, lastSessionEnd } from "./store/bound/sessions";
import { recordPeerSend, sentSince } from "./store/bound/peer-messages";
import {
  peerEarlierTryLostNote,
  peerExplorationDeliveredReason,
  peerExplorationNotDeliveredReason,
  peerExplorationStillWakingReason,
  peerRoleDeliveredReason,
  peerRoleNotDeliveredReason,
  peerRoleStillWakingReason,
  peerSavedForExplorationReason,
  peerSavedForRoleReason,
  peerSavedReason,
} from "./rest";
import { isDoName } from "./session-name";
import { peerExplorationLostMessage, peerExplorationMessage, peerMessageRevival, peerRoleLostMessage, peerRoleMessage, wakeTitle } from "./wakes";

/**
 * Peers' messages afk carries (AFK-472, AFK-961, AFK-1018, AFK-5298), moved
 * out of `session-manager.ts` by AFK-5225 (SM8 of AFK-5132's plan): a
 * `SendMessage` relayed between pods, one saved for a parked Do or heard by
 * an ended role's session, and the sender told where it reached nobody.
 * `session-runner.ts`'s peer hooks call it.
 */

/**
 * How long a peer's send waits for an ended role's session it woke
 * to come up (AFK-548) before telling the sender it is still starting — well under
 * the hook's own timeout, past which the CLI would send anyway, to nowhere.
 * A spawn is seconds; a login-shell probe on a loaded machine can take ten
 * before its fallback answers.
 */
export const PEER_WAKE_WAIT_MS = 30_000;

/** How long a send makes a reply of the message back (decision 10 of AFK-7370's plan, AFK-7385). */
export const REPLY_WINDOW_MS = 24 * 60 * 60_000;

/**
 * A session a peer's message can be saved for (AFK-7385): a product's
 * standing role, whose sessions share what is saved, or one exploration,
 * on a product or at its client's altitude (AFK-14835).
 * `key` is what the store saves it under.
 */
export type PeerReader =
  | { kind: "role"; key: string; record: HarnessSession; productId: string; clientId: string; product: string; job: RoleJob }
  | { kind: "explore"; key: string; record: HarnessSession; clientId: string; ref: string };

/** The key a role's or an exploration's messages are saved under, from its session's row, or null for any other session. */
export function readerKeyOf(row: Pick<HarnessSession, "id" | "altitude" | "attachId" | "job">): string | null {
  // A client's exploration is saved for as a product's (AFK-14835); a client's conversation reader is no exploration.
  if (row.altitude === "client") return row.job === "explore" ? `explore:${row.id}` : null;
  if (row.altitude !== "product") return null;
  if (isRoleJob(row.job)) return `role:${row.attachId}:${row.job}`;
  return row.job === "explore" ? `explore:${row.id}` : null;
}

/** A `to` without the `[ref]` the relay shows beside a shared name. */
export function bareName(to: string): string {
  return to.replace(/\s*\[[^\]]*\]\s*$/, "").trim();
}

/**
 * Which role or exploration a peer's name addresses (AFK-7385): this
 * instance's `<slug>/role/<ref>` or `<slug>/explore/<ref>`, by the
 * session's own ref, on the product the slug names, or `client/<ref>`, a
 * client's exploration by its own ref (AFK-14835). A pass, a Do, a
 * client's conversation reader or a name nothing matches is null.
 */
export async function peerReaderOf(name: string): Promise<PeerReader | null> {
  const within = withinScope(bareName(name));
  if (within === null) return null;
  const parts = within.split("/");
  if (parts.length === 2 && parts[0] === "client") return await clientReaderOf(parts[1]);
  return parts.length === 3 ? await productReaderOf(parts[0], parts[1], parts[2]) : null;
}

/** The role or exploration a product's `<slug>/<peer>/<ref>` name addresses, or null. */
async function productReaderOf(slug: string, peer: string, ref: string): Promise<PeerReader | null> {
  if ((peer !== "role" && peer !== "explore") || !ref) return null;
  const record = await getSessionByRef(ref);
  if (!record || record.altitude !== "product") return null;
  const product = await getProduct(record.attachId);
  if (!product || product.slug !== slug) return null;
  const key = readerKeyOf(record);
  if (!key) return null;
  if (peer === "role" && isRoleJob(record.job)) {
    return { kind: "role", key, record, productId: product.id, clientId: product.clientId, product: product.name, job: record.job };
  }
  if (peer === "explore" && record.job === "explore") {
    return { kind: "explore", key, record, clientId: product.clientId, ref: record.ref ?? ref };
  }
  return null;
}

/** The exploration at client altitude a `client/<ref>` name addresses (AFK-14835), by its own ref, or null. */
async function clientReaderOf(ref: string): Promise<PeerReader | null> {
  if (!ref) return null;
  const record = await getSessionByRef(ref);
  if (!record || record.altitude !== "client") return null;
  const key = readerKeyOf(record);
  return key ? { kind: "explore", key, record, clientId: record.attachId, ref: record.ref ?? ref } : null;
}

/**
 * Distinct keys for the relay's held messages (`deliverAtEnd`). On globalThis, since senders whose runners different
 * bundles made hold messages on one shared live session, whose `whenTurnEnds` drops a second under a key already
 * waiting (AFK-3100, Verification standard 2.15).
 */
const relaysHeld = ((globalThis as unknown as { __afkPeerRelaysHeld?: { n: number } }).__afkPeerRelaysHeld ??= { n: 0 });

/** The next held message's key, distinct in every copy of this module. */
export function heldRelayKey(): string {
  return `peer-relay-${++relaysHeld.n}`;
}

/** How long the CLI holds a `SendMessage` call on its peer hook (`session-runner.ts`) before it gives up on the hook. */
export const PEER_WAKE_HOOK_TIMEOUT_S = 60;

/**
 * How long a sender's lost message is remembered, for a try of it that comes
 * after (AFK-10898). It protects the answer to a call a restart cut: the
 * runner holds that call and sends it again every 5 s at most while the
 * server is away (`RunnerChannel.call`), with no end of its own, so the
 * call lives until the CLI gives up on the hook, {@link PEER_WAKE_HOOK_TIMEOUT_S}
 * after it began. A loss told of the try it carried comes after it began, so
 * it is never older than that when the resend answers. A try past it is the
 * sender's own, which the loss it heard already covers.
 */
export const PEER_LOSS_KEEP_MS = { ms: PEER_WAKE_HOOK_TIMEOUT_S * 1000 };

/** One peer's send this server is carrying (AFK-10898): a loss the boot found of an earlier try of it is noted here, for its answer. */
interface SendInFlight {
  sessionId: string;
  text: string;
  lost: string | null;
}

/** A loss told to a sender (AFK-10898), for the next try of the same message to name. */
interface LossTold {
  sessionId: string;
  text: string;
  why: string;
  at: number;
}

/** Sends in flight and losses told, on globalThis, since the hook's bundle and the boot sweep's may each hold a copy of this module (Verification standard 2.15). */
const peerTries = ((globalThis as unknown as { __afkPeerTries?: { inFlight: Set<SendInFlight>; lost: LossTold[] } }).__afkPeerTries ??= {
  inFlight: new Set(),
  lost: [],
});

/** The text a send and a loss are matched by: as a `peer_message_revived` event keeps it. */
function triedText(text: string): string {
  return text.slice(0, WOKEN_TEXT_LIMIT);
}

/** Null once `deadline` has passed: the bound on a hook's waits. */
function timeUp(deadline: number): Promise<null> {
  return new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())).unref?.());
}

/**
 * Whether a reply to this ended role row reaches the role without starting
 * it fresh (AFK-10937): `reach`, under `deliverToEndedRole`'s policy, tells
 * a live session of the role standing in, or revives the row where it left
 * a handle, wasn't ended for good and is warm (`roleWarm`). Read as `reach`
 * reads them; a peer's message carries no route, so no loop passes a
 * stand-in over. Anywhere this is false `reach` starts the role fresh, so
 * `saveForTurn` saves the reply instead.
 */
export async function replyReachesRole(record: HarnessSession): Promise<boolean> {
  if (!isRoleJob(record.job)) return false;
  if (await liveRoles.findLiveRoleSession({ altitude: "product", id: record.attachId }, record.job, { hearsForRole: true })) return true;
  return !!record.cliSessionId && !endedForGood((await lastSessionEnd(record.id))?.by) && (await roleWarm(record));
}

/**
 * Whether a reply to this role or exploration, which isn't live, is saved
 * for its next turn even so: an exploration's unless the idle hold ended it
 * (AFK-8272), and a role's unless `reach` would revive its row or tell a
 * live stand-in (AFK-10937).
 */
async function savesReply(reader: PeerReader): Promise<boolean> {
  if (reader.kind === "explore") return !(await lastSessionEnd(reader.record.id))?.idle;
  return !(await replyReachesRole(reader.record));
}

/**
 * The live map's session for this row, where it is live. An ended session
 * stays in the map for `FORGET_ENDED_MS`, and `reach` reads it as not live,
 * so the save rule does too (AFK-13179), and so does the revive of an
 * exploration the idle hold ended (AFK-13197).
 */
function liveEntry(id: string): LiveSessionFace | undefined {
  const entry = liveSessions.live.get(id);
  return entry && isLiveStatus(entry.status) ? entry : undefined;
}

/**
 * Whether a sender may leave a message for the parked Do on `todo`, a
 * product of `todoClient`, given the sender's own `client`: always where
 * the two match, or the sender's can't be read; across clients, where its
 * reach edits that todo, as `edit_todo` would, as `mayEdit` decides
 * (AFK-13478). Null where it may not; otherwise the writes of the line
 * `mayEdit` holds for that client's log of afk's acts, which the caller
 * runs once the message is saved (AFK-13493).
 */
async function wakesAcross(
  senderId: string | null | undefined,
  todo: { ref: string; productId: string; creatorSessionId: string | null },
  client: string | null | undefined,
  todoClient: string,
): Promise<(() => Promise<void>)[] | null> {
  if (!client || client === todoClient) return [];
  if (!senderId) return null;
  const caller = await callerFor(senderId);
  if (caller.kind !== "session") return null;
  const later: (() => Promise<void>)[] = [];
  const may = await mayEdit(caller, { productId: todo.productId }, { what: `Sent a message to the parked Do on ${todo.ref}`, later }, todo.creatorSessionId);
  return may ? later : null;
}

/** Runs the log lines `wakesAcross` held, in order. */
async function writeHeld(logs: (() => Promise<void>)[]): Promise<void> {
  for (const write of logs) await write();
}

export class PeerMessages {
  /**
   * A peer's message, wherever afk carries it: to a parked Do, saved for
   * its revive (AFK-472); to a standing role's ended session, heard by its
   * role (AFK-1018); or to a live session in another pod, through the relay
   * (AFK-961). What the sender is told, or null where afk carries it
   * nowhere and the CLI's own send is left to reach it. `SendMessage`'s hook
   * calls it, and so does `send_message`, a Kiro session's tool (AFK-6743).
   */
  async send(sender: LiveSessionFace, from: string, to: string, text: string, now = new Date()): Promise<string | null> {
    // Open until it answers (AFK-10898): a loss the boot finds of an earlier try is this answer's to say, after its opening.
    const call: SendInFlight = { sessionId: sender.id, text: triedText(text), lost: null };
    peerTries.inFlight.add(call);
    try {
      // The sender's client, as the relay reads it: the reach is its own client's alone.
      const client = (await sender.asRelayPeer().catch(() => null))?.clientId ?? (await sender.clientId().catch(() => null));
      const said = (await this.saveForTurn(from, to, text, client, now)) ?? (await this.deliverNotLive(sender, from, to, text, client, Date.now() + PEER_WAKE_WAIT_MS));
      if (said === null) return null;
      const told = this.takeLossTold(sender.id, text, now.getTime());
      if (call.lost !== null) return `${said} ${peerEarlierTryLostNote(call.lost, false)}`;
      return told ? `${said} ${peerEarlierTryLostNote(told.why, true)}` : said;
    } finally {
      peerTries.inFlight.delete(call);
    }
  }

  /**
   * Where a restart cut a peer's send that carried this message (AFK-10898):
   * true where a call from that sender with the same message is in flight
   * here, the runner's resend of the cut call, which carries it again, so
   * the sender is told nothing now and that call's answer says so. False
   * where none is, and the sender should be told of the loss.
   */
  carriedAgain(sessionId: string, text: string, why: string): boolean {
    const call = [...peerTries.inFlight].find((c) => c.sessionId === sessionId && c.text === triedText(text));
    if (!call) return false;
    call.lost ??= why;
    log.info("peer-messages", `left ${sessionId} untold that its message was lost (${why}): a call carrying it again is in flight`);
    return true;
  }

  /** The newest loss told to this sender of this message within {@link PEER_LOSS_KEEP_MS}, taken, so one try names it. */
  private takeLossTold(sessionId: string, text: string, now: number): LossTold | null {
    peerTries.lost = peerTries.lost.filter((l) => now - l.at <= PEER_LOSS_KEEP_MS.ms);
    const i = peerTries.lost.findLastIndex((l) => l.sessionId === sessionId && l.text === triedText(text));
    return i < 0 ? null : peerTries.lost.splice(i, 1)[0];
  }

  /**
   * A peer's message past `saveForTurn` (AFK-4416): to a parked Do, to an
   * ended role, or through the relay, whose hold for a finishing session
   * comes back here once that session has ended. Every wait in it shares
   * `deadline`, so the hook answers inside its own timeout.
   */
  private async deliverNotLive(
    sender: LiveSessionFace,
    from: string,
    to: string,
    text: string,
    client: string | null,
    deadline: number,
  ): Promise<string | null> {
    const saved = await this.deliverToParked(from, to, text, client, sender.id);
    if (saved) return peerSavedReason(to, isDoName(from), saved.holding, saved.until);
    const explored = await this.deliverToEndedExploration(from, to, text, client, deadline);
    if (explored) {
      const outcome = await Promise.race([explored.startOutcome, timeUp(deadline)]);
      const why = outcome && !outcome.up && "why" in outcome ? outcome.why : "it was ended by hand first";
      if (outcome === null) this.tellPeerIfLost(explored, sender.id, to, text, peerExplorationLostMessage);
      return outcome === null ? peerExplorationStillWakingReason(to) : outcome.up ? peerExplorationDeliveredReason(to) : peerExplorationNotDeliveredReason(to, why);
    }
    const role = await this.deliverToEndedRole(from, to, text, client, deadline);
    if (!role) return await this.relayMessage(sender, to, text, deadline);
    // Held until the role's session is up or has failed (AFK-548), so the
    // sender hears which: a failure was a message dropped with nobody told.
    // Bounded below the hook's own timeout — a spawn that outlasts it is
    // still coming up, and says so.
    const outcome = await Promise.race([role.startOutcome, timeUp(deadline)]);
    const why = outcome && !outcome.up && "why" in outcome ? outcome.why : "it was ended by hand first";
    // Still coming up as the wait gives up: where it never does, its sender
    // hears so later (AFK-5298), rather than nothing.
    if (outcome === null) this.tellPeerIfLost(role, sender.id, to, text);
    return outcome === null ? peerRoleStillWakingReason(to) : outcome.up ? peerRoleDeliveredReason(to) : peerRoleNotDeliveredReason(to, why);
  }

  /**
   * A peer's message to a standing role or an exploration, saved for its
   * next turn rather than waking it (AFK-7385, decision 10 of AFK-7370's
   * plan). Where `to` names a role's or an exploration's session on a
   * product of the sender's own client, that session isn't mid-turn, and
   * the reader (for a role, any session of the role on the product) sent
   * the sender nothing in the last day, the message is saved for the role
   * on the product, or for the exploration, and nothing is revived or
   * started for it: whichever of its sessions next takes a turn, for any
   * other reason, hears it first (`SessionMessages`). What the sender is
   * told comes back. Anything else is null, and goes on as before: a reply,
   * a session mid-turn, or a name on another client's product, which the
   * relay then answers as a name it doesn't reach. A reply to an ended
   * exploration is saved too, unless the idle hold ended it, when
   * `deliverToEndedExploration` revives it (AFK-8272): a finished or
   * by-hand end is not overturned, and the relay would only refuse it.
   * A reply to an ended role's row is saved too, unless `reach` would
   * revive that row or tell a live stand-in (`replyReachesRole`, AFK-10937):
   * a fresh session of the role started for it cost more than it heard.
   *
   * Every send a role or an exploration makes is recorded on the way, so a
   * message back to it reads as a reply.
   */
  async saveForTurn(from: string, to: string, text: string, client: string | null, now = new Date()): Promise<string | null> {
    const senderOf = await peerReaderOf(from).catch(() => null);
    const senderReader = senderOf?.key ?? null;
    const reader = await peerReaderOf(to);
    const sender = bareName(from);
    const theirs = !!reader && client !== null && reader.clientId === client;
    const live = theirs ? liveEntry(reader.record.id) : undefined;
    const save =
      theirs &&
      !(live && isMidTurn(live.status)) &&
      (!(await sentSince(reader.key, sender, new Date(now.getTime() - REPLY_WINDOW_MS).toISOString())) || (!live && (await savesReply(reader))));
    if (save || senderReader) {
      await recordPeerSend({ sender, senderReader, to: bareName(to), reader: save ? reader.key : null, text, now });
    }
    if (!save) return null;
    log.info("peer-messages", `saved ${sender}'s message for ${reader.key}'s next turn`);
    return reader.kind === "role" ? peerSavedForRoleReason(JOB_PROFILE[reader.job].noun, reader.product) : peerSavedForExplorationReason(reader.ref, senderOf?.kind === "role");
  }

  /** Every live session as afk's peer relay sees it (AFK-961). */
  async relayPeers(): Promise<RelayPeer[]> {
    const peers = await Promise.all([...liveSessions.live.values()].map((s) => s.asRelayPeer().catch(() => null)));
    return peers.filter((p): p is RelayPeer => p !== null);
  }

  /** What `ListAgents` gains for this session, or null where it gains nothing (AFK-961). */
  async relayRosterFor(sender: LiveSessionFace, asTool = false): Promise<string | null> {
    const self = await sender.asRelayPeer();
    return self ? relayRoster(self, await this.relayPeers(), asTool) : null;
  }

  /**
   * A peer's `SendMessage` afk's relay carries (AFK-961): to a live session
   * of the sender's client where either side runs in a pod, whose CLI
   * registry holds only itself. It is delivered into that session, and the
   * reason the sender is told comes back. Null leaves the send to the CLI:
   * two sessions on one Mac, or a sender on a Mac naming nobody the relay
   * knows. A sender in a pod naming nobody is told so, since its CLI could
   * only fail.
   *
   * A target that is finishing, its input closed or about to be, is never
   * told now (AFK-4416): a word pushed then threw out of the hook, and the
   * runner resent the call for a minute. `deliverAtEnd` holds it instead.
   */
  async relayMessage(sender: LiveSessionFace, to: string, text: string, deadline = Date.now() + PEER_WAKE_WAIT_MS): Promise<string | null> {
    const self = await sender.asRelayPeer();
    if (!self) return null;
    // A name from before this hub became the real board reaches the session that has it now (AFK-10249).
    const target = relayTarget(self, currentName(to), await this.relayPeers());
    if (target.kind === "ambiguous") return relayAmbiguousReason(to, target.names);
    const live = target.kind === "peer" ? liveSessions.live.get(target.peer.id) : undefined;
    if (!live) return self.pull ? relayNoPeerReason(to) : null;
    if (!live.holdsWordsForTurnEnd()) {
      try {
        await live.receivePeerMessage(self.name, text);
        return relayDeliveredReason(to);
      } catch (e) {
        // Closed between the check and the push: held as a finishing one is.
        if (!live.inputQueue.isClosed) throw e;
      }
    }
    return await this.deliverAtEnd(sender, self, live, to, text, deadline);
  }

  /**
   * A peer's message to a live session that is finishing (AFK-4416), held
   * for its end and then delivered as to one that has ended
   * (`deliverNotLive`): saved for a parked Do, heard by an ended role, or
   * the relay's answer for a name nobody live has. Where the end comes
   * before `deadline` the sender is told where the message went; past it,
   * that it is held for the end, and it goes the same way then.
   */
  private async deliverAtEnd(
    sender: LiveSessionFace,
    self: RelayPeer,
    live: LiveSessionFace,
    to: string,
    text: string,
    deadline: number,
  ): Promise<string | null> {
    // Ended since its push threw: its turn ends have run, so none would come.
    if (liveSessions.live.get(live.id) !== live) {
      const said = await this.deliverNotLive(sender, self.name, to, text, self.clientId, deadline);
      log.info("peer-messages", `routed ${self.name}'s message for ${to}, that session having ended: ${said ?? "left to the CLI"}`);
      return said;
    }
    log.info("peer-messages", `held ${self.name}'s message for ${to} until that session, finishing, has ended`);
    // Whichever comes first, the end or the deadline, decides who routes it.
    let first: "end" | "deadline" | null = null;
    const key = heldRelayKey();
    const ended = new Promise<true>((resolve) => {
      const atEnd = async () => {
        // A turn end that isn't its end: still finishing, so held again.
        if (liveSessions.live.get(live.id) === live && live.holdsWordsForTurnEnd()) return live.whenTurnEnds(key, atEnd);
        if (first === null) {
          first = "end";
          return resolve(true);
        }
        const said = await this.deliverNotLive(sender, self.name, to, text, self.clientId, Date.now() + PEER_WAKE_WAIT_MS);
        log.info("peer-messages", `routed ${self.name}'s held message for ${to} after that session ended: ${said ?? "left to the CLI"}`);
      };
      live.whenTurnEnds(key, atEnd);
    });
    await Promise.race([ended, timeUp(deadline)]);
    if (first === null) {
      first = "deadline";
      return relayHeldForEndReason(to);
    }
    const said = await this.deliverNotLive(sender, self.name, to, text, self.clientId, deadline);
    log.info("peer-messages", `routed ${self.name}'s message for ${to} once that session ended: ${said ?? "left to the CLI"}`);
    return said;
  }

  /**
   * A peer's `SendMessage` to a Do that has ended (AFK-472). The CLI can
   * only reach a session in its own registry, which an ended one has left,
   * so a message to a parked Do went nowhere and the Do waited for it
   * forever. `SendMessage`'s PreToolUse hook asks this first: where `to`
   * names this instance's ended Do on an open todo still on Activity, the
   * platform saves the message for it, stamps it due and nudges the ready
   * sweep, and says so with the needs holding it, and the hook tells the
   * sender it was saved.
   * Anything else is false, and the CLI sends as it always has.
   *
   * Saved, not revived (AFK-1649): the sweep's revive comes inside the
   * cell's ceiling and the load hold, longest-due first and ahead of new
   * work, as owed answers do (AFK-589). Until then a peer's message woke
   * the Do at once, outside both, and a Do carrying a release that messaged
   * six parked Dos ran its cell to 13 Dos on a ceiling of 5. A sender that
   * needs the reply `wait_for`s the Do, which frees its own slot. The revive
   * tells what the Do is owed first (AFK-625), then every message saved for
   * it, oldest first; each is untold again where the process never comes up
   * (AFK-548), and the wait the revive cleared is put back.
   *
   * Whatever the Do was waiting on, the message ends the wait, as a human's
   * does: it is awake and judges for itself whether this was it — unless an
   * open need written since its Start holds its revive (AFK-1921), which a
   * message does not lift. Then it hears the message only once those needs
   * close as done, and `holding` names them so the sender is told so, and
   * that handing over what the Do waits for means cutting the edge
   * (AFK-2862). Three it never reaches. A Do the user ended by hand — a peer does not overturn a
   * human's stop — one on a todo taken off Activity, which is the same
   * instruction given from the card, and one whose todo another Do holds
   * (AFK-800): the CLI's send reaches that one by name.
   *
   * A Do parked on its own landing or its Verify is the exception
   * (AFK-5119): those end by themselves, so the message is saved for the
   * revive that end brings, beside how it ended, and nothing stamps it due.
   * `until` says which, so the sender expects no reply before then.
   *
   * Given the sender's `client`, a Do on another client's product is false
   * too, so the relay answers the name as one it doesn't reach (AFK-7385),
   * unless the sender, `senderId`, may edit that Do's todo (`mayEdit`: an
   * editing grant, or an afk session on a todo an afk session filed)
   * (AFK-13478); the message goes into that client's log of afk's acts
   * once it is saved or the Do stamped due, and not where it reaches no
   * Do (AFK-13493).
   * Only a parked Do is reached so: a live one, a role and an exploration
   * of another client stay refused, and so does any reply back across.
   * A sender whose client can't be read is let through, as before.
   */
  async deliverToParked(
    from: string,
    to: string,
    text: string,
    client?: string | null,
    senderId?: string | null,
  ): Promise<false | { holding: string[]; until?: "landing" | "verify" }> {
    const name = to.replace(/\s*\[[^\]]*\]\s*$/, "").trim();
    const within = withinScope(name);
    if (within === null) return false;
    const [slug, job, ref, ...rest] = within.split("/");
    if (job !== "do" || !ref || rest.length > 0) return false;
    const todo = await getTodo(ref);
    if (!todo || todo.state !== "open" || todo.onActivityAt === null) return false;
    const product = await getProduct(todo.productId);
    if (product?.slug !== slug) return false;
    // A sender's own client only, as the relay reaches (AFK-805's decision 8, AFK-7385),
    // bar one whose reach edits the todo (AFK-13478).
    const logs = await wakesAcross(senderId, todo, client, product.clientId);
    if (!logs) return false;
    const event = { type: "peer_message_revived", payload: { todo: todo.ref, from, text: text.slice(0, WOKEN_TEXT_LIMIT) } };
    // A live Do is left to the CLI's own send. One a lost runner's revive is
    // bringing back hears it from that revive, after the words of the loss (AFK-9330).
    const reached = await reachRun.reach(
      { doOf: todo },
      async (to) => [{ message: peerMessageRevival(todo.ref, from, text, isReviving(to.record.id) ? "lost" : waitsOnItsOwnEnd(todo)), event }],
      {
        ifLive: "leave",
        standIn: "none",
        byHand: "refuse",
        needs: "handle",
        offActivity: "first",
        parked: "due",
        untilOwnEnd: true,
        saves: { sender: from },
      },
    );
    if ("saved" in reached) {
      await writeHeld(logs);
      return { holding: await needsHolding(todo.id), until: reached.saved };
    }
    if (!("due" in reached)) return false;
    await writeHeld(logs);
    // Read after the save stamped it due, so the row is listed whatever it waits on.
    return { holding: await needsHolding(todo.id) };
  }

  /**
   * A peer's `SendMessage` to a standing role's session that has ended
   * (AFK-1018). The CLI reaches only sessions in its own registry, so a
   * message to a pass the platform ended after its stamp would go nowhere;
   * and a client's Do took about seventy while it stayed live and held its role
   * into the next demo. So where `to` names this instance's role session,
   * by its ref, and it is not live, its role hears the message as a route
   * reaches it (`reach`, AFK-700): a live session of the role; the
   * session itself, revived, while it is warm; otherwise a fresh session of
   * the role. A scheduled pass that has stamped ends again at that turn's end
   * (`endsOnStamp`), so a revive cannot hold the role. One the user ended by
   * hand is never revived — a peer does not overturn a human's stop — and
   * is reached as its role. Anything else is false, and the CLI sends as it
   * always has. Outside every cap: a role holds no Do slot. Given the
   * sender's `client`, a role on another client's product is false too
   * (AFK-7385). A session a lost runner's revive is bringing back is waited
   * for until the hook's `deadline` at most (AFK-9483).
   */
  async deliverToEndedRole(from: string, to: string, text: string, client?: string | null, deadline?: number): Promise<LiveSessionFace | false> {
    const name = to.replace(/\s*\[[^\]]*\]\s*$/, "").trim();
    const within = withinScope(name);
    if (within === null) return false;
    const [slug, peer, ref, ...rest] = within.split("/");
    if ((peer !== "role" && peer !== "pass") || !ref || rest.length > 0) return false;
    const record = await getSessionByRef(ref);
    const job = record?.job;
    if (!record || record.altitude !== "product" || !isRoleJob(job)) return false;
    const product = await getProduct(record.attachId);
    if (product?.slug !== slug) return false;
    if (client && product.clientId !== client) return false;
    const message = peerRoleMessage(name, from, text);
    const event = { type: "peer_message_revived", payload: { session: ref, from, text: text.slice(0, WOKEN_TEXT_LIMIT) } };
    const reached = await reachRun.reach({ session: record }, async () => [{ message, event }], {
      ifLive: "leave",
      standIn: "warmOrFresh",
      byHand: "asRole",
      needs: "handle",
      title: wakeTitle(`Message for ${ref}`),
      deadline,
    });
    return "told" in reached ? reached.told : "woke" in reached ? reached.woke : false;
  }

  /**
   * A peer's reply to an exploration the idle hold ended (AFK-8272), which
   * `saveForTurn` left unsaved: the exploration itself is revived to hear
   * it, at any warmth, since it has no role to stand in and its rest often
   * waited on exactly this reply. Where `to` names this instance's
   * exploration on the sender's client and it is live, or ended any other
   * way, this is false, and the message goes on as before. An ended session
   * still in the live map counts as ended, read through `liveEntry`
   * (AFK-13197).
   */
  async deliverToEndedExploration(from: string, to: string, text: string, client: string | null, deadline?: number): Promise<LiveSessionFace | false> {
    const reader = await peerReaderOf(to);
    if (reader?.kind !== "explore" || client === null || reader.clientId !== client) return false;
    if (liveEntry(reader.record.id)) return false;
    if (!(await lastSessionEnd(reader.record.id))?.idle) return false;
    const event = { type: "peer_message_revived", payload: { session: reader.ref, from, text: text.slice(0, WOKEN_TEXT_LIMIT) } };
    const reached = await reachRun.reach({ session: reader.record }, async () => [{ message: peerExplorationMessage(from, text), event }], {
      ifLive: "leave",
      standIn: "none",
      byHand: "refuse",
      needs: "handle",
      deadline,
    });
    return "woke" in reached ? reached.woke : false;
  }

  /**
   * Tell a peer that its message to an ended role reached nobody (AFK-5298):
   * the session of the role started or told to hear it never came up, whether
   * its start failed after the hook answered "Probably delivered" or a restart
   * cut it. Heard as `tellAsker` tells: live where it is, saved and stamped
   * due for a parked Do, revived otherwise. A live Do's is kept
   * (AFK-10898): told as a saved word, so a Do that parks or rests before its
   * engine takes it hears it at its revive. A later try of the same message
   * names the loss in its answer (`send`). `words` says it, an
   * exploration's revived for a reply in its own (AFK-8272). Never throws.
   */
  async tellPeerLost(
    sender: { todoId: string | null; sessionId: string },
    to: string,
    why: string,
    text: string,
    words: typeof peerRoleLostMessage = peerRoleLostMessage,
  ): Promise<void> {
    try {
      peerTries.lost.push({ sessionId: sender.sessionId, text: triedText(text), why, at: Date.now() });
      const reached = await sessionTells.tellAsker(
        sender,
        () => words(to, why, text),
        { type: PEER_MESSAGE_LOST_EVENT, payload: { to, why, text: triedText(text) } },
        { kept: true },
      );
      if (reached === "gone") log.warn("peer-messages", `${sender.sessionId} can't hear that its message to ${to} was lost: no session of it will run again`);
    } catch (e) {
      log.error("session-manager", `could not tell ${sender.sessionId} that its message to ${to} was lost`, e);
    }
  }

  /**
   * Where the session of a role a peer's message went to is still coming up
   * as the hook gives up waiting (AFK-5298): if its start fails, the sender
   * hears that its message reached nobody, with why, in `words` (an
   * exploration's own, AFK-8272).
   */
  tellPeerIfLost(
    role: Pick<LiveSessionFace, "id" | "ifStartFails">,
    senderId: string,
    to: string,
    text: string,
    words: typeof peerRoleLostMessage = peerRoleLostMessage,
  ): void {
    role.ifStartFails(async (why) => {
      const asker = await sessionTells.askerOfSession(senderId);
      if (asker) await this.tellPeerLost(asker, to, await failedStartWords(role.id, why), text, words);
    });
  }
}

export const peerMessages = new PeerMessages();
