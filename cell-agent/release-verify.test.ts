import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, readConfig, type Kube } from "./agent.mts";
import {
  afkImage,
  chartUnsignedBecause,
  COSIGN_TYPE,
  payloadNames,
  pinned,
  podImages,
  releaseKey,
  SIGNATURE_ANNOTATION,
  SIMPLE_SIGNING,
  signatureHolds,
  signatureTag,
  unsignedBecause,
  verifyReview,
  type ReleaseRegistry,
} from "./release-verify.mts";
import { signingPayload } from "../src/lib/release-signing.ts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// afk's release signatures, checked where a cell admits a pod (AFK-3764):
// cosign's tag-based signatures, as the hub's transit key makes them and the
// cell's release-sign attaches them (AFK-1874).

const ZOT = "zot.sp.example.test";
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const keys = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
const release = keys();
const other = keys();
const RELEASE_PEM = release.publicKey.export({ type: "spki", format: "pem" }).toString();
const RUNNER = sha("the runner's index");
const DEFAULT = sha("the default toolchain's index");

/** cosign's simple-signing payload for a digest, as the hub's `signingPayload` writes it, or with another type. */
const payload = (digest: string, type = COSIGN_TYPE) => {
  const p = JSON.parse(signingPayload("zot.sp.example.test/release/runner", digest, "0".repeat(40)).toString("utf8"));
  p.critical.type = type;
  return Buffer.from(JSON.stringify(p));
};

