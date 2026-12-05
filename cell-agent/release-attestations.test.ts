import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Readable } from "node:stream";
import { Agent, attestationsLine, clearAttestationHost, readConfig, replacedAsRead, type AttestationStore, type Kube } from "./agent.mts";

/**
 * A release image's attestations cleared of the cell's Zot host after
 * BuildKit's own push (AFK-12631): BuildKit names each subject from the
 * push name, and the agent puts each statement back naming no host, under
 * new attestation manifests and a new index, touching no image manifest or
 * layer. The index below is shaped as BuildKit pushes one: a manifest per
 * platform, and beside each an attestation manifest holding an SBOM and a
 * provenance statement. The registry hands each blob out in pieces of
 * `PIECE` bytes, so a host is met across a piece's edge.
 */

const HOST = "zot.fixture.example.test:5000";
const TAG = "0123456789ab";
const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const PIECE = 7;

async function* pieces(b: Buffer, n = PIECE): AsyncIterable<Buffer> {
  for (let i = 0; i < b.length; i += n) yield b.subarray(i, i + n);
}

async function readAll(body: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of body) parts.push(c);
  return Buffer.concat(parts);
}

/** A registry of one repository, in memory, logging every read and write by what it names. */
function registry() {
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, { body: Buffer; type: string }>();
  const log: string[] = [];
  const blob = (b: Buffer) => (blobs.set(sha(b), b), { digest: sha(b), size: b.length });
  const manifest = (body: Buffer, type: string, tag?: string) => {
    manifests.set(sha(body), { body, type });
    if (tag) manifests.set(tag, { body, type });
    return { digest: sha(body), size: body.length };
  };
  const store: AttestationStore = {
    manifest: async (d) => {
      log.push(`get ${d}`);
      const m = manifests.get(d);
      if (!m) throw new Error(`no manifest ${d}`);
      return m;
    },
    blob: async (d) => {
      log.push(`blob ${d}`);
      const b = blobs.get(d);
      if (!b) throw new Error(`no blob ${d}`);
      return pieces(b);
    },
    putBlob: async (d: string, size: number, body: Readable) => {
      const b = await readAll(body);
      expect(sha(b)).toBe(d);
      expect(b.length).toBe(size);
      log.push(`put blob ${d}`);
      blob(b);
    },
    putManifest: async (reference, body, type) => {
      log.push(`put ${reference}`);
      if (reference.startsWith("sha256:")) expect(sha(body)).toBe(reference);
      manifest(body, type, reference.startsWith("sha256:") ? undefined : reference);
    },
  };
  return { blobs, manifests, log, store, blob, manifest };
}

/** An in-toto statement as BuildKit writes one, its subject named from the push name. */
const statement = (subject: string, predicateType: string, predicate: unknown) => json({ _type: "https://in-toto.io/Statement/v0.1", predicateType, subject: [{ name: subject, digest: { sha256: "ab".repeat(32) } }], predicate });

