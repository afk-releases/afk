import type { DemoDeck, DemoSlide } from "./domain/demo-deck";
import { sessionEventAt } from "./store/bound/sessions";

/**
 * A roadmap slide's journeys are added on a person's yes alone (AFK-12525,
 * the Security lead's conditions in AFK-12508): their Accept on the stage,
 * which the stage's person-only route carries, or their answer in words,
 * which `record_demo_outcome` records citing the message they typed. This
 * reads that citation. A cited event is a yes here and nowhere else: no
 * stored Question, Amendment, grant or retirement takes one, and
 * `personAnswerRefusal` (`place.ts`) reads none.
 */

/** Whether a slide is a roadmap slide carrying journeys, which only a person's yes adds. */
export function carriesJourneys(slide: Pick<DemoSlide, "kind" | "journeys">): boolean {
  return slide.kind === "roadmap" && (slide.journeys?.length ?? 0) > 0;
}

/** A person's typed words, cited: who typed them and the event's seq. */
export interface CitedYes {
  by: { id: string; name: string };
  eventSeq: number;
}

/**
 * The person's message `record_demo_outcome` cites on a roadmap slide
 * carrying journeys, read from this session's own log: a `user_input` a
 * person typed (`person` set, no `wake`), written while this slide was put
 * to them, from the later of its adding and the deck's assembly up to the
 * deck's hold. A person can type into the session still assembling the deck,
 * so the slide's own adding bounds it too. Throws the refusal, in words the
 * product manager acts on, where it is anything else.
 */
export async function citedYes(
  sessionId: string,
  deck: Pick<DemoDeck, "assembledAt" | "heldAt">,
  slide: Pick<DemoSlide, "id" | "createdAt">,
  message: string | undefined,
): Promise<CitedYes> {
  const named = `slide ${slide.id} carries journeys, which only a person's yes adds`;
  const cited = message?.trim() ?? "";
  const seq = citedSeq(cited);
  if (typeof seq === "string") throw new Error(`${named}: ${seq}`);
  const event = await sessionEventAt(sessionId, seq);
  const why = event ? typedRefusal(event) ?? windowRefusal(event.createdAt, deck, slide) : "is no event of this conversation";
  if (why) throw new Error(`${named}: ${cited} ${why}`);
  const person = (event!.payload as { person: { id: string; name?: string } }).person;
  return { by: { id: person.id, name: person.name ?? "" }, eventSeq: event!.seq };
}

/** The seq a citation names, or what is wrong with it. */
function citedSeq(cited: string): number | string {
  if (!cited) return "cite the person's message as message: event:<seq>, the event of the words they typed in this conversation answering it, whatever the outcome";
  const at = /^event:(\d+)$/.exec(cited);
  return at ? Number(at[1]) : "message is event:<seq>, the event of the person's typed words in this conversation";
}

/** Why an event of this conversation is no person's typed words, or null where it is. */
function typedRefusal(event: { type: string; payload: unknown }): string | null {
  if (event.type !== "user_input") return `is a ${event.type} event, not words a person typed here: cite their message`;
  const payload = (event.payload ?? {}) as { person?: { id?: string }; wake?: unknown };
  if (payload.wake) {
    return "is the message that woke you as your task, which afk can't read as a person's typed answer, so record nothing on it: ask the person in a line here to answer this slide again in words, or to press Accept on the stage";
  }
  return payload.person?.id ? null : "was typed by no person";
}

/** Why words typed at `at` fall outside the time the slide was before the person, or null where they don't. */
function windowRefusal(at: string, deck: Pick<DemoDeck, "assembledAt" | "heldAt">, slide: Pick<DemoSlide, "createdAt">): string | null {
  const typed = Date.parse(at);
  const from = Math.max(Date.parse(slide.createdAt), deck.assembledAt ? Date.parse(deck.assembledAt) : 0);
  if (typed < from) return "was typed before this slide was put to the person, so it answers something else";
  return deck.heldAt && typed > Date.parse(deck.heldAt) ? "was typed after this kick-off was held" : null;
}
