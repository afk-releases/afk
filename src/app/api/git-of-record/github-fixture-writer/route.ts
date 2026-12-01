import { NextResponse } from "next/server";
import { fixtureWriterInstall, publicFixtureWriter, readFixtureWriterReady } from "@/lib/connections/github-fixture-writer";
import { leasesProofSteps } from "@/lib/gateway/fixture-writer";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

/**
 * afk's fixture writer App on GitHub (AFK-9602), for Settings › All
 * clients › Apps and integrations: whether this hub leases a proof's steps at all, the App without
 * its key, and whether it is installed on its owner, from a reading of
 * GitHub kept a few minutes (`refresh=1` reads again).
 */
export const GET = readRoute(async (req: Request) => {
  if (!(await leasesProofSteps())) return NextResponse.json({ leases: false });
  const app = await readFixtureWriterReady();
  if (!app) return NextResponse.json({ leases: true, app: null });
  const fresh = new URL(req.url).searchParams.get("refresh") === "1";
  const reading = await fixtureWriterInstall(app, { fresh });
  return NextResponse.json({
    leases: true,
    app: publicFixtureWriter(app),
    installed: reading.installed?.account ?? null,
    selection: reading.installed?.selection ?? null,
    installUrl: `${app.htmlUrl.replace(/\/+$/, "")}/installations/new`,
    readAt: reading.readAt,
    error: reading.error,
  });
});
