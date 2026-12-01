import { NextResponse } from "next/server";
import { appManifest, newManifestState, readAppReady } from "@/lib/git-of-record";

export const dynamic = "force-dynamic";

/**
 * The manifest that creates afk's GitHub App (AFK-649), for Settings to post
 * to GitHub from the user's own browser, signed in as the user. The origin is
 * the browser's, so GitHub sends it back to the afk it came from. Refused
 * once an App exists: replacing it is a deliberate act on the key file.
 */
export async function POST(req: Request) {
  if (await readAppReady()) return NextResponse.json({ error: "afk already has its GitHub App." }, { status: 409 });
  const body = (await req.json().catch(() => ({}))) as { origin?: string };
  const origin = typeof body.origin === "string" && /^https?:\/\/[^/]+$/.test(body.origin) ? body.origin : null;
  if (!origin) return NextResponse.json({ error: "Say which origin GitHub should send the browser back to." }, { status: 400 });
  const state = newManifestState();
  return NextResponse.json({
    action: `https://github.com/settings/apps/new?state=${state}`,
    manifest: JSON.stringify(appManifest(origin)),
  });
}
