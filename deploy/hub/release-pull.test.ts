import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StandInRegistry } from "../../src/lib/delivery/registry-stand-in.fixture";
import { versionIndex } from "../../src/lib/delivery/registry-copy";
import { signatureTag, signingPayload } from "../../src/lib/release-signing";
import { CHART_YAML, countedPaths, shippedFilesOf, UNCOUNTED } from "../../src/lib/cells/chart-version";
import { releaseKey, SIGNATURE_ANNOTATION, SIMPLE_SIGNING, unsignedBecause } from "../../cell-agent/release-verify.mts";

/**
 * afk's published releases pulled as an installation pulls them (AFK-12421):
 * deploy/hub/release_pull.py, release_index.py, release_check.py and
 * release_layout.py through deploy/local/images-fetch.py's release,
 * deploy/hub/pull-release.py and publish-release.py's diff, against a stand-in
 * registry served here over TLS as ghcr.io serves one: a 401 with a Bearer
 * challenge, an anonymous token, and each blob redirected to a host that takes
 * no token. The release is made here as afk's copy writes one: each image an
 * index of two platforms, the chart a helm package, each signed in cosign's
 * form as release-signing.ts signs with a test P-256 key, and the version
 * index registry-copy.ts writes.
 */
const ROOT = path.join(__dirname, "..", "..");
const PREFIX = "afk-releases/afk";
const COMMIT = "c0ffee0123456789abcdef0123456789abcdef01";
const PUBLIC = "5eed0123456789abcdef0123456789abcdef0123";
// The afk commits the public repo's two earlier commits mirror: its root's, and the last to change the agent's source.
const ROOT_FROM = "2007000000000000000000000000000000000000";
const CARRIED = "ca44ed0000000000000000000000000000000000";
// Another release's afk commit, older than the pin's.
const OLDER = "01de400000000000000000000000000000000000";
const SHORT = COMMIT.slice(0, 12);
const AGENT_TAG = "a9e170000000";
const INDEX = "application/vnd.oci.image.index.v1+json";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const NAMES = ["hub", "runner", "default", "builder", "shell", "agent"] as const;
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  servers.splice(0).forEach((s) => s.close());
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});
function scratch(): string {
  const d = mkdtempSync(path.join(tmpdir(), "afk-release-pull-"));
  dirs.push(d);
  return d;
}

/** A test key's PEM and the fingerprint docs/INSTALL.md would give for it. */
function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const der = publicKey.export({ type: "spki", format: "der" });
  return { privateKey, pem: publicKey.export({ type: "spki", format: "pem" }).toString(), fingerprint: createHash("sha256").update(der).digest("hex") };
}

/** An INSTALL.md giving `fingerprint` as docs/INSTALL.md's check script gives the release key's. */
function installMd(dir: string, fingerprint: string): string {
  const f = path.join(dir, "INSTALL.md");
  writeFileSync(f, `# Installing afk\n\n\`\`\`\n${fingerprint}\n\`\`\`\n\n\`\`\`bash\nfingerprint=${fingerprint}\ntag=<commit>\n\`\`\`\n`);
  return f;
}

/**
 * A checkout of afk-releases/afk at `dir` (AFK-13939), its docs/INSTALL.md
 * giving `fingerprint`, the cell chart shipping cell-agent/agent.mts, and
 * three public commits, each with a Published-from: trailer: the root, from
 * ROOT_FROM; one changing the agent's source, from CARRIED; and the pin's,
 * from COMMIT, changing only the agent's test and the README, which the
 * chart's version doesn't count. `chartAtRoot` leaves out the middle one, so
 * the chart last changed in the root. `before` writes more of the tree first.
 */
function publicRepo(dir: string, fingerprint: string, o: { chartAtRoot?: boolean; before?: (dir: string) => void } = {}): string {
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  mkdirSync(path.join(dir, "deploy", "cell", "chart"), { recursive: true });
  mkdirSync(path.join(dir, "cell-agent"), { recursive: true });
  o.before?.(dir);
  installMd(path.join(dir, "docs"), fingerprint);
  writeFileSync(path.join(dir, "deploy/cell/chart/Chart.yaml"), "apiVersion: v2\nname: afk-cell\nversion: 0.0.0-unstamped\nannotations:\n  afk.dev-squad.com/ships: cell-agent/agent.mts\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: dir, stdio: "ignore" });
  const commit = (subject: string, from: string, write: [string, string][]) => {
    for (const [f, text] of write) writeFileSync(path.join(dir, f), text);
    git("add", ".");
    git("commit", "-q", "-m", `${subject}\n\nPublished-from: ${from}\n`);
  };
  git("init", "-q");
  commit("afk, published from one clean root", ROOT_FROM, [["cell-agent/agent.mts", "// the agent\n"]]);
  if (!o.chartAtRoot) commit("The agent changes", CARRIED, [["cell-agent/agent.mts", "// the agent, changed\n"]]);
  commit("A public commit", COMMIT, [["cell-agent/agent.test.ts", "// its test\n"], ["README.md", "afk\n"]]);
  return dir;
}

/** A refused run's outcomes as one object: whether it failed, said it refused before anything ran, and wrote `out`. */
function refusal(r: { code: number | null; out: string }, out: string) {
  return { failed: r.code !== 0, refused: r.out.includes("✗ refused, before anything ran: "), written: existsSync(out), out: r.out };
}

/** Signs `digest` in `repo` with `key`, at cosign's tag beside it, for afk `commit`; `names` puts another digest in the payload. */
function signedBy(reg: StandInRegistry, key: KeyObject, { repo, digest, names = digest, commit = COMMIT }: { repo: string; digest: string; names?: string; commit?: string }): string {
  const payload = signingPayload(repo, names, commit);
  const signature = sign("sha256", payload, { key, dsaEncoding: "der" }).toString("base64");
  const config = reg.blob(repo, Buffer.from("{}"));
  const layer = reg.blob(repo, payload);
  const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config }, layers: [{ mediaType: SIMPLE_SIGNING, ...layer, annotations: { [SIGNATURE_ANNOTATION]: signature } }] }));
  return reg.manifest(repo, signatureTag(digest), body, MANIFEST);
}

