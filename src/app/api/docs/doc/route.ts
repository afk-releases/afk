import { NextResponse } from "next/server";
import { getDoc } from "@/lib/store/bound/docs";
import { artefactSourcesOf } from "@/lib/store/bound/doc-versions";
import { sessionResolver } from "@/lib/todo-maps";
import { readRoute } from "@/lib/read-memo";
import { sessionFor } from "@/lib/ref-sight";
import type { TodoFiledBySession } from "@/lib/domain/todos";
import { seesAll, seesClient, type Sight } from "@/lib/sight";
import type { ArtefactSource } from "@/lib/domain/documents";

export const dynamic = "force-dynamic";

/** What an artefact's newest version drew on, for its Drawn from row (AFK-14485): one read, and none for any other document. */
async function drawnFrom(doc: { id: string; artefact: boolean }): Promise<{ sources?: ArtefactSource[] }> {
  if (!doc.artefact) return {};
  const sources = (await artefactSourcesOf([doc.id])).get(doc.id);
  return sources ? { sources } : {};
}

/** A source in the client's tree, to a reader who holds no role at the client: counted and marked, never named (AFK-14485). */
function sourcesSeen(sources: ArtefactSource[] | undefined, sight: Sight): { sources?: ArtefactSource[] } {
  if (!sources) return {};
  return { sources: sources.map((s) => (s.clientId && !seesClient(sight, s.clientId) ? { ...s, id: "", title: "", hidden: true } : s)) };
}

export const GET = readRoute(async (req: Request) => {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
  const doc = await getDoc(id);
  if (!doc) return NextResponse.json({ error: "not found" }, { status: 404 });
  // The session that wrote it, named and linked for the page's byline
  // (AFK-233); null where a human did or nobody is recorded.
  const writtenBy = await sessionResolver()(doc.creatorSessionId);
  return NextResponse.json({ doc: { ...doc, writtenBy, ...(await drawnFrom(doc)) } });
}, {
  // A session on a product the reader can't see wrote it: said, not named
  // (AFK-1131), and its id goes too, as one with no session behind it does (AFK-3785).
  sight: (body: { doc?: { writtenBy: TodoFiledBySession | null; creatorSessionId: string | null; sources?: ArtefactSource[] } }, sight) => {
    if (!body.doc || seesAll(sight)) return body;
    const writtenBy = body.doc.writtenBy && sessionFor(body.doc.writtenBy, sight);
    const creatorSessionId = writtenBy && !writtenBy.hidden ? body.doc.creatorSessionId : null;
    return { ...body, doc: { ...body.doc, writtenBy, creatorSessionId, ...sourcesSeen(body.doc.sources, sight) } };
  },
});
