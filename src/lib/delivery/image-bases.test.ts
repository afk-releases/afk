import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { baseDeps, publicBases } from "./image-bases";
import { ACCEPT, readRelease } from "./image-read";
import { fakeImage, FakeRegistry, layerOf, PublicRegistries } from "./image-read.fixture";

const out = () => mkdtempSync(path.join(tmpdir(), "afk-image-bases-"));
const kept = { ...baseDeps };
afterEach(() => Object.assign(baseDeps, kept));

/** BuildKit's v1 provenance naming each base it built from, by its index's digest. */
const provenance = (...uris: string[]) => ({ buildDefinition: { resolvedDependencies: uris.map((uri) => ({ uri })) } });

/** An image `name` on both platforms, its first layer the base's on each, and the release read through `publicBases` as the hub reads it. */
async function scanned(pub: PublicRegistries, o: { name: string; uri: (digest: string) => string; registry: string; repository: string }) {
  const reg = new FakeRegistry();
  const base = { amd64: layerOf({ "etc/os-release": "amd64\n" }), arm64: layerOf({ "etc/os-release": "arm64\n" }) };
  const own = layerOf({ "app/server.js": "console.log('hi')\n" });
  const digest = pub.base(o.registry, o.repository, { "linux/amd64": [reg.put(base.amd64).digest], "linux/arm64": [reg.put(base.arm64).digest] });
  const image = fakeImage(reg, o.name, [
    { platform: "linux/amd64", config: {}, layers: [base.amd64, own], provenance: provenance(o.uri(digest)) },
    { platform: "linux/arm64", config: {}, layers: [base.arm64, own], provenance: provenance(o.uri(digest)) },
  ]);
  const log: string[] = [];
  const read = await readRelease({ images: [image], registry: reg, bases: publicBases(ACCEPT), out: out(), log: (l) => log.push(l) });
  return { read, log, digest, reg, base };
}

describe("each base read from its public registry, as the hub's scan reads it (AFK-13249)", () => {
  it("passes over an anonymous registry's base on each platform, asking for its index once", async () => {
    const pub = new PublicRegistries();
    baseDeps.fetch = pub.fetch;
    const { read, log, digest, reg, base } = await scanned(pub, { name: "default", registry: "mcr.microsoft.com", repository: "devcontainers/base", uri: (d) => `pkg:docker/mcr.microsoft.com/devcontainers/base@2.2.5-trixie?digest=${d}&platform=linux%2Famd64` });
    const over = `mcr.microsoft.com/devcontainers/base@${digest}`;
    expect(log.filter((l) => l.startsWith("default on"))).toEqual([`default on linux/amd64: 1 of 2 layers over ${over}, 0 files of Debian's packages passed over; provenance`, `default on linux/arm64: 1 of 2 layers over ${over}, 0 files of Debian's packages passed over; provenance`]);
    expect(read.platforms.map((p) => [p.base, p.skipped])).toEqual([[over, 1], [over, 1]]);
    expect(reg.read).not.toContain(reg.put(base.amd64).digest);
    expect(pub.asked.filter((u) => u.endsWith(digest))).toHaveLength(1);
  });

  it("passes over Docker Hub's base behind its Bearer challenge, asking for one anonymous token", async () => {
    const pub = new PublicRegistries();
    baseDeps.fetch = pub.fetch;
    const { log, digest } = await scanned(pub, { name: "hub", registry: "docker.io", repository: "library/node", uri: (d) => `pkg:docker/node@24-slim?digest=${d}` });
    expect(log.filter((l) => l.startsWith("hub on")).map((l) => l.split(",")[0])).toEqual([`hub on linux/amd64: 1 of 2 layers over docker.io/library/node@${digest}`, `hub on linux/arm64: 1 of 2 layers over docker.io/library/node@${digest}`]);
    expect(pub.asked.filter((u) => u.startsWith("https://auth.docker.io/token?"))).toEqual(["https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fnode%3Apull"]);
  });

  it("reads every layer, and says why, where a registry answers a manifest of another digest, stalls, answers too much or refuses", async () => {
    const pub = new PublicRegistries();
    const cases: [string, (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>, RegExp][] = [
      ["another digest", async (url) => (url.includes("/manifests/") ? new Response(JSON.stringify({ schemaVersion: 2, layers: [] })) : pub.fetch(url, { headers: {} })), /answered devcontainers\/base@sha256:[0-9a-f]{12} with a manifest of another digest/],
      ["a stall", (_url, init) => new Promise((_ok, fail) => init.signal.addEventListener("abort", () => fail(init.signal.reason))), /timeout|aborted/i],
      ["too much", async () => new Response(new Uint8Array(64)), /mcr\.microsoft\.com answered more than 16 bytes/],
      ["a refusal", async () => new Response("", { status: 429 }), /mcr\.microsoft\.com answered 429 for devcontainers\/base@sha256:/],
    ];
    for (const [what, fetch, why] of cases) {
      Object.assign(baseDeps, kept, { fetch, timeoutMs: 50 }, what === "too much" ? { max: 16 } : {});
      const { log, read } = await scanned(pub, { name: "default", registry: "mcr.microsoft.com", repository: "devcontainers/base", uri: (d) => `pkg:docker/mcr.microsoft.com/devcontainers/base@2?digest=${d}` });
      expect(read.platforms.map((p) => [p.base, p.skipped]), what).toEqual([[null, 0], [null, 0]]);
      expect(log.find((l) => l.startsWith("default on linux/amd64: base mcr.microsoft.com/devcontainers/base@sha256:")), what).toMatch(why);
      expect(log, what).toContain("default on linux/amd64: 2 of 2 layers over no base read, 0 files of Debian's packages passed over; provenance");
    }
  });
});
