import { run, tool } from "./exec";
import { allFull, keptGit } from "./git-kept";

/**
 * What of afk each helm install script reads at the pin (AFK-11016,
 * AFK-11046): from `job-sources.json`, a map of the script's path to the
 * files and directories it reads. A Job carries the set listed for its
 * script as `source.tgz`, and a pin move changes what a target delivers
 * where it changes a path of its script's set (`pinnedPaths` in
 * proposed-deliveries.ts). An entry no Job packs, such as the cell fence's,
 * which afk runs in its own process, says only the second. The list is
 * read from the source repo at the commit the pin names, never from the
 * hub's own build, since a hub on one afk installs another's pin, and a
 * rollback the reverse. deploy-pack.test.ts holds each Job's set within its
 * share of a pack, and job-sources.test.ts holds each set to what its
 * scripts reach and runs each Job's script from it. afk-deploy's
 * pack/check.py reads the list too, to name the largest set beside its own
 * half of the pack.
 *
 * The format is a wire across releases: every hub from AFK-11016 on parses
 * the list at every later pin, and a rollback an older one. So it stays a
 * map of script to path list, and a later addition goes under a key that
 * starts with `$`, which this parse passes over, never into an entry.
 */
export const JOB_SOURCES = "src/lib/delivery/job-sources.json";

/** A script's path to what it reads at the pin, which its Job carries. */
export type JobSources = Record<string, string[]>;

/**
 * The list's scripts no Job packs, each with why: their sets say only what
 * a pin move changes (`pinnedPaths`), so the pack's tests size and run only
 * the others (AFK-11046).
 */
export const NO_JOB_SCRIPTS: Record<string, string> = {
  "deploy/cell/install.sh": "no cell fence target applies by Job: afk runs each fence's install in its own process, from the source at the pin (helm.ts's execute)",
};

const PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/** The list's text as a map, or why it isn't one. */
export function parseJobSources(text: string): JobSources {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${JOB_SOURCES} isn't JSON: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${JOB_SOURCES} isn't a map of install scripts to the paths their Jobs carry`);
  const sources: JobSources = {};
  for (const [script, paths] of Object.entries(parsed)) {
    if (script.startsWith("$")) continue;
    if (!Array.isArray(paths) || !paths.length || !paths.every((p) => typeof p === "string" && PATH.test(p) && !p.split("/").includes("..")))
      throw new Error(`${JOB_SOURCES} gives ${script} ${JSON.stringify(paths)}, not a list of the repo's paths`);
    sources[script] = paths;
  }
  return sources;
}

/**
 * The list at `commit`, or null where that commit has none. Refused where
 * git can't read it or it can't be parsed, so no reader takes a broken
 * list for an absent one; `so` says what a failed read stops. The Job's
 * pack, a landing's proposals and Versions all read it here, and at a full
 * commit through `keptGit`, so each answer is read once for good.
 */
export async function readJobSources(git: string, commit: string, so = ""): Promise<JobSources | null> {
  const at = commit.slice(0, 12);
  const read = (args: string[]) => (allFull(commit) ? keptGit(git, args) : run(tool("git"), args, { cwd: git }));
  const there = await read(["ls-tree", "--name-only", commit, "--", JOB_SOURCES]);
  if (!there.ok) throw new Error(`reading ${JOB_SOURCES} at ${at} failed${so}: ${there.out.slice(-300)}`);
  if (!there.stdout.trim()) return null;
  const shown = await read(["show", `${commit}:${JOB_SOURCES}`]);
  if (!shown.ok) throw new Error(`reading ${JOB_SOURCES} at ${at} failed${so}: ${shown.out.slice(-300)}`);
  return parseJobSources(shown.stdout);
}

/**
 * What a Job of `script` carries of the source repo at `commit`: the list's
 * entry for it, or, at a commit that has no list, the script's top
 * directory, as every Job carried before it. Refused where the list is
 * there but can't be read, or names nothing for the script, so no Job
 * carries part of what it reads.
 */
export async function jobSourcePaths(git: string, commit: string, script: string): Promise<{ paths: string[]; listed: boolean }> {
  const at = commit.slice(0, 12);
  const sources = await readJobSources(git, commit, `, so ${script}'s Job can't be packed`);
  if (!sources) return { paths: [script.split("/")[0]], listed: false };
  const paths = sources[script];
  if (!paths) throw new Error(`${JOB_SOURCES} at ${at} names nothing for ${script}, so its Job can't be packed: give it the paths it reads`);
  return { paths, listed: true };
}
