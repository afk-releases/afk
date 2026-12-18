import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressAnswer } from "@/lib/requests/team-routes";
import { raiseRequests } from "@/lib/requests/team-press";
import { bodyOf } from "@/lib/team-input";
import { guestTeamRefusal } from "@/lib/guest-acts";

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
  const body = await bodyOf(req);
  // A Guest raises only on a team they hold (AFK-14304).
  const guest = await guestTeamRefusal(req, id, "raise", body);
  if (guest) return guest;
  return pressAnswer(async () => raiseRequests(id, body, by));
}
