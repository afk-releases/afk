import type { SessionPresence, SessionStatus } from "./domain/sessions";

/**
 * Whether the user is in a session's turn (AFK-588, AFK-685), and who
 * (AFK-1040), as one module: the only writer of that state and of its copy
 * on the session's row (AFK-741, AFK-1107).
 *
 * **The rule.** A user act covers one or two turn-ends. Their typed message,
 * an interrupt, or an attended wake (`acted`) covers the turn it starts; a
 * message typed into a turn already running (`typedInto(true)` before
 * `acted`) covers that turn's end and the next as well, since the CLI may
 * answer it in a turn of its own. Every turn-end spends one (`turnEnded`).
 * Nothing the platform sends acts: a routed question, a peer's message, a
 * wake, a sweep, a Do's kickoff prompt, an answer delivered from a stored
 * card — so a turn one of those starts is not the user's. Except one: a
 * stored card answered on this session's own page and delivered at once is
 * the user's act there (`answeredHere`, AFK-886).
 *
 * **The row.** Every change is saved, chained so a later write never lands
 * under an earlier one, because a server that adopts the session's runner
 * reads it back (`load`) and would otherwise begin with nobody present and
 * store a card raised in a turn the user is in. Before this module there
 * were seven `savePresence()` calls across eight methods, and a missing one
 * was AFK-741. The row's shape (`SessionPresence`) is what the previous
 * release wrote, so it is frozen.
 *
 * On the live session, so a hot reload of the manager keeps it (AFK-546).
 */
export class TurnPresence {
  /** How many turn-ends the user's last act still covers. */
  private presentFor = 0;
  /**
   * The last message the session sent arrived in a turn already running, so
   * the presence it brings must outlast that turn's end (AFK-588). Read and
   * cleared by `acted`.
   */
  private typedIntoTurn = false;
  /**
   * Whether the user was in the turn that last ended (AFK-685), read as the
   * turn ends, before `presentFor` is spent: what tells a session waiting on
   * the user in a conversation they are in (Explorations counts it) from one
   * a turn they did not start left waiting (an Inbox item).
   */
  private lastTurn = false;
  /**
   * Who is in this turn, by person (AFK-1040): whoever typed into it, started
   * it or answered in it, kept as long as `presentFor` is. An empty set with
   * someone present is a turn from before people were recorded, read as anyone.
   */
  private people = new Set<string>();
  private saved: Promise<void> = Promise.resolve();

  constructor(
    private readonly write: (presence: SessionPresence) => Promise<void>,
    private readonly onError: (e: unknown) => void = () => {},
  ) {}

  /** What the row says, on adopting a runner a last server left (AFK-741). Not saved: it is the row. */
  load(presence: SessionPresence): void {
    this.presentFor = presence.presentFor;
    this.typedIntoTurn = presence.typedIntoTurn;
    this.lastTurn = presence.lastTurnUsers;
    this.people = new Set(presence.people ?? []);
  }

  /** Where the message just sent landed: in a turn already running, or not (AFK-588). */
  typedInto(running: boolean): void {
    this.typedIntoTurn = running;
    this.save();
  }

  /**
   * The user is in this turn (AFK-588): they typed into it, interrupted it,
   * or it was woken for them. Who, where a person did (AFK-1040).
   */
  acted(personId: string | null = null): void {
    this.presentFor = Math.max(this.presentFor, this.typedIntoTurn ? 2 : 1);
    this.typedIntoTurn = false;
    if (personId) this.people.add(personId);
    this.save();
  }

  /** A stored card answered on the session's own page, delivered now (AFK-886): an act, as a typed message is. */
  answeredHere(running: boolean, personId: string | null = null): void {
    this.typedIntoTurn = running;
    this.acted(personId);
  }