/** The index BuildKit pushes for `release/hub` at {@link TAG}: two platforms, each with its attestations, their subjects naming `host` in the form given per platform. */
function pushed(r: ReturnType<typeof registry>, o: { host?: [string, string]; predicate?: unknown } = {}) {
  const [arm, amd] = o.host ?? [HOST, HOST.replace(":", "%3A")];
  const images = ["arm64", "amd64"].map((arch, i) => {
    const config = r.blob(json({ architecture: arch, os: "linux", config: { User: "afk", Env: ["PATH=/usr/local/bin:/usr/bin"] } }));
    const layer = r.blob(Buffer.alloc(4096, i + 1));
    const m = r.manifest(json({ schemaVersion: 2, mediaType: OCI_MANIFEST, config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config }, layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", ...layer }] }), OCI_MANIFEST);
    return { arch, m };
  });
  const atts = images.map(({ arch, m }, i) => {
    const subject = `pkg:docker/${i === 0 ? arm : amd}/release/hub@${TAG}?platform=linux%2F${arch}`;
    const sbom = r.blob(statement(subject, "https://spdx.dev/Document", { spdxVersion: "SPDX-2.3", name: "sbom", packages: [{ name: "next" }] }));
    const prov = r.blob(statement(subject, "https://slsa.dev/provenance/v1", o.predicate ?? { buildDefinition: { buildType: "https://mobyproject.org/buildkit@v1", externalParameters: { request: { frontend: "dockerfile.v0" } } } }));
    const config = r.blob(json({ architecture: "unknown", os: "unknown", config: {}, rootfs: { type: "layers", diff_ids: [] } }));
    const att = r.manifest(
      json({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST,
        config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config },
        layers: [
          { mediaType: "application/vnd.in-toto+json", ...sbom, annotations: { "in-toto.io/predicate-type": "https://spdx.dev/Document" } },
          { mediaType: "application/vnd.in-toto+json", ...prov, annotations: { "in-toto.io/predicate-type": "https://slsa.dev/provenance/v1" } },
        ],
      }),
      OCI_MANIFEST,
    );
    return { mediaType: OCI_MANIFEST, ...att, annotations: { "vnd.docker.reference.digest": m.digest, "vnd.docker.reference.type": "attestation-manifest" }, platform: { architecture: "unknown", os: "unknown" } };
  });
  const descriptors = [...images.map(({ arch, m }) => ({ mediaType: OCI_MANIFEST, ...m, platform: { architecture: arch, os: "linux" } })), ...atts];
  const index = r.manifest(json({ schemaVersion: 2, mediaType: OCI_INDEX, manifests: descriptors }), OCI_INDEX, TAG);
  return { index, images };
}

/** Every statement the index at `digest` reaches, by its attestation manifests. */
function statementsOf(r: ReturnType<typeof registry>, digest: string): Buffer[] {
  const index = JSON.parse(r.manifests.get(digest)!.body.toString()) as { manifests: { digest: string; annotations?: Record<string, string> }[] };
  return index.manifests
    .filter((d) => d.annotations?.["vnd.docker.reference.type"] === "attestation-manifest")
    .flatMap((d) => (JSON.parse(r.manifests.get(d.digest)!.body.toString()) as { layers: { digest: string; size: number }[] }).layers)
    .map((l) => {
      const b = r.blobs.get(l.digest)!;
      expect(b.length).toBe(l.size);
      return b;
    });
}

describe("a release image's attestations, cleared of the cell's Zot host (AFK-12631)", () => {
  it("name no host in any statement under a new index at the tag, each subject pkg:docker/release/<name>@<tag>, the host written plain or %3A-escaped", async () => {
    const r = registry();
    const { index } = pushed(r);
    const out = await clearAttestationHost(r.store, index.digest, TAG, HOST);
    expect(out.digest).not.toBe(index.digest);
    expect(r.manifests.get(TAG)!.body).toEqual(r.manifests.get(out.digest)!.body);
    expect(r.manifests.get(TAG)!.type).toBe(OCI_INDEX);
    const statements = statementsOf(r, out.digest);
    expect(statements).toHaveLength(4);
    for (const s of statements) expect(s.includes("zot.fixture.example.test")).toBe(false);
    expect(out.after).toEqual([...Array(2).fill(`pkg:docker/release/hub@${TAG}?platform=linux%2Farm64`), ...Array(2).fill(`pkg:docker/release/hub@${TAG}?platform=linux%2Famd64`)]);
    expect(out.before[0]).toBe(`pkg:docker/${HOST}/release/hub@${TAG}?platform=linux%2Farm64`);
    expect(out.before[2]).toBe(`pkg:docker/zot.fixture.example.test%3A5000/release/hub@${TAG}?platform=linux%2Famd64`);
    // Everything else in a statement is BuildKit's, byte for byte.
    const prov = JSON.parse(statements[1].toString()) as Record<string, unknown>;
    expect(prov.predicateType).toBe("https://slsa.dev/provenance/v1");
    expect(prov.predicate).toEqual({ buildDefinition: { buildType: "https://mobyproject.org/buildkit@v1", externalParameters: { request: { frontend: "dockerfile.v0" } } } });
  });

  it("keeps each image manifest's digest, size and media type, and points each attestation at its manifest still", async () => {
    const r = registry();
    const { index, images } = pushed(r);
    const before = JSON.parse(r.manifests.get(index.digest)!.body.toString()) as { manifests: Record<string, any>[] };
    const out = await clearAttestationHost(r.store, index.digest, TAG, HOST);
    const after = JSON.parse(r.manifests.get(out.digest)!.body.toString()) as { manifests: Record<string, any>[] };
    expect(after.manifests.slice(0, 2)).toEqual(before.manifests.slice(0, 2));
    expect(after.manifests.slice(0, 2).map((d) => d.digest)).toEqual(images.map((i) => i.m.digest));
    for (const [i, d] of after.manifests.slice(2).entries()) {
      expect(d.digest).not.toBe(before.manifests[2 + i].digest);
      expect(d.mediaType).toBe(OCI_MANIFEST);
      expect(d.annotations).toEqual({ "vnd.docker.reference.digest": images[i].m.digest, "vnd.docker.reference.type": "attestation-manifest" });
      expect(d.size).toBe(r.manifests.get(d.digest)!.body.length);
    }
    // No layer or image manifest was written again: only the four statements, two attestation manifests and the index.
    expect(r.log.filter((l) => l.startsWith("put")).map((l) => l.split(" ").slice(0, 2).join(" "))).toEqual(["put blob", "put blob", "put sha256:" + after.manifests[2].digest.slice(7), "put blob", "put blob", "put sha256:" + after.manifests[3].digest.slice(7), `put ${TAG}`]);
  });

  it("are said in the build output by every platform's subject once, in order, and the index where one is new (AFK-13209)", () => {
    const [arm, amd] = ["arm64", "amd64"].map((a) => `pkg:docker/release/hub@${TAG}?platform=linux%2F${a}`);
    const s390 = `pkg:docker/release/hub@${TAG}?platform=linux%2Fs390x`;
    const index = `sha256:${"b".repeat(64)}`;
    const cases: [string, string[], string][] = [
      [index, [arm, arm, amd, amd], `${arm} and ${amd}, under the index ${index.slice(0, 19)}`],
      ["sha256:a", [arm, amd, s390, arm], `${arm}, ${amd} and ${s390}`],
      ["sha256:a", [arm, arm], arm],
      ["sha256:a", [], "no subject"],
    ];
    for (const [digest, after, named] of cases) expect(attestationsLine("hub", "sha256:a", { digest, after })).toBe(`✓ hub's attestations name ${named}`);
  });

  it("fails where a statement names the host past its subject, tagging nothing", async () => {
    const r = registry();
    const { index } = pushed(r, { predicate: { buildDefinition: { resolvedDependencies: [{ uri: `pkg:docker/node@24?repository_url=${HOST}/mirror` }] } } });
    await expect(clearAttestationHost(r.store, index.digest, TAG, HOST)).rejects.toThrow(`an attestation's statement, past its subject, of ${index.digest.slice(0, 19)} names the cell's Zot host, so it isn't released`);
    expect(r.log.filter((l) => l === `put ${TAG}`)).toEqual([]);
  });

  it("answers BuildKit's index, writing nothing, where no attestation names the host", async () => {
    const r = registry();
    const { index } = pushed(r, { host: ["docker.io", "docker.io"] });
    const out = await clearAttestationHost(r.store, index.digest, TAG, HOST);
    expect(out.digest).toBe(index.digest);
    expect(r.log.filter((l) => l.startsWith("put"))).toEqual([]);
  });

  it("streams a statement through, holding back no more than the longest form less a byte, the host met across any edge", async () => {
    const forms = [`pkg:docker/${HOST}/`, `pkg:docker/zot.fixture.example.test%3A5000/`];
    const text = `{"subject":[{"name":"${forms[0]}release/hub@x"},{"name":"${forms[1]}release/hub@y"}],"predicate":"${"z".repeat(5000)}${forms[0]}"}`;
    for (const n of [1, 3, PIECE, 64, 1 << 16]) {
      let put = 0;
      const out: Buffer[] = [];
      for await (const c of replacedAsRead(pieces(Buffer.from(text), n), forms, "pkg:docker/", () => put++)) out.push(c);
      expect(Buffer.concat(out).toString()).toBe(text.replaceAll(forms[0], "pkg:docker/").replaceAll(forms[1], "pkg:docker/"));
      expect(put).toBe(3);
      // No piece out is more than a piece in and what was held back.
      for (const c of out) expect(c.length).toBeLessThanOrEqual(n + Math.max(...forms.map((f) => f.length)));
    }
  });
});

/** The cell's Zot over HTTP, as the agent's fetch reaches it, backed by a {@link registry}: a manifest read or put, a blob read. */
function zotFetch(r: ReturnType<typeof registry>) {
  const found = (b: Buffer | undefined, headers?: Record<string, string>) => (b ? new Response(new Uint8Array(b), { headers }) : new Response(null, { status: 404 }));
  const manifestGet = (ref: string) => {
    r.log.push(`get ${ref}`);
    const m = r.manifests.get(ref);
    return found(m?.body, m ? { "content-type": m.type } : undefined);
  };
  const manifestPut = (ref: string, init: RequestInit) => {
    r.log.push(`put ${ref}`);
    r.manifest(Buffer.from(init.body as Uint8Array), String((init.headers as Record<string, string>)["content-type"]), ref.startsWith("sha256:") ? undefined : ref);
    return new Response(null, { status: 201 });
  };
  const blobGet = (ref: string) => {
    r.log.push(`blob ${ref}`);
    return found(r.blobs.get(ref));
  };
  return async (url: string | URL, init: RequestInit = {}) => {
    const [, kind, ref] = /\/(manifests|blobs)\/(.+)$/.exec(new URL(String(url)).pathname) ?? [];
    const route = `${init.method ?? "GET"} ${kind}`;
    if (route === "GET manifests") return manifestGet(ref);
    if (route === "PUT manifests") return manifestPut(ref, init);
    if (route === "GET blobs") return blobGet(ref);
    throw new Error(`unexpected ${route} ${url}`);
  };
}

describe("a release build's image, as the train takes it (AFK-12631)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is the rewritten index, which the image's config is read from, and nothing reads the tag or BuildKit's index past the rewrite", async () => {
    const r = registry();
    const { index } = pushed(r);
    vi.stubGlobal("fetch", zotFetch(r));
    const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: HOST, CELL_CLIENT_ROLE: "r" });
    const agent = new Agent(cfg, {} as Kube) as any;
    agent.zotAuth = () => ({});
    agent.buildkitCacheBytes = async () => null;
    // The upload itself is node's own request (zotPutStream), which the stand-in takes as it is streamed.
    agent.zotPushStream = async (_repo: string, d: string, size: number, body: Readable) => {
      const b = await readAll(body);
      expect([sha(b), b.length]).toEqual([d, size]);
      r.log.push(`put blob ${d}`);
      r.blob(b);
    };
    agent.buildctl = async (_dir: string, _image: unknown, ref: string) => {
      // BuildKit pushed the image under its name with the host, and named its index.
      expect(ref).toBe(`${HOST}/release/hub:${TAG}`);
      r.log.push("buildctl");
      return { digest: index.digest, output: "#1 done" };
    };
    const b = { args: { product: "afk", sha: TAG.padEnd(40, "0"), images: [] }, release: true, slug: "afk", tag: TAG, way: { buildkit: { addr: "tcp://buildkit:1234" } }, dir: "/nowhere", out: [] as string[], images: {} as Record<string, any>, platform: null };
    await agent.buildImage(b, { name: "hub", dockerfile: "images/hub/Dockerfile", context: ".", target: null, args: {} });
    const tagged = sha(r.manifests.get(TAG)!.body);
    expect(tagged).not.toBe(index.digest);
    expect(b.images.hub).toMatchObject({ digest: tagged, ref: `${HOST}/release/hub@${tagged}`, repository: `${HOST}/release/hub`, tag: TAG });
    expect(b.images.hub.config).toEqual({ user: "afk", path: "/usr/local/bin:/usr/bin" });
    expect(b.out).toContain(`✓ hub's attestations name pkg:docker/release/hub@${TAG}?platform=linux%2Farm64 and pkg:docker/release/hub@${TAG}?platform=linux%2Famd64, under the index ${tagged.slice(0, 19)}`);
    const after = r.log.slice(r.log.indexOf("buildctl"));
    // BuildKit's index is read once, by the rewrite; the tag is only written.
    expect(after.filter((l) => l === `get ${index.digest}`)).toHaveLength(1);
    expect(after.indexOf(`get ${index.digest}`)).toBe(1);
    expect(after.filter((l) => l.endsWith(` ${TAG}`))).toEqual([`put ${TAG}`]);
    expect(after.slice(after.indexOf(`put ${TAG}`) + 1)).toContain(`get ${tagged}`);
    for (const s of statementsOf(r, tagged)) expect(s.includes("zot.fixture.example.test")).toBe(false);
  });
});
