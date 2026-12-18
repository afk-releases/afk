import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressAnswer } from "@/lib/requests/team-routes";
import { answerRequest } from "@/lib/requests/team-press";
import { bodyOf } from "@/lib/team-input";
import { guestTeamRefusal } from "@/lib/guest-acts";

export const dynamic = "force-dynamic";

/**
 * Record an answer to one of a team's requests, or correct one
 * (AFK-14296): its holder, whatever their role, or an Admin of its client
 * (`addressed`, AFK-14291), as the gate holds it. Only that team's
 * requests; a full answer or a no on one raised in a tracker is refused.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Recording an answer");
  if (refused) return refused;
  const { id } = await params;
  const by = await actorFrom(req);
  const body = await bodyOf(req);
  // One of the team's people who holds Guest records answers typed in afk alone (AFK-14304).
  const guest = await guestTeamRefusal(req, id, "answer", body);
  if (guest) return guest;
  return pressAnswer(async () => answerRequest(id, body, by), 201);
}
