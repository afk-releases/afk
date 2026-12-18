import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { fileConversationFrom } from "@/lib/requests/conversation-file";
import { pressAnswer } from "@/lib/requests/team-routes";
import { sessionStarts } from "@/lib/session-starts";
import { sightFrom } from "@/lib/sight-header";
import { bodyOf } from "@/lib/team-input";
import { guestTeamRefusal } from "@/lib/guest-acts";

export const dynamic = "force-dynamic";

/**
 * File a conversation with the team (AFK-14297): its holder, whatever
 * their role, a Guest among them (AFK-14460), or anyone who steers at its
 * client (`addressed`), as the gate holds it, with the transcript or notes pasted or attached. afk keeps
 * it under the client's `conversations/`, files it with the teams there, and
 * starts the session that reads it.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Filing a conversation");
  if (refused) return refused;
  const { id } = await params;
  const by = await actorFrom(req);
  const sight = sightFrom(req);
  const body = await bodyOf(req);
  // A Guest files only with a team they hold, naming only teams they hold (`mayName`) (AFK-14460).
  const guest = await guestTeamRefusal(req, id, "file", body);
  if (guest) return guest;
  return pressAnswer(async () => fileConversationFrom(id, body, { by, sight }, (c, from) => sessionStarts.startConversationReader(c, from)), 201);
}
