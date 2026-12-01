import { NextResponse } from "next/server";
import { getDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { askerKey } from "@/lib/store/inbox-cutover";

export const dynamic = "force-dynamic";

/**
 * The Inbox key of a stored question's asker (AFK-760), for a link from
 * before one item stood for each asker: a notification already on a phone
 * opens `/inbox?item=question:<id>`, and the Inbox asks here which item that
 * question is in now. 404 where no question has that id.
 */
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("question");
  const q = id ? await getDeferredQuestion(id) : null;
  if (!q) return NextResponse.json({ error: "no stored question has that id" }, { status: 404 });
  return NextResponse.json({ key: askerKey(q) });
}
