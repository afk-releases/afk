import { run, tool } from "./exec";

/**
 * How a publication names what it published (AFK-1652, AFK-12419): the
 * trailer each mirrored commit ends with and where afk's bare repo keeps a
 * publish target's mirror. publish.ts writes them, and the published gate
 * (published-gate.ts) reads them, so both read them here. A leaf, so the
 * gate's readers load nothing of publishing.
 */

/** The trailer each mirrored commit ends with, naming the commit of main it mirrors. */
export const PUBLISHED_FROM = "Published-from";

/** Where afk's bare repo keeps a publish target's mirror of main. */
export const mirrorRef = (target: string) => `refs/afk/published/${target}`;

/** The commit of main a mirrored commit names in its trailer, or null where it names none. */
export async function publishedFrom(gitDir: string, mirrored: string): Promise<string | null> {
  const r = await run(tool("git"), ["log", "-1", `--format=%(trailers:key=${PUBLISHED_FROM},valueonly,separator=%x20)`, mirrored], { cwd: gitDir });
  const sha = r.ok ? r.stdout.trim() : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}
