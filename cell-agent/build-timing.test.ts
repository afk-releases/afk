import { describe, expect, it } from "vitest";
import { Agent, BuildKitTurns, buildkitPodsLine, buildStepsOf, humanBytes, imageTimingLine, pruneLineOf, readConfig, spanWords, type Kube, type WayOut } from "./agent.mts";

// Where a release build's time went (AFK-5146): from 4 Nov, release builds
// in Dev Squad's cell ran 35 to 45 minutes in spells, against about 6, and
// the stored output's tail showed only the last two images. Each image now
// says its own timing in a `⏱` line, the prune what it took, and the build
// which BuildKit pod it ran on and what else held that BuildKit.

const GB = 1e9;
// buildctl's plain progress, as an amd64 step under emulation and a cached build print it.
const progress = [
  "#1 [internal] load build definition from Dockerfile",
  "#1 transferring dockerfile: 762B 0.0s done",
  "#1 DONE 0.0s",
  "#9 [linux/amd64 1/2] FROM docker.io/library/node:24-alpine@sha256:44fc",
  "#9 resolve docker.io/library/node:24-alpine@sha256:44fc 0.3s done",
  "#9 ...",
  "#10 [linux/arm64 1/2] FROM docker.io/library/node:24-alpine@sha256:44fc",
  "#10 DONE 0.6s",
  "#9 [linux/amd64 1/2] FROM docker.io/library/node:24-alpine@sha256:44fc",
  "#9 sha256:2af284e0bab394dd343f480c97a8438422f4a8f3aaae795457c6de5dfa89b3dd 1.26MB / 1.26MB 0.5s done",
  "#9 extracting sha256:2af284e0bab394dd343f480c97a8438422f4a8f3aaae795457c6de5dfa89b3dd 0.3s done",
  "#9 DONE 2.3s",
  "#12 [linux/amd64 pty 2/5] RUN apt-get update   && apt-get install -y --no-install-recommends python3 make g++",
  "#12 82.20 Setting up g++ (4:14.2.0-1) ...\r",
  "#12 DONE 84.1s",
  "#13 [linux/arm64 pty 2/5] RUN apt-get update",
  "#13 CACHED",
  "#28 [linux/amd64 pty 5/5] RUN npm install node-pty",
  "#28 53.86 added 2 packages in 52s",
  "#28 DONE 54.1s",
  "#29 [linux/amd64 stage-1  3/10] RUN cd /tmp",
  "#29 CACHED",
  "#38 [linux/amd64] generating sbom using docker.io/docker/buildkit-syft-scanner:1.12.1",
  "#38 DONE 13.4s",
  "#39 exporting to image",
  "#39 exporting layers done",
  "#39 DONE 4.0s",
  "#40 [auth] sharing credentials for zot.example.test",
  "#40 DONE 0.0s",
  "#39 exporting to image",
  "#39 pushing layers 1.6s done",
  "#39 DONE 6.3s",
].join("\n");

