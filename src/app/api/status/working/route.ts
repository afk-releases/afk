import { NextResponse } from "next/server";
import { readRoute } from "@/lib/read-memo";
import { liveSessions } from "@/lib/live-sessions";
import { workingRead } from "@/lib/working";

export const dynamic = "force-dynamic";

/**
 * The status bar's Working menu (AFK-1274): each cell, its clients and the
 * sessions working there. Read when the menu opens, so the chrome's poll
 * carries only the count (AFK-723). An Admin at All clients' alone, as the
 * pill is: a cell may serve other clients.
 *
 * Memoised (AFK-2177): open, the menu reads it again on every nudge, and
 * what it reads is the store, the live map, whose fingerprint carries every
 * status, rest and wake it reads, and whether this is a hub.
 */
export const GET = readRoute(async () => NextResponse.json(await workingRead(liveSessions.listLive())), { memo: true });
