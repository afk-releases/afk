import type { CardSlot } from "./card-slot";
import { hereNow } from "./here-now";
import type { LiveSessionFace } from "./live-session-face";
import type { SessionAtRest } from "./session-at-rest";
import { handBack, hasControl, oweNote, takeControl } from "./screens";
import type { TurnPresence } from "./turn-presence";
import { HANDED_BACK_MESSAGE } from "./wakes";

/**
 * Who has one live session on screen, and whether the person it waits on
 * is in its turn (AFK-5219, SM2 of AFK-5132's plan): each `LiveSession`
 * holds one, as `viewing`, handed the session through the face below the
 * manager and the presence, rest and card slot it keeps.
 */
export class SessionViewers {
  constructor(
    private readonly session: LiveSessionFace,
    private readonly presence: TurnPresence,
    private readonly atRest: Pick<SessionAtRest, "viewed" | "viewerLeft">,
    private readonly card: Pick<CardSlot, "viewerLeft">,
  ) {}

  /** How many browsers have it on screen. */
  get count(): number {
    return this.viewers;
  }

  /** Browsers with this session on screen — see `addViewer`. */
  private viewers = 0;

  /** Whether a browser has this session on screen — what a stored card's buzz waits out (AFK-588). */
  get watched(): boolean {
    return this.viewers > 0;
  }

  /**
   * Register a browser that has this session on screen, and hand back the
   * release. A viewer is an open transcript stream, and `SessionPanel` holds
   * one only while its document is visible — so this counts eyes, not tabs.
   *
   * Idempotent release: the stream route can reach cleanup by more than one
   * path (client abort, stream cancel, a failed write), and double-counting
   * downwards would invent watchers that aren't there.
   */
  addViewer(personId: string | null = null): () => void {
    this.viewers++;
    // Opening the pane is what *read* means (AFK-266): it is a transcript
    // stream, and `SessionPanel` holds one only while its document is
    // visible, so this counts eyes rather than tabs left open. Read by that
    // person alone where it names one (AFK-1132).
    this.atRest.viewed(personId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.viewers--;
      // The last one leaving a card already past its bound stores it now (AFK-893).
      if (this.viewers === 0) this.card.viewerLeft();
      // And an armed ask nudge counts its cool-down from now (AFK-998).
      if (this.viewers === 0) this.atRest.viewerLeft();
    };
  }

  /**
   * The user is in this turn (AFK-588): they typed into it, interrupted it,
   * or it was woken for them. Who, where a person did (AFK-1040).
   */
  markUserPresent(personId: string | null = null) {
    this.presence.acted(personId);
  }

  /** Whether the user is in this turn, so a card raised in it interrupts nothing (AFK-588). */
  get userPresent(): boolean {
    return this.presence.present;
  }

  /**
   * Whether the person this session's questions go to is in this turn
   * (AFK-1040): its owner, or anyone who steers while it is unowned. A
   * question to an owner who isn't here is stored for them, however many
   * other people are.
   */
  get addresseePresent(): boolean {
    return this.presence.hasAddressee(this.session.ownerId);
  }

  /**
   * Whether the person a question asks is in this turn (AFK-13842): the
   * person it names, or anyone in the turn where it names nobody. A
   * question whose person isn't here is stored for them.
   */
  askeePresent(askeeId: string | null): boolean {
    return this.presence.hasAskee(askeeId);
  }

  /**
   * Whether someone who may answer the question on screen has this session
   * open (AFK-13842): its owner, the person it names, or, where it names
   * nobody, anyone in the turn. A question left on screen for nobody who
   * may answer it is stored once the walk-away clock runs.
   */
  askeeWatching(askeeId: string | null): boolean {
    if (this.viewers === 0) return false;
    const owner = this.session.ownerId;
    if (owner === null && askeeId === null) return true;
    const here = hereNow(this.session.id);
    if (here.length === 0) return true;
    return here.some((p) => p.id === owner || p.id === askeeId || (askeeId === null && this.presence.inTurn(p.id)));
  }

  /**
   * Whether the person a card waits on has this session on screen
   * (AFK-1040): a browser watching it that is its owner's, or anyone's while
   * it is unowned. A card left on screen for someone else is put in its
   * owner's Inbox once the walk-away clock runs.
   */
  get addresseeWatching(): boolean {
    if (this.viewers === 0) return false;
    if (this.session.ownerId === null) return true;
    const here = hereNow(this.session.id);
    return here.length === 0 || here.some((p) => p.id === this.session.ownerId);
  }

  /**
   * The user takes control of the session's browser (AFK-613): from now its
   * browser calls wait in the hold until Hand back. False where it has no
   * screen, or is over.
   */
  async takeScreenControl(): Promise<boolean> {
    if (this.session.status === "ended" || this.session.status === "error") return false;
    if (hasControl(this.session.id)) return true;
    if (!takeControl(this.session.id)) return false;
    await this.session.record("screen_control", { held: true });
    return true;
  }

  /**
   * The user hands the browser back, and the session hears it however it is
   * placed (AFK-605's answer on AFK-613): a held call is released with the
   * note; a session mid-turn with nothing held carries it on its next
   * browser call; an idle one is told in the user's name, as typing "done"
   * would, since a session that asked in prose and ended its turn would
   * otherwise wait for ever.
   */
  async handScreenBack(): Promise<boolean> {
    const released = handBack(this.session.id);
    if (!released) return false;
    await this.session.record("screen_control", { held: false });
    if (released.held > 0) return true;
    if (this.session.status === "idle") {
      await this.session.sendUserMessage(HANDED_BACK_MESSAGE);
    } else {
      oweNote(this.session.id);
    }
    return true;
  }
}