describe("a build's steps, read from buildctl's plain progress (AFK-5146)", () => {
  it("names each step by its first line, cached, pulled or ran with its longest DONE, and sums the export apart", () => {
    const { steps, exportSeconds } = buildStepsOf(progress);
    const by = (id: string) => steps.find((s) => s.label.startsWith(id));
    expect(by("[linux/amd64 1/2] FROM")).toMatchObject({ platform: "linux/amd64", outcome: "pulled", seconds: 2.3 });
    expect(by("[linux/arm64 1/2] FROM")).toMatchObject({ platform: "linux/arm64", outcome: "ran", seconds: 0.6 });
    expect(by("[linux/amd64 pty 2/5]")).toMatchObject({ outcome: "ran", seconds: 84.1 });
    expect(by("[linux/arm64 pty 2/5]")).toMatchObject({ outcome: "cached" });
    expect(by("[linux/amd64] generating sbom")).toMatchObject({ platform: "linux/amd64", outcome: "ran", seconds: 13.4 });
    expect(by("[internal] load build definition")).toMatchObject({ platform: null });
    expect(steps.some((s) => s.label === "exporting to image")).toBe(false);
    expect(exportSeconds).toBeCloseTo(10.3);
  });

  it("says a step that never ended as unsaid, and reads nothing from what isn't progress", () => {
    expect(buildStepsOf("#5 [linux/amd64 build 3/9] RUN pnpm install\n#5 12.0 still going").steps[0]).toMatchObject({ outcome: "unsaid", seconds: 0 });
    expect(buildStepsOf("error: connection refused")).toEqual({ steps: [], exportSeconds: 0 });
  });

  it("says one image's time, each platform's counts, its slowest steps and the cache either side", () => {
    expect(imageTimingLine("shell", 190_000, progress, { before: 31.5 * GB, after: 32.25 * GB })).toBe(
      "shell took 3m10s: 3m00s in its steps, 10.3s in export and push; " +
        "linux/amd64 3 ran, 1 cached, 1 pulled; linux/arm64 1 ran, 1 cached, 0 pulled; " +
        "slowest: [linux/amd64 pty 2/5] RUN apt-get update   && apt-get install -y --no-install-recommends … 1m24s, " +
        "[linux/amd64 pty 5/5] RUN npm install node-pty 54.1s, [linux/amd64] generating sbom using docker.io/docker/buildkit-syft-scanner:1.12.1 13.4s; " +
        "cache 29.3 GB before, 30.0 GB after",
    );
    expect(imageTimingLine("agent", 4_000, "#3 [linux/arm64 1/2] FROM x\n#3 CACHED")).toBe(
      "agent took 4.0s: 4.0s in its steps, 0.0s in export and push; linux/arm64 0 ran, 1 cached, 0 pulled; no step took a second",
    );
    expect(imageTimingLine("agent", 4_000, "", { before: null, after: 2 ** 30 })).toContain("cache unread before, 1.0 GB after");
  });

  it("says spans as minutes and seconds, or seconds under a minute", () => {
    expect(spanWords(54.14)).toBe("54.1s");
    expect(spanWords(84.14)).toBe("1m24s");
    expect(spanWords(59.96)).toBe("60.0s");
    expect(spanWords(723)).toBe("12m03s");
  });
});

describe("what a prune took (AFK-5146)", () => {
  const record = (id: string, size: string, description: string) =>
    [`ID:\t\t${id}`, "Parent:\t\tp", "Created at:\tMon Nov 16 20:10:35 UTC 2026", "Mutable:\tfalse", "Reclaimable:\ttrue", "Shared:\t\tfalse", `Size:\t\t${size}`, `Description:\t${description}`, "Usage count:\t1", "Last used:\t3 hours ago", "Type:\t\tregular"].join("\n");

  it("counts buildctl prune --verbose's records and names the largest three", () => {
    const out = [
      record("a", "1.5GB", "[linux/amd64 build 5/12] RUN pnpm install"),
      record("b", "512MB", "pulled from docker.io/library/node:24"),
      record("c", "2.25GB", "[linux/amd64 pty 2/5] RUN apt-get update"),
      record("d", "0B", "local source for context"),
      "Total:\t4.262GB",
    ].join("\n\n");
    expect(pruneLineOf(out)).toBe("took 4 records, 4.0 GB; largest [linux/amd64 pty 2/5] RUN apt-get update (2.1 GB), [linux/amd64 build 5/12] RUN pnpm install (1.4 GB), pulled from docker.io/library/node:24 (0.5 GB)");
  });

  it("says it took nothing where the prune listed no record", () => {
    expect(pruneLineOf("")).toBe("took no record");
    expect(pruneLineOf("Total:\t0B")).toBe("took no record");
  });

  it("reads BuildKit's sizes in bytes", () => {
    expect(humanBytes("1.234GB")).toBe(1.234e9);
    expect(humanBytes("512kB")).toBe(512_000);
    expect(humanBytes("2GiB")).toBe(2 * 2 ** 30);
    expect(humanBytes("0B")).toBe(0);
    expect(humanBytes("lots")).toBeNull();
  });
});

