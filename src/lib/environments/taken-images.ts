import type { ReleaseBuild } from "../domain/delivery-chains";
import { inputsOf, runnerInputs } from "../agent-images/build";
import { dockerfileSources } from "../agent-images/devcontainer";
import { run } from "../delivery/exec";
import path from "node:path";

/**
 * What a copy of an afk branch on a hub takes from a built release, and
 * what it builds (AFK-4395, decision 10 of AFK-4352's plan, Verification
 * standard rule 1.2): an image is taken only where its inputs are the same
 * at the release's commit as at the branch's head, so the taken image's
 * code is the branch's and the proof stands as if every image were built.
 *
 * Inputs are git object ids, as `inputsOf` keys an image and `runnerInputs`
 * the runner (AFK-792): the files its Dockerfile copies, the Dockerfile and
 * its dockerignore. The hub's context is the whole repo and its build names
 * its commit, so every branch builds it; the runner and the default
 * toolchain are what a branch takes. The default isn't in
 * `.afk/environment.yaml`, so a copy never builds it: where its inputs
 * differ, the copy's slim cell runs the installation's toolchain, and the
 * answer says the branch's default isn't what it runs.
 *
 * The release is the one built at the branch's base (its merge-base with
 * main), where there is one; otherwise the built release main carries
 * that leaves the most images the same, the newest of those. Either only
 * while the cell's Zot keeps it by a tag (the newest few to publish), so a
 * copy's pod made again can still pull what it runs. Never a match
 * of the branch's own commits against a release it isn't based on: every
 * comparison is of the whole inputs at the two commits.
 *
 * Every digest a copy names under `release/` is a release row's, never one
 * the Do gave. This module sits below its callers (`deploy.ts`,
 * `cells/release.ts`) and imports neither.
 */

/** The release images a copy runs, by the names `.afk/environment.yaml` and the release give them. */
export const COPY_IMAGES = ["hub", "runner", "default"] as const;
export type CopyImage = (typeof COPY_IMAGES)[number];

/** Where each is built from, as `releaseImages` (`cells/release.ts`) builds it; a test holds the two the same. */
export const COPY_IMAGE_SOURCES: Record<Exclude<CopyImage, "runner">, { dockerfile: string; context: string }> = {
  hub: { dockerfile: "images/hub/Dockerfile", context: "." },
  default: { dockerfile: "images/default/Dockerfile", context: "images/default" },
};

/** One image of a release, by its row's digest under `release/`. */
export interface TakenImage {
  ref: string;
  repository: string;
  digest: string;
  tag: string;
}

/** The toolchain a copy's slim cell runs from a release, as its `cells-toolchain-*` values take it. */
export interface ReleaseToolchain {
  image: string;
  uid: number;
  gid: number;
  path: string;
}

/**
 * A numeric, non-root `uid:gid`, as an image's config `User` names it
 * (AFK-4392); null for any other (a name, root, a uid alone, empty), which
 * a pod's `runAsUser` can't take.
 */
export function runsAsIds(user: string): { uid: number; gid: number } | null {
  const m = /^(\d{1,10}):(\d{1,10})$/.exec(user.trim());
  if (!m) return null;
  const uid = Number(m[1]);
  const gid = Number(m[2]);
  if (uid === 0 || gid === 0 || uid > 2 ** 31 - 1 || gid > 2 ** 31 - 1) return null;
  return { uid, gid };
}

/** A release row's image by digest under `release/<name>`, or why it can't be named. */
export function rowImage(row: ReleaseBuild, name: string): TakenImage | { why: string } {
  const short = row.sha.slice(0, 7);
  const i = row.images[name];
  if (!i?.digest || !/^sha256:[0-9a-f]{64}$/.test(i.digest)) return { why: `afk ${short}'s release has no ${name} image` };
  if (!i.repository.endsWith(`/release/${name}`)) return { why: `afk ${short}'s ${name} image isn't under release/` };
  return { ref: `${i.repository}@${i.digest}`, repository: i.repository, digest: i.digest, tag: i.tag };
}

