/**
 * The public guard over what a release's images carry (AFK-12416): what an
 * image's layers, config and provenance hold, read as `scan_public` reads a
 * tree, each finding put back on its image and platform.
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts.
 */
import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as storeProducts from "./store/bound/products";
import { bareRepoPath, prepareBare } from "./git-remote";
import { guardOfImages } from "./lander";
import { baseDeps, publicBases } from "./delivery/image-bases";
import { ACCEPT, readRelease } from "./delivery/image-read";
import { fakeImage, FakeRegistry, layerOf, PublicRegistries } from "./delivery/image-read.fixture";
import { imageFindingWords } from "./delivery/image-findings";
import { cellChecks, commit, git } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));

// Each case runs real git, dozens of processes, so a starved host takes it past the suite's 15 s (AFK-2468).
vi.setConfig({ testTimeout: 60_000 });

// The stand-ins, lander-stand-ins.ts says what each is for: the same seven every lander-*.test.ts file opens with.
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

const kept = { ...baseDeps };
afterEach(() => Object.assign(baseDeps, kept));

const GUID = "0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

/** A public `app` beside a private `deploy` holding fake identifiers, its checks and gitleaks run by a fake cell. */
async function split() {
  const w = await cellChecks({ ".afk/published": "# on purpose\nshared.fixture.test\n" });
  git(w.work, "pull", "-q");
  await storeProducts.updateProductRepo(w.product.id, "app", { public: true });
  const deploy = await storeProducts.createProductRepo(w.product.id, "deploy");
  mkdirSync(deploy.localPath, { recursive: true });
  git(deploy.localPath, "init", "-q", "-b", "main");
  commit(deploy.localPath, "hub/hub.env", `ZONE=door.fixture.test\nSHARED=shared.fixture.test\nSUBSCRIPTION=${GUID}\n`, "init");
  await prepareBare(bareRepoPath(w.product.slug, "deploy"), deploy.localPath);
  const product = (await storeProducts.getProduct(w.product.id))!;
  return { ...w, product, app: product.repos.find((r) => r.name === "app")! };
}

describe("the public guard over a release's images (AFK-12416)", () => {
  it("finds an identifier in a layer's file, another in a provenance field and a secret in the environment, naming where and never the value", async () => {
    const w = await split();
    const reg = new FakeRegistry();
    const own = layerOf({ "etc/afk/door.conf": "# where it answers\nurl = https://door.fixture.test/\n", "etc/afk/shared.conf": "shared.fixture.test\n" });
    const provenance = { buildDefinition: { externalParameters: { request: { args: { "build-arg:SUBSCRIPTION": GUID } } } } };
    const image = fakeImage(reg, "hub", [{ platform: "linux/arm64", config: { config: { Env: ["PATH=/usr/bin", "API_KEY=LEAKME"] } }, layers: [own], provenance }]);
    const scan = await guardOfImages(w.product, w.app, (dir) => readRelease({ images: [image], registry: reg, bases: async () => null, out: dir, log: () => {} }));
    const layer = Object.values(scan.read.layers)[0].digest.slice(0, 19);
    expect(scan.findings.map(imageFindingWords).sort()).toEqual([
      `hub on linux/arm64 carries a GUID from deploy at its provenance's predicate.buildDefinition.externalParameters.request.args.build-arg:SUBSCRIPTION`,
      `hub on linux/arm64 carries a hostname from deploy at /etc/afk/door.conf:2 in layer ${layer}`,
      "hub on linux/arm64 carries a secret gitleaks finds (generic-api-key) at its config's config.Env[1]",
    ]);
    const said = JSON.stringify(scan.findings);
    for (const value of ["door.fixture", GUID, "LEAKME"]) expect(said).not.toContain(value);
  });

  it("reads the files of a directory holding a .git, and that .git's own, which git would otherwise leave unread", async () => {
    const w = await split();
    const reg = new FakeRegistry();
    const layer = layerOf({ "opt/clone/.git/HEAD": "ref: refs/heads/main\n", "opt/clone/.git/config": "[remote \"origin\"]\n\turl = https://door.fixture.test/x.git\n", "opt/clone/conf": "door.fixture.test\n" });
    const image = fakeImage(reg, "builder", [{ platform: "linux/amd64", config: {}, layers: [layer] }]);
    const scan = await guardOfImages(w.product, w.app, (dir) => readRelease({ images: [image], registry: reg, bases: async () => null, out: dir, log: () => {} }));
    const at = Object.values(scan.read.layers)[0].digest.slice(0, 19);
    expect(scan.findings.map(imageFindingWords).sort()).toEqual([`builder on linux/amd64 carries a hostname from deploy at /opt/clone/.git/config:2 in layer ${at}`, `builder on linux/amd64 carries a hostname from deploy at /opt/clone/conf:1 in layer ${at}`]);
  });

  it("passes over a public base's example keys, read from its registry as the hub reads it, and still finds a key in the image's own layer (AFK-13249)", async () => {
    const w = await split();
    const reg = new FakeRegistry();
    const pub = new PublicRegistries();
    baseDeps.fetch = pub.fetch;
    const key = "API_KEY=LEAKME\n";
    const base = layerOf({ "root/.oh-my-zsh/plugins/dotenv/README.md": key });
    const own = layerOf({ "etc/afk/app.conf": key });
    const digest = pub.base("mcr.microsoft.com", "devcontainers/base", { "linux/amd64": [reg.put(base).digest] });
    const provenance = { buildDefinition: { resolvedDependencies: [{ uri: `pkg:docker/mcr.microsoft.com/devcontainers/base@2?digest=${digest}` }] } };
    const image = fakeImage(reg, "default", [{ platform: "linux/amd64", config: {}, layers: [base, own], provenance }]);
    const scan = await guardOfImages(w.product, w.app, (dir) => readRelease({ images: [image], registry: reg, bases: publicBases(ACCEPT), out: dir, log: () => {} }));
    expect(scan.read.platforms.map((p) => [p.base, p.skipped])).toEqual([[`mcr.microsoft.com/devcontainers/base@${digest}`, 1]]);
    const at = reg.put(own).digest.slice(0, 19);
    expect(scan.findings.map(imageFindingWords)).toEqual([`default on linux/amd64 carries a secret gitleaks finds (generic-api-key) at /etc/afk/app.conf:1 in layer ${at}`]);
  });

  it("finds nothing in an image that carries only what main publishes", async () => {
    const w = await split();
    const reg = new FakeRegistry();
    const image = fakeImage(reg, "runner", [{ platform: "linux/amd64", config: { config: { Env: ["PATH=/usr/bin"] } }, layers: [layerOf({ "etc/shared.conf": "shared.fixture.test\n" })] }]);
    const scan = await guardOfImages(w.product, w.app, (dir) => readRelease({ images: [image], registry: reg, bases: async () => null, out: dir, log: () => {} }));
    expect(scan.findings).toEqual([]);
    expect(scan.secrets?.state).toBe("passed");
  });
});
