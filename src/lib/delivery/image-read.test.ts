import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { flatten, sbomOwn } from "./image-attestations";
import { basesOf } from "./image-bases";
import { layerDir, readRelease } from "./image-read";
import { fakeImage, FakeRegistry, layerOf } from "./image-read.fixture";

const out = () => mkdtempSync(path.join(tmpdir(), "afk-image-read-"));
const BASE = `sha256:${"b".repeat(64)}`;
/** BuildKit's v1 provenance naming one base it built from, by digest. */
const provenance = (extra: object = {}) => ({ buildDefinition: { resolvedDependencies: [{ uri: `pkg:docker/node@24-slim?digest=${BASE}&platform=linux%2Farm64`, digest: { sha256: "b".repeat(64) } }], externalParameters: { request: { args: { "build-arg:AFK_BUILD_VERSION": "abc" } } }, ...extra } });

describe("what a release's images carry, read for the public guard (AFK-12416)", () => {
  it("reads each platform's config, its provenance and each layer over its base, and passes the base's layers over", async () => {
    const reg = new FakeRegistry();
    const base = layerOf({ "etc/os-release": "PRETTY_NAME=base\n" });
    const own = layerOf({ "app/server.js": "console.log('hi')\n", "app/logo.png": Buffer.from([0x89, 0x50, 0, 0, 1, 2]) });
    const image = fakeImage(reg, "hub", [{ platform: "linux/arm64", config: { config: { Env: ["PORT=2350"], Labels: { a: "b" } }, history: [{ created_by: "RUN x" }] }, layers: [base, own], provenance: provenance() }]);
    const baseDigest = (await reg.put(base)).digest;
    const dir = out();
    const read = await readRelease({ images: [image], registry: reg, bases: async (b) => (b.digest === BASE ? [baseDigest] : null), out: dir, log: () => {} });
    expect(read.platforms).toEqual([{ image: "hub", platform: "linux/arm64", dir: "hub/linux-arm64", base: `docker.io/library/node@${BASE}`, skipped: 1, layers: 2, attestations: ["provenance"], packaged: 0 }]);
    expect(reg.read).not.toContain(baseDigest);
    expect(readFileSync(path.join(dir, "hub/linux-arm64/config"), "utf8")).toBe('config.Env[0] = "PORT=2350"\nconfig.Labels.a = "b"\nhistory[0].created_by = "RUN x"\n');
    expect(readFileSync(path.join(dir, "hub/linux-arm64/provenance"), "utf8")).toContain('predicate.buildDefinition.externalParameters.request.args.build-arg:AFK_BUILD_VERSION = "abc"');
    const layer = Object.values(read.layers)[0];
    expect(layer.count).toEqual({ text: 1, bytes: 18, binary: 1 });
    expect(readdirSync(path.join(dir, "layers", layerDir(layer.digest), "app"))).toEqual(["server.js"]);
  });

  it("reads a layer two images hold once, naming both", async () => {
    const reg = new FakeRegistry();
    const shared = layerOf({ "opt/tool.sh": "echo tool\n" });
    const a = fakeImage(reg, "runner", [{ platform: "linux/amd64", config: {}, layers: [shared] }]);
    const b = fakeImage(reg, "shell", [{ platform: "linux/amd64", config: { config: { User: "1000" } }, layers: [shared] }]);
    const read = await readRelease({ images: [a, b], registry: reg, bases: async () => null, out: out(), log: () => {} });
    expect(Object.values(read.layers).map((l) => l.holders)).toEqual([[{ image: "runner", platform: "linux/amd64" }, { image: "shell", platform: "linux/amd64" }]]);
    expect(reg.read).toHaveLength(1);
  });

  it("passes over each file a Debian package installed, by the image's own dpkg lists, and reads the rest", async () => {
    const reg = new FakeRegistry();
    const layer = layerOf({ "usr/lib/pkg/keys.py": "KEY = 'x'\n", "var/lib/dpkg/info/pkg.list": "/.\n/usr\n/usr/lib/pkg/keys.py\n/../../escape\n", "var/cache/debconf/templates.dat": "Default: 10.0.0.1\n", "opt/afk/own.txt": "afk's own\n" });
    const image = fakeImage(reg, "shell", [{ platform: "linux/arm64", config: {}, layers: [layer] }]);
    const dir = out();
    const read = await readRelease({ images: [image], registry: reg, bases: async () => null, out: dir, log: () => {} });
    const at = path.join(dir, "layers", Object.keys(read.layers)[0]);
    expect(read.platforms[0].packaged).toBe(2);
    expect(existsSync(path.join(at, "usr/lib/pkg/keys.py"))).toBe(false);
    expect(existsSync(path.join(at, "var/cache/debconf/templates.dat"))).toBe(false);
    expect(existsSync(path.join(at, "opt/afk/own.txt"))).toBe(true);
  });

  it("refuses a name that would leave its directory, and an image that is no index", async () => {
    const reg = new FakeRegistry();
    const image = fakeImage(reg, "hub", [{ platform: "linux/arm64", config: {}, layers: [] }]);
    await expect(readRelease({ images: [{ ...image, name: "../x" }], registry: reg, bases: async () => null, out: out(), log: () => {} })).rejects.toThrow(/is no image's name/);
    const manifest = reg.put({ schemaVersion: 2, config: reg.put("{}"), layers: [] });
    await expect(readRelease({ images: [{ name: "one", repository: "release/one", digest: manifest.digest }], registry: reg, bases: async () => null, out: out(), log: () => {} })).rejects.toThrow(/is no index/);
  });

  it("reads an SBOM's subject and document, and leaves out the inventory its layers hold", () => {
    const sbom = { subject: [{ name: "pkg:docker/release/hub" }], predicate: { name: "sbom", documentNamespace: "https://x", packages: [{ name: "de-CH-1" }], files: [{ fileName: "/usr/share/i18n/de-CH-1" }], relationships: [{}] } };
    expect(sbomOwn(sbom)).toEqual({ subject: [{ name: "pkg:docker/release/hub" }], predicate: { name: "sbom", documentNamespace: "https://x" } });
  });

  it("flattens JSON to a line per field, and reads the bases a provenance names", () => {
    expect(flatten({ a: [1, { b: "x\ny" }], c: null })).toEqual(["a[0] = 1", 'a[1].b = "x\\ny"', "c = null"]);
    expect(basesOf({ predicate: provenance() })).toEqual([{ registry: "docker.io", repository: "library/node", digest: BASE }]);
    const other = { predicate: { materials: [{ uri: `pkg:docker/mcr.microsoft.com/devcontainers/base@2?digest=${BASE}` }, { uri: "pkg:docker/docker/dockerfile@1" }] } };
    expect(basesOf(other)).toEqual([{ registry: "mcr.microsoft.com", repository: "devcontainers/base", digest: BASE }]);
  });
});
