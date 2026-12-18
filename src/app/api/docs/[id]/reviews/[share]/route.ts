import { NextResponse } from "next/server";
import { getArtefactShare, revokeArtefactShare } from "@/lib/store/bound/artefact-reviews";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";

type Params = { params: Promise<{ id: string; share: string }> };

/** The artefact's link the path names, or null where there is none or it is another document's. */
async function shareOf(id: string, share: string) {
  const found = await getArtefactShare({ id: share });
  return found?.documentId === id ? found : null;
}

/** Revoke an artefact's review link (AFK-14486): the design origin refuses its page and its diagrams from the next request. A person's press alone. */
export async function DELETE(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Revoking an artefact's review link");
  if (refused) return refused;
  const { id, share } = await params;
  if (!(await shareOf(id, share))) return NextResponse.json({ error: "no such link" }, { status: 404 });
  await revokeArtefactShare(share, await actorFrom(req));
  return NextResponse.json({ revoked: share });
}
