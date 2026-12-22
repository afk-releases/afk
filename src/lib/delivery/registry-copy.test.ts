import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RegistryTargetSpec } from "../domain/releases";
import { StandInRegistry } from "./registry-stand-in.fixture";

/**
 * A released version of afk copied to an outside registry (AFK-12419), end
 * to end through the copy's own process: two stand-in OCI registries served
 * from this process, one as the `hub` target's Zot (reached through a
 * kubectl stand-in's port-forward, as a hub's Zot is) and one as the
 * outside registry, which signs in as ghcr.io does. The release is made
 * here and signed with a test P-256 key in cosign's form, as
 * release-signing.ts signs, and each copied signature is checked with the
 * verifier the cells run (cell-agent/release-verify.mts).
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-registry-copy-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { contextFor, evaluateDelivery } = await import("./deliver");
const { registryCopyCommand, registryDeps, registryTarget, versionIndex } = await import("./registry-copy");
const { Refusal } = await import("./types");
const { describeTarget, registryFromProblem, registryTargetSchema, targetProblem, targetWhere } = await import("./targets");
const { publishedEvidence } = await import("./published-gate");
const { chainProblem } = await import("./chain");
const { evidenceGates } = await import("../releases-gates");
const { signingPayload, signatureTag } = await import("../release-signing");
const { releaseKey, unsignedBecause, SIGNATURE_ANNOTATION, SIMPLE_SIGNING } = await import("../../../cell-agent/release-verify.mts");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=session", ...args], { cwd, encoding: "utf8" }).trim();
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const INDEX = "application/vnd.oci.image.index.v1+json";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
/** The most ghcr.io takes in one PATCH of an upload: 4 MiB. */
const GHCR_PATCH_MAX = 4 << 20;
/** The push account's token, which only the copy's process may hold. */
const TOKEN = "ghp_standintoken0000000000000000000000";

/**
 * The bound of every case that runs the copy's process: each starts
 * scripts/registry-copy.mts through tsx three times, about 2 s a start in a
 * check pod, and the first of a world's shape forks git a few dozen times
 * to build its template.
 */
const COPY_BOUND = 60_000;

const serving: Server[] = [];
afterEach(() => {
  for (const s of serving.splice(0)) s.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function listen(s: Server): Promise<number> {
  serving.push(s);
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
}

/** A certificate for the stand-in hub Zot's TLS, which the copy doesn't verify, as a port-forward's isn't. */
let tls: { key: string; cert: string } | null = null;
function selfSigned(): { key: string; cert: string } {
  if (tls) return tls;
  const dir = mkdtempSync(path.join(sandbox.home, "tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=zot", "-keyout", "zot.key", "-out", "zot.crt"], { cwd: dir, stdio: "ignore" });
  return (tls = { key: readFileSync(path.join(dir, "zot.key"), "utf8"), cert: readFileSync(path.join(dir, "zot.crt"), "utf8") });
}

/** kubectl that logs each call and holds a port-forward to `svc/zot` open on the stand-in hub Zot's port. */
function fakeKubectl(dir: string, port: number): { bin: string; calls: () => string[] } {
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "kubectl");
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  *"-n afk port-forward svc/zot "*) echo "Forwarding from 127.0.0.1:${port} -> 5000"; exec sleep 30 ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  return { bin, calls: () => readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n") };
}

/** An artefact signed with the test key in cosign's form beside it, as the train's cell attaches it: the signature manifest's digest. */
function signed(zot: StandInRegistry, key: KeyObject, a: { repo: string; digest: string; commit: string }): string {
  const { repo, digest, commit } = a;
  const payload = signingPayload(repo, digest, commit);
  const signature = sign("sha256", payload, { key, dsaEncoding: "der" }).toString("base64");
  const config = zot.blob(repo, Buffer.from("{}"));
  const layer = zot.blob(repo, payload);
  const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config }, layers: [{ mediaType: SIMPLE_SIGNING, ...layer, annotations: { [SIGNATURE_ANNOTATION]: signature } }] }));
  return zot.manifest(repo, signatureTag(digest), body, MANIFEST);
}

/** An image of `archs` platforms under `repo`, its index tagged: the index's digest. A `big` layer, where given, is one more layer every platform shares. */
function image(zot: StandInRegistry, repo: string, tag: string, o: { archs: string[]; big?: Buffer }): string {
  const { archs, big } = o;
  const shared = [zot.blob(repo, Buffer.from(`a layer of ${repo} both platforms share`)), ...(big ? [zot.blob(repo, big)] : [])];
  const platforms = archs.map((arch) => {
    const config = zot.blob(repo, Buffer.from(`{"architecture":"${arch}","config":{"Labels":{}}}`));
    const layer = zot.blob(repo, Buffer.from(`${repo}'s layer for ${arch}`.repeat(1000)));
    const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config }, layers: [...shared, layer].map((l) => ({ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", ...l })) }));
    return { mediaType: MANIFEST, digest: zot.manifest(repo, sha(body), body, MANIFEST), size: body.length, platform: { architecture: arch, os: "linux" } };
  });
  return zot.manifest(repo, tag, Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: INDEX, manifests: platforms })), INDEX);
}

