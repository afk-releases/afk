import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { roleWakes } from "@/lib/role-wakes";
import { PASS_KINDS, PASS_LABEL, PASS_ROLE, type PassKind } from "@/lib/domain/sessions";
import { passTaskFor } from "@/lib/pass-schedule-sweep";
import { roleWait } from "@/lib/role-waits";
import { roleWakeRefused } from "../role-wake-refusal";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

function isPassKind(value: unknown): value is PassKind {
  return (PASS_KINDS as readonly unknown[]).includes(value);
}

/**
 * Run now (AFK-341): wake the pass's role through the same `wakeRole` the
 * schedule sweep uses, attended — a human pressed this, and is about to open
 * the session it starts. Refuses with the reason `wakeRole` gives rather
 * than starting a second session: `role-off` when the product page's own
 * control should have kept this from being reachable, `already-live` when
 * that role is already running, which a human mashing the button can hit
 * just as the sweep can, `paused` while the cell is paused or the kill
 * switch is engaged, `held` while every account in its pool is held
 * (AFK-3440), and `skill-off` for a platform fault (AFK-1599). A codebase
 * pass on a product with no Verification standard drafts one first
 * (`passTaskFor`, AFK-3330), as the schedule's does. A role already live
 * is said with the Inbox items its session waits on (`roleWait`, AFK-9082):
 * a pass resting on a person's First draft holds its role for as long as
 * the draft sits unanswered, and Run now never replaces it.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const body = await req.json();
  const passRaw = body.pass;
  if (!isPassKind(passRaw)) {
    return NextResponse.json({ error: `pass must be one of ${PASS_KINDS.join(", ")}` }, { status: 400 });
  }
  const pass = passRaw;
  const owner = { altitude: "product", id } as const;
  const result = await roleWakes.wakeRole(
    owner,
    PASS_ROLE[pass],
    { label: PASS_LABEL[pass], task: await passTaskFor(id, pass, true), attended: true },
  );
  if (!result.ok) return roleWakeRefused(PASS_ROLE[pass], result, result.reason === "already-live" ? await roleWait(owner, PASS_ROLE[pass]) : null);
  return NextResponse.json({ sessionId: result.sessionId });
}