/** The default toolchain a release's row records (AFK-4392), or why a slim cell can't run it. */
export function rowToolchain(row: ReleaseBuild): ReleaseToolchain | { why: string } {
  const short = row.sha.slice(0, 7);
  const image = rowImage(row, "default");
  if ("why" in image) return image;
  const config = row.images.default.config;
  if (!config) return { why: `afk ${short}'s release doesn't record what its default image runs as` };
  const ids = runsAsIds(config.user);
  if (!ids) return { why: `afk ${short}'s default image runs as ${config.user ? `"${config.user}"` : "no user"}, not a numeric uid:gid other than root` };
  if (!config.path || !/^[A-Za-z0-9_./:-]{1,1000}$/.test(config.path)) return { why: `afk ${short}'s default image names no PATH` };
  return { image: image.ref, ...ids, path: config.path };
}

/** The repo paths an image's Dockerfile reads at `rev`: the Dockerfile, its dockerignores, and its COPY sources or the whole context. */
async function dockerfilePathsAt(gitDir: string, rev: string, dockerfile: string, context: string): Promise<string[]> {
  const text = await run("git", ["show", `${rev}:${dockerfile}`], { cwd: gitDir });
  const sources = text.ok ? dockerfileSources(text.stdout) : null;
  const ignore = context === "." ? ".dockerignore" : `${context}/.dockerignore`;
  return [dockerfile, `${dockerfile}.dockerignore`, ignore, ...(sources ? sources.map((s) => path.normalize(path.join(/*turbopackIgnore: true*/ context, s))) : [context])];
}

/** Each copy image's inputs at `rev` of the git directory `gitDir`: what decides whether a release's image may stand in for a branch's. */
export async function copyImageInputs(gitDir: string, rev: string): Promise<Record<CopyImage, string>> {
  const at = async (name: Exclude<CopyImage, "runner">, extra: string[] = []) => {
    const s = COPY_IMAGE_SOURCES[name];
    return inputsOf(gitDir, await dockerfilePathsAt(gitDir, rev, s.dockerfile, s.context), [name, ...extra], rev);
  };
  // The hub's build stamps its commit (`AFK_BUILD_VERSION`), so a hub at another commit is never the same.
  const commit = (await run("git", ["rev-parse", `${rev}^{commit}`], { cwd: gitDir })).stdout.trim() || rev;
  return { hub: await at("hub", [`commit=${commit}`]), runner: await runnerInputs(gitDir, rev), default: await at("default") };
}

/** What a copy of a branch's head takes from a release, and why it builds or leaves the rest. */
export interface TakenFrom {
  release: ReleaseBuild;
  /** How it was chosen: the release at the branch's base, or one main carries. */
  chosen: "base" | "main";
  /** Each image taken, by the row's digest. */
  taken: Partial<Record<CopyImage, TakenImage>>;
  /** The default toolchain's values, where default is taken. */
  toolchain: ReleaseToolchain | null;
  /** Each image not taken, and why. */
  notTaken: Partial<Record<CopyImage, string>>;
}

/** The reads {@link releaseToTakeFrom} makes, a test's to give. */
export interface TakeWorld {
  /** The branch head's merge-base with main, or null where there is none. */
  base: () => Promise<string | null>;
  /** The release row of a commit. */
  row: (sha: string) => Promise<ReleaseBuild | null>;
  /** The releases built in the cell serving the product that its Zot keeps, newest first (AFK-8983): its newest {@link CELL_KEPT_RELEASES} by when each ended. */
  built: () => Promise<ReleaseBuild[]>;
  /** Whether main carries a commit. */
  carried: (sha: string) => Promise<boolean>;
  /** The cell serving the product now: only a release built there is taken. */
  cellId: () => Promise<string | null>;
  /** Each copy image's inputs at a commit. */
  inputs: (rev: string) => Promise<Record<CopyImage, string>>;
  /** The commits whose release the cell's Zot keeps by a tag (`keptReleases`): only those are taken from, since a pod made again can't pull a pruned digest. */
  kept: () => Promise<KeptReleases>;
}

/**
 * How many releases tagged `_built-` the cell's Zot keeps: the afk-cell
 * chart's `zot.keepReleases` (deploy/cell/chart/values.yaml, which its
 * templates/zot.yaml reads with no default of its own), which a hub can't read.
 * A copy a test pins (taken-images.test.ts reads both), so a change to
 * either side fails the suite. A cell whose own values set it below the
 * chart's would let a copy take a release Zot has pruned.
 */
export const CELL_KEPT_RELEASES = 3;

/**
 * The release images a copy of afk runs on a hub (AFK-1842, AFK-4392), by
 * the names `.afk/environment.yaml` gives them: the train already builds the
 * commit's hub and runner, and a second Next build in the cell's one
 * BuildKit ran the cell's node out of memory.
 */
