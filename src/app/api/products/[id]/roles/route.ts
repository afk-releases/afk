import { NextResponse } from "next/server";
import { UnmanagedRefused } from "@/lib/unmanaged";
import { teamOfProduct } from "@/lib/store/bound/teams";
import { getProduct, setProductRole } from "@/lib/store/bound/products";
import { isRoleJob } from "@/lib/domain/sessions";
import { noteSettingWrite } from "@/lib/people";
import { kickOffArchitect } from "@/lib/architect";
import { kickOffOnSwitch } from "@/lib/kick-off";
import { switchUnderAgreement } from "@/lib/working-agreement-roles";
import { log } from "@/lib/log";
import { roleSwitched } from "@/lib/role-start-watch";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Switch one standing role on or off for a product (AFK-336). The only
 * writer of `product_roles`: a product's absence from it is the ordinary
 * state, so there is no POST to create a row and no DELETE to remove one —
 * this PATCH is presence, toggled.
 *
 * On an unmanaged product the architect and the tech lead follow its
 * Working agreement (AFK-2654, `switchUnderAgreement`): on, where the
 * accepted agreement doesn't name the role, drafts the amendment naming it
 * and answers 202 with its trust todo, switching nothing; off switches at
 * once and drafts the amendment taking it out; on with no accepted
 * agreement is refused, 409.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  if (!await getProduct(id)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const body = await req.json();
  if (!isRoleJob(body.role)) {
    return NextResponse.json({ error: "role is not a recognised role" }, { status: 400 });
  }
  if (typeof body.on !== "boolean") {
    return NextResponse.json({ error: "on must be a boolean" }, { status: 400 });
  }
  try {
    // An unmanaged product's architect and tech lead follow its Working agreement (AFK-2654).
    const under = await switchUnderAgreement((await getProduct(id))!, body.role, body.on);
    if (!under.proceed && "refused" in under) return NextResponse.json({ error: under.refused }, { status: 409 });
    if (!under.proceed) {
      await noteSettingWrite(req, `product:${id}`, "product.roles", { role: body.role, on: body.on, amendment: under.drafted.ref });
      return NextResponse.json({ product: await getProduct(id), amendment: await amendmentOf(id, under.drafted) }, { status: 202 });
    }
    const product = await setProductRole(id, body.role, body.on);
    // A person's fix for a role whose starts keep failing (AFK-12149): on lets the next wake try at once, off takes its alert down.
    await roleSwitched(id, body.role, body.on);
    // Who changed it (AFK-1036).
    await noteSettingWrite(req, `product:${id}`, "product.roles", { role: body.role, on: body.on });
    // The architect's kick-off (AFK-2427): switched on with nothing
    // accepted, it draws the product as it stands, from this person's act.
    if (body.role === "architect" && body.on) {
      void kickOffArchitect(id, new Date()).catch((e) => log.error("products/roles", `the architect's kick-off on ${id} failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    // The product manager's kick-off (AFK-1955): switched on for a product
    // that has never held one, it prepares one at once, from this person's act.
    if (body.role === "product_manager" && body.on) {
      void kickOffOnSwitch(id).catch((e) => log.error("products/roles", `preparing the kick-off on ${id} failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    return NextResponse.json({ product, ...(under.drafted ? { amendment: await amendmentOf(id, under.drafted) } : {}) });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      // A role an unmanaged product can't have (AFK-2647) is a conflict with what the product is.
      { status: e instanceof UnmanagedRefused ? 409 : 400 },
    );
  }
}

/** The amendment a switch drafted, with the team its Working agreement is for (AFK-14305), as the switch's line names it. */
async function amendmentOf(productId: string, drafted: { ref: string; title: string }): Promise<{ ref: string; title: string; team?: string }> {
  const team = await teamOfProduct(productId);
  return { ref: drafted.ref, title: drafted.title, ...(team ? { team: team.name } : {}) };
}
