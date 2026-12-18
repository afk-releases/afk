/**
 * Where a request stands with its team (AFK-14299), as every wait on it
 * says it: a slice of its own, which `todos.ts` and `requests.ts` both
 * name without either importing the other.
 */

/** Where a request stands (AFK-14299): not raised, raised and waiting, answered in part, or closed one way or another. */
export type RequestPlace = "not_raised" | "raised" | "part" | "answered" | "no" | "closed";

/** Where one request stands, as every wait on it says it (`requests/signal.ts`). */
export interface RequestSignal {
  /** The request's own todo, by id and ref. */
  id: string;
  ref: string;
  /** Its team by name, and who holds it on our side; null where the team has been removed or has no holder. */
  team: string | null;
  holder: { id: string | null; name: string } | null;
  place: RequestPlace;
  /** When it was filed. */
  filedAt: string;
  /** Its first and latest raise, where it was raised. */
  firstRaisedAt: string | null;
  latestRaisedAt: string | null;
  /** The answer that stands last, where one came: when, how far it answers. */
  answeredAt: string | null;
  /** When it closed, where it has. */
  closedAt: string | null;
  /** Past a stall figure: not raised 3 days after filing, or no answer 7 days after its latest raise. */
  stalled: boolean;
}
