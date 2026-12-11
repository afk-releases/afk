import type { Actor } from "./domain/jobs";

/**
 * Who a piece of work on a shared board waits on, as the reader sees it
 * (AFK-1040): Activity's "Waiting on people" column is the same for
 * everyone, so each card says who. "Needs you" to its owner, and to a Mac's
 * one person, who is every item's only addressee; "Waiting on Sam Okafor"
 * to anyone else; "Unowned" while nobody owns it, for the first to answer.
 */
export function waitingOnWords(
  owner: Actor | null,
  reader: { id: string | null; signOut: string | null } | null,
  /** Whether the reader's own Inbox holds it For you: an addressee of one. */
  forYou = false,
): string {
  if (forYou || !reader?.signOut) return "Needs you";
  if (owner) return owner.id === reader.id ? "Needs you" : `Waiting on ${owner.name}`;
  return "Unowned";
}

/**
 * A session's status word as its reader sees it (AFK-1132): where it needs
 * someone and that someone isn't the reader, it names them, "waiting on Sam
 * Okafor", in place of the shared "needs you". Its owner, a Mac's one person
 * and anyone while it's unowned keep "needs you".
 */
export function statusWordFor(
  word: string,
  owner: Actor | null | undefined,
  reader: { id: string | null; signOut: string | null } | null,
): string {
  if (word !== "needs you" || !reader?.signOut || !owner || owner.id === reader.id) return word;
  return `waiting on ${owner.name}`;
}

/**
 * Whom a session or a card waits on (AFK-13950): the person its oldest
 * stored question naming anyone is for, else its work's owner.
 */
export function waitsOn(of: { askee?: Actor | null; owner?: Actor | null } | null | undefined): Actor | null {
  return of?.askee ?? of?.owner ?? null;
}

/**
 * Whose answer a stored question waits on, as the reader sees it
 * (AFK-13958): "your answer" wherever `waitingOnWords` would say "Needs
 * you", "Bo Lind's answer" where it names them, "an answer" while Unowned.
 * Read from the same inputs, so the card's two lines never disagree.
 */
export function answerWords(
  whom: Actor | null,
  reader: { id: string | null; signOut: string | null } | null,
  forYou = false,
): string {
  const words = waitingOnWords(whom, reader, forYou);
  if (words === "Needs you") return "your answer";
  return whom && words !== "Unowned" ? `${whom.name}'s answer` : "an answer";
}
