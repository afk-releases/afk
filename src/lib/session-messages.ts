import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { attachmentBlock, type AttachmentBlock, type AttachmentRef, type AttachmentUpload } from "./attachments";
import { isCompactCommand, isLiveStatus, type SessionStatus } from "./domain/sessions";
import type { Actor, RoleScope } from "./domain/jobs";
import type { SessionEvent } from "./domain/chrome-status";
import { onHub } from "./hub";
import type { LiveSessionFace, LiveSessionInternals, TurnRecord, TurnStarter } from "./live-session-face";
import { heldBlocks, heldTyped, withHeldFirst, type HeldContent, type SDKUserContent } from "./held-content";
import { HELD_MARK, HELD_SENT_EVENT, heldNote, type HeldHow } from "./held-line";
import { log } from "./log";
import { peerMessages, readerKeyOf } from "./peer-messages";
import { isScheduledPassPrompt } from "./guardrails/scheduled-pass";
import { knownIds, owedOwner, owedReaders, type KnownHow } from "./people-known";
import type { PeerMessage } from "./rest-verdict";
import { loadRoleWorld, roleAt, roleLabel } from "./roles";
import type { SessionSpec } from "./session-spec";
import { WOKEN_TEXT_LIMIT } from "./session-turn-ends";
import { escapeOwnTags, isSlashCommand, ownerNote, readingNote, withSpeaker, type Speaker } from "./speaker";
import { claimHeld, holdMessage, resetHeldTries, untellHeld, untellUnheardHeld } from "./store/bound/held-messages";
import { claimSavedPeerMessages, unclaimSavedPeerMessage } from "./store/bound/peer-messages";
import { addSessionAttachment, appendSessionEvent, firstPromptBySession, listPeopleKnownEvents } from "./store/bound/sessions";
import { withStamp } from "./told-stamp";
import { compactWithSpeakers, proofSessionMessage, relayedPeerMessage, ROLL_UP_RULE, savedPeerMessage, type PlatformText } from "./wakes";
import { PROOF_SESSION_NAME } from "./domain/proof-session";

/**
 * The messages a session is sent (AFK-178, AFK-961, AFK-1038), moved out of
 * `session-manager.ts` by AFK-5225 (SM8 of AFK-5132's plan): a person's
 * words, the platform's, and a peer's that afk's relay carried, each with
 * the notes owed about who is reading and who owns the work. Composed by
 * each `LiveSession` as `messages`, reaching the session through its face
 * and the internals it hands in.
 */

/** What a peer's message afk's relay delivered is recorded as (AFK-961). */
export const PEER_RELAYED_EVENT = "peer_message_relayed";

/** What a peer's message saved for a role's or an exploration's next turn is recorded as, when that turn hears it (AFK-7385). */
export const PEER_SAVED_EVENT = "peer_message_saved";

/**
 * A `/compact` refused because one is already queued or running (AFK-480).
 * Its own class so the message route can answer it as the conflict it is,
 * with the reason, rather than as the "cannot be resumed" a plain throw
 * from `resume` means there.
 */
export class CompactionPending extends Error {}

/** What a push onto a closed input queue throws: nothing more reaches that CLI. */
export const QUEUE_CLOSED = "the session's input has closed, so nothing more reaches it";

/**
 * The platform messages that are traffic between sessions rather than the
 * user's own act or the session's own work (AFK-457): questions a Do routed
 * to an origin, a role or the product manager (a loose end included), and a
 * finished-work review. A turn they start is not judged — it leaves the
 * session standing where it was. Every other platform message (a slide
 * answer, demo feedback, an override, a close nudge, a scheduled revive) is
 * the user's act or the session's own, and is judged like a turn the user
 * started.
 */
const ROUTED_EVENTS = new Set(["questions_routed", "work_review"]);

/**
 * What a routed turn reads as when nothing was standing before it — a process
 * the route revived from `ended`, which has no ask of its own standing, so it
 * is waiting on the session it serves and not on you.
 */
/**
 * Whether a routed event is a work review that revived its session from
 * ended (AFK-1088): `reviewWork` says which it was in `revived`.
 */
