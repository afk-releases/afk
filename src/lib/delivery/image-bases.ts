/**
 * The base a release image is built on (AFK-12416), whose layers the
 * release-image scan passes over: the image its provenance names a build as
 * taking, by digest, whose layers lead the platform's own. Its layers are
 * public where its registry serves them, and hold nothing of afk's.
 */

import { createHash } from "node:crypto";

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

/**
 * How many of `layers` lead with a base's, and which base: the longest of
 * those `bases` reads. `unread` says why each base that couldn't be read
 * wasn't, so the scan's log names it.
 */
export async function baseOf(layers: string[], provenance: unknown, platform: string, bases: BaseLayers): Promise<{ base: string | null; skipped: number; unread: string[] }> {
  let best = { base: null as string | null, skipped: 0 };
  const unread: string[] = [];
  for (const ref of basesOf(provenance)) {
    const theirs =
      (await bases(ref, platform).catch((e: unknown) => {
        unread.push(`${ref.registry}/${ref.repository}@${ref.digest.slice(0, 19)}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      })) ?? [];
    if (theirs.length <= best.skipped) continue;
    if (theirs.every((d, i) => layers[i] === d)) best = { base: `${ref.registry}/${ref.repository}@${ref.digest}`, skipped: theirs.length };
  }
  return { ...best, unread };
}


/** A request to a public registry, as `fetch` takes it; a test stands it in. */
type PublicFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/**
 * What the scan reaches a public registry by (AFK-13249). `timeoutMs` is
 * the most one request may take: nothing above the scan times it out, so a
 * registry that stalls would otherwise hold the copy's evaluation for good.
 * `max` is the most an answer may be: a base's index or manifest, or a
 * token, is a few KB, and one past it is no registry's answer to read whole.
 */
export const baseDeps: { fetch: PublicFetch; timeoutMs: number; max: number } = { fetch: (url, init) => fetch(url, init), timeoutMs: 30_000, max: 4 << 20 };

/** The host a registry's name answers at, where it isn't the name itself. */
const HOSTS: Record<string, string> = { "docker.io": "registry-1.docker.io" };

/** One request, within `baseDeps`' time and size, its body read whole. */
async function bounded(url: string, headers: Record<string, string>): Promise<{ status: number; headers: Headers; body: Buffer }> {
  const r = await baseDeps.fetch(url, { headers, signal: AbortSignal.timeout(baseDeps.timeoutMs) });
  const parts: Buffer[] = [];
  let size = 0;
  for await (const c of (r.body ?? []) as AsyncIterable<Uint8Array>) {
    size += c.length;
    if (size > baseDeps.max) throw new Error(`${new URL(url).host} answered more than ${baseDeps.max} bytes`);
    parts.push(Buffer.from(c));
  }
  return { status: r.status, headers: r.headers, body: Buffer.concat(parts) };
}

/** Whether an index's entry is for `platform`, as `linux/arm64` names the entry of `linux/arm64/v8` too. */
function onPlatform(p: { os?: string; architecture?: string; variant?: string } | undefined, platform: string): boolean {
  const name = [p?.os, p?.architecture, p?.variant].filter(Boolean).join("/");
  if (name === platform) return true;
  return name.startsWith(`${platform}/`);
}

/** A base's layers on one platform, from its index or manifest as `get` reads it by digest. */
async function layersOf(get: (digest: string) => Promise<Buffer>, digest: string, platform: string): Promise<string[] | null> {
  const m = JSON.parse((await get(digest)).toString("utf8")) as { manifests?: { digest: string; platform?: { os?: string; architecture?: string; variant?: string } }[]; layers?: { digest: string }[] };
  if (!m.manifests) return (m.layers ?? []).map((l) => l.digest);
  const one = m.manifests.find((d) => onPlatform(d.platform, platform));
  return one ? await layersOf(get, one.digest, platform) : null;
}

/**
 * Each base read from its public registry with the anonymous token its 401
 * names (AFK-13249): the hub's Zot, which the scan reads a release from,
 * mirrors no registry. Each manifest and token is asked for once a scan,
 * however many images and platforms name it, so Docker Hub's anonymous
 * pulls stay few, and a manifest counts only where its bytes hash to the
 * digest asked for, since its layers are passed over unread.
 */
export function publicBases(accept: string): BaseLayers {
  const manifests = new Map<string, Promise<Buffer>>();
  const tokens = new Map<string, Promise<string | undefined>>();
  const token = (challenge: string) => {
    if (!tokens.has(challenge)) {
      const p = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
      tokens.set(
        challenge,
        bounded(`${p.realm}?service=${encodeURIComponent(p.service ?? "")}&scope=${encodeURIComponent(p.scope ?? "")}`, {}).then((r) => {
          if (r.status !== 200) throw new Error(`${new URL(p.realm).host} answered ${r.status} for an anonymous token`);
          const t = JSON.parse(r.body.toString("utf8")) as { token?: string; access_token?: string };
          return t.token ?? t.access_token;
        }),
      );
    }
    return tokens.get(challenge)!;
  };
  const manifest = async (b: BaseRef, digest: string): Promise<Buffer> => {
    const url = `https://${HOSTS[b.registry] ?? b.registry}/v2/${b.repository}/manifests/${digest}`;
    let r = await bounded(url, { Accept: accept });
    const challenge = r.headers.get("www-authenticate") ?? "";
    if (r.status === 401 && /^Bearer /i.test(challenge)) r = await bounded(url, { Accept: accept, Authorization: `Bearer ${await token(challenge)}` });
    if (r.status !== 200) throw new Error(`${b.registry} answered ${r.status} for ${b.repository}@${digest.slice(0, 19)}`);
    if (`sha256:${createHash("sha256").update(r.body).digest("hex")}` !== digest) throw new Error(`${b.registry} answered ${b.repository}@${digest.slice(0, 19)} with a manifest of another digest`);
    return r.body;
  };
  const get = (b: BaseRef) => (digest: string) => {
    const key = `${b.registry}/${b.repository}@${digest}`;
    if (!manifests.has(key)) manifests.set(key, manifest(b, digest));
    return manifests.get(key)!;
  };
  return (b, platform) => layersOf(get(b), b.digest, platform);
}