/** A release the hub's Zot holds, signed: hub on one platform, runner and agent on two, and the cell chart; `big`, where given, a layer of the hub's. */
function release(zot: StandInRegistry, key: KeyObject, commit: string, big?: Buffer) {
  const short = commit.slice(0, 12);
  const out = {} as Record<"hub" | "runner" | "agent" | "chart", { digest: string; signature: string }>;
  for (const [name, archs] of [["hub", ["arm64"]], ["runner", ["arm64", "amd64"]], ["agent", ["arm64", "amd64"]]] as const) {
    const digest = image(zot, `afk/${name}`, short, { archs: [...archs], big: name === "hub" ? big : undefined });
    out[name] = { digest, signature: signed(zot, key, { repo: `afk/${name}`, digest, commit }) };
  }
  const pkg = zot.blob("afk/charts/afk-cell", Buffer.from("the cell chart's archive"));
  const cfg = zot.blob("afk/charts/afk-cell", Buffer.from('{"name":"afk-cell","version":"0.3.7"}'));
  const chartBody = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: { mediaType: "application/vnd.cncf.helm.config.v1+json", ...cfg }, layers: [{ mediaType: "application/vnd.cncf.helm.chart.content.v1.tar+gzip", ...pkg }] }));
  const chart = zot.manifest("afk/charts/afk-cell", "0.3.7", chartBody, MANIFEST);
  out.chart = { digest: chart, signature: signed(zot, key, { repo: "afk/charts/afk-cell", digest: chart, commit }) };
  return { ...out, pkg: pkg.digest, short };
}

/** What changes a world's repos or its hub's Zot: the rest of a world's options touch only the outside registry. */
type Shape = { chartIn?: boolean; big?: Buffer; k3s?: boolean };

/**
 * afk and afk-deploy as a world of `shape` holds them, their bares as
 * `prepareBare` makes them with public-repo's mirror cut in afk's, and the
 * release signed in the hub's Zot: built once a file for each shape, under
 * `dir`, since git forked for every test was most of a test's own time
 * (AFK-14728). A world copies them to its own paths and its own Zot.
 */
interface Template {
  dir: string;
  afk: string[];
  pub: string;
  version: string;
  later: string;
  zot: StandInRegistry;
  rel: ReturnType<typeof release>;
  pem: string;
  publicKey: KeyObject;
}

const templates = new Map<string, Promise<Template>>();
function template(o: Shape): Promise<Template> {
  const key = JSON.stringify([o.chartIn === true, o.k3s === true, o.big ? sha(o.big) : null]);
  let t = templates.get(key);
  if (!t) templates.set(key, (t = buildTemplate(o)));
  return t;
}

async function buildTemplate(o: Shape): Promise<Template> {
  const dir = mkdtempSync(path.join(sandbox.home, "template-"));
  const afkPath = path.join(dir, "afk");
  const deployPath = path.join(dir, "afk-deploy");
  // afk: three commits, the release built at the second.
  mkdirSync(afkPath, { recursive: true });
  git(afkPath, "init", "-q", "-b", "main");
  const afk: string[] = [];
  for (const n of [1, 2, 3]) {
    writeFileSync(path.join(afkPath, "CHANGES.md"), `change ${n}\n`);
    git(afkPath, "add", ".");
    git(afkPath, "commit", "-qm", `change ${n}`);
    afk.push(git(afkPath, "rev-parse", "HEAD"));
  }
  const afkBare = path.join(dir, "afk.git");
  await prepareBare(afkBare, afkPath);
  // public-repo's mirror: one root commit cut at afk's second commit, as publish.ts writes it.
  const pub = git(afkBare, "commit-tree", `${afk[1]}^{tree}`, "-m", `afk, published from one clean root\n\nPublished-from: ${afk[1]}\n`);
  git(afkBare, "update-ref", "refs/afk/published/public-repo", pub);

  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const zot = new StandInRegistry();
  const rel = release(zot, privateKey, afk[1], o.big);
  const entry = (name: "hub" | "runner" | "agent", tag = rel.short) => ({ from: `release/${name}`, digest: rel[name].digest, to: `afk/${name}`, tag, signature: rel[name].signature });
  mkdirSync(path.join(deployPath, "hub"), { recursive: true });
  git(deployPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(deployPath, "afk.commit"), `${afk[1]}\n`);
  writeFileSync(
    path.join(deployPath, "hub/release.json"),
    JSON.stringify({
      commit: afk[1],
      cell: "example",
      key: pem,
      images: [entry("hub"), entry("runner"), ...(o.chartIn ? [entry("agent")] : []), ...(o.k3s ? [{ from: "release/k3s-upgrade", digest: `sha256:${"6".repeat(64)}`, to: "afk/k3s-upgrade", tag: rel.short, signature: `sha256:${"5".repeat(64)}` }] : [])],
      chart: o.chartIn ? { from: "release/charts/afk-cell", digest: rel.chart.digest, to: "afk/charts/afk-cell", tag: "0.3.7", signature: rel.chart.signature } : null,
    }),
  );
  writeFileSync(path.join(deployPath, "hub/values.yaml"), `cells:\n  chart:\n    version: 0.3.7\n    digest: ${rel.pkg}\n    agentImage: afk/agent:${rel.short}@${rel.agent.digest}\n`);
  git(deployPath, "add", ".");
  git(deployPath, "commit", "-qm", "the hub runs afk's second change");
  const version = git(deployPath, "rev-parse", "HEAD");
  // A later version, whose release file names afk's third change, which public-repo hasn't published.
  const named = JSON.parse(readFileSync(path.join(deployPath, "hub/release.json"), "utf8"));
  writeFileSync(path.join(deployPath, "hub/release.json"), JSON.stringify({ ...named, commit: afk[2] }));
  git(deployPath, "commit", "-qam", "the hub runs afk's third change");
  const later = git(deployPath, "rev-parse", "HEAD");
  await prepareBare(path.join(dir, "afk-deploy.git"), deployPath);
  return { dir, afk, pub, version, later, zot, rel, pem, publicKey };
}