function revivedForReview(event: { type: string; payload: unknown }): boolean {
  return event.type === "work_review" && (event.payload as { revived?: unknown } | null)?.revived === true;
}

function routedLine(event: { type: string; payload: unknown }): string {
  if (event.type === "work_review") return "reviewing finished work";
  const todo = (event.payload as { todo?: unknown } | null)?.todo;
  return typeof todo === "string" ? `answering ${todo}'s questions` : "answering routed questions";
}

const STARTER_RANK = { routed: 0, platform: 1, user: 2 } as const;

/** The statuses whose CLI is in a turn, so a document sent then waits for its end (AFK-13833). */
const MID_TURN: ReadonlySet<SessionStatus> = new Set(["running", "awaiting_permission", "compacting"]);

/** The turn-end key a held message's delivery waits under (AFK-13833). */
const HELD_TURN_END = "held-messages";

/**
 * A platform message's event with its words kept as `platformWords`
 * (AFK-10919), so the session page can draw them as afk's prompt and a live
 * check can read them from the session. Not for a slash command, whose words are the
 * command, nor where a role-words stamp already carries them whole
 * (AFK-8486), nor on a payload that isn't an object.
 */
export function withPlatformWords(payload: unknown, text: string): unknown {
  if (isSlashCommand(text)) return payload;
  if (!isPlainObject(payload)) return payload;
  if (heldWhole(payload, text)) return payload;
  return { ...payload, platformWords: String(text) };
}

function isPlainObject(payload: unknown): payload is Record<string, unknown> {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload);
}

/** Whether a role-words stamp on the payload already holds these words whole (AFK-8486). */
function heldWhole(payload: Record<string, unknown>, text: string): boolean {
  const told = payload.told as { kind?: unknown; message?: unknown } | undefined;
  return told?.kind === "role-words" && told.message === text;
}

export class SessionMessages {
  /** Peers' messages held while it compacts before a rest, each under a key of its own (AFK-5687). */
  private peersHeld = 0;
  /** Who peers' saved messages wait for, for this session (AFK-7385): read once, null where it hears none. */
  private readerKey: Promise<string | null> | null = null;

  constructor(
    private readonly session: LiveSessionFace,
    private readonly inside: LiveSessionInternals<SessionSpec>,
  ) {}

  private get id(): string {
    return this.session.id;
  }
  private get status(): SessionStatus {
    return this.session.status;
  }
  private get spec(): SessionSpec | null {
    return this.inside.spec();
  }
  private get runner(): ReturnType<LiveSessionInternals["runner"]> {
    return this.inside.runner();
  }
  private get compactQueued(): boolean {
    return this.inside.compactQueued();
  }
  private get compactingBeforeRest(): boolean {
    return this.session.compactingBeforeRest;
  }
  private get finishing(): boolean {
    return this.session.finishing;
  }
  private get inputQueue(): LiveSessionFace["inputQueue"] {
    return this.session.inputQueue;
  }
  private get heldBehindFirst(): SDKUserMessage[] | null {
    return this.session.heldBehindFirst;
  }
  private get typedBeforeSpawn(): LiveSessionFace["typedBeforeSpawn"] {
    return this.session.typedBeforeSpawn;
  }
  private get presence(): LiveSessionFace["presence"] {
    return this.session.presence;
  }
  private get revivedBy(): Set<string> {
    return this.session.revivedBy;
  }
  private get turn(): TurnRecord {
    return this.session.turn;
  }
  private get emitter(): LiveSessionFace["emitter"] {
    return this.session.emitter;
  }
  private get spoken(): boolean {
    return this.session.spoken;
  }
  private set spoken(spoken: boolean) {
    this.session.spoken = spoken;
  }
  private set wokenByRoute(woken: boolean) {
    this.session.wokenByRoute = woken;
  }
  private set saidWhileCompacting(said: LiveSessionFace["saidWhileCompacting"]) {
    this.session.saidWhileCompacting = said;
  }
  private set rollUpSince(since: Date | null) {
    this.session.rollUpSince = since;
  }
  private emit(type: string, payload: unknown): Promise<SessionEvent> {
    return this.inside.emit(type, payload);
  }
  private setStatus(status: SessionStatus): Promise<void> {
    return this.inside.setStatus(status);
  }
  private setCompactQueued(queued: boolean): Promise<void> {
    return this.session.setCompactQueued(queued);
  }
  private takeMacsGivenBack(): { type: "text"; text: string }[] {
    return this.inside.takeMacsGivenBack();
  }
  private memoryOwner(): ReturnType<LiveSessionFace["memoryOwner"]> {
    return this.session.memoryOwner();
  }
  private inOrder<T>(write: () => Promise<T>): Promise<T> {
    return this.session.inOrder(write);
  }
  private whenTurnEnds(key: string, fn: () => Promise<unknown>): void {
    this.session.whenTurnEnds(key, fn);
  }

