import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { getPerson } from "@/lib/store/bound/people";
import { actorFrom } from "@/lib/actor";
import { ACCOUNT_HOLD } from "@/lib/account-holder";
import { todoAccountHold } from "@/lib/account-holds";
import { ownerFromBody, setDefaultOwner, unownedAt } from "@/lib/owners";
import { noteSettingWrite } from "@/lib/people";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A product's default owner (AFK-13838), set on Settings › People by an
 * Admin of the product, as the route manifest says.
 *
 * GET answers who it is and what setting one would move now: the open todos
 * and the live sessions there that nobody owns, counted, which the
 * confirmation says before the press. Read only when the menu's pick asks.
 * With `?personId=`, the person picked, it says too whether the product's
 * account would serve their work (AFK-1053): where none would, `held` counts
 * the live sessions that would wait, the Dos on the moved todos among them,
 * and says why.
 *
 * PUT `{ personId }` names that person, who must steer there, and moves the
 * work nobody owns to them, each todo's history naming the Admin; `{
 * personId: null }` names nobody, and moves nothing back. It answers the
 * owner and what moved. The settings log records who chose whom.
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const { todos, sessions, dos } = await unownedAt(product.id);
  const pickedId = new URL(req.url).searchParams.get("personId");
  return NextResponse.json({
    owner: product.defaultOwner,
    unowned: { todos, sessions },
    ...(pickedId ? { held: await heldFor(product.id, pickedId, sessions + dos) } : {}),
  });
});

/**
 * Where the product's pool won't run work the person picked owns (AFK-1053):
 * the live sessions that would wait, and why; null where it would, or where
 * nobody of that id is known.
 */
async function heldFor(productId: string, personId: string, live: number): Promise<{ sessions: number; why: string } | null> {
  const person = await getPerson(personId);
  if (!person) return null;
  const hold = await todoAccountHold({ productId, owner: { id: person.id, name: person.name } });
  return hold ? { sessions: live, why: hold.replace(`${ACCOUNT_HOLD}: `, "") } : null;
}

export async function PUT(req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const owner = await ownerFromBody(await req.json().catch(() => null), { kind: "product", id: product.id }, product.name);
  if ("error" in owner) return NextResponse.json({ error: owner.error }, { status: 400 });
  const set = await setDefaultOwner(product.id, owner.owner, await actorFrom(req));
  if (!set) return NextResponse.json({ error: "not found" }, { status: 404 });
  await noteSettingWrite(req, `product:${product.id}`, "product.default_owner", { personId: set.owner?.id ?? null });
  return NextResponse.json(set);
}
