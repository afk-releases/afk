import { NextResponse } from "next/server";
import { onHub } from "@/lib/hub";
import { personOnly } from "@/lib/mac-service/http";
import { mintJoinCode } from "@/lib/mac-service/tokens";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

/**
 * *Add a Mac…* (AFK-646): a one-time join code, good for an hour, and the
 * one command that joins a Mac to the pool with it.
 *
 * A Mac joins only a hub (AFK-1931, AFK-2282), and has no way in but the
 * door: it fetches the script from the join hostname with the code, trades
 * the code there for its token and first certificate, and from then on
 * reaches the machines hostname. Off a hub, or on a hub that names neither
 * hostname, the route answers 409 and mints nothing.
 */
export async function POST(req: Request) {
  const no = personOnly(req);
  if (no) return no;
  if (!onHub()) return NextResponse.json({ error: "a Mac joins only a hub: this server mints no join code" }, { status: 409 });
  const machines = process.env.AFK_URL?.trim().replace(/\/+$/, "");
  const door = process.env.AFK_JOIN_URL?.trim().replace(/\/+$/, "");
  if (!machines || !door) return NextResponse.json({ error: "this hub names no machines hostname (AFK_URL) or join hostname (AFK_JOIN_URL)" }, { status: 409 });
  const { code, expiresAt } = mintJoinCode();
  // Who minted it (AFK-1036): never the code itself.
  await noteSettingWrite(req, "all", "mac.join-code", { expiresAt });
  const command = `curl -fsSL -H 'x-afk-join-code: ${code}' ${door}/api/macs/setup.sh | bash -s -- --join ${machines} ${code} --door ${door}`;
  return NextResponse.json({ code, expiresAt, command });
}
