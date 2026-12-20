import { createHash } from "node:crypto";
import type { Check, ChecksFile } from "../checks";
import { isLockfile } from "../landing-findings";
import { log } from "../log";
import { pathMatcher } from "../path-match";
import { git } from "../run-command";
import { askCell } from "./coordinator";
import type { CheckKeep, CheckReuse, CheckWarm } from "./types";

/**
 * What a cell keeps of a check's setup (AFK-4099), as the hub asks for it:
 * the file's `keep:` paths, under inputs read from the candidate's tree —
 * every lockfile the lander recognises, by blob, and setup's commands, env
 * and image — so a copy is reused only where setup would have made the same.
 * The cell adds the client it verified and the digest of setup's image to
 * the key, and holds what a landing's check stages until {@link settleKeeps}
 * says whether that landing landed.
 */
export async function checkKeep(opts: {
  gitDir: string;
  sha: string;
  file: ChecksFile;
  setupImage: string;
  product: string;
  repo: string;
  /** The landing a check may stage for: a landing's own check, never a scheduled one's or a record run's. */
  landing: string | null;
}): Promise<CheckKeep | undefined> {
  if (opts.file.keep.length === 0 || opts.file.setup.length === 0) return undefined;
  const lockfiles = (await blobsOf(opts.gitDir, opts.sha)).filter((b) => isLockfile(b.path)).map((b) => `${b.path} ${b.blob}`);
  return {
    product: opts.product,
    repo: opts.repo,
    paths: opts.file.keep,
    inputs: keepInputs({ lockfiles, setup: opts.file.setup, env: opts.file.env, image: opts.setupImage, paths: opts.file.keep }),
    ...(opts.landing ? { landing: opts.landing } : {}),
  };
}

/** The hash of what setup's work depends on, as {@link checkKeep} reads it. */
export function keepInputs(i: { lockfiles: string[]; setup: string[]; env: Record<string, string>; image: string; paths: string[] }): string {
  const env = Object.fromEntries(Object.entries(i.env).sort(([a], [b]) => a.localeCompare(b)));
  return createHash("sha256").update(JSON.stringify({ lockfiles: i.lockfiles, setup: i.setup, env, image: i.image, paths: i.paths })).digest("hex");
}

/**
 * What a landing's check starts from warm (AFK-13247), as the hub asks for
 * it: `warm:`'s paths, under inputs read from the candidate's tree, so a
 * copy is restored only where the same command, image and env, the same
 * setup and the same lockfiles made it. A pod's copy is its members': each
 * that declares `warm:`, by name, command and env, its paths in one copy.
 * Only a landing's own run is named one, since what it sends back is kept
 * only once that landing lands; every other run starts cold.
 */
export async function checkWarm(opts: {
  gitDir: string;
  sha: string;
  file: ChecksFile;
  /** The check its pod runs: a pod's own, for its members. */
  check: Check;
  /** The checks it runs: a pod's members, or the check alone. */
  members: Check[];
  image: string;
  product: string;
  repo: string;
  landing: string | null;
}): Promise<CheckWarm | undefined> {
  const paths = opts.check.warm ?? [];
  if (!opts.landing || paths.length === 0) return undefined;
  const lockfiles = (await blobsOf(opts.gitDir, opts.sha)).filter((b) => isLockfile(b.path)).map((b) => `${b.path} ${b.blob}`);
  const members = opts.members.filter((m) => (m.warm ?? []).length > 0).map((m) => ({ name: m.declared ?? m.name, run: m.run, env: sorted(m.env), warm: m.warm }));
  const inputs = createHash("sha256")
    .update(JSON.stringify({ check: opts.check.name, members, image: opts.image, env: sorted(opts.file.env), setup: opts.file.setup, setupImage: opts.file.image ?? opts.image, lockfiles, paths }))
    .digest("hex");
  return { product: opts.product, repo: opts.repo, check: opts.check.name, paths, inputs, landing: opts.landing };
}