export const RELEASE_RUN_IMAGES = ["hub", "runner"] as const;

/** The commits whose release the cell's Zot keeps whole, by `_built-` (AFK-8983). */
export type KeptReleases = Set<string>;

/** The commits of the newest {@link CELL_KEPT_RELEASES} releases to publish in the cell, which its Zot keeps. */
export function keptReleases(built: ReleaseBuild[], cellId: string | null): KeptReleases {
  return new Set(
    built
      .filter((r) => r.state === "built" && r.cellId === cellId)
      .sort((a, b) => (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt))
      .slice(0, CELL_KEPT_RELEASES)
      .map((r) => r.sha),
  );
}

function usable(row: ReleaseBuild | null, cellId: string | null, kept: KeptReleases): row is ReleaseBuild {
  return !!row && row.state === "built" && row.cellId === cellId && kept.has(row.sha);
}

/** What one release gives a branch's head whose inputs are `head`. */
async function against(row: ReleaseBuild, head: Record<CopyImage, string>, inputs: TakeWorld["inputs"], chosen: TakenFrom["chosen"]): Promise<TakenFrom> {
  const at = await inputs(row.sha);
  const short = row.sha.slice(0, 7);
  const taken: TakenFrom["taken"] = {};
  const notTaken: TakenFrom["notTaken"] = {};
  let toolchain: ReleaseToolchain | null = null;
  for (const name of COPY_IMAGES) {
    if (head[name] !== at[name]) {
      notTaken[name] = name === "hub" ? "built from the branch, whose hub differs from every release's" : `its inputs differ from afk ${short}'s`;
      continue;
    }
    const image = rowImage(row, name);
    if ("why" in image) {
      notTaken[name] = image.why;
      continue;
    }
    if (name === "default") {
      const t = rowToolchain(row);
      if ("why" in t) {
        notTaken[name] = t.why;
        continue;
      }
      toolchain = t;
    }
    taken[name] = image;
  }
  return { release: row, chosen, taken, toolchain, notTaken };
}

/**
 * The release a copy of a branch at `head` takes images from, and which:
 * the release built at the branch's base where there is one, else the
 * built release main carries that gives the most, newest first on a tie.
 * Null where no built release in the cell gives it anything.
 */
export async function releaseToTakeFrom(head: string, world: TakeWorld): Promise<TakenFrom | null> {
  const headInputs = await world.inputs(head);
  const cellId = await world.cellId();
  const kept = await world.kept();
  const base = await world.base();
  const baseRow = base ? await world.row(base) : null;
  if (usable(baseRow, cellId, kept)) {
    const t = await against(baseRow, headInputs, world.inputs, "base");
    if (Object.keys(t.taken).length > 0) return t;
  }
  let best: TakenFrom | null = null;
  for (const row of await world.built()) {
    if (!usable(row, cellId, kept) || row.sha === baseRow?.sha) continue;
    if (!(await world.carried(row.sha))) continue;
    const t = await against(row, headInputs, world.inputs, "main");
    if (Object.keys(t.taken).length > Object.keys(best?.taken ?? {}).length) best = t;
  }
  return best;
}

/** The line a copy's deploy output ends with, naming each image built and each taken; {@link readTakenLine} reads it back for the tools' answers. */
export const TAKEN_MARK = "afk copy images:";

export interface ImagesAnswer {
  /** Each image built from the branch, by name: its pull reference. */
  built: Record<string, string>;
  /** Each image taken from a release, by name: its pull reference by the row's digest. */
  taken: Record<string, string>;
  /** The release taken from: its commit, and how it was chosen. */
  release?: { sha: string; chosen: "base" | "main" | "commit" };
  /** Each image neither built nor taken, and why: a default whose inputs differ, which the installation's toolchain stands in for. */
  neither?: Record<string, string>;
}

export function takenLine(a: ImagesAnswer): string {
  return `${TAKEN_MARK} ${JSON.stringify(a)}`;
}

/** The last {@link takenLine} in a deploy's output, or null. */
export function readTakenLine(output: string | null | undefined): ImagesAnswer | null {
  const line = (output ?? "")
    .split("\n")
    .filter((l) => l.startsWith(TAKEN_MARK))
    .pop();
  if (!line) return null;
  try {
    const a = JSON.parse(line.slice(TAKEN_MARK.length)) as ImagesAnswer;
    return a && typeof a.built === "object" && typeof a.taken === "object" ? a : null;
  } catch {
    return null;
  }
}
