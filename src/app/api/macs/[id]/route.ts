import { NextResponse } from "next/server";
import { getMac } from "@/lib/store/bound/macs";
import { drain, forget, serveDevice } from "@/lib/mac-service/coordinator";
import { body, personOnly, refused } from "@/lib/mac-service/http";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Drain a Mac (finish what it has, take nothing new), or let it take work again: `{ draining }` (AFK-646).
 * Or set the client a till or printer on it serves, or none: `{ device: { kind, name }, clientId }` (AFK-4143).
 */
export async function PATCH(req: Request, { params }: Params) {
  const no = personOnly(req);
  if (no) return no;
  const { id } = await params;
  const mac = await getMac(id);
  if (!mac || mac.forgottenAt) return refused(404, "no such Mac in the pool");
  const read = await body(req);
  if (read instanceof NextResponse) return read;
  const { draining, device, clientId } = read;
  if (device !== undefined) {
    const d = device as Record<string, unknown> | null;
    const kind = d && typeof d === "object" && (d.kind === "till" || d.kind === "printer") ? d.kind : null;
    const name = d && typeof d === "object" && typeof d.name === "string" && d.name.trim() && d.name.length <= 200 ? d.name : null;
    if (!kind || !name) return refused(400, "name the device: { kind: till or printer, name }");
    if (clientId !== null && (typeof clientId !== "string" || !clientId || clientId.length > 200)) return refused(400, "say clientId: a client's id, or null for none");
    const set = await serveDevice(id, { kind, name }, clientId);
    if ("refused" in set) return refused(404, set.refused);
    // Who changed it, and from whom to whom (AFK-1036).
    await noteSettingWrite(req, "all", "mac.device", {
      id,
      device: { kind: set.device.kind, name: set.device.name },
      client: { before: set.before, after: clientId },
    });
    return NextResponse.json({ ok: true });
  }
  if (typeof draining !== "boolean") return refused(400, "say draining: true or false");
  await drain(id, draining);
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, "all", "mac.update", { id, draining });
  return NextResponse.json({ ok: true });
}

/** Forget this Mac: it leaves the pool and its token is refused. */
export async function DELETE(req: Request, { params }: Params) {
  const no = personOnly(req);
  if (no) return no;
  const { id } = await params;
  if (!(await forget(id))) return refused(404, "no such Mac in the pool");
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, "all", "mac.update", { id, forgotten: true });
  return NextResponse.json({ ok: true });
}
