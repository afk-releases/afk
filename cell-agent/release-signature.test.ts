import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent } from "./agent.mts";
import { payloadNames, releaseKey, signatureTag as cellTag, unsignedBecause, type ReleaseRegistry } from "./release-verify.mts";
import { signatureTag as hubTag, signingPayload, signRelease, type SigningWorld } from "../src/lib/release-signing.ts";

/*
 * AFK-4181: afk's release signature, across the two programs that write and
 * read it. The hub signs each payload `signingPayload` writes through a
 * stand-in transit key, the cell's `release-sign` attaches each in its Zot,
 * and the cell's own check (`unsignedBecause` in release-verify.mts, which
 * its verifying webhook and the fence's live-release-key.mts run) reads
 * them back. The cell agent imports nothing of the hub's, so this is the
 * pin between the copies.
 */

const ZOT = "zot.afk-cell-fixture.svc";
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const D = (c: string) => `sha256:${c.repeat(64)}`;
const COMMIT = "c".repeat(40);
const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
const PEM = key.publicKey.export({ type: "spki", format: "pem" }).toString();

/** An agent on a stand-in Zot that keeps every blob and manifest pushed to it, read back as a ReleaseRegistry. */
function cell() {
  const agent = Object.create(Agent.prototype) as Agent;
  (agent as unknown as { cfg: { zotHost: string } }).cfg = { zotHost: ZOT };
  agent.zotAuth = () => ({ authorization: "Basic YnVpbGRlcjp4" });
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, Buffer>();
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? Buffer.from(init.body as Uint8Array) : null;
    const repo = /^\/v2\/(.+?)\/(blobs|manifests)\//.exec(url.pathname)?.[1] ?? "";
    const blob = /\/blobs\/(sha256:[0-9a-f]{64})$/.exec(url.pathname)?.[1];
    if (method === "HEAD" && blob) return new Response(null, { status: blobs.has(`${repo}@${blob}`) ? 200 : 404 });
    if (method === "POST" && url.pathname.endsWith("/blobs/uploads/")) return new Response(null, { status: 202, headers: { location: `${url.pathname}u1?state=x` } });
    if (method === "PUT" && url.pathname.includes("/blobs/uploads/")) {
      const d = url.searchParams.get("digest")!;
      if (sha(body!) !== d) return new Response("digest mismatch", { status: 400 });
      blobs.set(`${repo}@${d}`, body!);
      return new Response(null, { status: 201 });
    }
    const ref = /\/manifests\/(.+)$/.exec(url.pathname)?.[1];
    if (method === "PUT" && ref) {
      manifests.set(`${repo}:${ref}`, body!);
      return new Response(null, { status: 201 });
    }
    return new Response("unexpected", { status: 500 });
  });
  const registry: ReleaseRegistry = {
    manifest: async (repo, reference) => manifests.get(`${repo}:${reference}`) ?? null,
    blob: async (repo, digest) => blobs.get(`${repo}@${digest}`) ?? null,
  };
  return { agent, registry, manifests };
}

/** The hub's signing world on a stand-in OpenBao whose transit key is `key`, attaching through the cell's `release-sign`. */
function world(agent: Agent): SigningWorld {
  return {
    read: async (p) => (p === "transit/keys/afk-release" ? { data: { type: "ecdsa-p256", latest_version: 1, keys: { "1": { public_key: PEM } } } } : null),
    write: async (_p, body) => {
      const der = sign("sha256", Buffer.from(String(body.input), "base64"), { key: key.privateKey, dsaEncoding: "der" });
      return { data: { signature: `vault:v1:${der.toString("base64")}` } };
    },
    attach: async (signatures) => (await agent.releaseSign({ signatures })).signatures,
  };
}

const RELEASE = {
  sha: COMMIT,
  images: {
    hub: { repository: `${ZOT}/release/hub`, digest: sha("the hub's index"), tag: "cccccccccccc" },
    runner: { repository: `${ZOT}/release/runner`, digest: sha("the runner's index"), tag: "cccccccccccc" },
  },
  chart: { name: "afk-cell", version: "0.1.0", digest: sha("the chart"), manifest: sha("the chart's manifest"), repository: `${ZOT}/release/charts/afk-cell` },
};

afterEach(() => vi.unstubAllGlobals());

describe("afk's release signature, the hub's and the cell's (AFK-4181)", () => {
  it("is signed by the hub, attached by the cell's release-sign, and passes the cell's check for every artefact", async () => {
    const { agent, registry, manifests } = cell();
    const signed = await signRelease(RELEASE, world(agent));
    expect(signed).toMatchObject({ signed: true, publicKey: PEM });
    const verifying = releaseKey(PEM);
    const artefacts = [...Object.values(RELEASE.images).map((i) => [i.repository, i.digest]), [RELEASE.chart.repository, RELEASE.chart.manifest]];
    for (const [repository, digest] of artefacts) {
      const repo = repository.slice(ZOT.length + 1);
      expect(await unsignedBecause(registry, verifying, repo, digest)).toBeNull();
      // What the hub records as the signature is the manifest the cell put at the tag both sides name.
      expect(manifests.has(`${repo}:${hubTag(digest)}`)).toBe(true);
    }
    expect(sha(manifests.get(`release/hub:${hubTag(RELEASE.images.hub.digest)}`)!)).toBe(signed.images.hub.signature);
    // Another key's check refuses what the release key signed.
    const other = releaseKey(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString());
    expect(await unsignedBecause(registry, other, "release/hub", RELEASE.images.hub.digest)).toMatch(/no signature by the release key/);
  });

  it("names its digest: the hub's payload for another digest is refused by the cell's release-sign and fails its check", async () => {
    const { agent, registry } = cell();
    const asked = RELEASE.images.hub.digest;
    const replayed = signingPayload(RELEASE.images.hub.repository, D("b"), COMMIT);
    expect(payloadNames(replayed, D("b"))).toBe(true);
    expect(payloadNames(replayed, asked)).toBe(false);
    const signature = sign("sha256", replayed, { key: key.privateKey, dsaEncoding: "der" }).toString("base64");
    await expect(agent.releaseSign({ signatures: [{ repository: RELEASE.images.hub.repository, digest: asked, payload: replayed.toString("base64"), signature }] })).rejects.toThrow(/is not cosign's naming that digest/);
    // Attached at its own digest, the cell's check still refuses it for the digest asked.
    await agent.releaseSign({ signatures: [{ repository: RELEASE.images.hub.repository, digest: D("b"), payload: replayed.toString("base64"), signature }] });
    expect(await unsignedBecause(registry, releaseKey(PEM), "release/hub", D("b"))).toBeNull();
    expect(await unsignedBecause(registry, releaseKey(PEM), "release/hub", asked)).toMatch(/carries no signature/);
  });

  it("is tagged alike by the hub's signatureTag and the cell's, which refuse the same non-digests", () => {
    for (const digest of [D("0"), D("a"), D("f"), sha("x"), sha("the runner's index")]) expect(hubTag(digest)).toBe(cellTag(digest));
    for (const bad of ["sha256:abc", `sha512:${"a".repeat(64)}`, `sha256:${"A".repeat(64)}`, "", `${D("a")}\n`]) {
      expect(() => hubTag(bad)).toThrow();
      expect(() => cellTag(bad)).toThrow();
    }
  });
});
