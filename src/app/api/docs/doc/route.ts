import { NextResponse } from "next/server";
import { getDoc } from "@/lib/store/bound/docs";
import { sessionResolver } from "@/lib/todo-maps";
import { readRoute } from "@/lib/read-memo";
import { sessionFor } from "@/lib/ref-sight";
import type { TodoFiledBySession } from "@/lib/domain/todos";
import { seesAll } from "@/lib/sight";

export const dynamic = "force-dynamic";

export const GET = readRoute(async (req: Request) => {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
  const doc = await getDoc(id);
  if (!doc) return NextResponse.json({ error: "not found" }, { status: 404 });
  // The session that wrote it, named and linked for the page's byline
  // (AFK-233); null where a human did or nobody is recorded.
  const writtenBy = await sessionResolver()(doc.creatorSessionId);
  return NextResponse.json({ doc: { ...doc, writtenBy } });
}, {
  // A session on a product the reader can't see wrote it: said, not named
  // (AFK-1131), and its id goes too, as one with no session behind it does (AFK-3785).
  sight: (body: { doc?: { writtenBy: TodoFiledBySession | null; creatorSessionId: string | null } }, sight) => {
    if (!body.doc || seesAll(sight)) return body;
    const writtenBy = body.doc.writtenBy && sessionFor(body.doc.writtenBy, sight);
    const creatorSessionId = writtenBy && !writtenBy.hidden ? body.doc.creatorSessionId : null;
    return { ...body, doc: { ...body.doc, writtenBy, creatorSessionId } };
  },
});
