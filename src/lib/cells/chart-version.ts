import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { removeTree } from "../remove-tree";
import { run } from "../run-command";

/**
 * afk-cell's version is the only thing that moves a cell (AFK-1636): a cell
 * upgrades only when its hub names a version other than the one it runs, and
 * the release train names a release's chart only where its version is newer
 * than the hub's. So every change to what the chart ships needs a new version.
 *
 * Nobody writes it (AFK-2563). Chart.yaml names `0.0.0-unstamped`, and the
 * chart is stamped where it is packaged: `0.3.<count>`, the count being the
 * commits on the packaged commit's first-parent history that touch the chart's
 * directory or a shipped file's directory, leaving out tests and fixtures
 * ({@link UNCOUNTED}), which nothing ships (AFK-6076): a commit that changes
 * only a test beside the agent would otherwise restart every cell's agent for
 * no change to it. A count over paths only rises while
 * what it counts never narrows, so every chart change gets a newer version
 * and two landings never meet on a version line. The minor is the
 * derivation's epoch: a change that could lower the count, such as moving the
 * chart, bumps it. An unstamped package sorts below every real version, so
 * the release train never names one.
 *
 * Two derivations agree, held by a test: deploy/cell/version.sh, which
 * package.sh and publish.sh run, and {@link stampedVersion}, which the hub
 * reads to stamp the tree a release build packages (`cells/release.ts`).
 */

export const CHART_PATH = "deploy/cell/chart";
export const CHART_YAML = `${CHART_PATH}/Chart.yaml`;
/** Chart.yaml's annotation naming the agent's source files, space-separated, whose directories the version counts. */
export const SHIPS_ANNOTATION = "afk.dev-squad.com/ships";
/** The version Chart.yaml names in the tree: never a real one. */
export const UNSTAMPED = "0.0.0-unstamped";
/** The derivation's epoch, the stamped version's major.minor. */
export const STAMP_EPOCH = "0.3";
/** What the count leaves out of the paths it reads, as git pathspecs: the agent's tests and fixtures, which no chart ships. */
export const UNCOUNTED = [":(exclude)*.test.ts", ":(exclude)*.fixture.ts"];

/** The `version:` a Chart.yaml's text names, or null. */
export function chartVersionOf(text: string): string | null {
  return /^version:\s*["']?([^\s"']+)/m.exec(text)?.[1] ?? null;
}

function parts(v: string): number[] {
  return v.split(/[.+-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
}

/** Semver's order over major.minor.patch, which is all afk-cell's versions use. */
export function compareVersions(a: string, b: string): number {
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** Chart.yaml's annotation naming the release image its agent.yaml runs the agent from, where the packager stamps it (AFK-4677). */
export const IMAGE_ANNOTATION = "afk.dev-squad.com/image";

/** The release image a Chart.yaml's text says its packager stamps into `agentImage`, or null where it names none. */
export function agentImageOf(text: string): string | null {
  const named = parseDocument(text).getIn(["annotations", IMAGE_ANNOTATION]);
  return typeof named === "string" && /^[a-z0-9][a-z0-9._-]{0,62}$/.test(named.trim()) ? named.trim() : null;
}

/** The files a Chart.yaml's text says the chart ships of the tree: the agent's source, which its image carries. */
export function shippedFilesOf(text: string): string[] {
  const named = parseDocument(text).getIn(["annotations", SHIPS_ANNOTATION]);
  return typeof named === "string" ? named.split(/\s+/).filter(Boolean) : [];
}

/** What the count reads: the chart's directory and each shipped file's directory. */
export function countedPaths(files: readonly string[]): string[] {
  return [...new Set([CHART_PATH, ...files.map((f) => path.posix.dirname(f))])];
}

/** A Chart.yaml's text with its version set to `version`. */
export function stampChart(text: string, version: string): string {
  return text.replace(/^version:.*$/m, `version: ${version}`);
}

async function git(gitDir: string, args: string[], env?: Record<string, string>): Promise<string> {
  const r = await run("git", args, gitDir, env);
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout;
}

/**
 * afk-cell's stamped version at `sha`, the files it ships there and its
 * Chart.yaml as committed. Refuses a shallow repo, whose count would be a
 * lower number that looks real, and a commit with no chart.
 */
export async function stampedVersion(gitDir: string, sha: string): Promise<{ version: string; files: string[]; chartYaml: string }> {
  if ((await git(gitDir, ["rev-parse", "--is-shallow-repository"])) === "true") throw new Error(`${gitDir} is a shallow clone, so afk-cell's version can't be counted`);
  const chartYaml = await git(gitDir, ["show", `${sha}:${CHART_YAML}`]);
  const files = shippedFilesOf(chartYaml);
  const count = await git(gitDir, ["rev-list", "--first-parent", "--count", sha, "--", ...countedPaths(files), ...UNCOUNTED]);
  return { version: `${STAMP_EPOCH}.${Number.parseInt(count, 10)}`, files, chartYaml };
}

/**
 * The tree a release build packages (AFK-2563): `sha`'s, with Chart.yaml's
 * version stamped, so that every cell agent, whatever its own version,
 * packages the stamped chart from the tree it unpacks. `image` is the
 * release image the chart at `sha` has its packager stamp (AFK-4677), or
 * null. `files`, what the packager copies into the chart's files/, is
 * empty: the chart carries none of the agent's source, which runs from
 * that image (AFK-7337). Its new objects go into the repo unreferenced, for
 * gc to prune; the index is a temporary one outside it.
 */
export async function stampedTree(gitDir: string, sha: string): Promise<{ tree: string; version: string; files: string[]; image: string | null }> {
  const { version, chartYaml } = await stampedVersion(gitDir, sha);
  const image = agentImageOf(chartYaml);
  const work = await mkdtemp(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-stamp-"));
  try {
    const file = path.join(/*turbopackIgnore: true*/ work, "Chart.yaml");
    await writeFile(file, `${stampChart(chartYaml, version)}\n`);
    const env = { GIT_INDEX_FILE: path.join(/*turbopackIgnore: true*/ work, "index") };
    const blob = await git(gitDir, ["hash-object", "-w", file]);
    await git(gitDir, ["read-tree", `${sha}^{tree}`], env);
    await git(gitDir, ["update-index", "--cacheinfo", `100644,${blob},${CHART_YAML}`], env);
    return { tree: await git(gitDir, ["write-tree"], env), version, files: [], image };
  } finally {
    await removeTree(work);
  }
}

/** The `version:` Chart.yaml names at a commit, or null where it has no chart: written by hand before AFK-2563. */
export async function chartVersionAt(gitDir: string, commit: string): Promise<string | null> {
  const r = await run("git", ["show", `${commit}:${CHART_YAML}`], gitDir);
  return r.ok ? chartVersionOf(r.stdout) : null;
}