/** Every file of a commit's tree, by path and blob, sorted by path. */
async function blobsOf(gitDir: string, sha: string): Promise<{ path: string; blob: string }[]> {
  const listed = await git(["ls-tree", "-r", "--full-tree", sha], gitDir);
  return listed
    .split("\n")
    .map((l) => /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ path: m[2], blob: m[1] }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * A keyed check's reuse (AFK-4128): the hash of everything its output is
 * made from, as read from the candidate's tree. Its own command, env, image
 * and services; setup's commands, env and image and every lockfile, whether
 * or not setup's install is kept; its keep paths; the blob of each file its
 * key's globs match; and each need's inputs the same way, since a need's
 * output feeds it. Undefined for a check that declares no key.
 */
export async function checkReuse(opts: {
  gitDir: string;
  sha: string;
  file: ChecksFile;
  checks: Check[];
  check: Check;
  /** The landing whose run may publish it: a landing's own check, never a scan's. */
  landing: string | null;
  /** The candidate's commit, which a later reuse names. */
  from: string;
}): Promise<CheckReuse | undefined> {
  if (!opts.check.key || opts.check.keep.length === 0) return undefined;
  const blobs = await blobsOf(opts.gitDir, opts.sha);
  const lockfiles = blobs.filter((b) => isLockfile(b.path)).map((b) => `${b.path} ${b.blob}`);
  const byName = new Map(opts.checks.map((c) => [c.name, c]));
  const inputsOf = (c: Check, on: string[]): string => {
    if (on.includes(c.name)) throw new Error(`checks.${c.name} needs itself through ${on.join(", ")}`);
    const matches = pathMatcher(c.key ?? []);
    const files = c.key ? blobs.filter((b) => matches(b.path)).map((b) => `${b.path} ${b.blob}`) : [];
    const needs = c.needs.map((n) => {
      const need = byName.get(n);
      if (!need?.key) throw new Error(`checks.${c.name}'s need ${n} declares no key`);
      return [n, inputsOf(need, [...on, c.name])];
    });
    return createHash("sha256")
      .update(
        JSON.stringify({
          check: c.name,
          run: c.run,
          env: sorted({ ...opts.file.env, ...c.env }),
          image: c.image,
          build: c.build,
          services: c.services,
          setup: opts.file.setup,
          setupImage: opts.file.image ?? c.image,
          lockfiles,
          keep: c.keep,
          files,
          needs,
          // The CPU it ran on (AFK-6471), only where it names one, so a key naming none is as it was.
          ...(c.arch ? { arch: c.arch } : {}),
        }),
      )
      .digest("hex");
  };
  return { inputs: inputsOf(opts.check, []), from: opts.from, ...(opts.landing ? { landing: opts.landing } : {}) };
}

const sorted = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)));

/** The cells, and the clients in them, where a landing's checks staged a copy: settled once the landing ends. */
const staged = new Map<string, Set<string>>();

/** A landing's check staged a copy in this cell, for this client. */
export function noteStaged(landingId: string, cellId: string, clientId: string): void {
  const at = staged.get(landingId) ?? new Set<string>();
  at.add(JSON.stringify([cellId, clientId]));
  staged.set(landingId, at);
}

/**
 * Publish what a landing's checks staged once it has landed, or discard it
 * where it ended any other way. A hub that restarts before then forgets
 * it, and the cell lets it go once nobody settles it.
 */
export async function settleKeeps(landingId: string, landed: boolean): Promise<void> {
  const at = staged.get(landingId);
  if (!at) return;
  staged.delete(landingId);
  for (const k of at) {
    const [cellId, clientId] = JSON.parse(k) as [string, string];
    await askCell(cellId, { action: "check-keep", args: { clientId, landing: landingId, publish: landed } }, 60_000).catch((e) =>
      log.warn("lander", `the copy a landing's check staged was not ${landed ? "published" : "discarded"} in its cell, which lets it go in time: ${(e as Error).message}`),
    );
  }
}

/** The landings whose staged copies aren't settled yet. */
export function stagedLandings(): string[] {
  return [...staged.keys()];
}