  /**
   * A speaker as this session's CLI hears them (AFK-1038): their name, and
   * the role they hold at the session's scope, where they hold one.
   */
  private async speakerOf(actor: Actor | null): Promise<Speaker | null> {
    if (!actor) return null;
    try {
      const scope: RoleScope = (await this.memoryOwner()) ?? { kind: "all" };
      const held = roleAt(await loadRoleWorld(), actor.id, scope);
      return { ...actor, role: held ? roleLabel(held.role) : null };
    } catch (e) {
      log.error("session-manager", `could not read ${actor.name}'s role for ${this.id}`, e);
      return { ...actor, role: null };
    }
  }

  /**
   * A person opened or spoke in this session (AFK-1038). On a hub, one its
   * agent hasn't been told of is noted: a speaker's own block names them, and
   * a reader is told of on the next turn, whatever starts it.
   */
  async notePerson(actor: Actor, how: KnownHow): Promise<void> {
    if (!onHub()) return;
    await this.inOrder(async () => {
      if (knownIds(await listPeopleKnownEvents(this.id)).has(actor.id)) return;
      const event = await appendSessionEvent(this.id, "people_known", { people: [{ id: actor.id, name: actor.name }], how });
      this.emitter.emit("event", event);
    });
  }

  /**
   * The lines owed about readers not yet told of (AFK-1038) and a change of
   * owner (AFK-1040), as blocks for the message about to go, once.
   */
  private async peopleNotes(): Promise<{ type: "text"; text: string }[]> {
    if (!onHub()) return [];
    try {
      const events = await listPeopleKnownEvents(this.id);
      const { readers, upTo } = owedReaders(events);
      const owner = owedOwner(events);
      if (!readers.length && !owner) return [];
      await this.emit("people_told", { upTo: Math.max(upTo, owner?.upTo ?? 0) });
      const notes: { type: "text"; text: string }[] = [];
      if (owner) notes.push({ type: "text", text: ownerNote(owner.change.owner, owner.change.how, owner.change.by) });
      if (!readers.length) return notes;
      const named = await Promise.all(readers.map((r) => this.speakerOf(r)));
      return [...notes, { type: "text", text: readingNote(named.filter((r): r is Speaker => !!r)) }];
    } catch (e) {
      log.error("session-manager", `could not read who is reading ${this.id}`, e);
      return [];
    }
  }

  /**
   * Who peers' saved messages wait for, for this session (AFK-7385): its
   * role on the product, or itself where it is an exploration. A scheduled
   * pass of a role (the tech lead's codebase pass, the UX manager's) hears
   * none, since it reads whole and ends, read off its first prompt as
   * `endsOnStamp` reads it, or off `text` where this is that prompt.
   */
  private async ownReaderKey(text: string): Promise<string | null> {
    this.readerKey ??= (async () => {
      const known = await this.session.identity();
      const key = known ? readerKeyOf({ ...known, id: this.id }) : null;
      if (!key || (known?.job !== "tech_lead" && known?.job !== "ux_manager")) return key;
      const first = (await firstPromptBySession([this.id]))[this.id] ?? text;
      return isScheduledPassPrompt(first) ? null : key;
    })();
    const read = this.readerKey;
    // A failed read is asked again next time, never kept.
    read.catch(() => {
      if (this.readerKey === read) this.readerKey = null;
    });
    return await read;
  }

