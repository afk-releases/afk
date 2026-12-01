import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { isAdminAt, keptRoleWorld, loadRoleWorld } from "@/lib/roles";
import { clickOpsOn, declaredPlatformsOn, setClickOps, setDeclaredPlatforms } from "@/lib/click-ops-switch";
import { noteSettingWrite } from "@/lib/people";
import { notAPersonRefusal } from "@/lib/person-only";

export const dynamic = "force-dynamic";

/**
 * The Click ops switches on All clients' Settings (AFK-10220): whether click
 * ops are on, whether declared platforms are (AFK-11816), and whether the
 * reader may turn them.
 */
export async function GET(req: Request) {
  const world = await keptRoleWorld();
  const reader = await actorFrom(req);
  const [on, declared] = await Promise.all([clickOpsOn(), declaredPlatformsOn()]);
  return NextResponse.json({ on, declared, canEdit: !world.hub || (!!reader && isAdminAt(world, reader.id, { kind: "all" })) });
}

/**
 * Turn click ops on or off, `{ on }`, or declared platforms, `{ declared }`
 * (AFK-11816): an Admin at All clients, at once, recorded as a Settings
 * write. Declared platforms turn on only while click ops are on.
 */
export async function POST(req: Request) {
  const refused = notAPersonRefusal(req, "Turning click ops on or off");
  if (refused) return refused;
  const body = (await req.json().catch(() => ({}))) as SwitchBody;
  const which = whichSwitch(body);
  if (!which) return NextResponse.json({ error: "say on: true or false, or declared: true or false" }, { status: 400 });
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (world.hub && (!actor || !isAdminAt(world, actor.id, { kind: "all" }))) {
    return NextResponse.json({ error: `only an Admin at All clients turns ${SWITCH_WORDS[which]} on or off` }, { status: 403 });
  }
  return await TURN[which](req, body[which] as boolean);
}

type SwitchBody = { on?: unknown; declared?: unknown };

/** Which switch a press turns: `on` for click ops, `declared` for declared platforms, one alone. */
function whichSwitch(body: SwitchBody): "on" | "declared" | null {
  if (typeof body.declared === "boolean") return typeof body.on === "boolean" ? null : "declared";
  return typeof body.on === "boolean" ? "on" : null;
}

const SWITCH_WORDS = { on: "click ops", declared: "declared platforms" } as const;

/** Each switch turned, recorded as a Settings write: declared platforms only while click ops are on (AFK-11816). */
const TURN: Record<"on" | "declared", (req: Request, on: boolean) => Promise<NextResponse>> = {
  on: async (req, on) => {
    await setClickOps(on);
    await noteSettingWrite(req, "all", "click-ops", { on });
    return NextResponse.json({ on });
  },
  declared: async (req, on) => {
    if (on && !(await clickOpsOn())) return NextResponse.json({ error: "Turn click ops on first." }, { status: 409 });
    await setDeclaredPlatforms(on);
    await noteSettingWrite(req, "all", "click-ops-declared", { on });
    return NextResponse.json({ declared: on });
  },
};
