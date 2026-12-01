# afk's Vercel fixture

A minimal Next.js app that afk delivers to Vercel as a `vercel` target (ADR 0064's seventh kind). `/api/health` answers with the commit the build was made from, read from `AFK_COMMIT_SHA`, which afk's delivery passes at build and at runtime since Vercel leaves `VERCEL_GIT_COMMIT_SHA` empty on a build from uploaded files, and the deployment answering, read from `VERCEL_DEPLOYMENT_ID`.

`vercel.json` sets `git.deploymentEnabled: false`, so only afk's deliveries change what the project serves.