  /**
   * Peers' messages saved for this session's role or exploration while none
   * of its sessions was taking a turn (AFK-7385), claimed for the turn about
   * to go and heard ahead of what gives it, oldest first. Each is written as
   * an event of its own, carrying the claim as its `told` stamp (rule 2.17):
   * a start that fails puts the claim back here, a restart before the first
   * turn the boot sweep, and a turn that never hears it the lost-tells sweep,
   * so the next turn hears it instead. Nothing here starts a turn: it rides
   * on one taken for another reason.
   */
  private async savedPeerNotes(text: string): Promise<{ type: "text"; text: string }[]> {
    try {
      const key = await this.ownReaderKey(text);
      if (!key) return [];
      const claimed = await claimSavedPeerMessages(key, this.id);
      if (claimed.length === 0) return [];
      for (const m of claimed) {
        await this.emit(
          PEER_SAVED_EVENT,
          withStamp(PEER_SAVED_EVENT, { from: m.sender, text: m.text.slice(0, WOKEN_TEXT_LIMIT), sentAt: m.createdAt }, { kind: "peer-saved", id: m.id, at: m.toldAt! }).payload,
        );
      }
      this.session.ifStartFails(async () => {
        for (const m of claimed) await unclaimSavedPeerMessage(m.id, m.toldAt!);
      });
      return claimed.map((m) => ({ type: "text" as const, text: savedPeerMessage(m.sender, new Date(m.createdAt), m.text) }));
    } catch (e) {
      log.error("session-manager", `could not read the messages saved for ${this.id}`, e);
      return [];
    }
  }

  /**
   * Say something to the session, with any files that came with it.
   *
   * The attachments are stored on the way past and the event carries only
   * their refs, so a transcript stays text however many screenshots it
   * collects. The blocks go ahead of the typed text, which is the order the
   * VSCode extension sends them in: the message reads as "here is the thing,
   * and here is what I want done with it".
   */
  async sendUserMessage(text: string, attachments: AttachmentUpload[] = [], speaker: Actor | null = null, wake = false) {
    // No words and no files: a held message's revive (AFK-13833), which a
    // person's message never is, since the route refuses one without words.
    if (!text && attachments.length === 0 && !wake) {
      await this.sendHeldWhenIdle();
      return;
    }
    const compact = isCompactCommand(text);
    this.refuseCompaction(compact);
    // Refused before anything is written (AFK-2018): words into a closed
    // stream would read as said and never be heard.
    if (this.inputQueue.isClosed) throw new Error(QUEUE_CLOSED);
    if (wake) this.noteRollUp(text);
    // You are doing by hand precisely what the timer was going to do, so it
    // has nothing left to add — and a "Please continue" landing forty seconds
    // into whatever you just asked for is noise at best. The budget is reset
    // with it: taking over is a fresh start, not a continuation of the
    // outage's tally.
    this.runner.cancelApiRetry();
    this.runner.apiRetries = 0;
    const { blocks, refs } = await this.storedAttachments(attachments);
    // A document sent mid-turn waits for the turn's end (AFK-13833): the CLI
    // would queue it without its document blocks.
    if (!compact && !wake && this.holdsFiles(blocks)) return await this.holdUserMessage(text, refs, speaker);
    this.spoken = true;
    // Typed while it spawns, a person now waits on its start (AFK-4344).
    if (speaker && !wake) this.runner.personWaits = true;
    // An origin the user speaks to is theirs again, not one the platform woke
    // to answer a card and may put back to sleep (AFK-178).
    this.spokenTo();
    // Who said it (AFK-1038): their person, and their name then, on the
    // transcript's row; their role at this scope only in what the CLI hears.
    const said = await this.speakerOf(speaker);
    // Peers' messages saved for this turn are heard first, each from an event of its own (AFK-7385).
    const saved = compact ? [] : await this.savedPeerNotes(text);
    // A platform wake's first prompt is marked, so nobody reads it as typed
    // (AFK-1945): a turn a person typed into serves no todo.
    const typed = await this.emit("user_input", { text, attachments: refs, ...(speaker ? { person: { id: speaker.id, name: speaker.name } } : {}), ...(wake ? { wake: true } : {}) });
    if (speaker) {
      await this.notePerson(speaker, "spoke");
    }
    this.noteTurnOpened(text, said, speaker);
    this.presence.typedInto(this.status === "running" || this.status === "awaiting_permission");
    if (this.status === "idle" || this.status === "retrying") await this.setStatus("running");
    // A `/compact` carries afk's instruction to keep speakers; anything else
    // typed goes inside its speaker's block, with lookalikes escaped.
    const heard = compact ? compactWithSpeakers(text) : withSpeaker(text, said, await this.citedEvent(typed.seq, !!speaker && !wake));
    const notes = compact ? [] : [...saved, ...this.takeMacsGivenBack(), ...(await this.peopleNotes())];
    this.inputQueue.push({
      type: "user",
      message: { role: "user", content: [...blocks, ...notes, { type: "text", text: heard }] },
      parent_tool_use_id: null,
    } as SDKUserMessage);
    if (compact) await this.setCompactQueued(true);
    if (!this.runner.q && !compact && !wake) this.typedBeforeSpawn.push({ text, files: blocks.length, speaker: speaker?.name ?? null });
  }

