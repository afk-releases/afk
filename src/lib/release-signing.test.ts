import { createSign, createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { releaseArtefacts, signatureTag, signingPayload, signRelease, type ReleaseSignature, type SigningWorld } from "./release-signing";

const D = (c: string) => `sha256:${c.repeat(64)}`;
const ZOT = "zot.afk-cell-devsquad.svc";
const release = {
  sha: "0123456789abcdef0123456789abcdef01234567",
  images: {
    hub: { repository: `${ZOT}/release/hub`, digest: D("a"), tag: "0123456789ab" },
    runner: { repository: `${ZOT}/release/runner`, digest: D("b"), tag: "0123456789ab" },
  },
  chart: { name: "afk-cell", version: "0.2.160", digest: D("c"), manifest: D("d"), repository: `${ZOT}/release/charts/afk-cell` },
};

/** A transit engine holding one ECDSA P-256 key, as OpenBao's answers it. */
function transit(opts: { type?: string; missing?: boolean } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const world = (attach: SigningWorld["attach"]): SigningWorld => ({
    read: async (p) => (opts.missing || p !== "transit/keys/afk-release" ? null : { data: { type: opts.type ?? "ecdsa-p256", latest_version: 2, keys: { "1": { public_key: "old" }, "2": { public_key: pem } } } }),
    write: async (p, body) => {
      writes.push({ path: p, body });
      const sig = createSign("SHA256").update(Buffer.from(String(body.input), "base64")).sign(privateKey).toString("base64");
      return { data: { signature: `vault:v2:${sig}` } };
    },
    attach,
  });
  return { world, pem, writes };
}

/** A cell that attaches what it's given, answering each with a manifest digest. */
const cell = () => {
  const got: ReleaseSignature[] = [];
  return { got, attach: async (s: ReleaseSignature[]) => (got.push(...s), Object.fromEntries(s.map((x, i) => [`${x.repository}@${x.digest}`, D(String(i + 1))]))) };
};

describe("a release's signatures (AFK-1874)", () => {
  it("writes cosign's payload naming the digest and afk's commit, and cosign's tag for it", () => {
    const p = JSON.parse(signingPayload(`${ZOT}/release/hub`, D("a"), release.sha).toString());
    expect(p).toEqual({
      critical: { identity: { "docker-reference": `${ZOT}/release/hub` }, image: { "docker-manifest-digest": D("a") }, type: "cosign container image signature" },
      optional: { "afk.commit": release.sha },
    });
    expect(signatureTag(D("a"))).toBe(`sha256-${"a".repeat(64)}.sig`);
    expect(() => signatureTag("sha256:nope")).toThrow(/not a sha256 digest/);
  });

  it("signs every image's index and the chart's manifest, not its package", () => {
    expect(releaseArtefacts(release).map((a) => [a.name, a.digest])).toEqual([["hub", D("a")], ["runner", D("b")], ["chart", D("d")]]);
  });

  it("signs each payload with the key's newest version, which its public half verifies, and names each signature beside its artefact", async () => {
    const t = transit();
    const c = cell();
    const r = await signRelease(release, t.world(c.attach));
    expect(r.signed).toBe(true);
    expect(t.writes.every((w) => w.path === "transit/sign/afk-release/sha2-256" && w.body.key_version === 2 && w.body.marshaling_algorithm === "asn1")).toBe(true);
    expect(c.got.map((s) => s.digest)).toEqual([D("a"), D("b"), D("d")]);
    for (const s of c.got) {
      const ok = createVerify("SHA256").update(Buffer.from(s.payload, "base64")).verify(t.pem, Buffer.from(s.signature, "base64"));
      expect(ok).toBe(true);
      expect(JSON.parse(Buffer.from(s.payload, "base64").toString()).critical.image["docker-manifest-digest"]).toBe(s.digest);
    }
    expect(r.images.hub).toEqual({ ...release.images.hub, signature: D("1"), signedBy: t.pem });
    expect(r.chart).toEqual({ ...release.chart, signature: D("3"), signedBy: t.pem });
    expect(r.note).toMatch(/^signed with transit\/keys\/afk-release version 2: 3 artefacts$/);
  });

  it("builds unsigned, saying why, where the hub can't sign, so the train never waits on it", async () => {
    const c = cell();
    const none = await signRelease(release, null);
    expect(none).toMatchObject({ signed: false, images: release.images, chart: release.chart });
    expect(none.note).toMatch(/^unsigned: this hub's server isn't on OpenBao/);
    expect((await signRelease(release, transit({ missing: true }).world(c.attach))).note).toMatch(/no transit key afk-release, which deploy\/hub\/openbao\/cells.py makes/);
    expect((await signRelease(release, transit({ type: "rsa-2048" }).world(c.attach))).note).toMatch(/^unsigned: signing failed: .*not ecdsa-p256/);
    const old = await signRelease(release, transit().world(async () => Promise.reject(new Error("no such task: release-sign"))));
    expect(old.note).toMatch(/predates release-sign/);
    expect(c.got).toEqual([]);
  });

  it("is unsigned where the cell attaches fewer signatures than it was given, never half-signed", async () => {
    const r = await signRelease(release, transit().world(async (s) => ({ [`${s[0].repository}@${s[0].digest}`]: D("1") })));
    expect(r).toMatchObject({ signed: false, images: release.images, chart: release.chart });
    expect(r.note).toMatch(/the cell attached no signature to .*release\/runner/);
  });
});