  /**
   * A live question answered (AFK-13834): whoever pressed it is in the turn
   * the answer goes on in, so the questions that follow in it reach them
   * live rather than stored. Unlike `acted`, a message's `typedIntoTurn`
   * is left for the turn it was typed into.
   */
  answeredLive(personId: string | null = null): void {
    this.presentFor = Math.max(this.presentFor, 1);
    if (personId) this.people.add(personId);
    this.save();
  }

  /**
   * A turn has ended: whether the user was in it is kept, and their act
   * spends one turn-end. The next turn is theirs only if their act covers it.
   */
  turnEnded(): void {
    this.lastTurn = this.presentFor > 0;
    if (this.presentFor > 0) this.presentFor--;
    if (this.presentFor === 0) this.people.clear();
    this.save();
  }

  /**
   * A live card the user walked away from is being stored (AFK-893): the
   * turn is no longer theirs. Unsaved until `save`, since the store may yet
   * find nothing to store; the function returned puts it back then.
   */
  stepAway(): () => void {
    const was = { presentFor: this.presentFor, typedIntoTurn: this.typedIntoTurn, people: new Set(this.people) };
    this.presentFor = 0;
    this.typedIntoTurn = false;
    this.people.clear();
    return () => {
      this.presentFor = was.presentFor;
      this.typedIntoTurn = was.typedIntoTurn;
      this.people = was.people;
    };
  }

  /**
   * A rest carried from the one the turn began on (AFK-998) keeps whose turn
   * that rest came from: theirs if either was.
   */
  carry(standingUsers: boolean): void {
    this.lastTurn ||= standingUsers;
    this.save();
  }

  /** A peer's turn judged as a new rest (AFK-998): whose it is, is whether the user was in that turn. */
  rejudge(ownUsers: boolean): void {
    this.lastTurn = ownUsers;
    this.save();
  }

  /** The row as this process holds it, written again (a fresh start, AFK-741). */
  save(): void {
    const presence: SessionPresence = {
      presentFor: this.presentFor,
      typedIntoTurn: this.typedIntoTurn,
      lastTurnUsers: this.lastTurn,
      people: [...this.people],
    };
    this.saved = this.saved.then(() => this.write(presence)).catch(this.onError);
  }

  /** Whether the user is in the turn running now, so a card raised in it interrupts nothing (AFK-588). */
  get present(): boolean {
    return this.presentFor > 0;
  }

  /** Whether the user was in the turn that last ended (AFK-685). */
  get lastTurnUsers(): boolean {
    return this.lastTurn;
  }

  /**
   * Whether the person a session's questions go to is in this turn
   * (AFK-1040): its owner, or anyone while it is unowned or the turn names
   * nobody.
   */
  hasAddressee(ownerId: string | null): boolean {
    if (!this.present) return false;
    return ownerId === null || this.people.size === 0 || this.people.has(ownerId);
  }

  /**
   * Whether the person a question asks is in this turn (AFK-13842), so it
   * goes live: the person it names, or, where it names nobody, anyone in
   * the turn, any of whom may answer it. A turn naming nobody, from before
   * people were recorded, reads as anyone.
   */
  hasAskee(askeeId: string | null): boolean {
    if (!this.present) return false;
    return askeeId === null || this.people.size === 0 || this.people.has(askeeId);
  }

  /** Whether this person is in the turn running now (AFK-13842): typed into it, started it or answered in it. */
  inTurn(personId: string): boolean {
    return this.present && this.people.has(personId);
  }

  /** Who is in the turn running now, by id (AFK-13842): empty where nobody is, or nobody was recorded. */
  get turnPeople(): string[] {
    return this.present ? [...this.people].sort() : [];
  }

  /**
   * Whether the turn a session is in, or last ended on, was the user's
   * (AFK-685): the one running, or the one it came to rest after.
   */
  userTurn(status: SessionStatus): boolean {
    return status === "idle" ? this.lastTurn : this.presentFor > 0;
  }

  /** Every write asked for so far has landed (tests, and a caller that must read the row back). */
  async settled(): Promise<void> {
    await this.saved;
  }
}