  /**
   * A second `/compact` behind one already queued or running compacts a
   * conversation that has just been compacted: a whole summary's cost to
   * make the context bigger (AFK-480, the three presses of 30 Sep). Refused
   * before anything is written, so it leaves no trace but the reason.
   */
  private refuseCompaction(compact: boolean): void {
    if (compact && this.status === "compacting") {
      throw new CompactionPending("This session is already compacting.");
    }
    if (compact && this.compactQueued) {
      throw new CompactionPending("A compaction is already queued behind this turn.");
    }
  }

  /**
   * The blocks the files become, and their refs as stored. Only what became a
   * block is worth a row: an unsupported file that got past the composer is
   * not something the model will ever see, and a chip in the transcript for
   * it would say otherwise.
   */
  private async storedAttachments(attachments: AttachmentUpload[]): Promise<{ blocks: AttachmentBlock[]; refs: AttachmentRef[] }> {
    const kept = attachments
      .map((upload) => ({ upload, block: attachmentBlock(upload) }))
      .filter((p) => p.block !== null);
    const refs = await Promise.all(kept.map(async (p) =>
      await addSessionAttachment(this.id, {
        name: p.upload.name,
        mediaType: p.upload.mediaType,
        bytes: Buffer.from(p.upload.data, "base64"),
        text: p.upload.text,
      }),
    ));
    return { blocks: kept.map((p) => p.block!), refs };
  }

  /** An origin the user speaks to is theirs again, not one the platform woke to answer a card and may put back to sleep (AFK-178). */
  private spokenTo(): void {
    this.revivedBy.clear();
    this.wokenByRoute = false;
  }

  /**
   * What opened this turn, for the classifier that reads its end: the
   * difference between "it stopped after I asked it something" and "it
   * stopped having woken itself up" is most of the judgement. On a hub it
   * is told who, too; a Mac's input is as it always was. Who may stop this
   * turn's todo (AFK-8017) is a person typing into it, never one from a turn
   * before; and said while it compacts, it is heard in the turn after the
   * compaction's own.
   */
  private noteTurnOpened(text: string, said: Speaker | null, speaker: Actor | null): void {
    this.turn.user = text;
    if (said && onHub()) this.turn.speaker = said.role ? `${said.name} (${said.role})` : said.name;
    else delete this.turn.speaker;
    if (speaker) this.turn.person = { id: speaker.id, name: speaker.name };
    this.noteStarter({ kind: "user", event: "user_input", line: "" });
    if (this.status === "compacting") this.saidWhileCompacting = { user: this.turn.user, starter: this.turn.starter, ...(this.turn.speaker ? { speaker: this.turn.speaker } : {}), ...(this.turn.person ? { person: this.turn.person } : {}) };
  }

  /**
   * Whether these blocks wait for the turn's end (AFK-13833): a `document`
   * among them, the block `attachmentBlock` makes of a PDF, a text file or
   * a Word, Excel or PowerPoint file's text,
   * while the CLI is in a turn, or starting with something already said
   * ahead of them. Claude Code 2.1.296 builds a message queued mid-turn from
   * its text and image blocks alone and drops the rest unsaid.
   */
  private holdsFiles(blocks: readonly AttachmentBlock[]): boolean {
    if (!blocks.some((b) => b.type === "document")) return false;
    return MID_TURN.has(this.status) || (this.status === "starting" && this.spoken);
  }

