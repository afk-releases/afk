import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as zlib from "node:zlib";
import { Readable, type Transform } from "node:stream";
import { attestationName, flatten, sbomOwn } from "./image-attestations";
import { baseOf, type BaseLayers } from "./image-bases";
import { passPackaged } from "./image-packages";
import { TarText, type TarCount } from "./tar-text";

/**
 * What one release's images carry, read into a directory for the public
 * guard (AFK-12416): what `scripts/image-scan.mts` does in a process of its
 * own, so no layer's byte passes through the server's thread, and imports
 * nothing of afk's store, so that script's bundle is this and Node alone.
 *
 * For each image, each platform its index names is read, with the
 * attestations beside it (BuildKit's attestation manifests, which name the
 * platform's manifest they attest), into the directory:
 *
 * - `<image>/<os>-<arch>/config`: the image config, its labels, environment
 *   and history among it, a line per field (`flatten`);
 * - `<image>/<os>-<arch>/provenance` and `.../sbom`: each attestation's
 *   statement, a line per field, the SBOM less its inventory (`sbomOwn`);
 * - `layers/<first 12 of the digest>/<path>`: each text file of each layer
 *   the image adds over its base, read once however many images hold it.
 *
 * A file a Debian package installed is passed over, as the package's,
 * public where Debian publishes it: each path the `.list` files under
 * `var/lib/dpkg/info/` of the platform's own layers name is taken out of
 * those layers once they are read, with debconf's cache of the packages'
 * templates, and counted (`packaged`).
 *
 * A base is the image whose layers lead the platform's own: each image the
 * provenance names it built from, by digest, is read through `bases`, and
 * the longest whose layers are the platform's first ones is the base. Its
 * layers are public already, where its registry serves them, and hold
 * nothing of afk's.
 */

/** One of a release's images, by its repository on the registry read and its index's digest. */
export interface ReleaseImage {
  name: string;
  repository: string;
  digest: string;
}

/** An image and one platform of it, as `linux/arm64`. */
export interface Holder {
  image: string;
  platform: string;
}

/** How the reader reaches the registry the release is on. */
export interface Registry {
  /** A manifest or small blob, whole; throws where it isn't 200. */
  get(path: string, accept?: string): Promise<Buffer>;
  /** A blob's bytes, in order, as many reads as it takes. */
  chunks(repository: string, digest: string, size: number): AsyncIterable<Buffer>;
}

/** What the reader found, for mapping each guard's finding back to an image. */
export interface ImageRead {
  /** Each layer read, by the directory under `layers/` it went to, and the images and platforms holding it. */
  layers: Record<string, { digest: string; holders: Holder[]; count: TarCount }>;
  /** Each image and platform read, and how many of its leading layers its base held. */
  platforms: (Holder & { dir: string; base: string | null; skipped: number; layers: number; attestations: string[]; packaged: number })[];
}

export const INDEX_TYPES = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
export const MANIFEST_TYPES = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
export const ACCEPT = [...INDEX_TYPES, ...MANIFEST_TYPES].join(",");

interface Descriptor {
  digest: string;
  size: number;
  mediaType?: string;
  platform?: { os?: string; architecture?: string; variant?: string };
  annotations?: Record<string, string>;
}

