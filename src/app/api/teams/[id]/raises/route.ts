import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressAnswer } from "@/lib/requests/team-routes";
import { raiseRequests } from "@/lib/requests/team-press";
import { bodyOf } from "@/lib/team-input";

export const dynamic = "force-dynamic";

/**
 * Mark one or more of a team's requests raised, with when and how
 * (AFK-14296): its holder, whatever their role, or an Admin of its client
 * (`addressed`, AFK-14291), as the gate holds it. Only that team's open
 * requests; a batch naming any other is refused whole.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Marking requests raised");
  if (refused) return refused;
  const { id } = await params;
  const by = await actorFrom(req);
  return pressAnswer(async () => raiseRequests(id, await bodyOf(req), by));
}