/** A registry holding signature manifests, as release-sign attaches them: one layer per signature, its blob the payload. */
function registry() {
  const manifests = new Map<string, Buffer>();
  const blobs = new Map<string, Buffer>();
  const reads: string[] = [];
  const reg: ReleaseRegistry & { reads: string[] } = {
    reads,
    manifest: async (repo, ref) => (reads.push(`${repo}:${ref}`), manifests.get(`${repo}:${ref}`) ?? null),
    blob: async (repo, digest) => blobs.get(`${repo}@${digest}`) ?? null,
  };
  /** Attach signatures to repo@digest, each a payload and the key that signs it (or a signature as given). */
  const attach = (repo: string, digest: string, sigs: { body: Buffer; key?: typeof release.privateKey; signature?: string; mediaType?: string; layerDigest?: string }[]) => {
    const layers = sigs.map((s) => {
      blobs.set(`${repo}@${sha(s.body)}`, s.body);
      const signature = s.signature ?? sign("sha256", s.body, { key: s.key ?? release.privateKey, dsaEncoding: "der" }).toString("base64");
      return { mediaType: s.mediaType ?? SIMPLE_SIGNING, size: s.body.length, digest: s.layerDigest ?? sha(s.body), annotations: { [SIGNATURE_ANNOTATION]: signature } };
    });
    manifests.set(`${repo}:${signatureTag(digest)}`, Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", layers })));
  };
  return { reg, attach, manifests, blobs };
}

describe("a release signature (AFK-3764)", () => {
  const key = releaseKey(RELEASE_PEM);

  it("takes only an ECDSA P-256 public key", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(() => releaseKey(rsa)).toThrow(/not an ECDSA P-256/);
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(() => releaseKey(p384)).toThrow(/not an ECDSA P-256/);
    expect(releaseKey(RELEASE_PEM).asymmetricKeyType).toBe("ec");
  });

  it("is looked for at cosign's tag", () => {
    expect(signatureTag(RUNNER)).toBe(`sha256-${RUNNER.slice(7)}.sig`);
    expect(() => signatureTag("sha256:abc")).toThrow(/not a digest/);
  });

  it("names exactly the digest, as cosign's type", () => {
    expect(payloadNames(payload(RUNNER), RUNNER)).toBe(true);
    expect(payloadNames(payload(DEFAULT), RUNNER)).toBe(false);
    expect(payloadNames(payload(RUNNER, "atomic container signature"), RUNNER)).toBe(false);
    expect(payloadNames(Buffer.from("{not json"), RUNNER)).toBe(false);
    expect(payloadNames(Buffer.from(JSON.stringify({ image: { "docker-manifest-digest": RUNNER } })), RUNNER)).toBe(false);
  });

  it("holds only by the release key, over exactly the payload", () => {
    const body = payload(RUNNER);
    const good = sign("sha256", body, { key: release.privateKey, dsaEncoding: "der" }).toString("base64");
    expect(signatureHolds(key, body, good)).toBe(true);
    expect(signatureHolds(key, body, sign("sha256", body, { key: other.privateKey, dsaEncoding: "der" }).toString("base64"))).toBe(false);
    expect(signatureHolds(key, payload(DEFAULT), good)).toBe(false);
    expect(signatureHolds(key, body, "not base64!")).toBe(false);
    expect(signatureHolds(key, body, Buffer.from("garbage").toString("base64"))).toBe(false);
  });

  it("verifies a digest the release key signed", async () => {
    const { reg, attach } = registry();
    attach("afk/runner", RUNNER, [{ body: payload(RUNNER) }]);
    expect(await unsignedBecause(reg, key, "afk/runner", RUNNER)).toBeNull();
  });

  it("refuses a digest with no signature", async () => {
    const { reg } = registry();
    expect(await unsignedBecause(reg, key, "afk/runner", RUNNER)).toMatch(/carries no signature$/);
  });

  it("refuses another image's valid signature, replayed beside this one", async () => {
    const { reg, attach } = registry();
    attach("afk/runner", RUNNER, [{ body: payload(DEFAULT) }]);
    expect(await unsignedBecause(reg, key, "afk/runner", RUNNER)).toMatch(/no signature by the release key that names it/);
  });

  it("refuses another key's signature, and takes the release key's beside it", async () => {
    const { reg, attach } = registry();
    attach("afk/runner", RUNNER, [{ body: payload(RUNNER), key: other.privateKey }]);
    expect(await unsignedBecause(reg, key, "afk/runner", RUNNER)).toMatch(/no signature by the release key/);
    attach("afk/runner", RUNNER, [{ body: payload(RUNNER), key: other.privateKey }, { body: payload(RUNNER) }]);
    expect(await unsignedBecause(reg, key, "afk/runner", RUNNER)).toBeNull();
  });

  it("refuses a payload of another type, a layer of another media type, and a layer whose blob isn't its digest", async () => {
    const typed = registry();
    typed.attach("afk/runner", RUNNER, [{ body: payload(RUNNER, "atomic container signature") }]);
    expect(await unsignedBecause(typed.reg, key, "afk/runner", RUNNER)).toMatch(/no signature/);
    const media = registry();
    media.attach("afk/runner", RUNNER, [{ body: payload(RUNNER), mediaType: "application/octet-stream" }]);
    expect(await unsignedBecause(media.reg, key, "afk/runner", RUNNER)).toMatch(/no signature/);
    // A registry answering a layer's digest with a blob that isn't it: refused, even where that blob is a signed payload naming the digest.
    const swapped = registry();
    const elsewhere = sha("another blob");
    swapped.attach("afk/runner", RUNNER, [{ body: payload(RUNNER), layerDigest: elsewhere }]);
    swapped.blobs.set(`afk/runner@${elsewhere}`, payload(RUNNER));
    expect(await unsignedBecause(swapped.reg, key, "afk/runner", RUNNER)).toMatch(/no signature/);
  });

  it("refuses a malformed signature manifest, digest or repository", async () => {
    const { reg, manifests } = registry();
    manifests.set(`afk/runner:${signatureTag(RUNNER)}`, Buffer.from("{nope"));
    expect(await unsignedBecause(reg, key, "afk/runner", RUNNER)).toMatch(/not JSON/);
    manifests.set(`afk/runner:${signatureTag(RUNNER)}`, Buffer.from(JSON.stringify({ layers: "none" })));
    expect(await unsignedBecause(reg, key, "afk/runner", RUNNER)).toMatch(/no signature/);
    expect(await unsignedBecause(reg, key, "afk/runner", "sha256:short")).toMatch(/not a digest/);
    expect(await unsignedBecause(reg, key, "afk/../products/x", RUNNER)).toMatch(/not a repository/);
  });
});

