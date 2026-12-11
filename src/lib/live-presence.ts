import { joinAssembly } from "./store/bound/decks";
import { appendSessionEvent, listPeopleKnownEvents } from "./store/bound/sessions";
import type { Actor } from "./domain/jobs";
import { calledByCommand } from "./call-via";
import { onHub } from "./hub";
import { liveSessions } from "./live-sessions";
import { knownIds } from "./people-known";

/**
 * Who is in a live session, read and marked by its id (AFK-5219): the
 * manager's side of presence, below it, so a route marks the user present
 * or asks whether a session is watched without importing the manager. The
 * session's own side is `session-viewers.ts`.
 */
class LivePresence {
  /**
   * The user is in this session's current turn (AFK-526, by turn since
   * AFK-588): they started it from a prompt they typed, it was woken
   * attended, or they have messaged or interrupted it. Kept on the live
   * session; a session with no process has no turn to be in.
   */
  markUserPresent(sessionId: string, personId: string | null = null): void {
    liveSessions.get(sessionId)?.markUserPresent(personId);
  }

  /**
   * Whether the person this session's cards go to is in its current turn,
   * so a card there interrupts nothing: its owner, or anyone while it is
   * unowned (AFK-1040). Anyone else being here leaves the card stored.
   * Never inside a call through `afk-tool` (AFK-7504): that runs in a shell
   * call, which can't hold a live card, so what it asks is stored as for a
   * person who is away, and they answer it in the panel's foot.
   */
  userPresent(sessionId: string): boolean {
    if (calledByCommand()) return false;
    return liveSessions.get(sessionId)?.addresseePresent ?? false;
  }

  /**
   * Whether the person a question asks is in a live session's current turn
   * (AFK-13842), so the question goes live rather than to their Inbox: the
   * person it names, or anyone in the turn where it names nobody. Never
   * inside a call through `afk-tool`, as `userPresent` says.
   */
  askeePresent(sessionId: string, askee: Actor | null): boolean {
    if (calledByCommand()) return false;
    return liveSessions.get(sessionId)?.askeePresent(askee?.id ?? null) ?? false;
  }

  /** Whether a browser has this session on screen: an Inbox item of its has reached the user (AFK-686). */
  isWatched(sessionId: string): boolean {
    return liveSessions.get(sessionId)?.watched ?? false;
  }

  /**
   * A person opened a session's transcript (AFK-1038). On a hub, one its
   * agent hasn't been told of is noted, and its next turn, whenever that
   * comes, says they are reading: a session with no process waits for it.
   */
  async noteReader(sessionId: string, reader: Actor): Promise<void> {
    if (!onHub()) return;
    const live = liveSessions.get(sessionId);
    if (live) return await live.notePerson(reader, "reading");
    if (knownIds(await listPeopleKnownEvents(sessionId)).has(reader.id)) return;
    await appendSessionEvent(sessionId, "people_known", { people: [{ id: reader.id, name: reader.name }], how: "reading" });
  }

  /**
   * The user stepped into a session — messaged or interrupted it, from
   * their own routes (AFK-448). Where it is assembling a deck that has not
   * settled, that preparation is now attended: the deck is stamped joined
   * and, the first time, the join line goes on the transcript. Never called
   * from `sendUserMessage`, which also carries a wake's own first prompt.
   * A no-op for every session assembling nothing.
   */
  async userJoined(sessionId: string, personId: string | null = null): Promise<void> {
    this.markUserPresent(sessionId, personId);
    const deck = await joinAssembly(sessionId);
    if (deck) await liveSessions.get(sessionId)?.noteDemoJoined(deck.id);
  }
}

export const livePresence = new LivePresence();
