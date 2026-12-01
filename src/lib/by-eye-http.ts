import { NextResponse } from "next/server";
import { isMachine } from "./dial-out/machine";
import { personFrom } from "./sign-in";
import type { ByEyePress } from "./by-eye";

/**
 * A by-eye press is a person's alone (AFK-1953): it records the user's word,
 * or starts set-up writes a product's Ops policy may license on the strength
 * of it. The gate already holds a session's token to its own runner's
 * routes (`sign-in.ts`); this refuses any machine here too, so nothing an
 * agent holds reaches it.
 */
export function refuseMachine(req: Request): NextResponse | null {
  return isMachine(personFrom(req)) ? NextResponse.json({ error: "only a person presses a by-eye check's buttons, never a session" }, { status: 403 }) : null;
}

/** A press's answer. */
export function pressed(result: ByEyePress): NextResponse {
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ check: result.check, told: result.told });
}
