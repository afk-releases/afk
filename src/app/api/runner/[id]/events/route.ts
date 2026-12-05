import { answerEvents } from "@/lib/runner-events";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** A batch of a runner's outbox: `runner-events.ts`. The board's server answers most before Next (AFK-13190). */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  return await answerEvents(req, id);
}