/** An image of two platforms in `repo`: its index's digest, and each platform's manifest and layer. */
function image(reg: StandInRegistry, repo: string) {
  const per = Object.fromEntries(
    ["arm64", "amd64"].map((arch) => {
      const config = reg.blob(repo, Buffer.from(`{"architecture":"${arch}"}`));
      const layer = reg.blob(repo, Buffer.from(`${repo}'s layer for ${arch}`));
      const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config }, layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", ...layer }] }));
      return [arch, { digest: reg.manifest(repo, sha(body), body, MANIFEST), size: body.length, layer: layer.digest }];
    }),
  ) as Record<"arm64" | "amd64", { digest: string; size: number; layer: string }>;
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: INDEX, manifests: (["arm64", "amd64"] as const).map((a) => ({ mediaType: MANIFEST, digest: per[a].digest, size: per[a].size, platform: { os: "linux", architecture: a } })) }));
  return { digest: reg.manifest(repo, SHORT, index, INDEX), per };
}

/** The cell chart's helm package, naming the agent at `agent`, as afk-cell's values do. */
function chartPackage(dir: string, agent: string): Buffer {
  const src = path.join(dir, "chart-src", "afk-cell");
  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(src, "Chart.yaml"), "apiVersion: v2\nname: afk-cell\nversion: 0.3.7\n");
  writeFileSync(path.join(src, "values.yaml"), `chart:\n  version: 0.3.7\nagentImage: "afk/agent:${AGENT_TAG}@${agent}"\n`);
  const tgz = path.join(dir, "afk-cell-0.3.7.tgz");
  execFileSync("tar", ["-czf", tgz, "-C", path.dirname(src), "afk-cell"], { cwd: dir });
  return readFileSync(tgz);
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * A stand-in ghcr.io holding a release of afk at COMMIT under PREFIX, signed
 * with `signer`, and a checkout of afk-releases/afk at the pin whose
 * INSTALL.md gives the key's fingerprint. `spoil` makes the release not
 * afk's in one way; `other-release` names another release's hub, signed for
 * OLDER. `signedAt` signs an artefact, by name, for another afk commit, and
 * `chartAtRoot` is publicRepo's.
 */
async function world(o: { spoil?: "foreign-key" | "other-digest" | "unsigned-hub" | "fingerprint" | "other-release"; redirect?: "blobs" | "manifests"; signedAt?: Record<string, string>; chartAtRoot?: boolean } = {}) {
  const dir = scratch();
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=registry", "-keyout", "key", "-out", "crt"], { cwd: dir, stdio: "ignore" });
  let base = "";
  const reg = new StandInRegistry({ login: { user: "push", token: "t" }, anonymousReads: true, base: () => base, redirect: o.redirect ?? "blobs" });
  const server = createServer({ key: readFileSync(path.join(dir, "key")), cert: readFileSync(path.join(dir, "crt")) }, reg.handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `https://${host}`;
  const ours = keyPair();
  const theirs = keyPair();
  const images = Object.fromEntries(NAMES.map((n) => [n, image(reg, `${PREFIX}/${n}`)])) as Record<(typeof NAMES)[number], ReturnType<typeof image>>;
  const pkg = chartPackage(dir, images.agent.digest);
  const chartRepo = `${PREFIX}/charts/afk-cell`;
  const pkgBlob = reg.blob(chartRepo, pkg);
  const cfg = reg.blob(chartRepo, Buffer.from('{"name":"afk-cell","version":"0.3.7"}'));
  const chartBody = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: { mediaType: "application/vnd.cncf.helm.config.v1+json", ...cfg }, layers: [{ mediaType: "application/vnd.cncf.helm.chart.content.v1.tar+gzip", ...pkgBlob }] }));
  const chart = reg.manifest(chartRepo, "0.3.7", chartBody, MANIFEST);
  const signature = (name: string, repo: string, digest: string) => {
    if (name === "hub" && o.spoil === "foreign-key") return signedBy(reg, theirs.privateKey, { repo, digest });
    if (name === "hub" && o.spoil === "other-digest") return signedBy(reg, ours.privateKey, { repo, digest, names: images.runner.digest });
    return signedBy(reg, ours.privateKey, { repo, digest, commit: o.signedAt?.[name] ?? (name === "hub" && o.spoil === "other-release" ? OLDER : COMMIT) });
  };
  // A tampered index names a hub nobody signed: another image of the same repository. Or another release's hub, signed for its own commit.
  const hubDigest = o.spoil === "unsigned-hub" || o.spoil === "other-release" ? image(reg, `${PREFIX}/hub`).per.amd64.digest : images.hub.digest;
  const artefacts = [
    ...NAMES.map((n) => ({ name: n, digest: n === "hub" ? hubDigest : images[n].digest, chart: false })),
    { name: "charts/afk-cell", digest: chart, chart: true },
  ].map((a) => ({ ...a, signature: a.name === "hub" && o.spoil === "unsigned-hub" ? sha("none") : signature(a.name, `${PREFIX}/${a.name}`, a.digest) }));
  /** The version index as afk's copy writes it, naming `publicCommit` and tagged with each of `tags`. */
  const publish = (publicCommit: string, tags: string[]) => {
    const ix = versionIndex({ commit: COMMIT, publicCommit, prefix: PREFIX, host, source: "https://github.com/afk-releases/afk", key: ours.pem, chartVersion: "0.3.7", artefacts });
    reg.blob(`${PREFIX}/release`, ix.config);
    reg.blob(`${PREFIX}/release`, ix.layer);
    for (const t of tags) reg.manifest(`${PREFIX}/release`, t, ix.manifest, MANIFEST);
    return ix;
  };
  const ix = publish(PUBLIC, [SHORT, PUBLIC.slice(0, 12)]);
  const fingerprint = o.spoil === "fingerprint" ? theirs.fingerprint : ours.fingerprint;
  const install = path.join(publicRepo(path.join(dir, "public"), fingerprint, { chartAtRoot: o.chartAtRoot }), "docs", "INSTALL.md");
  return { dir, reg, host, base: `${host}/${PREFIX}`, images, chart, pkg: sha(pkg), install, key: ours, theirs, fingerprint, chartAtRoot: o.chartAtRoot, index: JSON.parse(ix.layer.toString()), publish };
}

