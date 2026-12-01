import type { Actor } from "./domain/jobs";
import { personIdOf, PERSON_HEADER } from "./sign-in";

/**
 * Who an act is recorded as (AFK-1036, ADR 0075): the person the proxy named
 * in {@link PERSON_HEADER}, with their name as it is now. The kill switch, a
 * client's grants, the SIEM's settings and a single-use grant record their
 * person by it. A module of its own (AFK-2214) so `.afk/guardrails.yaml`
 * holds it without holding the rest of `people.ts`.
 */

/** The person a {@link PERSON_HEADER} value names, with their name now; null for a machine or nothing. */
export async function actorOf(header: string | null | undefined): Promise<Actor | null> {
  const id = personIdOf(header);
  if (!id) return null;
  const person = await (await import("./store/bound/people")).getPerson(id);
  return person ? { id: person.id, name: person.name } : null;
}

/**
 * Who did what this request does, as an act records it: the person the
 * proxy named, with their name as it is now. Null where no person did it (a
 * runner, an agent, a test calling a route).
 */
export async function actorFrom(req: Request): Promise<Actor | null> {
  return actorOf(req.headers.get(PERSON_HEADER));
}
