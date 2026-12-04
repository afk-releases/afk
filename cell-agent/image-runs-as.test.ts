import { describe, expect, it } from "vitest";
import { Agent, imageRunsAs, nodeArch, readConfig, type Kube, type WayOut } from "./agent.mts";

const NODE = { metadata: { name: "n1", labels: {} }, status: { nodeInfo: { architecture: "amd64" } } };

// What a release image's own config says it runs as (AFK-4392): the agent
// reads it once the image has built, for its own node's platform, so a
// pinned copy of afk runs the release's default toolchain as that user.

const D = (c: string) => `sha256:${c.repeat(64)}`;
const INDEX = "application/vnd.oci.image.index.v1+json";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";

/** A Zot holding one two-platform index whose arm64 config says `user` and `env`, and its amd64 config too where `everywhere`. */
function zot(user: string | undefined, env: string[], everywhere = false) {
  const docs: Record<string, { body: object; type: string }> = {
    [D("1")]: {
      type: INDEX,
      body: {
        mediaType: INDEX,
        manifests: [
          { digest: D("2"), platform: { os: "linux", architecture: "amd64" } },
          { digest: D("3"), platform: { os: "linux", architecture: "arm64" } },
          { digest: D("4"), platform: { os: "unknown", architecture: "unknown" } },
        ],
      },
    },
    [D("2")]: { type: MANIFEST, body: { mediaType: MANIFEST, config: { digest: D("5") } } },
    [D("3")]: { type: MANIFEST, body: { mediaType: MANIFEST, config: { digest: D("6") } } },
  };
  const config = { config: { ...(user === undefined ? {} : { User: user }), Env: env } };
  const blobs: Record<string, object> = { [D("5")]: everywhere ? config : { config: { User: "amd", Env: [] } }, [D("6")]: config };
  const read: string[] = [];
  return {
    read,
    manifest: async (ref: string, accept: string) => {
      read.push(ref);
      expect(accept).toContain(MANIFEST);
      const d = docs[ref];
      if (!d) throw new Error(`reading ${ref} answered 404`);
      return { body: Buffer.from(JSON.stringify(d.body)), type: d.type };
    },
    blob: async (digest: string) => Buffer.from(JSON.stringify(blobs[digest])),
  };
}

describe("an image's config, as it runs (AFK-4392)", () => {
  it("reads the User and PATH of the node's own platform from an index", async () => {
    const z = zot("1000:1000", ["LANG=C.UTF-8", "PATH=/usr/local/bin:/usr/bin:/bin"]);
    expect(await imageRunsAs(z.manifest, z.blob, D("1"), "arm64")).toEqual({ user: "1000:1000", path: "/usr/local/bin:/usr/bin:/bin" });
    expect(z.read).toEqual([D("1"), D("3")]);
  });

  it("reads a single manifest directly, and says an empty user and no PATH as they are", async () => {
    const z = zot(undefined, []);
    expect(await imageRunsAs(z.manifest, z.blob, D("3"), "arm64")).toEqual({ user: "", path: null });
  });

  it("throws where the index has no image for the node's platform", async () => {
    const z = zot("1000:1000", []);
    await expect(imageRunsAs(z.manifest, z.blob, D("1"), "riscv64")).rejects.toThrow(/no linux\/riscv64 image/);
  });

  it("names the node's architecture as an index does", () => {
    expect(nodeArch("x64")).toBe("amd64");
    expect(nodeArch("arm64")).toBe("arm64");
  });
});

describe("a release build (AFK-4392)", () => {
  const cfg = readConfig({
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.fixture.example.test",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  });
  const client = { id: "c1", slug: "acme", name: "Acme" };
  const image = (name: string) => ({ name, dockerfile: `images/${name}/Dockerfile`, context: ".", target: null, args: {}, platforms: ["linux/arm64", "linux/amd64"] });

  function agentOf(read: (path: string) => Promise<{ body: Buffer; type: string }>) {
    // Its one node runs its BuildKit, whose architecture a check's images are built for (AFK-12688).
    const a = new Agent(cfg, { list: async (p: string) => (p === "/api/v1/nodes" ? [NODE] : []) } as unknown as Kube);
    a.buildkitPods = async () => [{ spec: { nodeName: "n1" }, status: { phase: "Running" } }];
    a.served.set(client.id, client);
    a.unpackTree = async () => {};
    a.withBuildKit = (async (_way: WayOut, fn: () => Promise<unknown>) => fn()) as never;
    // The attestations' host is cleared by its own test (release-attestations.test.ts), so this BuildKit's index is the release.
    a.releaseHostCleared = (async (_b: unknown, _n: string, d: string) => d) as never;
    a.buildctl = (async () => ({ digest: D("1"), output: "built" })) as never;
    a.zotRead = read as never;
    return a;
  }

  it("records each image's config beside its digest, and builds on where one can't be read", async () => {
    // The agent reads its own node's platform, which is the check pod's: either.
    const z = zot("1000:1000", ["PATH=/usr/bin:/bin"], true);
    const paths: string[] = [];
    const a = agentOf(async (path) => {
      paths.push(path);
      if (path.startsWith("release/shell/")) throw new Error("reading it answered 500");
      const [, kind, ref] = /^release\/[a-z]+\/(manifests|blobs)\/(.+)$/.exec(path)!;
      return kind === "blobs" ? { body: await z.blob(ref), type: "" } : z.manifest(ref, MANIFEST);
    });
    const r = await a.buildImages(client, { clientId: "c1", product: "afk", purpose: "release", sha: "a".repeat(40), tree: "t".repeat(32), images: [image("default"), image("shell")] }, new Set());
    expect(r.images.default).toMatchObject({ digest: D("1"), config: { user: "1000:1000", path: "/usr/bin:/bin" } });
    expect(r.images.shell.config).toBeUndefined();
    expect(r.output).toContain("✗ shell's config wasn't read: reading it answered 500");
    expect(paths[0]).toBe(`release/default/manifests/${D("1")}`);
  });

  it("reads no config for a check's images", async () => {
    const a = agentOf(async () => {
      throw new Error("read");
    });
    const r = await a.buildImages(client, { clientId: "c1", product: "afk", purpose: "check", sha: "a".repeat(40), tree: "t".repeat(32), images: [image("suite")] }, new Set());
    expect(r.images.suite.config).toBeUndefined();
    expect(r.output).not.toContain("config");
  });
});
