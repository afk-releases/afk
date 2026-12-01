import { NextResponse } from "next/server";
import { readPlace } from "./check";
import { readReach } from "./place";
import { startBinding } from "./github-binding";
import { ConnectionRefused, isConnectionTool } from "./types";
import { OpenBaoError } from "../openbao";
import { PERSON_HEADER, personIdOf } from "../sign-in";

/**
 * A press of *Install afk's reader App* (AFK-2650), or of *Install afk's
 * GitHub App* (`tool: "github-app"`, AFK-9812), as New product's and
 * Settings › Connections' routes answer it: `{ tool, place }` in, the
 * pending binding's GitHub pages out, or the refusal.
 */
export async function startFromRequest(req: Request, clientId: string): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as { tool?: unknown; place?: unknown };
  try {
    // afk's GitHub App (AFK-9812) is claimed on an owner, as the client's Connections name it.
    if (body.tool === "github-app") {
      const owner = readReach("github-app", typeof body.place === "string" ? body.place : "");
      return NextResponse.json(await startBinding({ clientId, personId: personIdOf(req.headers.get(PERSON_HEADER)), place: owner, app: "landing" }));
    }
    const tool = isConnectionTool(body.tool) && (body.tool === "github" || body.tool === "github-issues") ? body.tool : "github";
    const place = readerPlace(tool, typeof body.place === "string" ? body.place : "");
    return NextResponse.json(await startBinding({ clientId, personId: personIdOf(req.headers.get(PERSON_HEADER)), place }));
  } catch (err) {
    if (err instanceof ConnectionRefused) return NextResponse.json({ error: err.message }, { status: 409 });
    return NextResponse.json({ error: (err as Error).message }, { status: err instanceof OpenBaoError ? 503 : 500 });
  }
}

/** A reader App press's place: an owner where it names no repo, as a client's connection reaches one (AFK-9810), else its repos. */
function readerPlace(tool: "github" | "github-issues", raw: string): string {
  const named = raw.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/+$/, "");
  return tool === "github" && !named.includes("/") ? readReach(tool, raw) : readPlace(tool, raw);
}
