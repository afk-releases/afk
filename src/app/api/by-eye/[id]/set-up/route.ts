import { actorFrom } from "@/lib/actor";
import { pressSetUp } from "@/lib/by-eye";
import { pressed, refuseMachine } from "@/lib/by-eye-http";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * *Set it up* on a by-eye check (AFK-1953): a person's press, which wakes
 * the UX manager, or tells a live one, to set its state up on the check's
 * environment with the product's own set-up. Again where it was redeployed
 * since.
 */
export async function POST(req: Request, { params }: Params) {
  const no = refuseMachine(req);
  if (no) return no;
  const { id } = await params;
  return pressed(await pressSetUp(id, await actorFrom(req)));
}
