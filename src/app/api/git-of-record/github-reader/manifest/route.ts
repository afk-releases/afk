import { NextResponse } from "next/server";
import { newManifestState } from "@/lib/git-of-record";
import { readerManifest, readReaderAppReady } from "@/lib/connections/github-reader";

export const dynamic = "force-dynamic";

/**
 * The manifest that creates afk's reader App (AFK-2650), for Settings to
 * post to GitHub from the user's own browser, as the landing App's is.
 * Refused once a reader App exists.
 */
export async function POST(req: Request) {
  if (await readReaderAppReady()) return NextResponse.json({ error: "afk already has its reader App." }, { status: 409 });
  const body = (await req.json().catch(() => ({}))) as { origin?: string };
  const origin = typeof body.origin === "string" && /^https?:\/\/[^/]+$/.test(body.origin) ? body.origin : null;
  if (!origin) return NextResponse.json({ error: "Say which origin GitHub should send the browser back to." }, { status: 400 });
  const state = newManifestState();
  return NextResponse.json({
    action: `https://github.com/settings/apps/new?state=${state}`,
    manifest: JSON.stringify(readerManifest(origin)),
  });
}
