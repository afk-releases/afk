/**
 * The base a release image is built on (AFK-12416), whose layers the
 * release-image scan passes over: the image its provenance names a build as
 * taking, by digest, whose layers lead the platform's own. Its layers are
 * public where its registry serves them, and hold nothing of afk's.
 */

/** An image the provenance names a build as taking from, by digest. */
export interface BaseRef {
  registry: string;
  repository: string;
  digest: string;
}

/** A base's layer digests on one platform, or null where it can't be read. */
export type BaseLayers = (base: BaseRef, platform: string) => Promise<string[] | null>;

/**
 * The images a provenance names a build as taking, by digest: BuildKit's
 * `pkg:docker/<name>@<tag>?digest=…` in v1's `resolvedDependencies` (v0.2's
 * `materials`), the registry Docker Hub where the name has no host.
 */
export function basesOf(provenance: unknown): BaseRef[] {
  const pred = (provenance as { predicate?: Record<string, any> } | null)?.predicate ?? {};
  const deps: { uri?: string; digest?: { sha256?: string } }[] = pred.buildDefinition?.resolvedDependencies ?? pred.materials ?? [];
  return deps.flatMap((d) => {
    const m = /^pkg:docker\/([^@?]+)/.exec(d.uri ?? "");
    const digest = /[?&]digest=(sha256:[0-9a-f]{64})/.exec(d.uri ?? "")?.[1] ?? (d.digest?.sha256 ? `sha256:${d.digest.sha256}` : null);
    return m && digest ? [{ ...registryOf(decodeURIComponent(m[1])), digest }] : [];
  });
}

function registryOf(name: string): { registry: string; repository: string } {
  const [first, ...rest] = name.split("/");
  if (rest.length > 0 && /[.:]/.test(first)) return { registry: first, repository: rest.join("/") };
  return { registry: "docker.io", repository: rest.length > 0 ? name : `library/${name}` };
}

/** How many of `layers` lead with a base's, and which base: the longest of those `bases` reads. */
export async function baseOf(layers: string[], provenance: unknown, platform: string, bases: BaseLayers): Promise<{ base: string | null; skipped: number }> {
  let best = { base: null as string | null, skipped: 0 };
  for (const ref of basesOf(provenance)) {
    const theirs = (await bases(ref, platform).catch(() => null)) ?? [];
    if (theirs.length <= best.skipped) continue;
    if (theirs.every((d, i) => layers[i] === d)) best = { base: `${ref.registry}/${ref.repository}@${ref.digest}`, skipped: theirs.length };
  }
  return best;
}