function py(args: string[], env: Record<string, string> = {}, cwd = tmpdir()): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("python3", ["-I", ...args], { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), NODE_ENV: "test", ...env } });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (code) => resolve({ code, out }));
  });
}

// Run from deploy/hub, which images-fetch.py imports from by its own path, out of the recorder's sight.
const fetchRelease = (w: World, out: string, install = w.install) =>
  py([path.join(ROOT, "deploy/local/images-fetch.py"), "release", w.base, COMMIT, "linux/amd64", out, install], {}, path.join(ROOT, "deploy/hub"));

describe("deploy/local/images-fetch.py release", () => {
  it("signs in anonymously, follows blobs to the host they redirect to without the token, and writes this platform's images, the agent whole and the chart", async () => {
    const w = await world();
    const out = path.join(w.dir, "images");
    const r = await fetchRelease(w, out);
    expect(r.code, r.out).toBe(0);
    expect(readdirSync(out).sort()).toEqual(["afk-cell-0.3.7.tgz", `agent-${AGENT_TAG}`, `default-${SHORT}`, `hub-${SHORT}`, "release.env", `runner-${SHORT}`, `shell-${SHORT}`]);
    // The token came from the challenge's realm, with no sign-in, and every read named the release's repositories.
    expect(w.reg.seen.some((s) => s.line === "GET /token" && s.auth === null)).toBe(true);
    const reads = w.reg.seen.filter((s) => s.line.startsWith("GET /v2/"));
    expect(reads.some((s) => s.auth?.startsWith("Bearer "))).toBe(true);
    expect(reads.every((s) => s.auth === null || s.auth.startsWith("Bearer "))).toBe(true);
    // Each blob was read at the host it redirected to, carrying no token there.
    const cdn = w.reg.seen.filter((s) => s.line.startsWith("GET /cdn/"));
    expect(cdn.length).toBeGreaterThan(0);
    expect(cdn.every((s) => s.auth === null)).toBe(true);
    // The hub's amd64 manifest alone, its arm64 layer never read; the agent's whole index, both platforms.
    const hub = JSON.parse(readFileSync(path.join(out, `hub-${SHORT}`, "index.json"), "utf8"));
    expect(hub.manifests).toEqual([expect.objectContaining({ digest: w.images.hub.per.amd64.digest, annotations: { "io.containerd.image.name": `afk/hub:${SHORT}`, "org.opencontainers.image.ref.name": SHORT } })]);
    expect(w.reg.seen.some((s) => s.line.includes(w.images.hub.per.arm64.layer))).toBe(false);
    const agent = JSON.parse(readFileSync(path.join(out, `agent-${AGENT_TAG}`, "index.json"), "utf8"));
    expect(agent.manifests[0].digest).toBe(w.images.agent.digest);
    for (const a of ["arm64", "amd64"] as const) expect(existsSync(path.join(out, `agent-${AGENT_TAG}`, "blobs", "sha256", w.images.agent.per[a].layer.slice(7)))).toBe(true);
    expect(sha(readFileSync(path.join(out, "afk-cell-0.3.7.tgz")))).toBe(w.pkg);
    expect(readFileSync(path.join(out, "release.env"), "utf8")).toBe(`RELEASE_COMMIT=${COMMIT}\nRELEASE_SHORT=${SHORT}\nAGENT_TAG=${AGENT_TAG}\nCHART_TGZ=${path.join(out, "afk-cell-0.3.7.tgz")}\n`);
  }, 30_000);

  it.each([
    ["fingerprint", /the version index's key isn't afk's release key: its fingerprint is [0-9a-f]{64}, and .*INSTALL\.md gives [0-9a-f]{64}/],
    ["foreign-key", /hub: afk-releases\/afk\/hub@sha256:[0-9a-f]{64} carries no signature by afk's release key that names it/],
    ["other-digest", /hub: afk-releases\/afk\/hub@sha256:[0-9a-f]{64} carries no signature by afk's release key that names it/],
    ["unsigned-hub", /hub: afk-releases\/afk\/hub@sha256:[0-9a-f]{64} carries no signature$/m],
    ["other-release", /hub: afk-releases\/afk\/hub@sha256:[0-9a-f]{64} is signed for afk 01de40000000, not for the pin's afk c0ffee012345$/m],
  ] as const)("refuses a release whose %s doesn't hold, naming it, and writes nothing", async (spoil, why) => {
    const w = await world({ spoil });
    const out = path.join(w.dir, "images");
    const r = await fetchRelease(w, out);
    expect(refusal(r, out)).toMatchObject({ failed: true, refused: true, written: false, out: expect.stringMatching(why) });
  }, 30_000);

  it("takes a chart and agent image signed for any afk commit from the last to change the chart's source up to the pin's", async () => {
    // CARRIED changed the agent's source; the pin's own commit changed only its test, which the chart's version doesn't count.
    const w = await world({ signedAt: { agent: CARRIED, "charts/afk-cell": CARRIED } });
    const out = path.join(w.dir, "images");
    const r = await fetchRelease(w, out);
    expect(r.code, r.out).toBe(0);
    expect(readFileSync(path.join(out, "release.env"), "utf8")).toContain(`RELEASE_COMMIT=${COMMIT}\n`);
    // Where the chart last changed in the public repo's root, the root's own afk commit is the oldest it may name, and the pull says so.
    const v = await world({ chartAtRoot: true, signedAt: { agent: ROOT_FROM, "charts/afk-cell": ROOT_FROM } });
    const f = await fetchRelease(v, path.join(v.dir, "images"));
    expect(f.code, f.out).toBe(0);
    expect(f.out).toContain("✓ the cell chart was last changed before the public repo's root, so the commits it may name start at the root's, afk 200700000000");
  }, 30_000);

  it.each([
    ["the chart, signed before the last change to its source", { "charts/afk-cell": ROOT_FROM }, /chart: afk-releases\/afk\/charts\/afk-cell@sha256:[0-9a-f]{64} is signed for afk 200700000000, not for one from afk ca44ed000000, the last to change the cell chart or what it ships, to the pin's afk c0ffee012345$/m],
    ["the agent, signed for another release", { agent: OLDER }, /agent: afk-releases\/afk\/agent@sha256:[0-9a-f]{64} is signed for afk 01de40000000, not for one from afk ca44ed000000/],
    ["an image the release built, signed for the commit that last changed the chart", { runner: CARRIED }, /runner: afk-releases\/afk\/runner@sha256:[0-9a-f]{64} is signed for afk ca44ed000000, not for the pin's afk c0ffee012345$/m],
  ] as const)("refuses %s, naming both commits, and writes nothing", async (_, signedAt, why) => {
    const w = await world({ signedAt });
    const out = path.join(w.dir, "images");
    expect(refusal(await fetchRelease(w, out), out)).toMatchObject({ failed: true, refused: true, written: false, out: expect.stringMatching(why) });
  }, 30_000);

  it("refuses from a shallow clone of afk-releases/afk, or a checkout that isn't one, writing nothing", async () => {
    const w = await world();
    const shallow = path.join(w.dir, "shallow");
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${path.dirname(path.dirname(w.install))}`, shallow], { cwd: w.dir, stdio: "ignore" });
    const out = path.join(w.dir, "images");
    expect(refusal(await fetchRelease(w, out, path.join(shallow, "docs", "INSTALL.md")), out)).toMatchObject({
      failed: true, refused: true, written: false, out: expect.stringContaining(`${shallow} is a shallow clone, so its history can't say which commits the chart's signature may name`),
    });
    const other = path.join(w.dir, "other");
    publicRepo(other, w.fingerprint);
    execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", "commit", "-q", "--allow-empty", "-m", "Not a public commit"], { cwd: other, stdio: "ignore" });
    expect(refusal(await fetchRelease(w, out, path.join(other, "docs", "INSTALL.md")), out)).toMatchObject({
      failed: true, refused: true, written: false, out: expect.stringMatching(/other isn't a checkout of afk-releases\/afk: its HEAD, [0-9a-f]{12}, names no afk commit in a Published-from: trailer/),
    });
  }, 30_000);

  it("refuses a manifest that redirects, and a commit the registry holds no release of", async () => {
    const w = await world({ redirect: "manifests" });
    const r = await fetchRelease(w, path.join(w.dir, "images"));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`${w.host}/${PREFIX}/release's manifest ${SHORT} redirects, which afk's pull follows only for a blob`);
    const v = await world();
    const none = await py([path.join(ROOT, "deploy/local/images-fetch.py"), "release", v.base, "f".repeat(40), "linux/amd64", path.join(v.dir, "images"), v.install], {}, path.join(ROOT, "deploy/hub"));
    expect(none.code).not.toBe(0);
    expect(none.out).toContain(
      `${v.base} holds no release of afk ffffffffffff: only released versions are published there. Check out the public commit of one that is: ${PUBLIC.slice(0, 12)} (afk ${SHORT})`,
    );
  }, 30_000);

  it.each([
    ["names a key that isn't P-256, whose fingerprint INSTALL.md gives", /the version index's key isn't an ECDSA P-256 public key/],
    ["names another afk commit", new RegExp(`release:${SHORT} names afk ${"d".repeat(40)}, not ${COMMIT}`)],
    ["names the hub at another repository", /the version index names hub at elsewhere\/hub, not .*afk-releases\/afk\/hub/],
    ["names no runner image", /the version index names no runner image/],
  ] as const)("refuses a version index that %s, and writes nothing", async (spoil, why) => {
    const w = await world();
    const ix = structuredClone(w.index);
    let install = w.install;
    if (spoil.startsWith("names a key")) {
      const { publicKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
      ix.key.pem = publicKey.export({ type: "spki", format: "pem" }).toString();
      install = path.join(publicRepo(scratch(), createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex")), "docs", "INSTALL.md");
    } else if (spoil.startsWith("names another")) ix.commit = "d".repeat(40);
    else if (spoil.startsWith("names no")) delete ix.images.runner;
    else ix.images.hub.repository = "elsewhere/hub";
    // The index retagged as afk's copy would tag it, its bytes changed.
    const layer = w.reg.blob(`${PREFIX}/release`, Buffer.from(JSON.stringify(ix)));
    const config = w.reg.blob(`${PREFIX}/release`, Buffer.from("{}"));
    w.reg.manifest(`${PREFIX}/release`, SHORT, Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: { mediaType: "application/vnd.oci.empty.v1+json", ...config }, layers: [{ mediaType: "application/vnd.afk.release.index.v1+json", ...layer }] })), MANIFEST);
    const out = path.join(w.dir, "images");
    const r = await fetchRelease(w, out, install);
    expect(refusal(r, out)).toMatchObject({ failed: true, refused: true, written: false, out: expect.stringMatching(why) });
  }, 30_000);

  it("refuses a blob whose bytes don't hash as named, the version index's or a layer's, and leaves no layout of it", async () => {
    const w = await world();
    // The index's own blob swapped for one naming another commit: refused by its hash, before what it names is read.
    const indexes = w.reg.blobs.get(`${PREFIX}/release`)!;
    const [layer] = [...indexes.entries()].find(([, b]) => b.toString().includes(`"publicCommit"`))!;
    indexes.set(layer, Buffer.from(JSON.stringify({ ...w.index, commit: "d".repeat(40) })));
    const r = await fetchRelease(w, path.join(w.dir, "images"));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`${PREFIX}/release's blob ${layer} doesn't hash as named`);
    // The hub's amd64 layer swapped: its layout is never made, and no part of the blob is left.
    const v = await world();
    v.reg.blobs.get(`${PREFIX}/hub`)!.set(v.images.hub.per.amd64.layer, Buffer.from("tampered"));
    const out = path.join(v.dir, "images");
    const t = await fetchRelease(v, out);
    expect({
      failed: t.code !== 0,
      out: t.out,
      kept: existsSync(path.join(out, `hub-${SHORT}`)),
      parts: readdirSync(path.join(out, `hub-${SHORT}.tmp`, "blobs", "sha256")).filter((f) => f.endsWith(".part")),
    }).toMatchObject({ failed: true, out: expect.stringContaining(`${PREFIX}/hub's blob ${v.images.hub.per.amd64.layer} doesn't hash as named`), kept: false, parts: [] });
  }, 30_000);

  it("refuses a signature whose layer isn't a simple-signing payload, though the key signed it", async () => {
    const w = await world();
    const tag = signatureTag(w.images.hub.digest);
    const held = w.reg.manifests.get(`${PREFIX}/hub`)!.get(tag)!;
    w.reg.manifest(`${PREFIX}/hub`, tag, Buffer.from(held.body.toString().replace(SIMPLE_SIGNING, "application/octet-stream")), MANIFEST);
    const r = await fetchRelease(w, path.join(w.dir, "images"));
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/hub: afk-releases\/afk\/hub@sha256:[0-9a-f]{64} carries no signature by afk's release key that names it/);
  }, 30_000);

  it("keeps a layout fetched before, reading none of its blobs again", async () => {
    const w = await world();
    const out = path.join(w.dir, "images");
    expect((await fetchRelease(w, out)).code).toBe(0);
    w.reg.seen.length = 0;
    const again = await fetchRelease(w, out);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain(`✓ afk/hub:${SHORT} (fetched before)`);
    expect(w.reg.seen.some((s) => s.line.includes(w.images.hub.per.amd64.layer))).toBe(false);
  }, 30_000);

  it("fetches the release's over a layout of the same name naming another digest, as a sample that built the commit holds, or none it reads, and keeps one at the release's", async () => {
    const w = await world();
    const out = path.join(w.dir, "images");
    // What a build at the release's commit, and at the tag its chart names the agent by, leaves under the same names.
    const built = (name: string) => {
      const dir = path.join(out, name);
      mkdirSync(path.join(dir, "blobs", "sha256"), { recursive: true });
      writeFileSync(path.join(dir, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: MANIFEST, digest: sha(`built ${name}`), size: 1 }] }));
      writeFileSync(path.join(dir, "blobs", "sha256", "built"), "a layer built here");
    };
    built(`hub-${SHORT}`);
    built(`agent-${AGENT_TAG}`);
    // And one a run that stopped left with an index nothing reads.
    mkdirSync(path.join(out, `runner-${SHORT}`), { recursive: true });
    writeFileSync(path.join(out, `runner-${SHORT}`, "index.json"), "{");
    const r = await fetchRelease(w, out);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`afk/hub:${SHORT} here is ${sha("built hub-" + SHORT).slice(0, 19)}, not the release's, so the release's is fetched over it`);
    expect(r.out).toContain(`afk/agent:${AGENT_TAG} here is ${sha("built agent-" + AGENT_TAG).slice(0, 19)}, not the release's`);
    const named = (name: string) => JSON.parse(readFileSync(path.join(out, name, "index.json"), "utf8")).manifests[0].digest;
    expect([named(`hub-${SHORT}`), named(`agent-${AGENT_TAG}`), named(`runner-${SHORT}`)]).toEqual([w.images.hub.per.amd64.digest, w.images.agent.digest, w.images.runner.per.amd64.digest]);
    for (const n of [`hub-${SHORT}`, `agent-${AGENT_TAG}`]) expect(existsSync(path.join(out, n, "blobs", "sha256", "built"))).toBe(false);
    // Run again, each is the release's: kept, its layers not read again.
    w.reg.seen.length = 0;
    const again = await fetchRelease(w, out);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain(`✓ afk/hub:${SHORT} (fetched before)`);
    expect(again.out).toContain(`✓ afk/agent:${AGENT_TAG} (fetched before)`);
    expect(w.reg.seen.some((s) => s.line.includes(w.images.hub.per.amd64.layer) || s.line.includes(w.images.agent.per.amd64.layer))).toBe(false);
  }, 30_000);

  it("reads the fingerprint docs/INSTALL.md gives for afk's release key, the one its fenced block shows", async () => {
    // Read from a copy, as data: named on a command line, docs/INSTALL.md would be read as a script, and its `../` links
    // would hold the whole repo (AFK-14727).
    const doc = path.join(scratch(), "INSTALL.md");
    copyFileSync(path.join(ROOT, "docs/INSTALL.md"), doc);
    const r = await py(["-c", `import sys; sys.path.insert(0, "${path.join(ROOT, "deploy/hub")}"); import release_check as rc; print(rc.fingerprint_in("${doc}"))`]);
    expect(r.code, r.out).toBe(0);
    const fp = r.out.trim();
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(path.join(ROOT, "docs/INSTALL.md"), "utf8")).toContain(`\`\`\`\n${fp}\n\`\`\``);
  });
});

// What the chart's version counts, decided by chart-version.ts and read again by release_check.py (AFK-13939).
describe("release_check.py's counted paths beside chart-version.ts's", () => {
  it("reads the repo's own Chart.yaml as countedPaths(shippedFilesOf) does, and leaves out what UNCOUNTED does", async () => {
    const text = readFileSync(path.join(ROOT, CHART_YAML), "utf8");
    const r = await py(["-c", `import sys, json; sys.path.insert(0, "${path.join(ROOT, "deploy/hub")}"); import release_check as rc; print(json.dumps({"yaml": rc.CHART_YAML, "paths": rc.counted_paths(open(sys.argv[1]).read()), "uncounted": list(rc.UNCOUNTED)}))`, path.join(ROOT, CHART_YAML)]);
    expect(r.code, r.out).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ yaml: CHART_YAML, paths: countedPaths(shippedFilesOf(text)).sort(), uncounted: UNCOUNTED });
  });
});

// The same rules as the cells' verifier (cell-agent/release-verify.mts), case for case.
describe("release_check.unsigned_because beside release-verify.mts's unsignedBecause", () => {
  it.each(["none", "foreign-key", "other-digest", "unsigned-hub"] as const)("agrees with the cells' verifier on a hub whose spoil is %s", async (spoil) => {
    const w = await world(spoil === "none" ? {} : { spoil });
    const hub = w.index.images.hub.digest as string;
    const ts = await unsignedBecause(
      {
        manifest: async (repo, ref) => w.reg.manifests.get(repo)?.get(ref)?.body ?? null,
        blob: async (repo, digest) => w.reg.blobs.get(repo)?.get(digest) ?? null,
      },
      releaseKey(w.key.pem),
      `${PREFIX}/hub`,
      hub,
    );
    const r = await py(
      ["-c", `import sys; sys.path.insert(0, "${path.join(ROOT, "deploy/hub")}"); import release_check as rc, release_pull as rp; print(rc.unsigned_because(rp.Registry(sys.argv[1]), sys.argv[2], sys.argv[3], open(sys.argv[4]).read()))`, w.host, `${PREFIX}/hub`, hub, writeKey(w)],
    );
    expect(r.code, r.out).toBe(0);
    expect(r.out.trim() === "None").toBe(ts === null);
    expect(ts === null).toBe(spoil === "none");
  }, 30_000);
});

function writeKey(w: World): string {
  const f = path.join(w.dir, "key.pem");
  writeFileSync(f, w.key.pem);
  return f;
}

/**
 * An installation repo started from examples/azure, pinned to COMMIT, beside
 * a checkout of afk-releases/afk holding this tree's pull scripts and an
 * INSTALL.md giving the test key. The pin names that checkout's commit, the
 * public one, unless `pin` names another.
 */
function installation(w: World, pin?: string) {
  const afk = publicRepo(path.join(w.dir, "afk"), w.fingerprint, {
    chartAtRoot: w.chartAtRoot,
    before: (d) => {
      mkdirSync(path.join(d, "deploy", "hub"), { recursive: true });
      for (const f of ["pull-release.py", "release_pull.py", "release_index.py", "release_check.py", "release_layout.py", "publish-release.py", "release_entries.py", "zot_grow.py", "zot_forward.py", "volume_detach.py"]) copyFileSync(path.join(ROOT, "deploy/hub", f), path.join(d, "deploy/hub", f));
    },
  });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: afk, encoding: "utf8" }).trim();
  // Published as that commit: its version index tagged with it, as afk's copy tags each with the public commit.
  w.publish(head, [head.slice(0, 12)]);
  const inst = path.join(w.dir, "installation");
  cpSync(path.join(ROOT, "examples/azure/hub"), path.join(inst, "hub"), { recursive: true });
  writeFileSync(path.join(inst, "afk.commit"), `${pin ?? head}\n`);
  writeFileSync(path.join(inst, "hub", "hub.env"), "AFK_KUBE_CONTEXT=example\n");
  return { afk, inst, hub: path.join(inst, "hub") };
}

describe("deploy/hub/pull-release.py", () => {
  it("writes the installation's release.json naming the registry, and the hub's values naming the same digests", async () => {
    const w = await world();
    const i = installation(w);
    const r = await py([path.join(i.afk, "deploy/hub/pull-release.py"), "hub"], { AFK_RELEASES_FROM: w.base }, i.inst);
    expect(r.code, r.out).toBe(0);
    const rel = JSON.parse(readFileSync(path.join(i.hub, "release.json"), "utf8"));
    expect(rel).toEqual({
      commit: COMMIT,
      registry: w.base,
      key: w.key.pem,
      commits: Object.fromEntries([...NAMES, "chart"].map((n) => [n, COMMIT])),
      images: NAMES.map((n) => ({ from: `release/${n}`, digest: w.images[n].digest, to: `afk/${n}`, tag: n === "agent" ? AGENT_TAG : SHORT, signature: w.index.images[n].signature })),
      chart: { from: "release/charts/afk-cell", digest: w.chart, to: "afk/charts/afk-cell", tag: "0.3.7", signature: w.index.chart.signature },
    });
    const values = readFileSync(path.join(i.hub, "values.yaml"), "utf8");
    expect(values).toContain(`image:\n  digest: ${w.images.hub.digest}  # afk/hub:<commit>\n`);
    expect(values).toContain(`  chart:\n    version: 0.3.7\n    digest: ${w.pkg}\n    agentImage: afk/agent:${AGENT_TAG}@${w.images.agent.digest}\n`);
    expect(values).toContain(`    runner: afk/runner:${SHORT}\n    builder: afk/builder:${SHORT}\n    toolchain:\n      image: afk/default:${SHORT}\n`);
  }, 30_000);

  it("refuses from a checkout of afk at another commit than the pin, and a release whose key isn't afk's, writing nothing", async () => {
    const w = await world();
    const i = installation(w, PUBLIC);
    const r = await py([path.join(i.afk, "deploy/hub/pull-release.py"), "hub"], { AFK_RELEASES_FROM: w.base }, i.inst);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/this afk checkout is at [0-9a-f]{12}, not at the pin 5eed01234567: check afk out at the pin \(docs\/INSTALL\.md, The pin\)/);
    const f = await world({ spoil: "fingerprint" });
    const j = installation(f);
    const s = await py([path.join(j.afk, "deploy/hub/pull-release.py"), "hub"], { AFK_RELEASES_FROM: f.base }, j.inst);
    expect(s.code).not.toBe(0);
    expect(s.out).toContain("✗ refused: the version index's key isn't afk's release key");
    expect(existsSync(path.join(j.hub, "release.json"))).toBe(false);
  }, 30_000);
});

