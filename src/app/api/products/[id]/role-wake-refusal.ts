import { NextResponse } from "next/server";
import { ROLE_LABEL, type RoleJob } from "@/lib/domain/jobs";
import { type RoleWakeResult } from "@/lib/domain/sessions";
import { type RoleWait } from "@/lib/role-waits";

type Refused = Extract<RoleWakeResult, { ok: false }>;

/**
 * What a press that wakes a role (Run now, Derive trust, Prepare demo) says
 * when `wakeRole` refused it, in the reason's own words (AFK-1599): every
 * refusal used to read as the role being off, so Run now on a paused cell
 * told the person a role that was on was off. `wait`, where the caller read
 * it, says what holds a role already live (AFK-9082): its session and the
 * Inbox items it waits on, which the person answers before pressing again.
 */
export function roleWakeRefused(job: RoleJob, refused: Refused, wait?: RoleWait | null): NextResponse {
  const role = ROLE_LABEL[job];
  switch (refused.reason) {
    case "already-live":
      return NextResponse.json({ error: alreadyLive(role, wait) }, { status: 409 });
    case "adopting":
      return NextResponse.json(
        { error: `${role} can't start yet: afk has just restarted and is still reconnecting to its running sessions — try again in a minute` },
        { status: 409 },
      );
    case "role-off":
      return NextResponse.json({ error: `${role} is not switched on for this product` }, { status: 409 });
    case "product-off":
      return NextResponse.json({ error: `${role} can't start: ${refused.why}` }, { status: 409 });
    case "paused":
      return NextResponse.json(
        { error: `${role} can't start while this product's cell is paused or the kill switch is engaged — try again once it's resumed` },
        { status: 409 },
      );
    case "money":
      return NextResponse.json({ error: `${role} is waiting for money: ${refused.why}` }, { status: 409 });
    case "held":
      return NextResponse.json({ error: `${role} can't start: ${refused.why}` }, { status: 409 });
    case "skill-off":
      return NextResponse.json(
        { error: `${role} wasn't started: a platform fault — its task names ${refused.skills.join(", ")}, which a ${role} session may not run` },
        { status: 500 },
      );
  }
}

/** A role already live, said with what it waits on where anything in the Inbox holds it (AFK-9082). */
function alreadyLive(role: string, wait: RoleWait | null | undefined): string {
  const running = `${role} is already running for this product`;
  if (!wait?.items.length) return running;
  const items = wait.items.length === 1 ? wait.items[0] : `${wait.items.slice(0, -1).join(", ")} and ${wait.items.at(-1)}`;
  return `${running}${wait.ref ? ` as ${wait.ref}` : ""}, waiting on you: answer ${items} in your Inbox, then press Run now again`;
}