  /**
   * Hold a person's message for the turn's end (AFK-13833): recorded as their
   * `user_input`, marked held, so the transcript draws it now with its line,
   * and stored, so whatever server sees the turn end sends it. Nothing reaches
   * the CLI yet. Where its process ends first, the session is revived for it.
   */
  private async holdUserMessage(text: string, refs: AttachmentRef[], speaker: Actor | null): Promise<void> {
    this.spokenTo();
    const typed = await this.emit("user_input", { text, attachments: refs, ...(speaker ? { person: { id: speaker.id, name: speaker.name } } : {}), [HELD_MARK]: true });
    await holdMessage(this.id, typed.seq);
    if (speaker) await this.notePerson(speaker, "spoke");
    this.presence.typedInto(true);
    this.whenTurnEnds(HELD_TURN_END, async () => await this.heldAtTurnEnd());
  }

  /**
   * What a hold armed for the turn's end (AFK-13833): sent where the session
   * is still live and idle, and otherwise, its process over, delivered as the
   * store says, by a revive or a refusal.
   */
  private async heldAtTurnEnd(): Promise<void> {
    if (isLiveStatus(this.status)) await this.sendHeldWhenIdle();
    else await (await import("./held-delivery")).deliverHeld(this.id);
  }

  /**
   * A turn has ended (AFK-13833): the session goes idle and, where it holds
   * messages and can still take words, they go at once as one message of
   * their own, claimed before idle frees the queue for anything waiting on
   * the turn's end. One call where the result branch sets `idle`.
   */
  async idleSendingHeld(): Promise<void> {
    const open = !this.finishing && !this.inputQueue.isClosed;
    const toldIn = open ? this.session.mintToldIn() : null;
    const held = open ? await this.claimHeldContent(toldIn, "turn") : null;
    await this.setStatus("idle");
    if (held) await this.pushHeld(held, toldIn);
  }

  /**
   * Send what this session holds now, where it is idle and can take words
   * (AFK-13833); held for the turn's end where it is finishing, and left to
   * the turn's end where one runs. Whether it sent any.
   */
  async sendHeldWhenIdle(): Promise<boolean> {
    if (this.finishing || this.inputQueue.isClosed) {
      this.whenTurnEnds(HELD_TURN_END, async () => await this.heldAtTurnEnd());
      return false;
    }
    if (this.status !== "idle" && this.status !== "retrying") return false;
    const toldIn = this.session.mintToldIn();
    const held = await this.claimHeldContent(toldIn, "turn");
    if (held) await this.pushHeld(held, toldIn);
    return !!held;
  }

  /**
   * What a start's process takes first (AFK-13833): every message this
   * session holds, merged into the first message on its input, or as that
   * message where there is none, since only the first keeps its document
   * blocks. What a lost life before was told and never heard is told again
   * here, and a start that fails puts back what it claimed. Called as the
   * process spawns, once the input holds all it will before the spawn.
   */
  async heldAtSpawn(): Promise<void> {
    await untellUnheardHeld(this.id);
    const held = await this.claimHeldContent(null, "start");
    if (!held) return;
    this.session.ifStartFails(async (why) => {
      for (const m of held.claimed) await untellHeld(m.id, m.toldAt!);
      // A start that failed is a revive that failed, so the sweep's next try waits (AFK-13833).
      await (await import("./held-delivery")).heldReviveFailed(this.id, new Error(why));
    });
    // A start that comes up counts the revive's tries from none again (rule 2.35).
    void this.session.startOutcome
      .then(async (outcome) => outcome.up && (await resetHeldTries(this.id)))
      .catch((e) => log.error("session-manager", `could not reset ${this.id}'s held messages' tries`, e));
    this.spoken = true;
    this.spokenTo();
    this.noteTurnOpened(held.texts.join("\n\n"), held.said, held.speaker);
    this.inputQueue.withFirst((first) => withHeldFirst(first, held.content));
  }

