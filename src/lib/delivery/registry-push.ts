import { createHash } from "node:crypto";
import { type Manifest, type Outside, Registry, sha256 } from "./registry-client";
import { planOf, Refused, type Side, Zot } from "./zot-copy";

/**
 * A released version of afk copied to an outside OCI registry (AFK-12419):
 * what registry-copy.ts's execute runs through `runSpec` with
 * `registryCopyCommand`, in a process of its own
 * (scripts/registry-copy.mts), so no byte of it passes through the
 * server's thread. Like zot-copy.ts, which it reads the hub's Zot with, it
 * imports nothing of afk's store or delivery modules.
 *
 * The hub's Zot is reached through a `kubectl port-forward` under the
 * `from` target's own kubeconfig (`Zot`), and the outside registry over
 * HTTPS (registry-client.ts), signing in with the token the spec carries on
 * stdin. Nothing is changed on the way: each manifest goes up as its bytes
 * were read, so each artefact keeps the digest `hub` ran and the signature
 * over it. A tag is put only where the registry holds it at no digest or
 * at the same one: a tag held at another digest is refused, never moved.
 */

/** One artefact to copy: its repository in the hub's Zot, its digest, and where it goes with every tag it takes there. */
export interface OutArtefact {
  /** What the log calls it: `hub`, `hub's signature`. */
  name: string;
  /** Its repository in the hub's Zot: `afk/hub`. */
  from: string;
  digest: string;
  /** Its repository in the registry: `afk-releases/afk/hub`. */
  to: string;
  tags: string[];
}

/** The version index the server writes: its repository, its tags, and its manifest's, config's and layer's bytes, base64. */
export interface OutIndex {
  to: string;
  tags: string[];
  manifest: string;
  config: string;
  layer: string;
}

export const EMPTY_CONFIG = "application/vnd.oci.empty.v1+json";
export const MANIFEST = "application/vnd.oci.image.manifest.v1+json";

/** cosign's tag for a signature of `digest`: `sha256-<hex>.sig`, as release-signing.ts names it. */
export const sigTag = (digest: string) => `${digest.replace(":", "-")}.sig`;

/**
 * The most one PATCH of an upload carries: ghcr.io refuses a body over
 * 4 MiB with a 416, and OCI's distribution spec gives a registry no header
 * to name its maximum, so every registry gets ghcr's (AFK-13441). The hub's
 * Zot is read in ranges of the same size; a Zot copy (zot-copy.ts) keeps
 * its CHUNK.
 */
export const PATCH_MAX = 4 << 20;

/** A tag the registry holds at another digest: refused, never moved. */
export class Moved extends Refused {}

/** One copy under way: the hub's Zot, the registry, the log and the bytes moved so far. */
interface Copying {
  src: Zot;
  dst: Registry;
  log: (line: string) => void;
  moved: { bytes: number };
}

/** One blob of an artefact, moving from the hub's Zot into a repository of the registry. */
interface BlobMove {
  c: Copying;
  from: string;
  repo: string;
  digest: string;
  size: number;
}

/** A range of a blob read from the hub's Zot, held to the length asked; a blob it no longer holds is named. */
async function readRange(b: BlobMove, offset: number, end: number): Promise<Buffer> {
  const { src } = b.c;
  const r = await src.req(`get ${b.digest.slice(0, 19)} at ${offset}`, "GET", `/v2/${b.from}/blobs/${b.digest}`, { Range: `bytes=${offset}-${end}` }, undefined, PATCH_MAX + 1);
  if (r.status === 404) throw new Refused(`${src.side.name}'s Zot no longer holds ${b.from}@${b.digest}, which the release names`);
  const ranged = r.status === 206 || offset === 0;
  if (!ranged || r.status >= 300) throw new Refused(`${src.side.name}'s Zot answered ${r.status} to a range of ${b.digest.slice(0, 19)}`);
  if (r.body.length !== end - offset + 1) throw new Refused(`${src.side.name}'s Zot answered ${r.body.length} bytes for ${end - offset + 1} of ${b.digest.slice(0, 19)}`);
  return r.body;
}

/** One range sent into an upload: where the next goes. */
async function pushRange(b: BlobMove, loc: string, offset: number, data: Buffer): Promise<string> {
  const { dst } = b.c;
  const headers = { "Content-Type": "application/octet-stream", "Content-Range": `${offset}-${offset + data.length - 1}`, "Content-Length": String(data.length) };
  const p = await dst.req(b.repo, "PATCH", loc, { headers, body: data, push: true });
  if (p.status !== 202) throw new Refused(`${dst.o.host} refused ${b.digest.slice(0, 19)} at ${offset} (${p.status}): ${(await p.text()).slice(0, 300)}`);
  return dst.abs(p.headers.get("location") ?? loc);
}

/** A blob read in ranges and pushed as a chunked upload, at most PATCH_MAX in memory, its bytes hashed as they pass. */
async function uploadBlob(b: BlobMove): Promise<void> {
  let loc = await b.c.dst.startUpload(b.repo);
  const hash = createHash("sha256");
  for (let offset = 0; offset < b.size; ) {
    const data = await readRange(b, offset, Math.min(offset + PATCH_MAX, b.size) - 1);
    loc = await pushRange(b, loc, offset, data);
    hash.update(data);
    offset += data.length;
  }
  if (`sha256:${hash.digest("hex")}` !== b.digest) throw new Refused(`${b.digest.slice(0, 19)} read from ${b.c.src.side.name}'s Zot hashes to another digest`);
  await b.c.dst.finishUpload(b.repo, loc, b.digest);
}