/** A stand-in registry holding what `r` holds, in maps of its own, so a test's deletes stay its own; with nothing seen yet. */
function zotCopy(r: StandInRegistry): StandInRegistry {
  const copy = new StandInRegistry();
  for (const [repo, held] of r.blobs) copy.blobs.set(repo, new Map(held));
  for (const [repo, held] of r.manifests) copy.manifests.set(repo, new Map(held));
  return copy;
}

/**
 * afk and afk-deploy, a release in the hub's Zot, and three targets: `hub`,
 * the helm target installing the hub; `ghcr`, copying its release to the
 * outside registry; and `public-repo`, whose mirror has published the
 * release's afk commit. `chartIn` puts the chart in the release file, else
 * the hub's values name it alone, as a release that didn't move the chart.
 * `patchMax` has the outside registry refuse a PATCH body over it, as
 * ghcr.io does, and gives the hub image a layer of `big` bytes. Each world is
 * a product of its own, with its own checkouts, bares and Zot, copied from
 * its shape's template.
 */
async function world(o: Shape & { anonymousReads?: boolean; patchMax?: number } = {}) {
  const t = await template(o);
  const p = await db.createProduct(`registry ${Math.random().toString(36).slice(2)}`);
  const afkRepo = await db.createProductRepo(p.id, "afk");
  const deployRepo = await db.createProductRepo(p.id, "afk-deploy");
  const product = (await db.getProduct(p.id))!;
  cpSync(path.join(t.dir, "afk"), afkRepo.localPath, { recursive: true });
  cpSync(path.join(t.dir, "afk-deploy"), deployRepo.localPath, { recursive: true });
  cpSync(path.join(t.dir, "afk.git"), bareRepoPath(product.slug, "afk"), { recursive: true });
  cpSync(path.join(t.dir, "afk-deploy.git"), bareRepoPath(product.slug, "afk-deploy"), { recursive: true });
  const { afk, pub, version, later, rel, pem, publicKey } = t;
  const zot = zotCopy(t.zot);

  const outside = new StandInRegistry({ login: { user: "afk-releases-push", token: TOKEN }, anonymousReads: o.anonymousReads ?? true, base: () => `http://127.0.0.1:${outsidePort}`, patchMax: o.patchMax });
  const outsidePort = await listen(createServer(outside.handler));
  const zotPort = await listen(createTlsServer(selfSigned(), zot.handler));
  const k = fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-")), zotPort);
  vi.stubEnv("AFK_KUBECTL", k.bin);

  await db.putDeliveryTarget(product.id, "hub", { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "afk-example", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } });
  await db.putDeliveryTarget(product.id, "public-repo", { kind: "publish", repo: "afk", to: "afk-releases/afk", branch: "main" });
  const spec: RegistryTargetSpec = {
    kind: "registry",
    repo: "afk-deploy",
    from: "hub",
    images: { repo: "afk", from: { release: "hub/release.json#commit" } },
    host: `127.0.0.1:${outsidePort}`,
    prefix: "afk-releases/afk",
    user: "afk-releases-push",
    token: "openbao:delivery/afk/clients/fixture/afk-releases-push-token",
  };
  const target = await db.putDeliveryTarget(product.id, "ghcr", spec);
  vi.spyOn(registryDeps, "token").mockImplementation(async () => TOKEN);
  const scan = vi.spyOn(registryDeps, "scan").mockImplementation(async () => ({ sha: "main", findings: [], secrets: null, read: {} as never, bytes: 0 }));
  return { product, target, spec, version, later, afk, pub, zot, outside, rel, pem, k, scan, publicKey };
}

/** The outside registry as the cells' verifier reads a Zot. */
const reader = (r: StandInRegistry) => ({
  manifest: async (repo: string, ref: string) => r.manifests.get(repo)?.get(ref)?.body ?? null,
  blob: async (repo: string, digest: string) => r.blobs.get(repo)?.get(digest) ?? null,
});

