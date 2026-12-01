import { NextResponse } from "next/server";
import { readRoute } from "@/lib/read-memo";
import { readSoakFigures, soakCut } from "@/lib/soak-read";

export const dynamic = "force-dynamic";

/**
 * What a soak reads of this board (AFK-5517): the memory, crashes and long
 * stalls of the version it runs, since that version first started
 * (`soak-read.ts`). afk's load command prints them as its `afk-soak:` lines
 * on the place a candidate soaks on. Figures only, but the whole install's,
 * so they go whole only to a reader holding a role (`soakCut`), a staging
 * place's replay driver among them.
 */
export const GET = readRoute(async () => NextResponse.json(await readSoakFigures()), { sight: soakCut });