describe("which BuildKit a build ran on, and what else held it (AFK-5146)", () => {
  it("names each running pod's node and start", () => {
    const pods = [
      { metadata: { name: "buildkit-1" }, spec: { nodeName: "aks-bk-00001b" }, status: { phase: "Running", startTime: "2026-11-16T21:34:10Z" } },
      { metadata: { name: "buildkit-0" }, spec: { nodeName: "aks-bk-00001a" }, status: { phase: "Failed" } },
    ];
    expect(buildkitPodsLine(pods)).toBe("pod buildkit-1 on node aks-bk-00001b, up since 2026-11-16 21:34:10 UTC");
    expect(buildkitPodsLine([])).toBe("no pod read as running");
  });

  it("names what held the BuildKit since the last turn of the same kind, another client's only as that", async () => {
    let now = Date.parse("2026-11-16T17:00:00Z");
    const turns = new BuildKitTurns(60_000, () => now);
    const release = (sha: string) => ({ clientId: "c1", product: "afk", sha, kind: "a release's images" });
    const take = async (t: { clientId: string; product: string; sha: string; kind: string }) => (await turns.take("bk", t)).release();
    expect(await turns.take("bk", release("aaaaaaa1")).then((r) => (r.release(), turns.heldSince("bk", release("aaaaaaa1"), "the cell's BuildKit")))).toBe(
      "since this agent started, the cell's BuildKit built nothing else",
    );
    now += 10 * 60_000;
    await take({ clientId: "c1", product: "afk", sha: "bbbbbbb2", kind: "a delivery build for stg-hub" });
    now += 5 * 60_000;
    await take({ clientId: "c2", product: "theirs", sha: "ccccccc3", kind: "a toolchain" });
    now += 5 * 60_000;
    await take(release("ddddddd4"));
    expect(turns.heldSince("bk", release("ddddddd4"), "the cell's BuildKit")).toBe(
      "since the last release's images at 17:00 UTC, the cell's BuildKit also built a delivery build for stg-hub of afk at bbbbbbb (17:10), another client's build (17:15)",
    );
  });
});

describe("a release build's output and the agent's log (AFK-5146)", () => {
  it("follows each image's progress with its ⏱ line, the cache read either side of it", async () => {
    const a = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://machines.example.test", HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "afk-cell-fixture-client" }), {} as Kube);
    a.served.set("c1", { id: "c1", slug: "acme", name: "Acme" });
    a.unpackTree = async () => {};
    a.call = (async () => ({})) as never;
    a.withBuildKit = (async (_way: WayOut, fn: () => Promise<unknown>) => fn()) as never;
    // The attestations' host is cleared by its own test (release-attestations.test.ts), so this BuildKit's index is the release.
    a.releaseHostCleared = (async (_b: unknown, _n: string, d: string) => d) as never;
    a.buildctl = (async () => ({ digest: `sha256:${"0".repeat(64)}`, output: progress })) as never;
    const reads = [1, 2, 2, 3].map((n) => n * 2 ** 30);
    a.buildkitCacheBytes = async () => reads.shift() ?? null;
    const image = (name: string) => ({ name, dockerfile: `images/${name}/Dockerfile`, context: ".", target: null, args: {}, platforms: ["linux/arm64", "linux/amd64"] });
    const r = await a.imageBuild({ clientId: "c1", product: "afk", purpose: "release", sha: "a".repeat(40), tree: "t".repeat(32), images: [image("hub"), image("runner")] }, "task-1");
    const timings = r.output.split("\n").filter((l: string) => l.startsWith("⏱ "));
    expect(timings).toHaveLength(2);
    expect(timings[0]).toMatch(/^⏱ hub took .*linux\/amd64 3 ran, 1 cached, 1 pulled; linux\/arm64 1 ran, 1 cached, 0 pulled; slowest: .*; cache 1\.0 GB before, 2\.0 GB after$/);
    expect(timings[1]).toMatch(/^⏱ runner took .*; cache 2\.0 GB before, 3\.0 GB after$/);
  });
});
