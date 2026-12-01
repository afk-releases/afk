// The commit this build was made from: afk's delivery passes it as AFK_COMMIT_SHA, since Vercel leaves
// VERCEL_GIT_COMMIT_SHA empty on a build from uploaded files. The deployment answering tells two builds apart too.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ ok: true, commit: process.env.AFK_COMMIT_SHA || process.env.VERCEL_GIT_COMMIT_SHA || null, deployment: process.env.VERCEL_DEPLOYMENT_ID ?? null });
}
