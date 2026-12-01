import { NextResponse } from "next/server";
import { agentMac } from "@/lib/mac-service/http";

export const dynamic = "force-dynamic";

/** Whether an agent's token is still good: the setup script asks before it joins again (AFK-646). */
export async function GET(req: Request) {
  const who = await agentMac(req);
  if (who instanceof NextResponse) return who;
  return NextResponse.json({ macId: who.macId });
}
