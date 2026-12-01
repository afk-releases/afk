import { isReleaseVersion } from "./release-state";
import type { Store } from "./store";

/**
 * Which version this process is an install of (AFK-2376): its release's
 * version, or the commit a tier's or a scratch server's build names as
 * `tier-<commit>` (scripts/serve.sh, AFK-1235), which runs outside any
 * checkout. Null for a dev server, whose working directory's HEAD is no
 * install. `runningCommit` in `await-sweep.ts` reads it first.
 */
export function installedVersion(version: string | undefined = process.env.NEXT_PUBLIC_AFK_VERSION): string | null {
  if (isReleaseVersion(version)) return version;
  return /^tier-([0-9a-f]{7,40})$/.exec(version ?? "")?.[1] ?? null;
}

/**
 * Record this process's install, once, at boot: the first process to boot a
 * version writes its row, and a dev server writes none. Returns the version
 * it recorded, or null where it wrote nothing.
 */
export async function recordThisInstall(
  store: Pick<Store, "recordInstall">,
  version: string | undefined = process.env.NEXT_PUBLIC_AFK_VERSION,
  at: Date = new Date(),
): Promise<string | null> {
  const installed = installedVersion(version);
  if (!installed) return null;
  return (await store.recordInstall(installed, at)) ? installed : null;
}