describe("deploy/hub/pull-release.py and the afk commit each signature names", () => {
  it("refuses an index at the pin naming another release's signed hub, writing nothing", async () => {
    const w = await world({ spoil: "other-release" });
    const i = installation(w);
    const r = await py([path.join(i.afk, "deploy/hub/pull-release.py"), "hub"], { AFK_RELEASES_FROM: w.base }, i.inst);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/✗ refused: hub: afk-releases\/afk\/hub@sha256:[0-9a-f]{64} is signed for afk 01de40000000, not for the pin's afk c0ffee012345$/m);
    expect(existsSync(path.join(i.hub, "release.json"))).toBe(false);
    expect(readFileSync(path.join(i.hub, "values.yaml"), "utf8")).toBe(readFileSync(path.join(ROOT, "examples/azure/hub/values.yaml"), "utf8"));
  }, 30_000);

  it("writes the commit each signature names, a carried chart's and agent's their own", async () => {
    const w = await world({ signedAt: { agent: CARRIED, "charts/afk-cell": CARRIED } });
    const i = installation(w);
    const r = await py([path.join(i.afk, "deploy/hub/pull-release.py"), "hub"], { AFK_RELEASES_FROM: w.base }, i.inst);
    expect(r.code, r.out).toBe(0);
    expect(JSON.parse(readFileSync(path.join(i.hub, "release.json"), "utf8"))).toMatchObject({
      commit: COMMIT,
      commits: { hub: COMMIT, runner: COMMIT, default: COMMIT, builder: COMMIT, shell: COMMIT, agent: CARRIED, chart: CARRIED },
    });
  }, 30_000);
});