interface Manifest {
  manifests?: Descriptor[];
  config?: Descriptor;
  layers?: Descriptor[];
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ATTESTS = "vnd.docker.reference.digest";

const platformOf = (d: Descriptor) => [d.platform?.os, d.platform?.architecture, d.platform?.variant].filter(Boolean).join("/");
export const dirOf = (platform: string) => platform.replace(/\//g, "-");
export const layerDir = (digest: string) => digest.slice(7, 19);

async function manifestOf(reg: Registry, repo: string, digest: string): Promise<Manifest> {
  if (!DIGEST.test(digest)) throw new Error(`${repo} names a manifest that isn't a digest: ${JSON.stringify(digest)}`);
  return JSON.parse((await reg.get(`/v2/${repo}/manifests/${digest}`, ACCEPT)).toString("utf8")) as Manifest;
}

async function jsonBlob(reg: Registry, repo: string, digest: string): Promise<unknown> {
  if (!DIGEST.test(digest)) throw new Error(`${repo} names a blob that isn't a digest: ${JSON.stringify(digest)}`);
  return JSON.parse((await reg.get(`/v2/${repo}/blobs/${digest}`)).toString("utf8"));
}

/** Each attestation of one platform's manifest, written beside its config; returns the provenance statement, where there is one. */
async function readAttestations(reg: Registry, repo: string, att: Descriptor | undefined, dir: string): Promise<{ names: string[]; provenance: unknown }> {
  const out = { names: [] as string[], provenance: null as unknown };
  if (!att) return out;
  const m = await manifestOf(reg, repo, att.digest);
  for (const [i, layer] of (m.layers ?? []).entries()) {
    const statement = await jsonBlob(reg, repo, layer.digest);
    const name = attestationName(layer.annotations?.["in-toto.io/predicate-type"], i);
    writeFileSync(path.join(/*turbopackIgnore: true*/ dir, name), flatten(name === "sbom" ? sbomOwn(statement) : statement).join("\n") + "\n");
    out.names.push(name);
    if (name === "provenance") out.provenance = statement;
  }
  return out;
}

/** Node's zstd, which Node 24 has and its types in this tree don't name yet. */
const zstd = () => (zlib as unknown as { createZstdDecompress: () => Transform }).createZstdDecompress();

/** A layer's bytes as its tar, by the media type it was pushed with. */
function untar(chunks: AsyncIterable<Buffer>, mediaType: string | undefined): AsyncIterable<Buffer> {
  const raw = Readable.from(chunks);
  if (/\+gzip$|\.gzip$/.test(mediaType ?? "")) return raw.pipe(zlib.createGunzip());
  if (/\+zstd$/.test(mediaType ?? "")) return raw.pipe(zstd());
  return raw;
}

async function readLayer(reg: Registry, repo: string, layer: Descriptor, dir: string): Promise<TarCount> {
  const tar = new TarText(dir);
  for await (const c of untar(reg.chunks(repo, layer.digest, layer.size), layer.mediaType)) tar.write(c as Buffer);
  return tar.end();
}

/** One platform of one image: its config and attestations beside it, and each layer over its base not read yet. */
async function readPlatform(o: { reg: Registry; image: ReleaseImage; m: Descriptor; att?: Descriptor; out: string; bases: BaseLayers; read: ImageRead; log: (line: string) => void }): Promise<void> {
  const platform = platformOf(o.m);
  const holder = { image: o.image.name, platform };
  const dir = path.join(/*turbopackIgnore: true*/ o.out, o.image.name, dirOf(platform));
  mkdirSync(dir, { recursive: true });
  const m = await manifestOf(o.reg, o.image.repository, o.m.digest);
  writeFileSync(path.join(/*turbopackIgnore: true*/ dir, "config"), flatten(await jsonBlob(o.reg, o.image.repository, m.config!.digest)).join("\n") + "\n");
  const att = await readAttestations(o.reg, o.image.repository, o.att, dir);
  const layers = (m.layers ?? []).map((l) => l.digest);
  const { base, skipped, unread } = await baseOf(layers, att.provenance, platform, o.bases);
  for (const why of unread) o.log(`${o.image.name} on ${platform}: base ${why}`);
  const own = (m.layers ?? []).slice(skipped);
  for (const layer of own) {
    const key = layerDir(layer.digest);
    const seen = o.read.layers[key];
    if (seen) seen.holders.push(holder);
    else o.read.layers[key] = { digest: layer.digest, holders: [holder], count: await readLayer(o.reg, o.image.repository, layer, path.join(/*turbopackIgnore: true*/ o.out, "layers", key)) };
  }
  const packaged = passPackaged(path.join(/*turbopackIgnore: true*/ o.out, "layers"), own.map((l) => layerDir(l.digest)));
  o.read.platforms.push({ ...holder, dir: path.relative(o.out, dir), base, skipped, layers: layers.length, attestations: att.names, packaged });
  o.log(`${o.image.name} on ${platform}: ${own.length} of ${layers.length} layers over ${base ?? "no base read"}, ${packaged} files of Debian's packages passed over; ${att.names.join(", ") || "no attestations"}`);
}

/** Each image of a release on every platform its index names, read into `out` as the module says. */
export async function readRelease(o: { images: ReleaseImage[]; registry: Registry; bases: BaseLayers; out: string; log: (line: string) => void }): Promise<ImageRead> {
  const read: ImageRead = { layers: {}, platforms: [] };
  for (const image of o.images) {
    // A directory of its own beside layers/, never one a name could leave.
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(image.name) || image.name === "layers") throw new Error(`${JSON.stringify(image.name)} is no image's name`);
    const index = await manifestOf(o.registry, image.repository, image.digest);
    const all = index.manifests ?? [];
    if (all.length === 0) throw new Error(`${image.name}@${image.digest.slice(0, 19)} is no index: a release's image is one`);
    const atts = all.filter((d) => d.annotations?.[ATTESTS]);
    for (const m of all.filter((d) => !d.annotations?.[ATTESTS])) {
      await readPlatform({ reg: o.registry, image, m, att: atts.find((a) => a.annotations![ATTESTS] === m.digest), out: o.out, bases: o.bases, read, log: o.log });
    }
  }
  return read;
}
