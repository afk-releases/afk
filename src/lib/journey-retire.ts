import { recordDecision } from "./approvals";
import { getJourney, retireJourney } from "./store/bound/journeys";
import type { Actor } from "./domain/jobs";

/**
 * A person's Retire on a journey's page (AFK-1856): the journey leaves the
 * gates for good, and Audit records who did it. Only its route, which
 * refuses anything but a person, calls this; no tool does.
 */
export async function retireAsPerson(
  productId: string,
  ref: string,
  by: Actor | null,
): Promise<{ ok: true; ref: string } | { ok: false; status: number; error: string }> {
  const journey = await getJourney(ref);
  if (!journey || journey.productId !== productId) return { ok: false, status: 404, error: "not found" };
  if (journey.state === "retired") return { ok: false, status: 409, error: `${journey.ref} is already retired` };
  const retired = await retireJourney(journey.id);
  if (!retired) return { ok: false, status: 409, error: `${journey.ref} is already retired` };
  await recordDecision({
    person: by,
    kind: "journey",
    what: `retired the journey ${retired.ref}, ${retired.title}: it no longer gates anything`,
    scope: { kind: "product", id: productId },
    on: retired.ref,
  });
  return { ok: true, ref: retired.ref };
}
