import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { CHART_PATH } from "./cells/chart-version";
import { removeTree } from "./remove-tree";
import { run } from "./run-command";

/** What a staging hub's build of its own release reads from its own image and environment (AFK-12618, `soak-build.ts`): the source it builds, the whole commit it names, the product whose cell builds it, and how long the board waits quiet first. */

/** The source the hub image carries, its own build context (images/hub/Dockerfile). */
const SOURCE = "/app/source.tgz";

/** The source archive a try builds: the hub image's own, or `AFK_SOAK_BUILD_SOURCE` where a copy's proof names a stand-in. */
export function sourceArchive(env: Record<string, string | undefined> = process.env): string {
  const v = env.AFK_SOAK_BUILD_SOURCE?.trim();
  return v && path.isAbsolute(v) ? v : SOURCE;
}
const CHART_YAML = `${CHART_PATH}/Chart.yaml`;
/** The fixture product's slug whose cell builds, where this board builds its release; null otherwise. */
export function soakBuildProduct(env: Record<string, string | undefined> = process.env): string | null {
  return slugOf(env.AFK_SOAK_BUILD);
}

/** The fixture product's slug whose cell runs afk's own setup, where this board runs it (AFK-14021, `soak-setup.ts`); null otherwise. */
export function soakSetupProduct(env: Record<string, string | undefined> = process.env): string | null {
  return slugOf(env.AFK_SOAK_SETUP);
}

function slugOf(raw: string | undefined): string | null {
  const v = raw?.trim();
  return v && /^[a-z0-9][a-z0-9-]*$/.test(v) ? v : null;
}

/**
 * The whole commit the board runs, which the cell's build names: the hub
 * image's `AFK_BUILD_COMMIT`, where it is 40 hex and the version the server
 * reports starts it; null otherwise, as on an image built before it.
 */
export function buildCommit(version: string | null, env: Record<string, string | undefined> = process.env): string | null {
  const v = env.AFK_BUILD_COMMIT?.trim() ?? "";
  return version && /^[0-9a-f]{40}$/.test(v) && v.startsWith(version) ? v : null;
}

export function quietMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number.parseInt(env.AFK_SOAK_BUILD_QUIET_MIN ?? "", 10);
  return (Number.isFinite(n) && n >= 0 ? n : 10) * 60_000;
}

async function git(gitDir: string, args: string[], env?: Record<string, string>): Promise<string> {
  const r = await run("git", args, gitDir, env);
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * The source the hub image carries as a tree in a repo of the board's own,
 * which the cell is offered as a release's stamped tree is: the image's
 * build context was that tree, its chart already stamped.
 */
export async function sourceTree(archive: string, dir: string): Promise<{ gitDir: string; tree: string; chartYaml: string }> {
  const work = path.join(/*turbopackIgnore: true*/ dir, "work");
  const gitDir = path.join(/*turbopackIgnore: true*/ dir, "git");
  await removeTree(dir);
  await mkdir(work, { recursive: true });
  const untar = await run("tar", ["-xzf", archive, "-C", work], dir);
  if (!untar.ok) throw new Error(`the hub image's source couldn't be unpacked: ${untar.stderr}`);
  await run("git", ["init", "-q", "--bare", gitDir], dir);
  const env = { GIT_DIR: gitDir, GIT_WORK_TREE: work, GIT_INDEX_FILE: path.join(/*turbopackIgnore: true*/ dir, "index") };
  await git(dir, ["add", "-A", "--force", "."], env);
  const tree = await git(dir, ["write-tree"], env);
  const chartYaml = await readFile(path.join(/*turbopackIgnore: true*/ work, CHART_YAML), "utf8");
  await removeTree(work);
  return { gitDir, tree, chartYaml };
}