/** Evaluate, execute and verify, as a confirmed delivery runs them. */
async function deliver(w: Awaited<ReturnType<typeof world>>, log: string[] = []) {
  const ctx = await contextFor(w.product, w.target, w.version, log);
  const judged = await registryTarget.evaluate(ctx);
  if (judged.items.length) {
    await registryTarget.execute(ctx, judged);
    await registryTarget.verify(ctx, judged);
  }
  return { judged, log, ctx };
}

describe("a registry target's declaration (AFK-12419)", () => {
  const ghcr: RegistryTargetSpec = {
    kind: "registry",
    repo: "afk-deploy",
    from: "hub",
    images: { repo: "afk", from: { release: "hub/release.json#commit" } },
    host: "ghcr.io",
    prefix: "afk-releases/afk",
    user: "afk-releases-push",
    token: "openbao:delivery/afk/clients/fixture/afk-releases-push-token",
  };
  const product = { name: "afk", repos: [{ name: "afk" }, { name: "afk-deploy" }] } as never;
  const hubSpec = { kind: "helm" as const, repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "c", credential: null, health: null };
  const hub = { name: "hub", spec: hubSpec };

  it("reads as the plan's table words it, where a briefing and Releases name it and on its card", () => {
    expect(registryTargetSchema.parse({ ...ghcr, place: { installation: "afk-releases on GitHub", rung: "released", group: "afk" } }).host).toBe("ghcr.io");
    expect(targetWhere(ghcr)).toBe("copies afk's releases to ghcr.io/afk-releases/afk");
    expect(describeTarget("ghcr", { ...ghcr, place: { installation: "afk-releases on GitHub", rung: "released", group: "afk" } })).toEqual([
      "ghcr: copies each released version of afk to ghcr.io/afk-releases/afk by digest, which nothing else writes",
      "from: hub",
      "copies every image the release names, on each platform its index names, and the afk-cell chart the version runs, each with its cosign signature beside it and none of them changed",
      "tags each with the afk commit, and with the public commit where the product's publish target has published it, the chart with its version too, beside a version index at afk-releases/afk/release; it never moves a tag",
      "refuses a version whose images the release-image scan finds anything in, one whose tag the registry holds at another digest, and a rollback, since a registry takes nothing back",
      "reads each digest and signature back with no sign-in, where the registry answers one",
      "token: openbao:delivery/afk/clients/fixture/afk-releases-push-token, signing in as afk-releases-push",
      "afk-releases on GitHub, released, in group afk",
    ]);
  });

  it("takes a commit of the repo its from target delivers, and refuses what can't stand", () => {
    expect(targetProblem(product, "ghcr", ghcr)).toBeNull();
    expect(targetProblem(product, "hub", { ...ghcr, from: "hub" })).toMatch(/from names hub itself/);
    expect(targetProblem(product, "ghcr", { ...ghcr, images: { repo: "afk-deploy", from: { release: "hub/release.json#commit" } } })).toMatch(/delivered repo already/);
    expect(targetProblem(product, "ghcr", { ...ghcr, host: "127.0.0.1:5000" })).toBeNull();
    expect(registryTargetSchema.safeParse({ ...ghcr, host: "https://ghcr.io" }).success).toBe(false);
    expect(registryTargetSchema.safeParse({ ...ghcr, prefix: "Afk/Releases" }).success).toBe(false);
    expect(registryFromProblem(ghcr, [hub])).toBeNull();
    expect(registryFromProblem(ghcr, [])).toMatch(/no delivery target hub/);
    expect(registryFromProblem(ghcr, [{ name: "hub", spec: { ...hubSpec, script: "deploy/cell/install.sh x" } }])).toMatch(/not deploy\/hub\/install.sh/);
    expect(registryFromProblem({ ...ghcr, images: { repo: "afk", from: { release: "hub/values.yaml#x" } } }, [hub])).toMatch(/names the commit at hub\/release.json#commit/);
    expect(registryFromProblem({ ...ghcr, repo: "other" }, [hub])).toMatch(/delivers afk-deploy/);
  });

  it("stands as the step after hub in a chain of afk-deploy commits, held by watched and published", () => {
    const t = (name: string, spec: unknown) => ({ id: name, productId: "p", name, spec, createdAt: "", updatedAt: "" }) as never;
    const targets = [t("hub", hubSpec), t("ghcr", ghcr), t("public-repo", { kind: "publish", repo: "afk", to: "afk-releases/afk", branch: "main" }), t("vercel", { kind: "vercel", repo: "site" })];
    const steps = (gates: unknown[]) => ({ artefact: "the hub", steps: [{ target: "hub", gates: [] }, { target: "ghcr", gates }] }) as never;
    expect(chainProblem("hub", steps([{ gate: "watched" }, { gate: "published" }]), targets, [])).toBeNull();
    expect(chainProblem("hub", steps([{ gate: "watched" }, { gate: "published", target: "public-repo" }]), targets, [])).toBeNull();
    expect(chainProblem("hub", steps([{ gate: "published", target: "vercel" }]), targets, [])).toMatch(/ghcr's published names vercel, a vercel target/);
    expect(chainProblem("hub", steps([{ gate: "published", target: "nope" }]), targets, [])).toMatch(/there is no delivery target nope/);
  });
});

describe("a released version copied to an outside registry (AFK-12419)", { timeout: COPY_BOUND }, () => {
  it("copies every image, the chart and each signature by digest, unchanged, with its tags and the version index, and reads each back with no sign-in", async () => {
    const w = await world({ chartIn: true });
    const { judged, log } = await deliver(w);
    const afk12 = w.afk[1].slice(0, 12);
    const pub12 = w.pub.slice(0, 12);
    const out = w.outside;
    for (const name of ["hub", "runner", "agent"] as const) {
      const repo = `afk-releases/afk/${name}`;
      // The same bytes as the hub's Zot holds, so the same digest hub ran, under both commits.
      expect(out.tagged(repo, afk12)).toBe(w.rel[name].digest);
      expect(out.tagged(repo, pub12)).toBe(w.rel[name].digest);
      expect(out.manifests.get(repo)!.get(afk12)!.body).toEqual(w.zot.manifests.get(`afk/${name}`)!.get(w.rel.short)!.body);
      // Every platform its index names, and every blob of each.
      for (const [d, data] of w.zot.blobs.get(`afk/${name}`)!) expect(out.blobs.get(repo)!.get(d)).toEqual(data);
      expect(out.tagged(repo, signatureTag(w.rel[name].digest))).toBe(w.rel[name].signature);
      // The verifier the cells run reads each copied signature as the release key's.
      expect(await unsignedBecause(reader(out), releaseKey(w.pem), repo, w.rel[name].digest)).toBeNull();
    }
    const chart = "afk-releases/afk/charts/afk-cell";
    for (const t of ["0.3.7", afk12, pub12]) expect(out.tagged(chart, t)).toBe(w.rel.chart.digest);
    expect(await unsignedBecause(reader(out), releaseKey(w.pem), chart, w.rel.chart.digest)).toBeNull();
    // A signature by another key is no signature of the release key's.
    const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(await unsignedBecause(reader(out), releaseKey(other), "afk-releases/afk/hub", w.rel.hub.digest)).toMatch(/no signature by the release key/);

    // The version index, under both commits, naming each digest and the public repo as its source, the key as information only.
    const index = "afk-releases/afk/release";
    expect(out.tagged(index, afk12)).toBe(judged.pins.index);
    expect(out.tagged(index, pub12)).toBe(judged.pins.index);
    const m = JSON.parse(out.manifests.get(index)!.get(afk12)!.body.toString());
    expect(m.artifactType).toBe("application/vnd.afk.release.v1+json");
    expect(m.annotations["org.opencontainers.image.source"]).toBe("https://github.com/afk-releases/afk");
    const body = JSON.parse(out.blobs.get(index)!.get(m.layers[0].digest)!.toString());
    expect(body).toMatchObject({ commit: w.afk[1], publicCommit: w.pub, chart: { version: "0.3.7", digest: w.rel.chart.digest, signature: w.rel.chart.signature } });
    expect(Object.keys(body.images).sort()).toEqual(["agent", "hub", "runner"]);
    expect(body.images.hub).toEqual({ repository: `${w.spec.host}/afk-releases/afk/hub`, digest: w.rel.hub.digest, signature: w.rel.hub.signature });
    expect(body.key.use).toMatch(/^information only/);

    // Pushes signed in with the login and token; the read-back went with none.
    expect(out.seen.filter((s) => s.line === "GET /token").some((s) => s.auth === `Basic ${Buffer.from(`afk-releases-push:${TOKEN}`).toString("base64")}`)).toBe(true);
    expect(log.join("\n")).toMatch(/read back from 127\.0\.0\.1:\d+ at the digests copied, with no sign-in/);
    // The scan read the images from the hub's Zot the copy read them from, by the digests copied.
    expect(w.scan.mock.calls[0][2].images.map((i: { name: string; digest: string }) => [i.name, i.digest])).toEqual([["hub", w.rel.hub.digest], ["runner", w.rel.runner.digest], ["agent", w.rel.agent.digest]]);
    expect(w.scan.mock.calls[0][2].source.namespace).toBe("afk");
  });

  it("leaves out the k3s upgrade image an installation pins for its own node, which the hub's Zot need not even hold (AFK-13696)", async () => {
    const w = await world({ chartIn: true, k3s: true });
    const { judged } = await deliver(w);
    expect([...w.outside.manifests.keys()].filter((r) => r.includes("k3s"))).toEqual([]);
    const index = "afk-releases/afk/release";
    const m = JSON.parse(w.outside.manifests.get(index)!.get(w.afk[1].slice(0, 12))!.body.toString());
    expect(Object.keys(JSON.parse(w.outside.blobs.get(index)!.get(m.layers[0].digest)!.toString()).images).sort()).toEqual(["agent", "hub", "runner"]);
    expect(judged.items.map((i) => i.what).join("\n")).not.toContain("k3s");
  });

  it("pushes a blob over ghcr.io's 4 MiB PATCH limit in bodies within it, and the registry holds it whole at its digest (AFK-13441)", async () => {
    const big = randomBytes(9 << 20);
    const w = await world({ chartIn: true, patchMax: GHCR_PATCH_MAX, big });
    const { log } = await deliver(w);
    const repo = "afk-releases/afk/hub";
    expect(w.outside.tagged(repo, w.afk[1].slice(0, 12))).toBe(w.rel.hub.digest);
    const held = w.outside.blobs.get(repo)!.get(sha(big))!;
    expect(held.length).toBe(big.length);
    expect(sha(held)).toBe(sha(big));
    // Three PATCHes for the big layer, two of them at the limit; none over it.
    expect(w.outside.patches.filter((n) => n === GHCR_PATCH_MAX)).toHaveLength(2);
    expect(Math.max(...w.outside.patches)).toBeLessThanOrEqual(GHCR_PATCH_MAX);
    expect(log.join("\n")).toMatch(/read back from 127\.0\.0\.1:\d+ at the digests copied/);
  });

  it("has the stand-in refuse a PATCH body over its limit as ghcr.io does, and take one at it (AFK-13441)", async () => {
    const r = new StandInRegistry({ patchMax: GHCR_PATCH_MAX });
    const base = `http://127.0.0.1:${await listen(createServer(r.handler))}`;
    const at = async () => (await fetch(`${base}/v2/fixture/blobs/uploads/`, { method: "POST" })).headers.get("location")!;
    const patch = async (n: number) => fetch(`${base}${await at()}`, { method: "PATCH", body: Buffer.alloc(n) });
    const over = await patch(GHCR_PATCH_MAX + 1);
    expect(over.status).toBe(416);
    expect(await over.json()).toEqual({ errors: [{ code: "REQUESTED_RANGE_NOT_SATISFIABLE", message: "the request body is too large and exceeds the maximum permissible limit of 4.00MiB" }] });
    expect((await patch(GHCR_PATCH_MAX)).status).toBe(202);
  });

  it("copies nothing for a version whose every tag the registry holds at its digest already, and writes the same index", async () => {
    const w = await world({ chartIn: true });
    const first = await deliver(w);
    const puts = w.outside.puts.length;
    const again = await deliver(w);
    expect(again.judged.items).toEqual([]);
    expect(again.judged.pins.index).toBe(first.judged.pins.index);
    expect(w.outside.puts.length).toBe(puts);
    expect(again.log.join("\n")).toMatch(/holds every tag of afk [0-9a-f]{7} at its digest already: nothing to copy/);
  });

  it("copies the chart and agent image the hub's values name where the release file names no chart", async () => {
    const w = await world({ chartIn: false });
    await deliver(w);
    expect(w.outside.tagged("afk-releases/afk/charts/afk-cell", "0.3.7")).toBe(w.rel.chart.digest);
    expect(w.outside.tagged("afk-releases/afk/agent", w.afk[1].slice(0, 12))).toBe(w.rel.agent.digest);
    expect(await unsignedBecause(reader(w.outside), releaseKey(w.pem), "afk-releases/afk/charts/afk-cell", w.rel.chart.digest)).toBeNull();
  });

  it("reads back with the token where the registry answers no anonymous read", async () => {
    const w = await world({ chartIn: true, anonymousReads: false });
    const { log } = await deliver(w);
    expect(log.join("\n")).toMatch(/answers no anonymous read of afk-releases\/afk\/hub/);
    expect(log.join("\n")).toMatch(/with the token, since it answers no anonymous read/);
  });

  it("fails a read-back that doesn't match the digest copied", async () => {
    const w = await world({ chartIn: true });
    const ctx = await contextFor(w.product, w.target, w.version, []);
    const judged = await registryTarget.evaluate(ctx);
    await registryTarget.execute(ctx, judged);
    const tag = w.afk[1].slice(0, 12);
    w.outside.lie = `afk-releases/afk/runner:${tag}`;
    await expect(registryTarget.verify(ctx, judged)).rejects.toThrow(`/afk-releases/afk/runner:${tag} reads sha256:${"0".repeat(64)}, not the ${w.rel.runner.digest} copied`);
  });
});

/** cosign, where the machine has it: `AFK_COSIGN`, else on PATH. The lander's check pods have none, so this is a Do's proof. */
const cosign = (() => {
  const bin = process.env.AFK_COSIGN ?? "cosign";
  try {
    execFileSync(bin, ["version"], { cwd: tmpdir(), stdio: "ignore" });
    return bin;
  } catch {
    return null;
  }
})();

describe.skipIf(!cosign)("cosign on a copied release (AFK-12419)", { timeout: COPY_BOUND }, () => {
  it("verifies each copied image and the chart with --key and the release key", async () => {
    const w = await world({ chartIn: true });
    await deliver(w);
    const key = path.join(mkdtempSync(path.join(sandbox.home, "key-")), "release.pub");
    writeFileSync(key, w.pem);
    for (const [name, digest] of [["hub", w.rel.hub.digest], ["runner", w.rel.runner.digest], ["agent", w.rel.agent.digest], ["charts/afk-cell", w.rel.chart.digest]]) {
      // Asynchronously: the registry it reads is served from this process.
      const { stdout: out } = await promisify(execFile)(cosign!, ["verify", "--key", key, "--insecure-ignore-tlog=true", "--allow-http-registry", `${w.spec.host}/afk-releases/afk/${name}@${digest}`], { encoding: "utf8" });
      expect(JSON.parse(out)[0].critical.image["docker-manifest-digest"]).toBe(digest);
    }
  });
});

describe("what a registry target refuses (AFK-12419)", { timeout: COPY_BOUND }, () => {
  it("refuses a version in whose images the scan finds anything, naming each finding and never its value", async () => {
    const w = await world({ chartIn: true });
    w.scan.mockImplementation(async () => ({ sha: "main", findings: [{ image: "hub", platform: "linux/arm64", kind: "an identifier from this product's private repos", where: "app/server.js", value: "never shown" } as never], secrets: null, read: {} as never, bytes: 0 }));
    const ctx = await contextFor(w.product, w.target, w.version, []);
    const e = await registryTarget.evaluate(ctx).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Refusal);
    expect((e as Error).message).toBe("hub on linux/arm64 carries an identifier from this product's private repos at app/server.js");
    expect(w.outside.puts).toEqual([]);
  });

  it("refuses a tag the registry holds at another digest, and never moves it", async () => {
    const w = await world({ chartIn: true });
    const tag = w.afk[1].slice(0, 12);
    const other = w.outside.manifest("afk-releases/afk/runner", tag, Buffer.from('{"schemaVersion":2}'), MANIFEST);
    const ctx = await contextFor(w.product, w.target, w.version, []);
    const e = await registryTarget.evaluate(ctx).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Refusal);
    expect((e as Error).message).toBe(`${w.spec.host}/afk-releases/afk/runner already holds ${tag} at another digest`);
    expect(w.outside.tagged("afk-releases/afk/runner", tag)).toBe(other);
  });

  it("refuses a rollback: an afk commit the last one copied isn't an ancestor of", async () => {
    const w = await world({ chartIn: true });
    const d = await db.recordEvaluation({ productId: w.product.id, target: "ghcr", version: w.version, changes: [], changeText: "", pins: { afk: w.afk[2] }, sessionId: null, job: "ops_manager", evidence: [] });
    await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date().toISOString() });
    const ctx = await contextFor(w.product, w.target, w.version, []);
    const e = await registryTarget.evaluate(ctx).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Refusal);
    expect((e as Error).message).toBe(`a registry takes nothing back, so ghcr copies only versions after the last it copied: afk ${w.afk[1].slice(0, 7)} doesn't descend from afk ${w.afk[2].slice(0, 7)}`);
  });

  it("ends the delivery refused with the refusal's words as its judgement, where any other throw ends it failed", async () => {
    const w = await world({ chartIn: true });
    w.scan.mockImplementation(async () => ({ sha: "main", findings: [{ image: "runner", platform: "linux/amd64", kind: "a secret gitleaks finds", where: "etc/x" } as never], secrets: null, read: {} as never, bytes: 0 }));
    const policy = {
      opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-12-01T00:00:00.000Z" }) as never,
      getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: ghcr by ops_manager\n```\n" }) as never,
    };
    const e = (await evaluateDelivery(w.product, "ghcr", w.version, { sessionId: null, job: "ops_manager" }, policy).catch((x: unknown) => x)) as Error & { deliveryId: string };
    expect(e.message).toMatch(/ghcr at [0-9a-f]{7} is refused \(delivery .*\): runner on linux\/amd64 carries a secret gitleaks finds at etc\/x/);
    expect(await db.getDelivery(e.deliveryId)).toMatchObject({ state: "refused", judgement: "runner on linux/amd64 carries a secret gitleaks finds at etc/x" });
    w.zot.manifests.get("afk/runner")!.delete(w.rel.runner.digest);
    const f = (await evaluateDelivery(w.product, "ghcr", w.version, { sessionId: null, job: "ops_manager" }, policy).catch((x: unknown) => x)) as Error & { deliveryId: string };
    expect((await db.getDelivery(f.deliveryId))!.state).toBe("failed");
  });

  it("fails, naming the digest, where the hub's Zot no longer holds what the release names", async () => {
    const w = await world({ chartIn: true });
    w.zot.manifests.get("afk/runner")!.delete(w.rel.runner.digest);
    const ctx = await contextFor(w.product, w.target, w.version, []);
    const e = await registryTarget.evaluate(ctx).catch((x: unknown) => x);
    expect(e).not.toBeInstanceOf(Refusal);
    expect((e as Error).message).toContain(`hub's Zot no longer holds afk/runner@${w.rel.runner.digest}`);
  });

  it("refuses an artefact with no signature beside it", async () => {
    const w = await world({ chartIn: true });
    w.zot.manifests.get("afk/hub")!.delete(signatureTag(w.rel.hub.digest));
    const ctx = await contextFor(w.product, w.target, w.version, []);
    await expect(registryTarget.evaluate(ctx)).rejects.toThrow(/hub at sha256:[0-9a-f]{12} carries no signature by afk's release key/);
  });
});