  /**
   * Claim every message this session holds and build what the CLI hears of
   * them, oldest first: each one's files, its words in its speaker's block,
   * and when it was written. Null where it holds none. Recorded as sent.
   */
  private async claimHeldContent(toldIn: string | null, how: HeldHow): Promise<HeldContent | null> {
    const claimed = await claimHeld(this.id, this.id, toldIn);
    if (claimed.length === 0) return null;
    const content: SDKUserContent[] = [];
    const texts: string[] = [];
    let said: Speaker | null = null;
    let speaker: Actor | null = null;
    for (const m of claimed) {
      const typed = await heldTyped(this.id, m.eventSeq);
      const named = await this.speakerOf(typed.person);
      speaker = typed.person ?? speaker;
      said = named ?? said;
      texts.push(typed.text);
      content.push(...(await heldBlocks(this.id, typed.attachments)));
      content.push({ type: "text", text: withSpeaker(typed.text, named) }, { type: "text", text: heldNote(m.createdAt, how) });
    }
    await this.emit(HELD_SENT_EVENT, { seqs: claimed.map((m) => m.eventSeq), how });
    return { content, texts, said, speaker, claimed };
  }

  /** Put the held messages in as a turn of their own (AFK-13833), opened as a person's message opens one; put back where the input has closed. */
  private async pushHeld(held: HeldContent, toldIn: string | null): Promise<void> {
    this.spoken = true;
    this.noteTurnOpened(held.texts.join("\n\n"), held.said, held.speaker);
    if (this.status === "idle" || this.status === "retrying") await this.setStatus("running");
    const notes = [...(await this.savedPeerNotes(held.texts[0] ?? "")), ...this.takeMacsGivenBack(), ...(await this.peopleNotes())];
    try {
      this.inputQueue.push({
        type: "user",
        message: { role: "user", content: [...notes, ...held.content] },
        parent_tool_use_id: null,
        ...(toldIn ? { uuid: toldIn } : {}),
      } as SDKUserMessage);
    } catch (e) {
      for (const m of held.claimed) await untellHeld(m.id, m.toldAt!);
      throw e;
    }
  }

  /**
   * The event a person's typed message names in its block (AFK-12525): on a
   * product manager session alone, which cites it when it records their
   * answer in words to a milestone's slide carrying journeys.
   */
  private async citedEvent(seq: number, typedByPerson: boolean): Promise<number | undefined> {
    if (!typedByPerson) return undefined;
    return (await this.session.identity().catch(() => null))?.job === "product_manager" ? seq : undefined;
  }

  /**
   * A peer's `SendMessage` afk's relay carried here from another pod
   * (AFK-961): put in as a platform message, which reaches the CLI at its
   * next turn as the CLI's own delivery does, and read as the peer's turn.
   */
  async receivePeerMessage(from: string, text: string) {
    // A Do compacting before its rest (AFK-5687) is finishing with its input
    // still open: the message is held for its end, then put in where it is
    // still live, or saved for its revive as a parked Do's is.
    const name = this.spec?.name;
    if (this.compactingBeforeRest && name) {
      this.whenTurnEnds(`peer-${++this.peersHeld}`, async () => {
        if (isLiveStatus(this.status) && !this.inputQueue.isClosed && !this.finishing) await this.receivePeerMessage(from, text);
        else await peerMessages.deliverToParked(from, name, text);
      });
      return;
    }
    await this.sendPlatformMessage(
      relayedPeerMessage(from, text),
      { type: PEER_RELAYED_EVENT, payload: { from, text: text.slice(0, WOKEN_TEXT_LIMIT) } },
      { from, text },
    );
  }

  /**
   * Proof session's message on a fixture board (AFK-9601), from a proof's
   * steps: put in as a peer's is, never as a person's `<afk-message>`, and
   * recorded as a peer's line with the pressing session's ref beside it.
   * `first` where its words start the session (AFK-12497): they go straight
   * on the input, ahead of whatever waits behind a first prompt.
   */
  async receiveProofSessionMessage(text: string, pressedBy: string, first = false) {
    const words = proofSessionMessage(text);
    const event = { type: PEER_RELAYED_EVENT, payload: { from: PROOF_SESSION_NAME, text: text.slice(0, WOKEN_TEXT_LIMIT), pressedBy } };
    const peer = { from: PROOF_SESSION_NAME, text };
    if (first) this.inputQueue.push(await this.platformMessage(words, event, peer));
    else await this.sendPlatformMessage(words, event, peer);
  }

