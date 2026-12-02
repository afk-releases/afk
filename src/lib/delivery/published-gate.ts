import type { EvidenceItem } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { run, tool } from "./exec";
import { targetRepo } from "./target-repo";
import { valueAt } from "./values";
import { mirrorRef, PUBLISHED_FROM, publishedFrom } from "./published-from";

/**
 * The `published` gate (AFK-12419): a step that copies a released version
 * out of afk, such as a registry target's, waits until the product's
 * `publish` target has published the commit the version runs, so nothing
 * of a version reaches a public reader before its source does. A gate that
 * holds the step, never a refusal of the evaluation, since time meets it.
 *
 * A publication mirrors each commit of main's first-parent line with a
 * `Published-from: <sha>` trailer, the first one a root commit naming the
 * commit it was cut at (publish.ts), so the public commit of a commit is
 * the mirrored commit whose trailer names it exactly. A commit that went
 * public only inside a later one has none of its own, and its version stays
 * held while a later one goes.
 */

const short = (sha: string) => sha.slice(0, 7);

/** The repo whose commit a target's version is published as: a registry target's images' repo, any other's own. */
export function publishedRepo(target: Pick<DeliveryTarget, "spec">): string {
  return target.spec.kind === "registry" ? target.spec.images.repo : targetRepo(target);
}

/** The publish target the gate reads: the one it names, else the product's that publishes `repo`; null where there is none. */
export function publisherOf(targets: Pick<DeliveryTarget, "name" | "spec">[], repo: string, named?: string | null): Pick<DeliveryTarget, "name" | "spec"> | null {
  if (named) return targets.find((t) => t.name === named && t.spec.kind === "publish") ?? null;
  return targets.find((t) => t.spec.kind === "publish" && t.spec.repo === repo) ?? null;
}

/**
 * What git answered for good, kept across looks on globalThis, so every
 * bundle reads one (AFK-12419): the commit a full version names, which a
 * commit's files never change, and the public commit of a commit once it
 * is published, which a mirror that only moves forward never takes back.
 * A commit not published yet is read again after `NOT_YET_MS`.
 */
const held = globalThis as unknown as { __afkPublishedKept?: { named: Map<string, string | null>; published: Map<string, string>; notYet: Map<string, number> } };
const kept = (held.__afkPublishedKept ??= { named: new Map(), published: new Map(), notYet: new Map() });
const NOT_YET_MS = 60_000;
/**
 * The most answers either map keeps before it starts again, bounding the
 * server's memory against versions × publish targets: each answer is a key
 * of a path and two shas, about 200 bytes, so a full map is about 1 MB.
 * A Releases look reads the versions of the last month, a few hundred, so
 * 5,000 holds every look's answers many times over and is never reached in
 * use; read again past it, an answer costs one git call.
 */
const KEPT_MAX = 5_000;

function keep<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= KEPT_MAX) map.clear();
  map.set(key, value);
}

/** A failed `git show` that says the version has no such file: an answer, where a version the repo lacks isn't one. */
const noFile = (out: string) => /does not exist|exists on disk, but not in/.test(out);

/**
 * The commit of `repo` a target's version runs: the version itself where
 * it is a commit of `repo`, or the one the version's file names where a
 * registry target's images read it (`hub/release.json#commit`); null where
 * the version names none, or git couldn't say.
 */
export async function commitPublished(target: Pick<DeliveryTarget, "spec">, git: string, version: string): Promise<string | null> {
  if (target.spec.kind !== "registry") return targetRepo(target) === publishedRepo(target) ? version : null;
  const at = Object.values(target.spec.images.from)[0] ?? "";
  const key = `${git}:${at}:${version}`;
  if (kept.named.has(key)) return kept.named.get(key)!;
  const { sha, answered } = await namedAt(git, at, version);
  // Kept only where git answered of a whole commit, whose files never change.
  if (answered && FULL.test(version)) keep(kept.named, key, sha);
  return sha;
}

const FULL = /^[0-9a-f]{40}$/;

/** The whole commit `<file>#<dotted.path>` names at `version`, and whether git answered for good. */
async function namedAt(git: string, at: string, version: string): Promise<{ sha: string | null; answered: boolean }> {
  const [file, dotted] = at.split("#");
  const shown = await run(tool("git"), ["show", `${version}:${file}`], { cwd: git });
  if (!shown.ok) return { sha: null, answered: noFile(shown.out) };
  const value = valueAt(shown.stdout, dotted) ?? "";
  return { sha: FULL.test(value) ? value : null, answered: true };
}

/** The mirrored commit whose trailer names `sha` exactly, on the publish target's mirror in `repo`'s bare repo; null where none does. */
export async function publicCommitOf(slug: string, repo: string, publisher: string, sha: string): Promise<string | null> {
  const key = `${slug}:${repo}:${publisher}:${sha}`;
  const found = kept.published.get(key);
  if (found) return found;
  if (Date.now() - (kept.notYet.get(key) ?? 0) < NOT_YET_MS) return null;
  const pub = await mirrored(bareRepoPath(slug, repo), publisher, sha);
  if (pub) keep(kept.published, key, pub);
  else keep(kept.notYet, key, Date.now());
  return pub;
}

/** The mirrored commit naming `sha` in its own trailer, read by git; null where none does. */
async function mirrored(git: string, publisher: string, sha: string): Promise<string | null> {
  const r = await run(tool("git"), ["log", "-1", "--format=%H", "--fixed-strings", `--grep=${PUBLISHED_FROM}: ${sha}`, mirrorRef(publisher), "--"], { cwd: git });
  const found = r.ok ? r.stdout.trim() : "";
  if (!FULL.test(found)) return null;
  // --grep reads the whole message: the trailer it matched must be the commit's own.
  return (await publishedFrom(git, found)) === sha ? found : null;
}

/** The gate's line on the version: met once its commit is published, or where the product publishes the repo nowhere. */
export async function publishedEvidence(o: { product: Pick<Product, "slug">; target: Pick<DeliveryTarget, "spec">; targets: Pick<DeliveryTarget, "name" | "spec">[]; named?: string | null; git: string; version: string }): Promise<EvidenceItem> {
  const item = (label: string, met: boolean): EvidenceItem => ({ key: "published", label, met, overridable: true });
  const repo = publishedRepo(o.target);
  const publisher = publisherOf(o.targets, repo, o.named);
  if (!publisher) {
    if (o.named) return item(`published: ${o.named} is no longer a publish target, so what it published can't be read`, false);
    return item(`published: nothing of this product publishes ${repo}, so there is no publication to wait for`, true);
  }
  const sha = await commitPublished(o.target, o.git, o.version);
  if (!sha) return item(`published: ${short(o.version)} names no commit of ${repo}, so whether ${publisher.name} published it can't be read`, false);
  const pub = await publicCommitOf(o.product.slug, repo, publisher.name, sha);
  return pub ? item(`published: ${publisher.name} published ${repo} ${short(sha)} as ${short(pub)}`, true) : item(`published: ${publisher.name} hasn't published ${repo} ${short(sha)} yet`, false);
}
