import { actorFrom } from "@/lib/actor";
import { pressAccept } from "@/lib/by-eye";
import { pressed, refuseMachine } from "@/lib/by-eye-http";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** Accept on a by-eye check (AFK-1953): seen by eye, by the person pressing it, and the UX manager told. */
export async function POST(req: Request, { params }: Params) {
  const no = refuseMachine(req);
  if (no) return no;
  const { id } = await params;
  return pressed(await pressAccept(id, await actorFrom(req)));
}
