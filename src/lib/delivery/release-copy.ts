import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { getDeliveryTarget } from "../store/bound/deliveries";
import type { Product } from "../domain/products";
import type { DeliveryTarget, HelmTargetSpec } from "../domain/releases";
import { kubeAs } from "./exec";
import { runSpec, scriptCommand } from "./spec-run";
import { releaseFromProblem } from "./targets";
import { releaseJsonPath } from "./release-json";
import { signatureTag } from "../release-signing";
import { DIGEST, type ReleaseEntry, type Side, sideOf } from "./zot-copy";

export { type ReleaseEntry, type Side, sideOf };

/**
 * A hub's release copied from another hub's cluster (AFK-2146), for a helm
 * target whose `release.from` names that hub's target. A rehearsal hub on
 * EKS starts each proof with an empty Zot, and the cell that built the
 * release is in another cluster, so publish-release.py has nothing in reach
 * to copy from. Before the install script applies, afk copies each digest
 * the version's hub/release.json names that the target's hub Zot lacks from
 * where publish-release.py reads it for the source hub: the Zot of the cell
 * the release names (namespace afk-cell-<CELL_NAME>, at each entry's
 * `release/` path), which the release train builds every landing into,
 * where a hub's own Zot holds only the few releases delivered to it. It
 * runs in a child process of afk's own (`copyRelease`, AFK-9501), never on
 * the server's thread: each Zot through a `kubectl port-forward` to its
 * svc/zot under its own target's kubeconfig (`kubeAs`), the source's cell
 * as the source target, the target's hub Zot (namespace afk) as the target,
 * so no script ever holds both credentials. publish-release.py's apply then
 * finds every digest held and copies nothing. How it copies is zot-copy.ts's.
 */

const NAME = /^[a-z0-9]+([._/-][a-z0-9]+)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/** The entries of a release.json, refused as publish-release.py refuses one that isn't a release image: deploy/hub/release_entries.py, which release-copy.test.ts runs beside this on the same release.json. */
export function releaseEntries(rel: { images?: ReleaseEntry[]; chart?: ReleaseEntry | null }): ReleaseEntry[] {
  const named = [...(rel.images ?? []), ...(rel.chart ? [rel.chart] : [])];
  // A signature goes beside its artefact, at cosign's tag for that digest (AFK-1874).
  const entries = named.flatMap((e) => {
    const { signature, ...entry } = e;
    // A null signature is none, as release_entries.py reads JSON's null.
    if (signature === undefined || signature === null) return [entry];
    if (!DIGEST.test(String(signature)) || !DIGEST.test(String(e.digest))) throw new Error(`release.json names a signature that isn't a digest: ${JSON.stringify(e)}`);
    return [entry, { from: e.from, digest: signature, to: e.to, tag: signatureTag(e.digest) }];
  });
  for (const e of entries) {
    const ok =
      typeof e?.from === "string" && NAME.test(e.from) && e.from.startsWith("release/") && typeof e.to === "string" && NAME.test(e.to) && e.to.startsWith("afk/") && DIGEST.test(e.digest) && TAG.test(e.tag);
    if (!ok) throw new Error(`release.json names something that isn't a release image: ${JSON.stringify(e)}`);
  }
  return entries;
}

/** The copy's process's heap: it holds a manifest, a plan and one range at a time, and a range is a Buffer, off the heap. */
export const COPY_HEAP_MB = 128;

/**
 * How the server starts the copy's process: the hub image's bundle of
 * scripts/release-copy.mts beside the server (`seed/release-copy.mjs`), else
 * that script through tsx where the server runs from afk's tree, as a test
 * or a server of a Do's own does.
 */
export function copyCommand(cwd = process.cwd()): { command: string; args: string[] } {
  return scriptCommand({ name: "release-copy", what: "release copy", heapMb: COPY_HEAP_MB }, cwd);
}

/** What the server starts the copy's process by; a test stands it in. */
export const copyDeps = { command: copyCommand };

/**
 * Copy each entry the target's Zot doesn't hold at its tag from the
 * source's Zot, by digest, in a process of its own (AFK-9501): the server
 * starts scripts/release-copy.mts (`runSpec`), sends it the entries and
 * both sides on stdin, and reads back its log lines and the entries it
 * copied. Each side is a kubeconfig file's path and a context, as kubectl
 * reads them, so no credential passes but the files already written for
 * kubectl.
 */
