import { plansEpics } from "./domain/jobs";
import { getSession } from "./store/bound/sessions";

/**
 * Found work, and who may put a todo into an epic (AFK-2929).
 *
 * AFK-1317 let any session set a todo's epic, to carry an origin's verdict
 * on a loose end, and AFK-1578 let finders file without a card. From 20 to
 * 26 Oct 2026 Dos and roles filed 538 todos of found work, and 238 went
 * straight into an epic already placed on the Roadmap, so they started
 * ahead of every row behind it with nobody placing them. So the test
 * "would the epic be undelivered without it?" is held by who may join an
 * epic, not by the finder grading itself (AFK-89's lesson).
 */

/**
 * Whether a session may put a todo into an epic: an exploration, at product
 * or client altitude, or the product manager, which plans as an exploration
 * does — its accepted proposals are built into an epic. Every other session
 * is a finder: a Do, another standing role, a pass, a Verify, and the HTTP
 * front door, which has no session. A person moves todos on the board,
 * through no tool. Taking a todo out (`epic: null`) is anybody's.
 */
export async function mayJoinEpics(sessionId: string | null | undefined): Promise<boolean> {
  if (!sessionId) return false;
  const session = await getSession(sessionId);
  return !!session && plansEpics(session.job);
}

/** What a finder hears when it names an epic. */
export const FOUND_WORK_EPIC_REFUSAL =
  "only an exploration or the product manager puts a todo into an epic: what you found goes in no epic, so to upkeep, which the Delivery lead orders — leave `epic` out. Where an epic would be undelivered without it, put it as a loose end to the session that drew your work: an exploration or the product manager files it there itself, or forwards your draft with `epic`. `epic: null` still takes a todo out of one";