  /** Start this session's roll-up count where a finding wake's words arrive (AFK-4688). */
  private noteRollUp(text: string) {
    if (text.includes(ROLL_UP_RULE)) this.rollUpSince = new Date();
  }

  /**
   * Say something to the session on the platform's behalf (AFK-178): a routed
   * question, an override. Recorded as the event given and never as
   * `user_input`, which means the human spoke — the reason the outage nudge
   * goes straight onto the queue too.
   */
  async sendPlatformMessage(text: PlatformText, event: { type: string; payload: unknown }, peer?: PeerMessage, toldIn?: string | null) {
    const message = await this.platformMessage(text, event, peer, toldIn);
    if (this.heldBehindFirst) this.heldBehindFirst.push(message);
    else this.inputQueue.push(message);
  }

  /**
   * Say something to the session ahead of everything waiting, a first prompt
   * included (AFK-11535): what a session starting afresh must read before
   * whatever revived it. Recorded as `sendPlatformMessage` records its words.
   */
  async sendOpeningMessage(text: PlatformText, event: { type: string; payload: unknown }) {
    this.inputQueue.unshift(await this.platformMessage(text, event));
  }

  /** A platform message, recorded and noted as told, for the caller to queue. */
  private async platformMessage(text: PlatformText, event: { type: string; payload: unknown }, peer?: PeerMessage, toldIn?: string | null): Promise<SDKUserMessage> {
    // Refused before the event is written or the status moves (AFK-2018), so
    // a word that can't reach the CLI is never recorded as told. A word for a
    // session that may be finishing goes through `tell`, which holds it.
    if (this.inputQueue.isClosed) throw new Error(QUEUE_CLOSED);
    this.runner.cancelApiRetry();
    this.spoken = true;
    this.noteRollUp(text);
    const saved = isSlashCommand(text) ? [] : await this.savedPeerNotes(text);
    await this.emit(event.type, withPlatformWords(event.payload, text));
    this.noteStarter(
      ROUTED_EVENTS.has(event.type)
        ? { kind: "routed", event: event.type, line: routedLine(event), revived: revivedForReview(event) }
        : { kind: "platform", event: event.type, line: "", ...(peer ? { peer } : {}) },
    );
    if (this.status === "idle" || this.status === "retrying") await this.setStatus("running");
    // A slash command is the whole message, or it stops being one.
    const notes = isSlashCommand(text) ? [] : [...saved, ...this.takeMacsGivenBack(), ...(await this.peopleNotes())];
    // What another session wrote rides in here — a Do's questions and loose
    // ends, the answers routed back, a peer's words — so afk's tags in it are
    // escaped and none of it reads as a person's block (AFK-1722). Two texts
    // carry afk's own tags on purpose and are left as they are: a slash
    // command, the platform's `/compact` naming the speaker block, and a
    // relay, whose wrapper is the relay's and whose words `relayedPeerMessage`
    // has escaped already.
    const heard = isSlashCommand(text) || peer ? text : escapeOwnTags(text);
    return {
      type: "user",
      message: { role: "user", content: [...notes, { type: "text", text: heard }] },
      parent_tool_use_id: null,
      // The message a tell names (AFK-10649), which its runner frames as its engine takes it.
      ...(toldIn ? { uuid: toldIn } : {}),
    } as SDKUserMessage;
  }

  /**
   * Record what afk sent into this turn, keeping the strongest (AFK-457): a
   * turn the user spoke into is the user's whatever else arrived in it, so a
   * routed batch landing beside your message does not make it traffic.
   */
  private noteStarter(starter: TurnStarter) {
    const held = this.turn.starter;
    if (!held || STARTER_RANK[starter.kind] > STARTER_RANK[held.kind]) this.turn.starter = starter;
  }
}
