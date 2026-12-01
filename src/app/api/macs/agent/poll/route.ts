import { NextResponse } from "next/server";
import { poll } from "@/lib/mac-service/coordinator";
import { agentMac, body } from "@/lib/mac-service/http";
import { heldTasks } from "@/lib/dial-out/mailbox";
import type { MacPoll } from "@/lib/mac-service/types";
import { readFields, type Fields } from "@/lib/wire-read";

export const dynamic = "force-dynamic";

/** A poll, read through a table of every key it declares (AFK-2014). */
const POLL = { tasks: heldTasks } satisfies Fields<MacPoll>;

/**
 * An agent's long poll (AFK-646): what its Mac is to do next, held up to 25 s
 * while there is nothing. The tasks it holds (AFK-1794) fail any it was
 * handed and lost.
 */
export async function POST(req: Request) {
  const who = await agentMac(req);
  if (who instanceof NextResponse) return who;
  const read = await body(req);
  if (read instanceof NextResponse) return read;
  const b = readFields(POLL, read);
  return NextResponse.json({ commands: await poll(who.macId, undefined, b.tasks) });
}