/** One blob into the registry, unless it holds it; where a request drops, it starts again in a new upload, three times at most. */
async function copyBlob(b: BlobMove): Promise<void> {
  if (await b.c.dst.holds(b.repo, b.digest)) return;
  for (let attempt = 1; ; attempt++) {
    try {
      await uploadBlob(b);
      b.c.moved.bytes += b.size;
      b.c.log(`  ${b.digest.slice(0, 19)} ${b.size >> 20} MB copied to ${b.repo}`);
      return;
    } catch (e) {
      if (e instanceof Refused || attempt >= 3) throw e;
      b.c.log(`  ${b.digest.slice(0, 19)} into ${b.repo}: ${(e as Error).message}; the blob starts again`);
    }
  }
}

/** A tag put at a manifest, where the registry holds it at no digest; whether it was put. A tag held at another digest is refused. */
async function putTag(dst: Registry, at: { repo: string; tag: string }, m: Manifest): Promise<boolean> {
  const held = await dst.tagged(at.repo, at.tag);
  if (held === m.digest) return false;
  if (held) throw new Moved(`${dst.o.host}/${at.repo} already holds ${at.tag} at another digest`);
  await dst.putManifest(at.repo, at.tag, m);
  return true;
}

/** Each tag put at a manifest: the `<repo>:<tag>` of each it put. */
async function putTags(dst: Registry, repo: string, tags: string[], m: Manifest): Promise<string[]> {
  const put: string[] = [];
  for (const tag of tags) if (await putTag(dst, { repo, tag }, m)) put.push(`${repo}:${tag}`);
  return put;
}

/** Whether the registry holds every tag of an artefact at its digest already; a tag held at another digest is refused. */
async function heldAlready(dst: Registry, a: OutArtefact): Promise<boolean> {
  const at = await Promise.all(a.tags.map((t) => dst.tagged(a.to, t)));
  const other = a.tags.find((_t, i) => at[i] !== null && at[i] !== a.digest);
  if (other) throw new Moved(`${dst.o.host}/${a.to} already holds ${other} at another digest`);
  return at.every((d) => d === a.digest);
}

/** An artefact's blobs, its manifests children first, then its tags. */
async function moveArtefact(c: Copying, a: OutArtefact): Promise<string[]> {
  if (!c.src.reached) await c.src.up();
  const plan = await planOf(c.src, { from: a.from, digest: a.digest, to: a.to, tag: a.tags[0] });
  c.log(`• copying ${a.name}, ${a.from}@${a.digest.slice(0, 19)}, from ${c.src.side.name}'s Zot to ${c.dst.o.host}/${a.to}`);
  for (const [digest, size] of plan.blobs) await copyBlob({ c, from: a.from, repo: a.to, digest, size });
  for (const m of plan.manifests) await c.dst.putManifest(a.to, m.digest, m);
  const top = plan.manifests.at(-1)!;
  return putTags(c.dst, a.to, a.tags, { ...top, digest: a.digest });
}

/** One artefact copied, unless every tag is held at its digest already; a failure names the artefact. */
async function copyArtefact(c: Copying, a: OutArtefact): Promise<string[]> {
  if (await heldAlready(c.dst, a)) {
    c.log(`${c.dst.o.host}/${a.to} holds ${a.tags.join(", ")} at ${a.digest.slice(0, 19)} already`);
    return [];
  }
  try {
    return await moveArtefact(c, a);
  } catch (e) {
    if (e instanceof Moved) throw e;
    throw new Refused(`copying ${a.name} failed: ${(e as Error).message}`);
  }
}

/** The version index: its config and layer, then its manifest at each tag. */
async function putIndex(dst: Registry, ix: OutIndex): Promise<string[]> {
  const body = Buffer.from(ix.manifest, "base64");
  await dst.putBlob(ix.to, Buffer.from(ix.config, "base64"));
  await dst.putBlob(ix.to, Buffer.from(ix.layer, "base64"));
  return putTags(dst, ix.to, ix.tags, { body, type: MANIFEST, digest: sha256(body) });
}

/**
 * Copy each artefact from the hub's Zot to the registry, by digest and
 * unchanged, and tag it with each of its tags; then the version index.
 * Returns the tags it put.
 */
export async function copyOut(o: { source: Side; outside: Outside; artefacts: OutArtefact[]; index: OutIndex | null; log: (line: string) => void }): Promise<string[]> {
  const c: Copying = { src: new Zot(o.source, o.log), dst: new Registry(o.outside, false), log: o.log, moved: { bytes: 0 } };
  const put: string[] = [];
  try {
    for (const a of o.artefacts) put.push(...(await copyArtefact(c, a)));
    if (o.index) put.push(...(await putIndex(c.dst, o.index)));
    o.log(`✓ ${put.length} tag${put.length === 1 ? "" : "s"} put on ${o.outside.host}: ${(c.moved.bytes / 2 ** 20).toFixed(0)} MB of new blobs`);
    return put;
  } finally {
    c.src.down();
  }
}