describe("the registry's token (AFK-12419)", { timeout: COPY_BOUND }, () => {
  it("reaches the copy's process on its stdin alone: never its argv, its environment, a log line or a file of the delivery's", async () => {
    const w = await world({ chartIn: true });
    const seen = mkdtempSync(path.join(sandbox.home, "argv-"));
    const real = registryCopyCommand();
    // A wrapper that keeps the copy's argv and environment, then runs it: node, so the recorder traces it, where a shell
    // started at the server's working directory would hold the whole repo (AFK-14727).
    const wrapper = path.join(seen, "copy.mjs");
    const kept = `import { appendFileSync } from "node:fs";\nimport { spawnSync } from "node:child_process";\nconst args = process.argv.slice(2);\nappendFileSync(${JSON.stringify(path.join(seen, "argv"))}, args.join(" ") + "\\n");\nappendFileSync(${JSON.stringify(path.join(seen, "env"))}, Object.entries(process.env).map(([k, v]) => k + "=" + v).join("\\n") + "\\n");\n`;
    writeFileSync(wrapper, `${kept}process.exit(spawnSync(${JSON.stringify(real.command)}, args, { stdio: "inherit" }).status ?? 1);\n`);
    vi.spyOn(registryDeps, "command").mockImplementation(() => ({ command: process.execPath, args: [wrapper, ...real.args] }));
    const { log, ctx } = await deliver(w);
    expect(w.outside.tagged("afk-releases/afk/hub", w.afk[1].slice(0, 12))).toBe(w.rel.hub.digest);
    expect(readFileSync(path.join(seen, "argv"), "utf8")).not.toContain(TOKEN);
    expect(readFileSync(path.join(seen, "env"), "utf8")).not.toContain(TOKEN);
    expect(log.join("\n")).not.toContain(TOKEN);
    const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(path.join(dir, f)).isDirectory() ? files(path.join(dir, f)) : [path.join(dir, f)]));
    for (const f of files(ctx.work)) expect(readFileSync(f, "utf8")).not.toContain(TOKEN);
    expect(w.k.calls().join("\n")).not.toContain(TOKEN);
  });
});

