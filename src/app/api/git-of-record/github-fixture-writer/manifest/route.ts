import { NextResponse } from "next/server";
import { newManifestState } from "@/lib/git-of-record";
import { fixtureWriterAction, fixtureWriterManifest, isOrgLogin, readFixtureWriterReady } from "@/lib/connections/github-fixture-writer";
import { leasesProofSteps } from "@/lib/gateway/fixture-writer";

export const dynamic = "force-dynamic";

/**
 * The manifest that creates afk's fixture writer App (AFK-9602) for the
 * organization named, for Settings to post to GitHub from the person's own
 * browser, as the reader App's is. Refused once one exists, and on a hub
 * that leases no proof's steps.
 */
export async function POST(req: Request) {
  if (!(await leasesProofSteps())) return NextResponse.json({ error: "This hub leases no proof's steps, so it has no use for a fixture writer App." }, { status: 409 });
  if (await readFixtureWriterReady()) return NextResponse.json({ error: "afk already has its fixture writer App." }, { status: 409 });
  const body = (await req.json().catch(() => ({}))) as { origin?: string; organization?: string };
  const origin = typeof body.origin === "string" && /^https?:\/\/[^/]+$/.test(body.origin) ? body.origin : null;
  if (!origin) return NextResponse.json({ error: "Say which origin GitHub should send the browser back to." }, { status: 400 });
  const org = typeof body.organization === "string" ? body.organization.trim() : "";
  if (!isOrgLogin(org)) return NextResponse.json({ error: "Name the GitHub organization by its login: letters, digits and single hyphens." }, { status: 400 });
  return NextResponse.json({
    action: fixtureWriterAction(org, newManifestState()),
    manifest: JSON.stringify(fixtureWriterManifest(origin, org)),
  });
}
