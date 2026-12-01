import { z } from "zod";
import { journeysByRefs } from "../store/bound/journeys";
import { journeyRoles, journeyTitle, journeyWhy, type Journey } from "../domain/journeys";
import type { SlideJourney } from "../domain/demo-deck";
import { normalizeRef } from "../refs";
import { titleText } from "./catalogue";

/*
 * The journeys a milestone brings, as a tool takes them (AFK-12525):
 * `add_slide`'s roadmap slide, and since AFK-12526 each milestone
 * `place_next` adds or changes, in the one shape and checked one way.
 */

/**
 * One journey a roadmap slide brings, as `add_slide` takes it (AFK-12525):
 * new, with its title, roles and why, or an existing one by ref with any of
 * them it changes.
 */
export const SLIDE_JOURNEY = z.object({
  ref: z.string().trim().min(1).optional().describe("An existing journey of this product, by ref; omit for a new one"),
  title: titleText().optional().describe("What a person does, end to end: a new journey's, or an existing one's new title"),
  roles: z
    .array(z.string())
    .min(1)
    .optional()
    .describe("Who does it, a person first, by short name such as Manager or Guest"),
  why: z.string().min(1).optional().describe("One line on why it matters to them"),
});

/**
 * A roadmap slide's journeys as the slide stores them (AFK-12525): a new one
 * whole, and an existing one of this product, not retired, with what it
 * changes laid over it, marked changed where that differs. Each is checked
 * as `addJourney` and `updateJourney` would check it, so a person's yes
 * writes what the stage showed. Refused, naming the journey, otherwise.
 */
export async function slideJourneysOf(productId: string, given: z.infer<typeof SLIDE_JOURNEY>[]): Promise<SlideJourney[]> {
  const known = await journeysByRefs(given.flatMap((j) => (j.ref ? [normalizeRef(j.ref)] : [])));
  const seen = new Set<string>();
  return given.map(function slideJourneyOf(j, i) {
    const which = j.ref ? `journey ${j.ref}` : `journey ${i + 1}`;
    const base = j.ref ? knownJourney(known.get(normalizeRef(j.ref)), productId, which, seen) : null;
    if (!base && !givesEveryField(j)) throw new Error(`${which} is new, so it gives title, roles and why`);
    const fields = slideJourneyFields(j, base, which);
    if (!base) return fields;
    return { ref: base.ref, ...fields, ...(differs(fields, base) ? { changed: true } : {}) };
  });
}

/** Whether a new journey gives all three of its fields. */
function givesEveryField(j: z.infer<typeof SLIDE_JOURNEY>): boolean {
  return [j.title, j.roles, j.why].every((f) => f !== undefined);
}

/** Whether a slide's journey rewrites the journey it names. */
function differs(fields: SlideJourney, base: Journey): boolean {
  return [fields.title !== base.title, fields.why !== base.why, fields.roles.join("\n") !== base.roles.join("\n")].some(Boolean);
}

/** An existing journey a slide names by ref: this product's, not retired, and named once. Refused, naming it, otherwise. */
function knownJourney(found: Journey | undefined, productId: string, which: string, seen: Set<string>): Journey {
  if (!found || found.productId !== productId) throw new Error(`${which} is no journey of this product: list_journeys has their refs, and a new one gives no ref`);
  if (found.state === "retired") throw new Error(`${which} is retired, and a person retired it: bring a new journey instead`);
  if (seen.has(found.ref)) throw new Error(`${which} is given twice`);
  seen.add(found.ref);
  return found;
}

/** A slide journey's title, roles and why, each as the journeys store keeps it, laid over the journey it names. */
function slideJourneyFields(j: z.infer<typeof SLIDE_JOURNEY>, base: Journey | null, which: string): SlideJourney {
  try {
    return { title: journeyTitle(j.title ?? base!.title), roles: journeyRoles(j.roles ?? base!.roles), why: journeyWhy(j.why ?? base!.why) };
  } catch (e) {
    throw new Error(`${which}: ${(e as Error).message}`);
  }
}
