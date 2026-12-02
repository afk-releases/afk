import type { EvidenceItem } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { run, tool } from "./exec";
import { targetRepo } from "./target-repo";
import { valueAt } from "./values";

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

/** The trailer a mirrored commit names the commit of main it mirrors by: `PUBLISHED_FROM` in publish.ts. */
const PUBLISHED_FROM = "Published-from";

/** Where afk's bare repo keeps a publish target's mirror: `mirrorRef` in publish.ts. */
const mirrorRef = (target: string) => `refs/afk/published/${target}`;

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
 * The commit of `repo` a target's version runs: the version itself where
 * it is a commit of `repo`, or the one the version's file names where a
 * registry target's images read it (`hub/release.json#commit`); null where
 * the version names none.
 */
export async function commitPublished(target: Pick<DeliveryTarget, "spec">, git: string, version: string): Promise<string | null> {
  if (target.spec.kind !== "registry") return targetRepo(target) === publishedRepo(target) ? version : null;
  const at = Object.values(target.spec.images.from)[0];
  if (!at) return null;
  const [file, dotted] = at.split("#");
  const shown = await run(tool("git"), ["show", `${version}:${file}`], { cwd: git });
  const sha = shown.ok ? valueAt(shown.stdout, dotted) : null;
  return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** The mirrored commit whose trailer names `sha` exactly, on the publish target's mirror in `repo`'s bare repo; null where none does. */
export async function publicCommitOf(slug: string, repo: string, publisher: string, sha: string): Promise<string | null> {
  const r = await run(tool("git"), ["log", "-1", "--format=%H", "--fixed-strings", `--grep=${PUBLISHED_FROM}: ${sha}`, mirrorRef(publisher), "--"], { cwd: bareRepoPath(slug, repo) });
  const found = r.ok ? r.stdout.trim() : "";
  if (!/^[0-9a-f]{40}$/.test(found)) return null;
  // --grep reads the whole message: the trailer it matched must be the commit's own.
  const named = await run(tool("git"), ["log", "-1", `--format=%(trailers:key=${PUBLISHED_FROM},valueonly,separator=%x20)`, found], { cwd: bareRepoPath(slug, repo) });
  return named.ok && named.stdout.trim().split(/\s+/).includes(sha) ? found : null;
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