describe("deploy/hub/publish-release.py, with a release.json naming a registry", () => {
  /** Its diff on a hub whose Zot isn't installed yet, so every entry is a line, and kubectl a stand-in saying so. */
  async function diff(w: World, edit: (rel: any) => any = (r) => r, kubectl = "#!/bin/sh\nexit 1\n") {
    const i = installation(w);
    const pulled = await py([path.join(i.afk, "deploy/hub/pull-release.py"), "hub"], { AFK_RELEASES_FROM: w.base }, i.inst);
    expect(pulled.code, pulled.out).toBe(0);
    const file = path.join(i.hub, "release.json");
    writeFileSync(file, JSON.stringify(edit(JSON.parse(readFileSync(file, "utf8")))));
    const bin = path.join(w.dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "kubectl"), kubectl, { mode: 0o755 });
    // Its one-second polls for a forward and the disk sidecar run at a twentieth, as hub-zot-forward.test.ts runs them faster (AFK-9050).
    const fast = ["-c", "import runpy, sys, time; s = time.sleep; time.sleep = lambda t: s(t / 20); sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')"];
    return py([...fast, path.join(i.afk, "deploy/hub/publish-release.py"), i.hub, "diff"], { PATH: `${bin}:${process.env.PATH}` });
  }

  it("checks every signature in the registry and prints each entry the hub's Zot lacks, its signature beside it", async () => {
    const w = await world();
    const r = await diff(w);
    expect(r.code, r.out).toBe(0);
    const lines = r.out.split("\n").filter((l) => l.startsWith("### afk-publish "));
    expect(lines).toHaveLength(14);
    expect(lines).toEqual(expect.arrayContaining([
      `### afk-publish afk/hub:${SHORT} ${w.images.hub.digest} -`,
      `### afk-publish afk/agent:${AGENT_TAG} ${w.images.agent.digest} -`,
      `### afk-publish afk/charts/afk-cell:${signatureTag(w.chart)} ${w.index.chart.signature} -`,
    ]));
  }, 30_000);

  /**
   * A kubectl whose hub has its Zot installed: svc/zot forwards to a Zot over TLS
   * that holds no tag and every blob, writing each blob it is asked for to
   * `asked`, and svc/zot-disk to its sidecar, saying only the copy's margin is free.
   */
  const installedZot = (w: World, asked: string) => `#!/usr/bin/env python3
import http.server, json, os, ssl, sys
a = " ".join(sys.argv[1:])
if "get service zot" in a: sys.exit(0)
if "port-forward" not in a: sys.exit(print("Error from server (NotFound)", file=sys.stderr) or 1)
port, svc = int(sys.argv[-1].split(":")[0]), sys.argv[-2]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def answer(self, status, body=b""):
        self.send_response(status); self.send_header("Content-Length", str(len(body))); self.end_headers()
        if self.command == "GET": self.wfile.write(body)
    def do_GET(self):
        if svc == "svc/zot-disk": return self.answer(200, json.dumps({"sizeBytes": 8 << 30, "usedBytes": 6 << 30, "availableBytes": 2 << 30}).encode())
        self.answer(200 if self.path == "/v2/" else 404, b"{}")
    def do_HEAD(self):
        if "/blobs/" in self.path:
            open(${JSON.stringify(asked)}, "a").write(self.path.rsplit("/", 1)[1] + "\\n")
            return self.answer(200)
        self.answer(404)
s = http.server.HTTPServer(("127.0.0.1", port), H)
if svc == "svc/zot":
    c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(${JSON.stringify(path.join(w.dir, "crt"))}, ${JSON.stringify(path.join(w.dir, "key"))})
    s.socket = c.wrap_socket(s.socket, server_side=True)
s.serve_forever()
`;

  it("weighs the copy against the hub's Zot by every blob each index's platforms name, counting none it holds", async () => {
    const w = await world();
    const asked = path.join(w.dir, "asked");
    const r = await diff(w, undefined, installedZot(w, asked));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("✓ the copy fits: 0.0 GB of new blobs");
    expect(readFileSync(asked, "utf8").split("\n")).toEqual(expect.arrayContaining([w.images.hub.per.amd64.layer, w.images.hub.per.arm64.layer, w.images.agent.per.amd64.layer]));
  }, 30_000);

  it("refuses a release.json whose key isn't afk's, or that names an image its key never signed", async () => {
    const w = await world();
    const foreign = await diff(w, (rel) => ({ ...rel, key: w.theirs.pem }));
    expect(foreign.code).not.toBe(0);
    expect(foreign.out).toContain("✗ refused: the version index's key isn't afk's release key");
    const v = await world();
    const swapped = await diff(v, (rel) => ({ ...rel, images: rel.images.map((e: any) => (e.to === "afk/hub" ? { ...e, digest: v.images.hub.per.amd64.digest } : e)) }));
    expect(swapped.code).not.toBe(0);
    expect(swapped.out).toContain(`✗ refused: ${PREFIX}/hub@${v.images.hub.per.amd64.digest} carries no signature`);
    expect(swapped.out).not.toContain("### afk-publish");
  }, 30_000);

  it("refuses a release.json naming another release's signed hub, or no commits, before printing anything to copy", async () => {
    const w = await world();
    // Another release's hub, signed by afk's key for its own commit.
    const theirs = image(w.reg, `${PREFIX}/hub`).per.amd64.digest;
    signedBy(w.reg, w.key.privateKey, { repo: `${PREFIX}/hub`, digest: theirs, commit: OLDER });
    const swapped = await diff(w, (rel) => ({ ...rel, images: rel.images.map((e: any) => (e.to === "afk/hub" ? { ...e, digest: theirs } : e)) }));
    expect(swapped.code).not.toBe(0);
    expect(swapped.out).toContain(`✗ refused: hub: ${PREFIX}/hub@${theirs} is signed for afk 01de40000000, not for afk c0ffee012345, which release.json names for it`);
    expect(swapped.out).not.toContain("### afk-publish");
    const v = await world();
    const none = await diff(v, ({ commits: _, ...rel }) => rel);
    expect(none.code).not.toBe(0);
    expect(none.out).toContain("✗ refused: release.json names no afk commit each signature must name: run pull-release.py again to write it");
    expect(none.out).not.toContain("### afk-publish");
  }, 30_000);
});
