import { NextResponse } from "next/server";
import { jsonOrRefusal, MACHINE_BODY_MAX } from "@/lib/capped-body";
import type { InboxPoll, InboxReply } from "@/lib/runner-protocol";
import { runnerRoute } from "@/lib/runner-routes";
import { researchRoute } from "@/lib/research/routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A pulling runner's inbox (AFK-639): a runner in a pod, which the server
 * can't dial, takes the input and controls a dialled runner would be posted,
 * and answers them on its next poll. Held up to 25 s while nothing waits.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  // A research pod's (AFK-1007), which speaks its own shape here.
  const research = await researchRoute(req, id, "inbox");
  if (research) return research;
  const read = await jsonOrRefusal(req, MACHINE_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const poll = read.json as InboxPoll | null;
  if (!poll || typeof poll.after !== "number" || !Array.isArray(poll.replies)) {
    return NextResponse.json({ error: "expected an inbox poll" }, { status: 400 });
  }
  return await runnerRoute(req, id, async (link) => {
    if (!link.pull) return NextResponse.json({ error: "this runner is dialled, not polled" }, { status: 409 });
    return NextResponse.json({ items: await link.poll(poll.after, poll.replies) } satisfies InboxReply);
  });
}
