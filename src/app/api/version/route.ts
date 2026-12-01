import { NextResponse } from "next/server";
import { readRoute } from "@/lib/read-memo";

/**
 * Which build is this instance running? Answered by the version baked in at
 * build time (next.config.ts) — "dev" for a dev server, a git sha for a
 * release. A health wait polls it to confirm a new build is up.
 * `commit` is that sha without a tier's `tier-` prefix, so a health wait can
 * name this URL (AFK-2733); a build with no sha ("dev", "unknown") has none.
 */
export const GET = readRoute(async () => {
  const version = process.env.NEXT_PUBLIC_AFK_VERSION ?? "unknown";
  const commit = version.replace(/^tier-/, "");
  return NextResponse.json({
    version,
    ...(/^[0-9a-f]{7,40}$/.test(commit) ? { commit } : {}),
    pid: process.pid,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  });
});
