import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ReleaseBuild } from "../domain/delivery-chains";
import type { ReleaseBuildWorld } from "./release";
import { agentImageOf, CHART_YAML, countedPaths, shippedFilesOf } from "./chart-version";
import type { Product, ProductRepo } from "../domain/products";

/**
 * afk's release built in its cell (AFK-638): what a release builds, and how a
 * build is recorded.
 */

const db = { ...(await import("../store/bound/products")), ...(await import("../store/bound/release-builds")) };
const { agentImageRef, buildCopyImages, buildRelease, builtTag, carryingRelease, cellLostHold, followMainTick, lostRun, releaseForCopy, chartAtLeast, keepInCell, keptArtefacts, PREPARED_TAG, followsAgain, isAfkOwn, LOST_IN_A_ROW, releaseBuildsInFlight, releaseTrainClock, releaseImages, takeOverReleaseBuilds } = await import("./release");
const { LostTaskError } = await import("../dial-out/mailbox");
const { log } = await import("../log");

const ROOT = path.resolve(__dirname, "../../..");
const CHART_TEXT = readFileSync(path.join(ROOT, CHART_YAML), "utf8");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const D = (c: string) => `sha256:${c.repeat(64)}`;

describe("what a release builds", () => {
  it("upgrades Debian's packages in the default, shell, builder and hub images and the toolchain at a step keyed to the UTC day (AFK-7781, AFK-7910, AFK-10753)", () => {
    for (const [file, arg] of [["images/default/Dockerfile", "AFK_APT_DAY"], ["images/shell/Dockerfile", "AFK_APT_DAY"], ["images/builder/Dockerfile", "AFK_APT_DAY"], ["images/hub/Dockerfile", "AFK_APT_DAY"], [".devcontainer/Dockerfile", "AFK_APT_DAY"]]) {
      const text = readFileSync(path.join(ROOT, file), "utf8");
      // The arg comes first, so BuildKit keys the upgrade's cache to what it names, and the upgrade runs in the image that ships.
      const lastStage = text.slice(text.lastIndexOf("\nFROM "));
      expect(lastStage, file).toMatch(new RegExp(`^ARG ${arg}=unknown\\nRUN (?:apt-get update|sed [^\\n]+) \\\\\\n`, "m"));
      expect(lastStage.slice(lastStage.indexOf(`ARG ${arg}=unknown`)).split("\n\n")[0], file).toMatch(/ upgrade -y --no-install-recommends/);
    }
  });

  it("reads only trixie-security and trixie-updates at the daily step of the default, shell and builder images, and rebuilds their installs at each point release (AFK-9643)", () => {
    const steps = ["images/default/Dockerfile", "images/shell/Dockerfile", "images/builder/Dockerfile"].map((file) => {
      const text = readFileSync(path.join(ROOT, file), "utf8");
      const lastStage = text.slice(text.lastIndexOf("\nFROM "));
      const daily = lastStage.slice(lastStage.indexOf("ARG AFK_APT_DAY=unknown\n")).split("\n\n")[0].split("\n# ")[0];
      // trixie's own suite is dropped from the base's sources, and the build fails where the base names its suites otherwise, rather than reading main or nothing.
      expect(daily, file).toContain("sed 's/^Suites: trixie trixie-updates$/Suites: trixie-updates/' /etc/apt/sources.list.d/debian.sources > /tmp/afk-fixes.sources");
      expect(daily, file).toContain(`= "Suites: trixie-security Suites: trixie-updates "`);
      // Both apt calls read that file alone, so neither main's index nor a maker's repository is fetched, and nothing a maker ships moves here.
      expect(daily.match(/apt-get \$fixes (update|upgrade)/g), file).toEqual(["apt-get $fixes update", "apt-get $fixes upgrade"]);
      expect(daily, file).toContain('fixes="-o Dir::Etc::SourceList=/tmp/afk-fixes.sources -o Dir::Etc::SourceParts=/tmp/afk-no-parts"');
      expect(daily, file).not.toContain("apt-mark");
      // The InRelease of trixie, which changes only at a point release, keys the stage's first apt step, which upgrades before it installs; every install comes after it.
      const add = lastStage.indexOf("\nADD https://deb.debian.org/debian/dists/trixie/InRelease ");
      expect(add, file).toBeGreaterThan(0);
      expect(lastStage.indexOf("apt-get install"), file).toBeGreaterThan(add);
      expect(lastStage.slice(add).split("\n").slice(2, 4), file).toEqual(["RUN apt-get update \\", "  && apt-get upgrade -y --no-install-recommends \\"]);
      return daily;
    });
    // One step, word for word, in all three.
    expect(new Set(steps).size).toBe(1);
  });

  it("keeps the shell's and builder's upgrades before afk's files, and the hub's pnpm install before its commit (AFK-7910)", () => {
    // The shell's and the builder's upgrades come before afk's files, so a change to them leaves it cached.
    const shell = readFileSync(path.join(ROOT, "images/shell/Dockerfile"), "utf8");
    expect(shell.indexOf("ARG AFK_APT_DAY")).toBeLessThan(shell.indexOf("COPY shell-agent/"));
    const builder = readFileSync(path.join(ROOT, "images/builder/Dockerfile"), "utf8");
    expect(builder.indexOf("ARG AFK_APT_DAY")).toBeLessThan(builder.indexOf("COPY src/lib/agent-images/"));
    // The hub's build stage names the commit only after its install, so pnpm install stays cached until the lockfile moves.
    const hub = readFileSync(path.join(ROOT, "images/hub/Dockerfile"), "utf8");
    const build = hub.slice(hub.indexOf("AS build\n"), hub.indexOf("AS hub\n"));
    expect(build.indexOf("ARG AFK_BUILD_VERSION=unknown")).toBeGreaterThan(build.indexOf("COPY . ."));
    expect(build.indexOf("COPY . .")).toBeGreaterThan(build.indexOf("pnpm install --frozen-lockfile"));
    expect(build.match(/^ARG AFK_BUILD_VERSION/gm)).toHaveLength(1);
    const config = readFileSync(path.join(ROOT, ".devcontainer/devcontainer.json"), "utf8");
    // The toolchain's day is the one the builder names, as the hub keys its inputs to it (AFK-10753).
    expect(config).toContain('"args": { "AFK_APT_DAY": "${localEnv:AFK_APT_DAY}" }');
    expect(readFileSync(path.join(ROOT, "images/builder/build.mts"), "utf8")).toContain('AFK_APT_DAY: aptDayOf(new Date())');
  });

  it("names the UTC day of the build to every image whose upgrade it keys (AFK-7910)", () => {
    const late = new Date("2026-11-18T23:59:59Z");
    const images = releaseImages(SHA, late);
    for (const name of ["hub", "default", "builder", "shell"]) expect(images.find((i) => i.name === name)?.args.AFK_APT_DAY, name).toBe("2026-11-18");
    expect(releaseImages(SHA, new Date("2026-11-19T00:00:00Z")).find((i) => i.name === "shell")?.args.AFK_APT_DAY).toBe("2026-11-19");
    // Two releases on one day name the same day, whatever their commits, so the second reuses the first's upgrade.
    expect(releaseImages("f".repeat(40), late).map((i) => i.args)).toEqual(images.map((i) => (i.name === "hub" ? { ...i.args, AFK_BUILD_VERSION: "ffffffffffff", AFK_BUILD_COMMIT: "f".repeat(40) } : i.args)));
  });

  it("is the platform images platform-images.sh built by hand, and the hub's, each from a Dockerfile in afk's tree", () => {
    const images = releaseImages(SHA);
    expect(images.map((i) => i.name)).toEqual(["hub", "runner", "default", "builder", "shell", "agent"]);
    const byHand = readFileSync(path.join(ROOT, "deploy/cell/platform-images.sh"), "utf8");
    for (const i of images) {
      expect(existsSync(path.join(ROOT, i.dockerfile))).toBe(true);
      expect(existsSync(path.join(ROOT, i.context))).toBe(true);
      // The hub's too, from one `next build` on the builder's platform (AFK-12417).
      expect(i.platforms).toEqual(["linux/arm64", "linux/amd64"]);
      // The agent's image is the train's alone (AFK-4677): nothing builds it by hand.
      if (i.name !== "hub" && i.name !== "agent") expect(byHand).toContain(`afk/${i.name}:`);
    }
    expect(images[0]).toMatchObject({ target: "hub", args: { AFK_BUILD_VERSION: SHA.slice(0, 12), AFK_BUILD_COMMIT: SHA, AFK_BUILD_SKIP_TYPES: "1" }, platforms: ["linux/arm64", "linux/amd64"] });
    // default, builder and shell take the day alone, never the commit, which would key their upgrade to each release (AFK-7910).
    for (const name of ["default", "builder", "shell"]) expect(Object.keys(images.find((i) => i.name === name)?.args ?? {})).toEqual(["AFK_APT_DAY"]);
    // The skip is the train's alone: the Dockerfile keeps the check unless told, and no other image is told (AFK-3133).
    for (const i of images.slice(1)) expect(i.args).not.toHaveProperty("AFK_BUILD_SKIP_TYPES");
    const hubFile = readFileSync(path.join(ROOT, "images/hub/Dockerfile"), "utf8");
    expect(hubFile).toMatch(/^ARG AFK_BUILD_SKIP_TYPES=$/m);
    expect(hubFile).toContain('AFK_BUILD_SKIP_TYPES="${AFK_BUILD_SKIP_TYPES}" node images/hub/build-memory.mjs pnpm build');
    // One page-data worker, for every image built from it (AFK-4216).
    expect(hubFile).toMatch(/^RUN .*AFK_BUILD_CPUS=1 .*build-memory\.mjs pnpm build$/m);
    // The chart is packaged as package.sh packages it: the chart's directory, at the version stamped (AFK-2563), none of the agent's source in it (AFK-7337).
    const pkg = readFileSync(path.join(ROOT, "deploy/cell/package.sh"), "utf8");
    expect(pkg).toContain('cp -R "$DIR/chart" "$WORK/afk-cell"');
    expect(pkg).toContain('VERSION=$("$DIR/version.sh")');
  });

  it("builds the agent's image from the shipped files alone, inside what the count reads, on the Node the chart pins (AFK-4677)", () => {
    const files = shippedFilesOf(CHART_TEXT);
    expect(agentImageOf(CHART_TEXT)).toBe("agent");
    const image = releaseImages("0".repeat(40)).find((i) => i.name === agentImageOf(CHART_TEXT))!;
    // Its Dockerfile and its context both inside a counted directory, so a change to either moves the chart.
    const inCount = (p: string) => countedPaths(files).some((d) => p === d || p.startsWith(`${d}/`));
    expect(inCount(image.dockerfile), image.dockerfile).toBe(true);
    expect(inCount(image.context), image.context).toBe(true);
    const dockerfile = readFileSync(path.join(ROOT, image.dockerfile), "utf8");
    // Every COPY reads the context's own files, which are exactly the shipped ones, and no other stage or ADD reads anything.
    const copies = [...dockerfile.matchAll(/^COPY (.+) \/agent\/$/gm)].map((m) => m[1].split(/\s+/));
    expect(copies).toHaveLength(1);
    expect(copies[0].map((f) => path.posix.join(image.context, f))).toEqual(files);
    expect(dockerfile).not.toMatch(/^(ADD|RUN)\b/m);
    expect(dockerfile.match(/^COPY\b/gm)).toHaveLength(1);
    const from = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map((m) => m[1]);
    const values = readFileSync(path.join(ROOT, "deploy/cell/chart/values.yaml"), "utf8");
    expect(from).toEqual([/^  node: (\S+)$/m.exec(values)![1]]);
    expect(dockerfile).toMatch(/^USER 1000:1000$/m);
  });

  it("follows main's head again where it never built, the hub restarted under it, or its back-off after failing is over (AFK-2140)", () => {
    const now = Date.parse("2026-10-18T09:00:00Z");
    const failed = (endedAt: string) => ({ state: "failed" as const, endedAt, output: null });
    expect(followsAgain([], now)).toBe(true);
    expect(followsAgain([{ state: "interrupted", endedAt: null, output: null }], now)).toBe(true);
    expect(followsAgain([{ state: "building", endedAt: null, output: null }], now)).toBe(false);
    expect(followsAgain([{ state: "built", endedAt: "2026-10-18T07:00:00Z", output: null }], now)).toBe(false);
    expect(followsAgain([failed("2026-10-18T08:30:00Z")], now)).toBe(false);
    expect(followsAgain([failed("2026-10-18T07:59:00Z")], now)).toBe(true);
    // A second failure in a row waits two hours, not one.
    expect(followsAgain([failed("2026-10-18T07:30:00Z"), failed("2026-10-18T06:00:00Z")], now)).toBe(false);
    expect(followsAgain([failed("2026-10-18T06:59:00Z"), failed("2026-10-18T05:00:00Z")], now)).toBe(true);
  });

  it("follows a commit lost to a restart at once, until it is lost three times in a row, then waits an hour (AFK-5290)", () => {
    const now = Date.parse("2026-10-18T09:00:00Z");
    const lost = (endedAt: string) => ({ state: "interrupted" as const, endedAt, output: null });
    expect(LOST_IN_A_ROW).toBe(3);
    expect(followsAgain([lost("2026-10-18T08:59:00Z"), lost("2026-10-18T08:50:00Z")], now)).toBe(true);
    expect(followsAgain([lost("2026-10-18T08:59:00Z"), lost("2026-10-18T08:50:00Z"), lost("2026-10-18T08:40:00Z")], now)).toBe(false);
    expect(followsAgain([lost("2026-10-18T07:59:00Z"), lost("2026-10-18T07:50:00Z"), lost("2026-10-18T07:40:00Z")], now)).toBe(true);
    // A build between them breaks the run.
    expect(followsAgain([lost("2026-10-18T08:59:00Z"), lost("2026-10-18T08:50:00Z"), { state: "failed", endedAt: "2026-10-18T08:40:00Z", output: null }], now)).toBe(true);
  });

  it("holds a fourth commit's build in a cell for an hour once three builds of three other commits were lost there in a row, from the tick and from a landing (AFK-12629)", async () => {
    const { product: p, repo } = await product();
    const afk = { ...p, slug: "afk" } as Product;
    for (const c of ["a", "b", "c"]) {
      const row = await db.startReleaseBuild({ productId: p.id, sha: c.repeat(40), cellId: "cell-1" });
      await db.finishReleaseBuild(row.id, { state: "interrupted", output: "lost" });
    }
    const fourth = "d".repeat(40);
    const now = Date.now();
    const later = now + 60 * 60_000 + 1_000;
    const world = { cellOf: async () => "cell-1", rows: (id: string, cellId: string) => db.listReleaseBuilds(id, { cellId, limit: LOST_IN_A_ROW }), built: async () => null, incidents: async () => [], carries: async () => false };
    const warn = vi.spyOn(log, "warn");
    try {
      const held = await cellLostHold(afk, fourth, world, now);
      expect(held?.lost.map((r) => r.sha[0])).toEqual(["c", "b", "a"]);
      expect(held!.until).toBeGreaterThan(now + 59 * 60_000);
      // Logged once for the run, naming the lost builds and when it builds again.
      await cellLostHold(afk, fourth, world, now);
      const told = warn.mock.calls.filter((c) => String(c[1]).includes("lost the last 3 in a row"));
      expect(told).toHaveLength(1);
      expect(told[0][1]).toMatch(/^afk's builds wait until \d{4}-\d\d-\d\d \d\d:\d\d UTC: .+\(ccccccc at \d\d:\d\d, bbbbbbb at \d\d:\d\d, aaaaaaa at \d\d:\d\d\)$/);
      expect(await cellLostHold(afk, fourth, world, later)).toBeNull();
    } finally {
      warn.mockRestore();
    }

    // The tick orders nothing while it holds, and orders the commit once the hour has passed.
    const ordered: string[] = [];
    const tick = (at: number) => followMainTick({ products: async () => [afk], main: async () => fourth, attempts: async () => [], carrier: async () => null, held: (q, s) => cellLostHold(q, s, world, at), order: (_p, _r, sha) => void ordered.push(sha), round: () => {} });
    await tick(now);
    expect(ordered).toEqual([]);
    await tick(later);
    expect(ordered).toEqual([fourth]);

    // A landing's order reaches buildRelease, which records and builds nothing while it holds.
    const build = vi.fn().mockResolvedValue(answer());
    const landing = (at: number) => buildRelease(afk, repo, fourth, { buildInCellImages: build, cellOf: async () => "cell-1", stamp: async () => stamped, carrier: async () => null, held: (q, s) => cellLostHold(q, s, world, at) });
    expect(await landing(now)).toBeNull();
    expect(build).not.toHaveBeenCalled();
    expect(await db.releaseAttempts(p.id, fourth)).toEqual([]);
    expect(await landing(later)).toMatchObject({ sha: fourth, state: "built" });
  });

  it("starts the count of a cell's lost builds again at a build that built, failed or builds (AFK-12629)", () => {
    const now = Date.parse("2026-12-01T05:10:00Z");
    const row = (c: string, state: ReleaseBuild["state"], cellId = "cell-1") => ({ id: c, sha: c.repeat(40), cellId, state, endedAt: "2026-12-01T05:04:00Z" }) as ReleaseBuild;
    expect(lostRun("cell-1", [row("c", "interrupted"), row("b", "interrupted"), row("a", "interrupted")], now)).toMatchObject({ cellId: "cell-1", until: Date.parse("2026-12-01T06:04:00Z") });
    for (const state of ["built", "failed", "building"] as const) expect(lostRun("cell-1", [row("d", "interrupted"), row("c", "interrupted"), row("b", state), row("a", "interrupted")], now)).toBeNull();
    expect(lostRun("cell-1", [row("b", "interrupted"), row("a", "interrupted")], now)).toBeNull();
    expect(lostRun("cell-1", [row("c", "interrupted"), row("b", "interrupted"), row("a", "interrupted")], Date.parse("2026-12-01T06:04:00Z"))).toBeNull();
  });

  it("builds a commit carrying an incident's landed fix at once, open or closed, until a release built in the cell carries the fix (AFK-12629)", async () => {
    const { product: p } = await product();
    const afk = { ...p, slug: "afk" } as Product;
    const FIX = "f".repeat(40);
    const AFTER = "e".repeat(40);
    const OLD = "9".repeat(40);
    const lost = (c: string) => ({ id: c, sha: c.repeat(40), cellId: "cell-1", state: "interrupted", endedAt: new Date().toISOString() }) as ReleaseBuild;
    /** `AFTER` and `FIX` carry the fix, `OLD` doesn't. */
    const carries = async (_p: Product, commit: string, version: string) => commit === FIX && (version === FIX || version === AFTER);
    const world = (built: ReleaseBuild | null, repoName = "afk") => ({
      cellOf: async () => "cell-1",
      rows: async () => [lost("c"), lost("b"), lost("a")],
      built: async () => built,
      incidents: async () => [{ ref: "AFK-1", repoName, landedSha: FIX }],
      carries,
    });
    expect(await cellLostHold(afk, AFTER, world(null))).toBeNull();
    expect(await cellLostHold(afk, AFTER, world({ ...lost("9"), sha: OLD, state: "built" }))).toBeNull();
    // A commit without the fix waits, and so does one past a release in the cell that already carries it.
    expect(await cellLostHold(afk, OLD, world(null))).not.toBeNull();
    expect(await cellLostHold(afk, AFTER, world({ ...lost("f"), sha: FIX, state: "built" }))).not.toBeNull();
    // An incident landed on another repo lets nothing of afk's past.
    expect(await cellLostHold(afk, AFTER, world(null, "afk-deploy"))).not.toBeNull();
  });

  it("is afk's own product and repo alone", () => {
    expect(isAfkOwn({ slug: "afk" }, { name: "afk" })).toBe(true);
    expect(isAfkOwn({ slug: "afk" }, { name: "afk-deploy" })).toBe(false);
    expect(isAfkOwn({ slug: "fixture" }, { name: "afk" })).toBe(false);
  });

});

async function product(): Promise<{ product: Product; repo: ProductRepo }> {
  const p = await db.createProduct(`rel ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "afk");
  return { product: (await db.getProduct(p.id))!, repo };
}

const answer = (chart = true) => ({
  images: Object.fromEntries(
    ["hub", "runner", "default", "builder", "shell", "agent"].map((n) => [n, { ref: `z/release/${n}@${D("a")}`, repository: `z/release/${n}`, digest: D("a"), tag: SHA.slice(0, 12) }]),
  ),
  chart: chart ? { name: "afk-cell", version: "0.1.26", digest: D("b"), manifest: D("c"), repository: "z/release/charts/afk-cell" } : null,
  output: "built",
});

const stamped = { tree: "f".repeat(40), version: "0.2.130", files: ["cell-agent/agent.mts"], image: null };

describe("a release build", () => {
  it("orders the cell's build of the commit, records its digests and chart, and builds a commit once", async () => {
    const { product: p, repo } = await product();
    const build = vi.fn().mockResolvedValue(answer());
    const stamp = vi.fn().mockResolvedValue(stamped);
    const world = { buildInCellImages: build, cellOf: async () => "cell-1", stamp };
    const row = await buildRelease(p, repo, SHA, world);
    expect(row).toMatchObject({ state: "built", sha: SHA, cellId: "cell-1", chart: { version: "0.1.26", digest: D("b") } });
    expect(row!.images.hub).toEqual({ repository: "z/release/hub", digest: D("a"), tag: SHA.slice(0, 12) });
    const [cellId, args] = build.mock.calls[0];
    expect(cellId).toBe("cell-1");
    // The cell is offered the commit's tree with Chart.yaml stamped, and packages the files that commit names.
    expect(stamp).toHaveBeenCalledWith(expect.stringMatching(/afk\.git$/), SHA);
    expect(args).toMatchObject({ purpose: "release", sha: SHA, product: p.slug, offer: stamped.tree, chart: { path: "deploy/cell/chart", files: stamped.files } });
    await buildRelease(p, repo, SHA, world);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("builds the k3s upgrade image from afk-deploy's pin, says the pin in its output, and builds the release without it where the pin is bad (AFK-13696)", async () => {
    const pin = { version: "v1.37.3+k3s1", sha256: { amd64: "4".repeat(64) } };
    const run = async (k3s: ReleaseBuildWorld["k3s"]) => {
      const { product: p, repo } = await product();
      let asked: string[] = [];
      const build: ReleaseBuildWorld["buildInCellImages"] = async (_cell, args) => {
        asked = args.images.map((i) => i.name);
        const a = answer();
        for (const n of asked) a.images[n] ??= { ref: `z/release/${n}@${D("d")}`, repository: `z/release/${n}`, digest: D("d"), tag: SHA.slice(0, 12) };
        return a as Awaited<ReturnType<ReleaseBuildWorld["buildInCellImages"]>>;
      };
      return { row: await buildRelease(p, repo, SHA, { buildInCellImages: build, cellOf: async () => "cell-1", stamp: async () => stamped, k3s }), asked };
    };
    const pinned = await run(async () => ({ file: "afk-deploy:hub/k3s.env", commit: "d".repeat(40), pin }));
    expect(pinned.asked).toContain("k3s-upgrade");
    expect(pinned.row).toMatchObject({ state: "built", images: { "k3s-upgrade": { repository: "z/release/k3s-upgrade", digest: D("d") } } });
    expect(pinned.row!.output).toContain("k3s-upgrade: k3s v1.37.3+k3s1 as afk-deploy:hub/k3s.env pins it at dddddddddddd");
    // A pin that doesn't parse, or can't be read, builds the release without the image, and says so.
    const bad = await run(async () => ({ file: "afk-deploy:hub/k3s.env", commit: "d".repeat(40), why: "K3S_VERSION is a k3s release such as v1.37.3+k3s1, not 'latest'" }));
    expect(bad.asked).not.toContain("k3s-upgrade");
    expect(bad.row).toMatchObject({ state: "built" });
    expect(bad.row!.output).toContain("✗ k3s-upgrade: afk-deploy:hub/k3s.env at dddddddddddd pins nothing to build: K3S_VERSION is a k3s release");
    const thrown = await run(async () => Promise.reject(new Error("the store is away")));
    expect(thrown.row).toMatchObject({ state: "built" });
    expect(thrown.row!.output).toContain("✗ k3s-upgrade: the k3s pin couldn't be read, so none is built: the store is away");
    // No pin, no image and no line.
    const none = await run(async () => null);
    expect(none.asked).not.toContain("k3s-upgrade");
    expect(none.row!.output).not.toContain("k3s-upgrade");
    // An image the release asked for and the cell didn't build fails it, as any other.
    const { product: p, repo } = await product();
    const short = await buildRelease(p, repo, SHA, { buildInCellImages: async () => answer() as never, cellOf: async () => "cell-1", stamp: async () => stamped, k3s: async () => ({ file: "f", commit: "d".repeat(40), pin }) });
    expect(short).toMatchObject({ state: "failed" });
    expect(short!.output).toMatch(/the cell built no k3s-upgrade/);
  });

  it("asks every agent for the agent's image in the chart where the chart names it, and keeps only the image this build made (AFK-4677, AFK-7337)", async () => {
    const run = async (chartImage: string | null, agentImage?: string) => {
      const { product: p, repo } = await product();
      const a = answer();
      if (agentImage !== undefined) (a.chart as Record<string, unknown>).agentImage = agentImage;
      const build = vi.fn().mockResolvedValue(a);
      const row = await buildRelease(p, repo, SHA, { buildInCellImages: build, cellOf: async () => "cell-1", stamp: async () => ({ ...stamped, image: chartImage }) });
      return { chart: build.mock.calls[0][1].chart, row };
    };
    const ref = `afk/agent:${SHA.slice(0, 12)}@${D("a")}`;
    expect(agentImageRef("agent", SHA, D("a"))).toBe(ref);
    const named = await run("agent", ref);
    expect(named.chart).toEqual({ path: "deploy/cell/chart", files: stamped.files, image: "agent" });
    expect(named.row).toMatchObject({ state: "built", chart: { agentImage: ref } });
    // A chart that names no image is asked none.
    expect((await run(null)).chart).not.toHaveProperty("image");
    // A chart naming any other image than the one built fails the release, and so does an agent that doesn't stamp: its chart would run no agent.
    const other = await run("agent", `afk/agent:${SHA.slice(0, 12)}@${D("e")}`);
    expect(other.row).toMatchObject({ state: "failed" });
    expect(other.row!.output).toMatch(/names afk\/agent:.*, not the agent image this build made/);
    const unstamped = await run("agent");
    expect(unstamped.row).toMatchObject({ state: "failed" });
    expect(unstamped.row!.output).toMatch(/names no agent image, where this build asked for the agent image it made/);
    expect((await run(null, ref)).row).toMatchObject({ state: "failed" });
  });

  it("stamps a full copy's chart as a release build does, and its entries carry afk/agent at the commit's tag (AFK-10081)", async () => {
    const run = async (chartImage: string | null, agentImage?: string) => {
      const { product: p, repo } = await product();
      const a = answer();
      if (agentImage !== undefined) (a.chart as Record<string, unknown>).agentImage = agentImage;
      const build = vi.fn().mockResolvedValue(a);
      const built = buildCopyImages(p, repo, SHA, { buildInCellImages: build, cellOf: async () => "cell-1", stamp: async () => ({ ...stamped, image: chartImage }) });
      const r = await built.then((b) => ({ ok: b, error: null }), (e: Error) => ({ ok: null, error: e.message }));
      return { chart: build.mock.calls[0][1].chart, ...r };
    };
    const ref = agentImageRef("agent", SHA, D("a"));
    const stampedCopy = await run("agent", ref);
    expect(stampedCopy.chart).toEqual({ path: "deploy/cell/chart", files: stamped.files, image: "agent" });
    // install.sh copies the chart's afk/agent:<tag>@<digest> from the copy's hub Zot, which the entries fill.
    expect(stampedCopy.ok!.entries).toContainEqual({ name: "agent", from: "release/agent", digest: D("a"), to: "afk/agent", tag: SHA.slice(0, 12) });
    expect(ref).toBe(`afk/agent:${SHA.slice(0, 12)}@${D("a")}`);
    // A chart that names no image is asked none.
    const unasked = await run(null);
    expect(unasked.chart).not.toHaveProperty("image");
    expect(unasked.error).toBeNull();
    // A chart naming another image than the one built, a stamp nobody asked for, or none where one was asked, fails the copy's build.
    expect((await run("agent", `afk/agent:${SHA.slice(0, 12)}@${D("e")}`)).error).toMatch(/names afk\/agent:.*, not the agent image this build made/);
    expect((await run(null, ref)).error).toMatch(/not the no image this build made/);
    expect((await run("agent")).error).toMatch(/names no agent image/);
  });

  it("records what each image's config says it runs as, where the cell read it, through signing (AFK-4392)", async () => {
    const { product: p, repo } = await product();
    const a = answer();
    (a.images.default as Record<string, unknown>).config = { user: "1000:1000", path: "/usr/bin:/bin" };
    const sign = vi.fn(async (r: Pick<ReleaseBuild, "images" | "chart">) => ({
      signed: true as const,
      images: Object.fromEntries(Object.entries(r.images).map(([n, i]) => [n, { ...i, signature: D("9"), signedBy: "PEM" }])),
      chart: r.chart,
      publicKey: "PEM",
      note: "signed",
    }));
    const row = await buildRelease(p, repo, SHA, { buildInCellImages: vi.fn().mockResolvedValue(a), cellOf: async () => "cell-1", stamp: async () => stamped, sign });
    expect(row!.images.default).toMatchObject({ digest: D("a"), signature: D("9"), config: { user: "1000:1000", path: "/usr/bin:/bin" } });
    expect(row!.images.hub.config).toBeUndefined();
  });

  it("records each image's and the chart's signature where the hub signs it, and says why where it doesn't (AFK-1874)", async () => {
    const { product: p, repo } = await product();
    const sign = vi.fn(async (r: { images: Record<string, { repository: string; digest: string; tag: string }>; chart: { manifest: string } | null }) => ({
      signed: true as const,
      images: Object.fromEntries(Object.entries(r.images).map(([n, i]) => [n, { ...i, signature: D("9"), signedBy: "PEM" }])),
      chart: { ...(r.chart as any), signature: D("8"), signedBy: "PEM" },
      publicKey: "PEM",
      note: "signed with transit/keys/afk-release version 1: 6 artefacts",
    }));
    const row = await buildRelease(p, repo, SHA, { buildInCellImages: vi.fn().mockResolvedValue(answer()), cellOf: async () => "cell-1", stamp: async () => stamped, sign });
    expect(sign).toHaveBeenCalledWith(expect.objectContaining({ sha: SHA }), "cell-1");
    expect(row).toMatchObject({ state: "built", images: { hub: { digest: D("a"), signature: D("9"), signedBy: "PEM" } }, chart: { manifest: D("c"), signature: D("8") } });
    expect(row!.output).toMatch(/✓ signed with transit\/keys\/afk-release version 1/);

    const { product: q, repo: r } = await product();
    const unsigned = vi.fn(async (b: any) => ({ signed: false as const, images: b.images, chart: b.chart, note: "unsigned: this hub's server isn't on OpenBao" }));
    const plain = await buildRelease(q, r, SHA, { buildInCellImages: vi.fn().mockResolvedValue(answer()), cellOf: async () => "cell-1", stamp: async () => stamped, sign: unsigned });
    expect(plain).toMatchObject({ state: "built" });
    expect(plain!.images.hub.signature).toBeUndefined();
    expect(plain!.output).toMatch(/✗ unsigned: this hub's server isn't on OpenBao/);
  });

  it("keeps a release that built in full by its _built- tag in its cell, signatures with it, and fails one it can't keep (AFK-4096)", async () => {
    const { product: p, repo } = await product();
    const sign = vi.fn(async (r: any) => ({
      signed: true as const,
      images: Object.fromEntries(Object.entries(r.images).map(([n, i]: [string, any]) => [n, { ...i, signature: D("9"), signedBy: "PEM" }])),
      chart: { ...r.chart, signature: D("8"), signedBy: "PEM" },
      publicKey: "PEM",
      note: "signed",
    }));
    const keep = vi.fn(async () => "✓ kept as _built-0123456789ab in its cell's Zot: 12 manifests");
    const row = await buildRelease(p, repo, SHA, { buildInCellImages: vi.fn().mockResolvedValue(answer()), cellOf: async () => "cell-1", stamp: async () => stamped, sign, keep });
    expect(row).toMatchObject({ state: "built", output: expect.stringMatching(/✓ kept as _built-0123456789ab/) });
    expect(keep).toHaveBeenCalledWith("cell-1", "_built-0123456789ab", expect.objectContaining({ chart: expect.objectContaining({ signature: D("8") }) }));
    const kept = keptArtefacts((keep.mock.calls[0] as any[])[2]);
    expect(kept).toHaveLength(7);
    expect(kept).toContainEqual({ repository: "z/release/hub", digest: D("a"), signature: D("9") });
    // The chart by its manifest, which release.json names, never its package's sha256.
    expect(kept).toContainEqual({ repository: "z/release/charts/afk-cell", digest: D("c"), signature: D("8") });

    const { product: q, repo: r } = await product();
    const broken = vi.fn(async () => Promise.reject(new Error("tagging release/hub answered 500")));
    const failed = await buildRelease(q, r, SHA, { buildInCellImages: vi.fn().mockResolvedValue(answer()), cellOf: async () => "cell-1", stamp: async () => stamped, keep: broken });
    expect(failed).toMatchObject({ state: "failed", output: expect.stringMatching(/answered 500/) });
  });

  it("asks the cell to keep a release by a tag, and says so rather than failing where its agent predates release-keep", async () => {
    expect(builtTag(SHA)).toBe("_built-0123456789ab");
    expect(PREPARED_TAG).toBe("_prepared");
    const release = { images: answer().images, chart: answer().chart };
    const ask = vi.fn(async () => ({ kept: 12 }));
    expect(await keepInCell("cell-1", "_prepared", release, ask as any)).toBe("✓ kept as _prepared in its cell's Zot: 12 manifests");
    expect(ask).toHaveBeenCalledWith("cell-1", { action: "release-keep", args: { tag: "_prepared", artefacts: keptArtefacts(release) } }, expect.any(Number));
    // Unsigned, an artefact carries no signature to tag.
    expect(keptArtefacts(release).every((a) => a.signature === null)).toBe(true);
    const old = vi.fn(async () => Promise.reject(new Error("no such task: release-keep")));
    expect(await keepInCell("cell-1", "_prepared", release, old as any)).toMatch(/^✗ not kept as _prepared: its cell's agent predates release-keep/);
    // An agent that predates a tag refuses it, which is said the same way.
    const before = vi.fn(async () => Promise.reject(new Error("_pinned is not a tag a release is kept by")));
    expect(await keepInCell("cell-1", "_pinned", release, before as any)).toMatch(/^✗ not kept as _pinned: its cell's agent predates the tag/);
    const down = vi.fn(async () => Promise.reject(new Error("the cell's Zot answered 503")));
    await expect(keepInCell("cell-1", "_prepared", release, down as any)).rejects.toThrow(/503/);
  });

  it("records a failure with what the cell said", async () => {
    const { product: q, repo: r } = await product();
    const noChart = vi.fn().mockResolvedValue(answer(false));
    expect(await buildRelease(q, r, SHA, { buildInCellImages: noChart, cellOf: async () => "cell-1", stamp: async () => stamped })).toMatchObject({ state: "failed", output: expect.stringMatching(/built no chart/) });
  });

  it("logs a failure's reason from the cell's later lines, as one line (AFK-9983)", async () => {
    const { product: q, repo: r } = await product();
    const failing = vi.fn(async () => Promise.reject(new Error("the build failed:\n#1 one\n\n#2 two\n#3 three\n#4 four\n#5 five\nE: Unable to locate package nosuch\n")));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      await buildRelease(q, r, SHA, { buildInCellImages: failing, cellOf: async () => "cell-1", stamp: async () => stamped });
      const line = warn.mock.calls.find(([module, message]) => module === "release" && String(message).includes("failed to build"))?.[1] as string;
      expect(line).not.toContain("\n");
      expect(line).toBe(`afk ${SHA.slice(0, 7)} failed to build: the build failed: | #2 two | #3 three | #4 four | #5 five | E: Unable to locate package nosuch`);
    } finally {
      warn.mockRestore();
    }
  });

  it("waits, recording nothing, for a cell whose agent predates image-build", async () => {
    const { product: p, repo } = await product();
    const build = vi.fn();
    expect(await buildRelease(p, repo, SHA, { buildInCellImages: build, cellOf: async () => "cell-1", takesBuilds: async () => false })).toBeNull();
    expect(build).not.toHaveBeenCalled();
    expect(await db.releaseBuildOf(p.id, SHA)).toBeNull();
    expect(chartAtLeast("0.1.25", "0.1.26")).toBe(false);
    expect(chartAtLeast("0.1.26", "0.1.26")).toBe(true);
    expect(chartAtLeast("0.2.0", "0.1.26")).toBe(true);
    expect(chartAtLeast(null, "0.1.26")).toBe(false);
  });

  it("records a build its cell's agent lost to a restart as interrupted, not failed, so it is built again at once (AFK-5290)", async () => {
    const { product: p, repo } = await product();
    const gone = vi.fn().mockRejectedValue(new LostTaskError("the cell's agent restarted while it ran this image-build, and lost it"));
    const row = await buildRelease(p, repo, SHA, { buildInCellImages: gone, cellOf: async () => "cell-1", stamp: async () => stamped });
    expect(row).toMatchObject({ state: "interrupted", output: expect.stringMatching(/agent restarted/) });
    expect(followsAgain(await db.releaseAttempts(p.id, SHA))).toBe(true);
  });

  it("asks the cell again with adopt for a build a previous lifetime started, finishing that build's own row (AFK-5290)", async () => {
    const { product: p, repo } = await product();
    const left = await db.startReleaseBuild({ productId: p.id, sha: SHA, cellId: "cell-1" });
    const build = vi.fn().mockResolvedValue(answer());
    const row = await buildRelease(p, repo, SHA, { buildInCellImages: build, cellOf: async () => "cell-1", stamp: async () => stamped }, left);
    expect(build.mock.calls[0][1]).toMatchObject({ purpose: "release", sha: SHA, adopt: true });
    expect(row).toMatchObject({ id: left.id, state: "built" });
    expect(await db.releaseAttempts(p.id, SHA)).toHaveLength(1);
  });

  it("interrupts a build a previous lifetime started that its cell no longer holds, or that another cell serves now (AFK-5290)", async () => {
    const { product: p, repo } = await product();
    const left = await db.startReleaseBuild({ productId: p.id, sha: SHA, cellId: "cell-1" });
    const lost = vi.fn().mockResolvedValue({ images: {}, chart: null, output: "", lost: "this agent holds no build of it" });
    const row = await buildRelease(p, repo, SHA, { buildInCellImages: lost, cellOf: async () => "cell-1", stamp: async () => stamped }, left);
    expect(row).toMatchObject({ id: left.id, state: "interrupted", output: expect.stringMatching(/couldn't be asked to join it \(this agent holds no build of it\)/) });

    const again = await db.startReleaseBuild({ productId: p.id, sha: SHA, cellId: "cell-1" });
    const build = vi.fn();
    expect(await buildRelease(p, repo, SHA, { buildInCellImages: build, cellOf: async () => "cell-2", stamp: async () => stamped }, again)).toMatchObject({ id: again.id, state: "interrupted" });
    expect(build).not.toHaveBeenCalled();
  });

  it("builds nothing where no cell serves the product's client", async () => {
    const { product: p, repo } = await product();
    const build = vi.fn();
    expect(await buildRelease(p, repo, SHA, { buildInCellImages: build, cellOf: async () => null })).toBeNull();
    expect(build).not.toHaveBeenCalled();
  });
});

describe("a commit that changes only docs/store/ past a release (AFK-6172)", () => {
  const CODE = "1".repeat(40);
  const DOCS = "2".repeat(40);
  const OLD = "3".repeat(40);
  const built = (sha: string, over: Partial<ReleaseBuild> = {}): ReleaseBuild =>
    ({ id: `b-${sha.slice(0, 4)}`, productId: "p", sha, cellId: "cell-1", state: "built", images: {}, chart: null, output: null, createdAt: "", endedAt: null, deployCommit: null, deliveryId: null, ...over }) as ReleaseBuild;
  /** `DOCS` changes only docs/store/ past `CODE`, and nothing else is docs-only past anything. */
  const docsOnly = async (base: string, commit: string) => base === CODE && commit === DOCS;
  const world = (rows: ReleaseBuild[], cell: string | null = "cell-1") => ({ builds: async () => rows, cellOf: async () => cell, docsOnly });

  it("is carried by the newest release built or building in the cell serving afk now, and by no failed, interrupted or other cell's build", async () => {
    const { product: p, repo } = await product();
    expect((await carryingRelease(p, repo, DOCS, world([built(CODE), built(OLD)])))?.sha).toBe(CODE);
    expect((await carryingRelease(p, repo, DOCS, world([built(CODE, { state: "building" })])))?.sha).toBe(CODE);
    // A failed or interrupted newest carries nothing, and the one before it isn't docs-only past.
    for (const state of ["failed", "interrupted"] as const) expect(await carryingRelease(p, repo, DOCS, world([built(CODE, { state }), built(OLD)]))).toBeNull();
    expect(await carryingRelease(p, repo, DOCS, world([built(CODE, { cellId: "cell-2" }), built(OLD)]))).toBeNull();
    expect(await carryingRelease(p, repo, DOCS, world([built(CODE)], null))).toBeNull();
    // A commit that changes code builds, and a release never carries its own commit.
    expect(await carryingRelease(p, repo, OLD, world([built(CODE)]))).toBeNull();
    expect(await carryingRelease(p, repo, CODE, world([built(CODE)]))).toBeNull();
    expect(await carryingRelease(p, repo, DOCS, world([]))).toBeNull();
  });

  it("builds nothing and records no build for it, answering the release that carries it", async () => {
    const { product: p, repo } = await product();
    const build = async () => answer();
    const carrier = built(CODE);
    const row = await buildRelease(p, repo, DOCS, { buildInCellImages: build, cellOf: async () => "cell-1", stamp: async () => stamped, carrier: async () => carrier });
    expect(row).toBe(carrier);
    expect(await db.releaseBuildOf(p.id, DOCS)).toBeNull();
    // A commit nothing carries builds as ever.
    expect(await buildRelease(p, repo, SHA, { buildInCellImages: build, cellOf: async () => "cell-1", stamp: async () => stamped, carrier: async () => null })).toMatchObject({ sha: SHA, state: "built" });
    expect(await db.releaseBuildOf(p.id, SHA)).toMatchObject({ state: "built" });
  });

  it("isn't ordered by the follow sweep where a release carries main's head, and is where none does", async () => {
    const { product: p, repo } = await product();
    const afk = { ...p, slug: "afk" } as Product;
    const ordered: string[] = [];
    const tick = (carried: boolean) =>
      followMainTick({ products: async () => [afk], main: async () => DOCS, attempts: async () => [], carrier: async () => (carried ? built(CODE) : null), held: async () => null, order: (_p, r, sha) => void ordered.push(`${r.name}@${sha}`), round: () => {} });
    await tick(true);
    expect(ordered).toEqual([]);
    await tick(false);
    expect(ordered).toEqual([`${repo.name}@${DOCS}`]);
  });

  it("gives a copy at it the release that carries it, by that release's commit", async () => {
    const { product: p } = await product();
    const image = (n: string) => ({ repository: `z/release/${n}`, digest: D("a"), tag: "t" });
    const images = { hub: image("hub"), runner: image("runner"), default: { ...image("default"), config: { user: "1000:1000", path: "/usr/bin:/bin" } } };
    const copyWorld = (carrier: ReleaseBuild | null) => ({ row: async () => null, cellOf: async () => "cell-1", carrier: async () => carrier });
    const taken = await releaseForCopy(p, DOCS, copyWorld(built(CODE, { images })));
    expect(taken).toMatchObject({ sha: CODE, images: { hub: { ref: `z/release/hub@${D("a")}` } }, toolchain: { uid: 1000, gid: 1000 } });
    expect(await releaseForCopy(p, DOCS, copyWorld(built(CODE, { state: "building" })))).toEqual({ why: `afk ${CODE.slice(0, 7)}'s release is still building` });
    expect(await releaseForCopy(p, DOCS, copyWorld(null))).toEqual({ why: `afk ${DOCS.slice(0, 7)} has no release` });
  });
});

describe("release builds in flight (AFK-2013)", () => {
  it("are asked of their cell again at a takeover, not interrupted, where the product is afk's own (AFK-5290)", async () => {
    const afk = { id: "p-afk", slug: "afk", repos: [{ name: "afk" }] } as unknown as Product;
    const rows = [
      { id: "b1", productId: "p-afk", sha: SHA, cellId: "cell-1", state: "building" },
      { id: "b2", productId: "p-gone", sha: SHA, cellId: "cell-1", state: "building" },
    ] as never[];
    const resume = vi.fn();
    const interrupt = vi.fn(async () => {});
    const taken = await takeOverReleaseBuilds({ building: async () => rows, productOf: async (id) => (id === "p-afk" ? afk : null), resume, interrupt });
    expect(taken).toEqual({ resumed: 1, lost: 1 });
    expect(resume).toHaveBeenCalledWith(afk, afk.repos[0], rows[0]);
    expect(interrupt).toHaveBeenCalledWith("b2");
  });

  it("are interrupted at boot where they can't be asked again, and a build ordered after it is left building by the train's first tick", async () => {
    const { product: p } = await product();
    // A previous lifetime's build, then the takeover at boot.
    const left = await db.startReleaseBuild({ productId: p.id, sha: SHA, cellId: "cell-1" });
    expect(releaseBuildsInFlight.on).toBe("hub");
    expect((await releaseBuildsInFlight.takeOver()).lost).toBeGreaterThanOrEqual(1);
    expect((await db.getReleaseBuild(left.id))?.state).toBe("interrupted");
    // Integration's first tick orders main's head; the train's first tick runs after it.
    const fresh = await db.startReleaseBuild({ productId: p.id, sha: SHA, cellId: "cell-1" });
    await releaseTrainClock.tick(new Date());
    expect((await db.getReleaseBuild(fresh.id))?.state).toBe("building");
  });
});