describe("what the webhook judges (AFK-3764)", () => {
  it("reads every image a pod names: containers, init and ephemeral containers, and image volumes", () => {
    expect(
      podImages({
        containers: [{ image: "a" }],
        initContainers: [{ image: "b" }],
        ephemeralContainers: [{ image: "c" }],
        volumes: [{ name: "afk-runner", image: { reference: "d" } }, { name: "tmp", emptyDir: {} }],
      }),
    ).toEqual(["a", "b", "c", "d"]);
    expect(podImages(undefined)).toEqual([]);
  });

  it("judges only afk images in the cell's own Zot, by any case of its host and with 443 or without", () => {
    expect(afkImage(ZOT, `${ZOT}/afk/runner:abc@${RUNNER}`)).toEqual({ repository: "afk/runner", digest: RUNNER });
    expect(afkImage(ZOT, `${ZOT}/afk/runner:abc`)).toEqual({ repository: "afk/runner", digest: null });
    expect(afkImage(ZOT, `ZOT.sp.Example.test:443/afk/runner@${RUNNER}`)).toEqual({ repository: "afk/runner", digest: RUNNER });
    expect(afkImage(ZOT, `${ZOT}/products/shop/toolchain:abc`)).toBeNull();
    expect(afkImage(ZOT, `${ZOT}/mirror/docker.io/library/node:24`)).toBeNull();
    expect(afkImage(ZOT, "docker.io/afk/runner:abc")).toBeNull();
    expect(afkImage(ZOT, "node:24")).toBeNull();
  });

  const review = (spec: Record<string, unknown>, kind = "Pod") => ({
    apiVersion: "admission.k8s.io/v1",
    kind: "AdmissionReview",
    request: { uid: "u-1", kind: { group: "", version: "v1", kind }, operation: "CREATE", namespace: "sp-acme-sessions", object: { spec } },
  });
  const signedOnly = (ok: string[]) => async (repo: string, digest: string) => (ok.includes(`${repo}@${digest}`) ? null : `${repo}@${digest} carries no signature`);

  it("admits a pod whose afk images are all signed and pinned, beside images that aren't afk's", async () => {
    const answer = await verifyReview(
      ZOT,
      review({
        containers: [{ image: `${ZOT}/afk/default:abc@${DEFAULT}` }, { image: `${ZOT}/mirror/docker.io/library/postgres:17` }],
        volumes: [{ image: { reference: `${ZOT}/afk/runner:abc@${RUNNER}` } }],
      }),
      signedOnly([`afk/default@${DEFAULT}`, `afk/runner@${RUNNER}`]),
    );
    expect(answer).toEqual({ apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview", response: { uid: "u-1", allowed: true } });
  });

  it("refuses an unsigned runner mounted as an image volume, and one in an init container", async () => {
    const volume = await verifyReview(ZOT, review({ containers: [{ image: `${ZOT}/afk/default:abc@${DEFAULT}` }], volumes: [{ image: { reference: `${ZOT}/afk/runner:abc@${RUNNER}` } }] }), signedOnly([`afk/default@${DEFAULT}`]));
    expect(volume.response).toMatchObject({ uid: "u-1", allowed: false, status: { code: 403 } });
    expect((volume.response as any).status.message).toContain(`afk/runner@${RUNNER} carries no signature`);
    const init = await verifyReview(ZOT, review({ containers: [], initContainers: [{ image: `${ZOT}/afk/runner:abc@${RUNNER}` }] }), signedOnly([]));
    expect(init.response).toMatchObject({ allowed: false });
  });

  it("refuses an afk image named by tag alone, without asking whether anything is signed", async () => {
    let asked = 0;
    const answer = await verifyReview(ZOT, review({ containers: [{ image: `${ZOT}/afk/runner:abc` }] }), async () => (asked++, null));
    expect(answer.response).toMatchObject({ allowed: false });
    expect((answer.response as any).status.message).toMatch(/named by tag alone/);
    expect(asked).toBe(0);
  });

  it("judges an afk image named by another case of the host, or with its port", async () => {
    const answer = await verifyReview(ZOT, review({ containers: [{ image: `ZOT.SP.EXAMPLE.TEST:443/afk/runner@${RUNNER}` }] }), signedOnly([]));
    expect(answer.response).toMatchObject({ allowed: false });
  });

  it("admits what isn't a pod, and a pod naming no afk image", async () => {
    expect((await verifyReview(ZOT, review({}, "Deployment"), signedOnly([]))).response).toMatchObject({ allowed: true });
    expect((await verifyReview(ZOT, review({ containers: [{ image: "node:24" }] }), signedOnly([]))).response).toMatchObject({ allowed: true });
  });
});

describe("an afk image pinned while the cell verifies (AFK-3764)", () => {
  it("pins an afk tag to the digest it names, and leaves anything else", async () => {
    const asked: string[] = [];
    const digestOf = async (repo: string, tag: string) => (asked.push(`${repo}:${tag}`), RUNNER);
    expect(await pinned("afk/runner:abc", digestOf)).toBe(`afk/runner:abc@${RUNNER}`);
    expect(await pinned(`afk/runner:abc@${RUNNER}`, digestOf)).toBe(`afk/runner:abc@${RUNNER}`);
    expect(await pinned("products/shop/toolchain:abc", digestOf)).toBe("products/shop/toolchain:abc");
    expect(asked).toEqual(["afk/runner:abc"]);
  });

  it("refuses to name an afk tag it can't pin", async () => {
    await expect(pinned("afk/runner:abc", async () => null)).rejects.toThrow(/can't be pinned/);
    await expect(pinned("afk/runner:abc", async () => "sha256:short")).rejects.toThrow(/can't be pinned/);
    await expect(pinned("afk/runner", async () => RUNNER)).rejects.toThrow(/names no tag/);
  });
});

describe("the afk-cell chart the agent upgrades to (AFK-3764)", () => {
  const key = releaseKey(RELEASE_PEM);
  const pkg = Buffer.from("the chart's package");
  const chart = (layers: string[]) => Buffer.from(JSON.stringify({ schemaVersion: 2, config: { digest: sha("cfg") }, layers: layers.map((digest) => ({ mediaType: "application/vnd.cncf.helm.chart.content.v1.tar+gzip", digest })) }));

  it("is installed only where its manifest carries the package pulled and is signed by the release key", async () => {
    const { reg, attach, manifests } = registry();
    const manifest = chart([sha(pkg)]);
    manifests.set("afk/charts/afk-cell:0.2.200", manifest);
    expect(await chartUnsignedBecause(reg, key, "afk/charts/afk-cell", "0.2.200", sha(pkg))).toMatch(/carries no signature/);
    attach("afk/charts/afk-cell", sha(manifest), [{ body: payload(sha(manifest)) }]);
    expect(await chartUnsignedBecause(reg, key, "afk/charts/afk-cell", "0.2.200", sha(pkg))).toBeNull();
  });

  it("refuses a signed manifest that doesn't carry the package pulled, and a chart signed by another key", async () => {
    const { reg, attach, manifests } = registry();
    const manifest = chart([sha("another package")]);
    manifests.set("afk/charts/afk-cell:0.2.200", manifest);
    attach("afk/charts/afk-cell", sha(manifest), [{ body: payload(sha(manifest)) }]);
    expect(await chartUnsignedBecause(reg, key, "afk/charts/afk-cell", "0.2.200", sha(pkg))).toMatch(/doesn't carry the package/);
    const mine = chart([sha(pkg)]);
    manifests.set("afk/charts/afk-cell:0.2.201", mine);
    attach("afk/charts/afk-cell", sha(mine), [{ body: payload(sha(mine)), key: other.privateKey }]);
    expect(await chartUnsignedBecause(reg, key, "afk/charts/afk-cell", "0.2.201", sha(pkg))).toMatch(/no signature by the release key/);
    expect(await chartUnsignedBecause(reg, key, "afk/charts/afk-cell", "0.2.202", sha(pkg))).toMatch(/not in the cell's Zot/);
  });
});

describe("the agent's verifying webhook (AFK-3764)", () => {
  const env = {
    CELL_NAME: "sp",
    CELL_NAMESPACE: "afk-cell-sp",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: ZOT,
    CELL_CLIENT_ROLE: "afk-cell-sp-client",
  };
  const kube = { get: async () => ({ metadata: { labels: {} } }) } as unknown as Kube;

  async function serving(agent: Agent, fn: (post: (url: string, body: unknown) => Promise<{ status: number; body: any }>) => Promise<void>) {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-verify-"));
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "tls.key"), "-out", path.join(dir, "tls.crt")], { stdio: "ignore" });
      const server = agent.admissionWebhook(dir, 0)!;
      await new Promise((r) => server.once("listening", r));
      const port = (server.address() as { port: number }).port;
      const post = (url: string, body: unknown) =>
        new Promise<{ status: number; body: any }>((resolve, reject) => {
          const req = request(`https://127.0.0.1:${port}${url}`, { method: "POST", rejectUnauthorized: false, headers: { "content-type": "application/json" } }, (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text.startsWith("{") ? JSON.parse(text) : text }));
          });
          req.on("error", reject);
          req.end(JSON.stringify(body));
        });
      try {
        await fn(post);
      } finally {
        server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const pod = (ref: string) => ({ apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview", request: { uid: "u-9", kind: { kind: "Pod" }, namespace: "sp-acme-sessions", object: { spec: { containers: [], volumes: [{ image: { reference: ref } }] } } } });

  it("answers /verify against the cell's Zot where it holds a release key, keeping what it found signed", async () => {
    const agent = new Agent(readConfig({ ...env, CELL_RELEASE_KEY: RELEASE_PEM }), kube);
    const { reg, attach } = registry();
    attach("afk/runner", RUNNER, [{ body: payload(RUNNER) }]);
    agent.zotRegistry = () => reg;
    await serving(agent, async (post) => {
      const ok = await post("/verify", pod(`${ZOT}/afk/runner:abc@${RUNNER}`));
      expect(ok.body.response).toEqual({ uid: "u-9", allowed: true });
      await post("/verify", pod(`${ZOT}/afk/runner:abc@${RUNNER}`));
      expect(reg.reads.filter((r) => r.startsWith("afk/runner:sha256-"))).toHaveLength(1);
      const unsigned = await post("/verify", pod(`${ZOT}/afk/runner:abc@${DEFAULT}`));
      expect(unsigned.body.response).toMatchObject({ uid: "u-9", allowed: false });
      // Found unsigned, it is read again at the next pod: a signature attached late is taken.
      await post("/verify", pod(`${ZOT}/afk/runner:abc@${DEFAULT}`));
      expect(reg.reads.filter((r) => r === `afk/runner:${signatureTag(DEFAULT)}`)).toHaveLength(2);
    });
  });

  it("serves no /verify where it holds no release key", async () => {
    const agent = new Agent(readConfig(env), kube);
    await serving(agent, async (post) => {
      expect((await post("/verify", pod(`${ZOT}/afk/runner:abc@${RUNNER}`))).status).toBe(404);
    });
  });

  it("pins afk images only while it verifies", async () => {
    const off = new Agent(readConfig(env), kube);
    expect(await off.pinAfk("afk/runner:abc")).toBe("afk/runner:abc");
    const on = new Agent(readConfig({ ...env, CELL_RELEASE_KEY: RELEASE_PEM }), kube);
    let reads = 0;
    on.zotDigest = async () => (reads++, RUNNER);
    expect(await on.pinAfk("afk/runner:abc")).toBe(`afk/runner:abc@${RUNNER}`);
    expect(await on.pinAfk("afk/runner:abc")).toBe(`afk/runner:abc@${RUNNER}`);
    expect(reads).toBe(1);
    expect(await on.pinAfk("products/shop/toolchain:abc")).toBe("products/shop/toolchain:abc");
  });
});

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart's releaseVerify (AFK-3764)", () => {
  const render = (values: string, part: "fence" | "cell", set: string[] = []) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      writeFileSync(path.join(dir, "key.pem"), RELEASE_PEM);
      const args = set.flatMap((s) => (s === "key" ? ["--set-file", `releaseVerify.key=${path.join(dir, "key.pem")}`] : ["--set", s]));
      return helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-sp", "-f", path.join(dir, "v.yaml"), "--set", `part=${part}`, ...args]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = `name: sp
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: Zot.sp.example.test }
sessions: { memory: 12Gi }
pool: { nodeSelector: { afk.dev-squad.com/cell: sp }, toleration: { key: afk.dev-squad.com/cell, value: sp } }
`;

  it("verifies by default wherever install.sh found a key: the webhook, its certificate, the agent's key and its port", () => {
    const fence = render(base, "fence", ["key"]);
    expect(fence).toContain("kind: ValidatingWebhookConfiguration");
    expect(fence).toContain("service: { name: afk-cell-agent, namespace: afk-cell-sp, path: /verify, port: 8443 }");
    expect(fence).toContain("name: afk-cell-placement-tls");
    expect(fence).toMatch(/caBundle: [A-Za-z0-9+/=]{100,}/);
    expect(fence).toContain('startsWith("zot.sp.example.test/afk/")');
    expect(fence).not.toContain("kind: MutatingWebhookConfiguration");
    const cell = render(base, "cell", ["key"]);
    expect(cell).toContain('{ name: CELL_RELEASE_KEY, value: "-----BEGIN PUBLIC KEY-----\\n');
    expect(cell).toContain("- ports: [{ port: 8443 }]");
  });

  it("verifies nothing where there is no key, or it is turned off", () => {
    for (const [set, part] of [[[], "fence"], [["releaseVerify.mode=off", "key"], "fence"]] as const) {
      const fence = render(base, part, [...set]);
      expect(fence).not.toContain("kind: ValidatingWebhookConfiguration");
      expect(fence).not.toContain("name: afk-cell-placement-tls");
    }
    expect(render(base, "cell")).not.toContain("{ name: CELL_RELEASE_KEY");
    expect(render(base, "cell", ["releaseVerify.mode=off", "key"])).not.toContain("{ name: CELL_RELEASE_KEY");
    expect(render(base, "cell")).not.toContain("- ports: [{ port: 8443 }]");
  });

  it("refuses `on` with no key, a mode it doesn't know, and a key that isn't PEM", () => {
    expect(() => render(base, "fence", ["releaseVerify.mode=on"])).toThrow(/releaseVerify.mode is on, but there is no release key/);
    expect(() => render(base, "fence", ["releaseVerify.mode=maybe"])).toThrow(/auto, on or off/);
    expect(() => render(base, "fence", ["releaseVerify.key=abc"])).toThrow(/not a PEM public key/);
  });

  it("shares the certificate with the placing webhook where the fence places by webhook", () => {
    const fence = render(base.replace("toleration: { key: afk.dev-squad.com/cell, value: sp } }", "toleration: { key: afk.dev-squad.com/cell, value: sp }, placeByPolicy: false }"), "fence", ["key"]);
    expect(fence.match(/name: afk-cell-placement-tls/g)).toHaveLength(1);
    const bundles = [...fence.matchAll(/caBundle: (\S+)/g)].map((m) => m[1]);
    expect(bundles).toHaveLength(2);
    expect(bundles[0]).toBe(bundles[1]);
  });
});
