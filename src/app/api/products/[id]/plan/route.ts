import { sightFrom } from "@/lib/access";
import { planRoute } from "@/lib/plan-route";

export const dynamic = "force-dynamic";

/** Plan's read and its moves (AFK-3592): `planRoute` says what each takes and answers. */
const route = planRoute();
type Params = { params: Promise<{ id: string }> };

/** Each reader is sent no other product's work by name (AFK-1131): the rows are cut to the reader's sight. */
export async function GET(req: Request, ctx: Params) {
  return await route.GET(req, ctx, sightFrom(req));
}
export const POST = route.POST;
