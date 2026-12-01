import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { Registry, ReleaseImage } from "./image-read";

/**
 * A registry in memory for the release-image scan's tests (AFK-12416), and
 * images made in it as BuildKit pushes a release's: an index naming each
 * platform's manifest and, beside each, an attestation manifest holding its
 * provenance. Its blobs are read back in three pieces, as ranges are.
 */

const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** One ustar header: a regular file's name, mode and size, with its checksum. */
function header(name: string, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.write("0", 156);
  h.write("ustar\0" + "00", 257);
  h.fill(" ", 148, 156);
  const sum = h.reduce((a, b) => a + b, 0);
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}

/** A gzipped tar of `files`, by path, as a layer is pushed. */
export function layerOf(files: Record<string, string | Buffer>): Buffer {
  const parts = Object.entries(files).flatMap(([name, body]) => {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(body);
    return [header(name, b.length), b, Buffer.alloc((512 - (b.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

export class FakeRegistry implements Registry {
  readonly blobs = new Map<string, Buffer>();
  /** Each layer read, by digest, so a case sees what was passed over. */
  readonly read: string[] = [];

  put(body: Buffer | string | object): { digest: string; size: number } {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const digest = sha(b);
    this.blobs.set(digest, b);
    return { digest, size: b.length };
  }

  async get(p: string): Promise<Buffer> {
    const digest = /(sha256:[0-9a-f]{64})$/.exec(p)?.[1];
    const b = digest ? this.blobs.get(digest) : undefined;
    if (!b) throw new Error(`the registry answered 404 to ${p}`);
    return b;
  }

  async *chunks(_repository: string, digest: string): AsyncIterable<Buffer> {
    this.read.push(digest);
    const b = this.blobs.get(digest)!;
    const third = Math.ceil(b.length / 3);
    for (let at = 0; at < b.length; at += third) yield b.subarray(at, at + third);
  }
}

/** One platform of an image: its config, its layers in order, and the provenance beside it where it has one. */
export interface FakePlatform {
  platform: string;
  config: object;
  layers: Buffer[];
  provenance?: object;
}

/** An image made in `reg` as `releaseImages` builds one, under `name`. */
export function fakeImage(reg: FakeRegistry, name: string, platforms: FakePlatform[]): ReleaseImage {
  const manifests: object[] = [];
  for (const p of platforms) {
    const [os, architecture] = p.platform.split("/");
    const config = reg.put(p.config);
    const layers = p.layers.map((l) => ({ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", ...reg.put(l) }));
    const m = reg.put({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config }, layers });
    manifests.push({ mediaType: "application/vnd.oci.image.manifest.v1+json", ...m, platform: { os, architecture } });
    if (!p.provenance) continue;
    const statement = reg.put({ _type: "https://in-toto.io/Statement/v0.1", predicateType: "https://slsa.dev/provenance/v1", subject: [{ name: `pkg:docker/release/${name}` }], predicate: p.provenance });
    const att = reg.put({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { mediaType: "application/vnd.oci.empty.v1+json", ...reg.put("{}") }, layers: [{ mediaType: "application/vnd.in-toto+json", ...statement, annotations: { "in-toto.io/predicate-type": "https://slsa.dev/provenance/v1" } }] });
    manifests.push({ mediaType: "application/vnd.oci.image.manifest.v1+json", ...att, platform: { os: "unknown", architecture: "unknown" }, annotations: { "vnd.docker.reference.digest": m.digest, "vnd.docker.reference.type": "attestation-manifest" } });
  }
  const index = reg.put({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests });
  return { name, repository: `release/${name}`, digest: index.digest };
}
