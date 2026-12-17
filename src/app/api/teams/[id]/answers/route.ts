import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressAnswer } from "@/lib/requests/team-routes";
import { answerRequest } from "@/lib/requests/team-press";
import { bodyOf } from "@/lib/team-input";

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
  return pressAnswer(async () => answerRequest(id, await bodyOf(req), by), 201);
}
