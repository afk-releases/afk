import type { Actor, Whom } from "./domain/jobs";
import type { TodoWait } from "./domain/todos";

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
  /** Whether the reader's own Inbox holds it in Yours (AFK-13843). */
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
 * The words before a person's act a line waits on, as the reader sees it
 * (AFK-13961): "your" wherever `waitingOnWords` would say "Needs you", the
 * person's name where it names them, and "an" while nobody is named or owns
 * the work: "your answer", "Bo Lind's answer", "an answer". A whom read as a
 * group reads its name, "the Admins'".
 */
export function whoseOf(
  whom: Actor | Whom | null,
  reader: { id: string | null; signOut: string | null } | null,
  forYou = false,
): string {
  const who = whomName(whom, reader, forYou);
  return who === "you" ? "your" : who === null ? "an" : possessive(who);
}

/**
 * Whom a wait is on, as its reader sees it (AFK-13961): "you" to that
 * person, to a reader whose own Inbox holds it (`forYou`) and to a Mac's one
 * person; their name, or the group's, to anyone else; null where nobody is
 * named or owns the work.
 */
export function whomName(
  whom: Actor | Whom | null,
  reader: { id: string | null; signOut: string | null } | null,
  forYou = false,
): string | null {
  if (forYou || !reader?.signOut) return "you";
  if (!whom) return null;
  if ("group" in whom) return whom.you ? "you" : whom.group;
  const person = "person" in whom ? whom.person : whom;
  return person.id === reader.id ? "you" : person.name;
}

/** A name as its owner's: "Bo Lind's", and a plural group's "the Admins'". */
function possessive(name: string): string {
  return name.startsWith("the ") && name.endsWith("s") ? `${name}'` : `${name}'s`;
}

/** Whom a Security standard amendment's Inbox item waits on (`addressOf` in `inbox-address.ts`): its Policy approvers. */
export const POLICY_APPROVERS: Whom = { group: "the Policy approvers" };

/** Whom a stored Delivery's Inbox item waits on (`addressOf` in `inbox-address.ts`): its Production approvers (AFK-14586). */
export const PRODUCTION_APPROVERS: Extract<Whom, { group: string }> = { group: "the Production approvers" };

/**
 * Whom a Do's wait on a person's act waits on (AFK-13961): a stored
 * question or a sitting `waitsOn`'s person, a Security standard
 * amendment its Policy approvers; undefined for any other wait, whose
 * words say whose as before.
 */
export function waitWhom(wait: TodoWait | null | undefined, of: { askee?: Actor | null; owner?: Actor | null }): Actor | Whom | null | undefined {
  if (wait?.kind === "card" || wait?.kind === "sitting") return waitsOn(of);
  if (wait?.kind === "guardrail" && wait.amendment) return POLICY_APPROVERS;
  return undefined;
}

/** `whoseOf` for a wait whose words name whose act (`waitWhom`), and undefined for any other, which keeps its own. */
export function waitWhose(
  whom: Actor | Whom | null | undefined,
  reader: { id: string | null; signOut: string | null } | null,
  forYou = false,
): string | undefined {
  return whom === undefined ? undefined : whoseOf(whom, reader, forYou);
}