describe("the published gate (AFK-12419)", { timeout: COPY_BOUND }, () => {
  it("is met once the product's publish target has published the release file's afk commit, the root commit counting for the commit it was cut at", async () => {
    const w = await world({ chartIn: true });
    const targets = await db.listDeliveryTargets(w.product.id);
    const git = bareRepoPath(w.product.slug, "afk-deploy");
    const met = await publishedEvidence({ product: w.product, target: w.target, targets, git, version: w.version });
    expect(met).toMatchObject({ key: "published", met: true, label: `published: public-repo published afk ${w.afk[1].slice(0, 7)} as ${w.pub.slice(0, 7)}` });
    expect(evidenceGates([met])[0]).toMatchObject({ label: `published: as ${w.pub.slice(0, 7)}`, mark: "met" });
  });

  it("holds a version whose afk commit isn't published yet, and is met with words saying so where nothing publishes afk", async () => {
    const w = await world({ chartIn: true });
    const later = w.later;
    const targets = await db.listDeliveryTargets(w.product.id);
    const gitDir = bareRepoPath(w.product.slug, "afk-deploy");
    const held = await publishedEvidence({ product: w.product, target: w.target, targets, git: gitDir, version: later });
    expect(held).toMatchObject({ met: false, label: `published: public-repo hasn't published afk ${w.afk[2].slice(0, 7)} yet` });
    expect(evidenceGates([held])[0]).toMatchObject({ label: "published: not yet", mark: "not-yet" });
    const none = await publishedEvidence({ product: w.product, target: w.target, targets: targets.filter((t) => t.name !== "public-repo"), git: gitDir, version: later });
    expect(none).toMatchObject({ met: true, label: "published: nothing of this product publishes afk, so there is no publication to wait for" });
  });
});

describe("the version index (AFK-12419)", () => {
  it("is byte for byte the same for one version, so a second copy finds its tags at the same digest", () => {
    const o = { commit: "a".repeat(40), publicCommit: "b".repeat(40), prefix: "afk-releases/afk", host: "ghcr.io", source: "https://github.com/afk-releases/afk", key: "PEM", chartVersion: "0.3.7" };
    const artefacts = [
      { name: "runner", digest: `sha256:${"1".repeat(64)}`, signature: `sha256:${"2".repeat(64)}`, chart: false },
      { name: "hub", digest: `sha256:${"3".repeat(64)}`, signature: `sha256:${"4".repeat(64)}`, chart: false },
    ];
    expect(versionIndex({ ...o, artefacts }).digest).toBe(versionIndex({ ...o, artefacts: [...artefacts].reverse() }).digest);
    expect(versionIndex({ ...o, artefacts }).digest).not.toBe(versionIndex({ ...o, publicCommit: null, artefacts }).digest);
  });
});