export async function copyRelease(o: { entries: ReleaseEntry[]; source: Side; target: Side; log: (line: string) => void }): Promise<ReleaseEntry[]> {
  return await runSpec<ReleaseEntry[]>({ command: copyDeps.command(), spec: { entries: o.entries, source: o.source, target: o.target }, what: "release copy", done: "copied", log: o.log });
}

/** An installation's env file as publish-release.py reads one: KEY=value lines. */
async function envFile(file: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const line of (await readFile(/*turbopackIgnore: true*/ file, "utf8")).split("\n")) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)="?([^"#]*?)"?\s*(#.*)?$/.exec(line);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

/**
 * The cell whose Zot holds the release, as publish-release.py finds it: the
 * release's `cell`, a directory under the installation's cells/ beside the
 * hub's, whose cell.env names it and the context it is in. That must be the
 * source target's, since the source's credential is what reaches it.
 */
export async function releaseCell(hubDir: string, cell: unknown, sourceContext: string, from: string): Promise<{ name: string; namespace: string }> {
  if (typeof cell !== "string" || !NAME.test(cell) || cell.includes("/")) throw new Error(`release.json's cell isn't a cell's directory: ${JSON.stringify(cell)}`);
  const file = path.join(/*turbopackIgnore: true*/ hubDir, "..", "cells", cell, "cell.env");
  if (!(await there(file))) throw new Error(`the release was built in ${cell}, and the installation has no cells/${cell}/cell.env`);
  const env = await envFile(file);
  if (!env.CELL_NAME || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(env.CELL_NAME)) throw new Error(`cells/${cell}/cell.env names no CELL_NAME`);
  if (env.CELL_KUBE_CONTEXT !== sourceContext) {
    throw new Error(`the release was built in ${cell}, which isn't in ${from}'s cluster (${sourceContext}): release.from copies from a cell ${from}'s credential reaches`);
  }
  return { name: env.CELL_NAME, namespace: `afk-cell-${env.CELL_NAME}` };
}

/** The release.json a hub install's version names, in the delivered repo's checkout, or null where it has none. */
export async function releaseFile(dir: string, script: string): Promise<string | null> {
  const rel = releaseJsonPath(script);
  if (!rel) return null;
  const file = path.join(/*turbopackIgnore: true*/ dir, rel);
  return (await there(file)) ? file : null;
}

/** Whether a file of the delivered checkout is there, asked through `node:fs/promises`, since the checkout is on afk-home (AFK-14254). */
async function there(file: string): Promise<boolean> {
  return !!(await stat(/*turbopackIgnore: true*/ file).catch(() => null));
}

/**
 * For a target with `release.from`, the copy before its script applies:
 * the target's Zot reached through `targetEnv` (the kubeconfig its own
 * `kubeAs` wrote), and the source's through a `kubeAs` of its own, removed
 * before the script runs.
 */
export async function copyReleaseFrom(o: { product: Product; target: string; spec: HelmTargetSpec; targetEnv: Record<string, string>; dir: string; log: (line: string) => void }): Promise<void> {
  const from = o.spec.release?.from;
  if (!from) return;
  const file = await releaseFile(o.dir, o.spec.script);
  if (!file) {
    o.log(`the version names no release (no hub/release.json): nothing to copy from ${from}`);
    return;
  }
  const source: DeliveryTarget | null = await getDeliveryTarget(o.product.id, from);
  const problem = releaseFromProblem(o.target, o.spec, source ? [source] : []);
  if (problem) throw new Error(problem);
  const spec = source!.spec as HelmTargetSpec;
  const rel = JSON.parse(await readFile(/*turbopackIgnore: true*/ file, "utf8")) as Parameters<typeof releaseEntries>[0] & { cell?: unknown };
  const entries = releaseEntries(rel);
  const cell = await releaseCell(path.dirname(file), rel.cell, spec.context, from);
  await kubeAs({ ...spec, target: from }, (_k, sourceEnv) =>
    copyRelease({
      entries,
      source: sideOf(`${from}'s cell ${cell.name}`, cell.namespace, spec.context, sourceEnv),
      target: sideOf(`${o.target}'s hub`, "afk", o.spec.context, o.targetEnv),
      log: o.log,
    }),
  );
}
