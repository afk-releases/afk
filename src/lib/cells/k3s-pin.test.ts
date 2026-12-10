import { afterEach, describe, expect, it } from "vitest";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { parseK3sPin, readK3sPin, type K3sPinWorld } from "./k3s-pin";
import { k3sUpgradeImage, releaseImages } from "./release";

/**
 * The k3s an installation's afk-deploy pins for its node's upgrade image
 * (AFK-13696), and the image the release train builds from it.
 */

const AMD = "4".repeat(64);
const ARM = "0".repeat(64);
const SHA = "c".repeat(40);
const DEPLOY = "d".repeat(40);
const PIN = `# k3s for the node\nK3S_VERSION=v1.37.3+k3s1\nK3S_SHA256_AMD64=${AMD}\nK3S_SHA256_ARM64="${ARM}"  # arm64 too\n`;

describe("a k3s pin", () => {
  it("reads the version and each platform's sha256, comments and quotes aside", () => {
    expect(parseK3sPin(PIN)).toEqual({ pin: { version: "v1.37.3+k3s1", sha256: { amd64: AMD, arm64: ARM } } });
    expect(parseK3sPin(`K3S_VERSION=v1.37.3+k3s2\nK3S_SHA256_AMD64=${AMD}\nK3S_SHA256_ARM64=\n`)).toEqual({ pin: { version: "v1.37.3+k3s2", sha256: { amd64: AMD } } });
  });

  it("is none, saying why, where the version or a sha256 isn't one, or no platform has a sha256", () => {
    for (const [text, why] of [
      [`K3S_SHA256_AMD64=${AMD}\n`, /K3S_VERSION is a k3s release/],
      [`K3S_VERSION=v1.37.3\nK3S_SHA256_AMD64=${AMD}\n`, /not 'v1.37.3'/],
      [`K3S_VERSION=latest\nK3S_SHA256_AMD64=${AMD}\n`, /not 'latest'/],
      [`K3S_VERSION=v1.37.3+k3s1\nK3S_SHA256_AMD64=${AMD.slice(1)}\n`, /K3S_SHA256_AMD64 is a sha256/],
      [`K3S_VERSION=v1.37.3+k3s1\nK3S_SHA256_ARM64=${"A".repeat(64)}\n`, /K3S_SHA256_ARM64 is a sha256/],
      ["K3S_VERSION=v1.37.3+k3s1\n", /pins no sha256/],
      [`K3S_VERSION=v1.37.3+k3s1 $(id)\nK3S_SHA256_AMD64=${AMD}\n`, /isn't NAME=value/],
    ] as const) {
      expect(parseK3sPin(text), text).toEqual({ why: expect.stringMatching(why) });
    }
  });
});

describe("the k3s upgrade image a release builds", () => {
  it("is built only where a pin is given, from its Dockerfile, for each platform the pin has a sha256", () => {
    expect(releaseImages(SHA).map((i) => i.name)).not.toContain("k3s-upgrade");
    const both = releaseImages(SHA, new Date(), { version: "v1.37.3+k3s1", sha256: { amd64: AMD, arm64: ARM } }).find((i) => i.name === "k3s-upgrade");
    expect(both).toEqual({
      name: "k3s-upgrade",
      dockerfile: "images/k3s-upgrade/Dockerfile",
      context: ".",
      target: null,
      args: { K3S_VERSION: "v1.37.3+k3s1", K3S_SHA256_AMD64: AMD, K3S_SHA256_ARM64: ARM },
      platforms: ["linux/arm64", "linux/amd64"],
    });
    expect(k3sUpgradeImage({ version: "v1.37.3+k3s1", sha256: { amd64: AMD } })).toMatchObject({ args: { K3S_SHA256_ARM64: "" }, platforms: ["linux/amd64"] });
  });
});

describe("the pin as the release target's repo holds it at main", () => {
  const product = { id: "p1", slug: "afk" } as Product;
  const target = (script: string, kind = "helm") => ({ name: "hub", spec: { kind, repo: "afk-deploy", script } }) as unknown as DeliveryTarget;
  const world = (o: { script?: string; kind?: string; file?: string | null; main?: Error } = {}): K3sPinWorld & { asked: string[][] } => {
    const asked: string[][] = [];
    return {
      asked,
      target: async (_id, name) => (name === "hub" ? target(o.script ?? "deploy/hub/install.sh hub", o.kind) : null),
      git: async (_p, repo, args) => {
        asked.push([repo, ...args]);
        if (args[0] === "rev-parse") {
          if (o.main) throw o.main;
          return `${DEPLOY}\n`;
        }
        if (o.file === null) throw Object.assign(new Error("fatal: path"), { stderr: `fatal: path 'hub/k3s.env' does not exist in '${DEPLOY}'` });
        return o.file ?? PIN;
      },
    };
  };
  afterEach(() => {
    delete process.env.AFK_RELEASE_TARGET;
  });

  it("reads <release target dir>/k3s.env at the deploy repo's main, naming the commit", async () => {
    process.env.AFK_RELEASE_TARGET = "afk/hub";
    const w = world();
    expect(await readK3sPin(product, w)).toEqual({ file: "afk-deploy:hub/k3s.env", commit: DEPLOY, pin: { version: "v1.37.3+k3s1", sha256: { amd64: AMD, arm64: ARM } } });
    expect(w.asked).toEqual([
      ["afk-deploy", "rev-parse", "--verify", "HEAD^{commit}"],
      ["afk-deploy", "show", `${DEPLOY}:hub/k3s.env`],
    ]);
  });

  it("is null where the hub names no release target on the product, the target isn't a hub's, or main has no k3s.env", async () => {
    expect(await readK3sPin(product, world())).toBeNull();
    process.env.AFK_RELEASE_TARGET = "other/hub";
    expect(await readK3sPin(product, world())).toBeNull();
    process.env.AFK_RELEASE_TARGET = "afk/hub";
    expect(await readK3sPin(product, world({ script: "deploy/cell/install.sh devsquad" }))).toBeNull();
    expect(await readK3sPin(product, world({ kind: "terraform" }))).toBeNull();
    expect(await readK3sPin(product, world({ file: null }))).toBeNull();
  });

  it("says why where git can't read main or the pin doesn't parse, so the release builds without it", async () => {
    process.env.AFK_RELEASE_TARGET = "afk/hub";
    expect(await readK3sPin(product, world({ main: new Error("fatal: no main\nmore") }))).toEqual({ file: "afk-deploy:hub/k3s.env", commit: "", why: "git can't read afk-deploy's main: fatal: no main" });
    expect(await readK3sPin(product, world({ file: "K3S_VERSION=latest\n" }))).toMatchObject({ commit: DEPLOY, why: expect.stringMatching(/not 'latest'/) });
  });
});
