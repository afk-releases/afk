import { NextResponse } from "next/server";
import { notAPersonRefusal } from "@/lib/person-only";
import { readAgain } from "@/lib/requests/conversation-file";
import { pressAnswer } from "@/lib/requests/team-routes";
import { sessionStarts } from "@/lib/session-starts";
import { getConversation } from "@/lib/store/bound/teams";

export const dynamic = "force-dynamic";

/**
 * Read it again (AFK-14297): start a new reader on a conversation filed
 * with this team that its last reader ended without recording, under the
 * same need as filing one. Refused where it has been read, or afk is
 * reading it now.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string; conversation: string }> }) {
  const refused = notAPersonRefusal(req, "Reading a conversation again");
  if (refused) return refused;
  const { id, conversation } = await params;
  const c = await getConversation(conversation);
  if (!c || !c.teams.some((t) => t.id === id)) return NextResponse.json({ error: "That conversation isn't one of this team's." }, { status: 404 });
  return pressAnswer(async () => ({ reading: (await readAgain(conversation, (x, from) => sessionStarts.startConversationReader(x, from))) !== null }));
}
