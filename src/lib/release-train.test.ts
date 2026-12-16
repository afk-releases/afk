import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writePushHook } from "./push-hook";
import { parse } from "yaml";
import { commitRelease, orderRefusal, releaseMessage, stageRelease, stagingHubDirs, writeRelease } from "./release-train";

/**
 * Install now on a hub (AFK-638): what a release writes into the
 * installation's repo, and AFK-1052's order rule. The landing and the
 * delivery are the lander's and the helm target's own.
 */

const D = (c: string) => `sha256:${c.repeat(64)}`;
const SHA = "0123456789abcdef0123456789abcdef01234567";

const VALUES = `# Dev Squad's hub
image:
  digest: ${D("0")}  # afk/hub:old

shells:
  image:
    digest: ${D("1")}

cells:
  chart:
    version: 0.1.25
    digest: ${D("2")}
  # What its cells' sessions run.
  sessions:
    runner: afk/runner:old
    builder: afk/builder:old
    toolchain:
      image: afk/default:old
      uid: 1000
  gateway:
    rules:
    - methods: [GET, HEAD]  # kept as written
`;

const release = (chart: string | null) => ({
  sha: SHA,
  images: Object.fromEntries(
    ["hub", "runner", "default", "builder", "shell"].map((n, i) => [n, { repository: `zot.cell/release/${n}`, digest: D(String.fromCharCode(97 + i)), tag: SHA.slice(0, 12) }]),
  ),
  chart: chart ? { name: "afk-cell", version: chart, digest: D("f"), manifest: D("e"), repository: "zot.cell/release/charts/afk-cell" } : null,
});

describe("a release written into the installation", () => {
  it("names its images, keeps the file's comments, and moves the cell chart only where its version moved", () => {
    const w = writeRelease(VALUES, release("0.1.26"), "devsquad");
    expect(w.values).toMatch(new RegExp(`digest: ${D("a")} +# afk/hub:0123456789ab`));
    expect(w.values).toMatch(new RegExp(`digest: ${D("e")} +# afk/shell:0123456789ab`));
    expect(w.values).toContain("# Dev Squad's hub");
    expect(w.values).toContain("# What its cells' sessions run.");
    expect(w.values).toMatch(/runner: afk\/runner:0123456789ab/);
    expect(w.values).toMatch(/builder: afk\/builder:0123456789ab/);
    expect(w.values).toContain(`image: afk/default:0123456789ab@${D("c")}`);
    expect(w.values).toMatch(/version: 0\.1\.26/);
    expect(w.values).toContain(`digest: ${D("f")}`);
    expect(w.chart).toEqual({ version: "0.1.26", moved: true });
    // Only the release's own lines change: everything else reads as the installation wrote it.
    const changed = w.values.split("\n").filter((l, i) => l !== VALUES.split("\n")[i]);
    expect(changed).toHaveLength(7);
    expect(w.values).toContain("    - methods: [GET, HEAD]  # kept as written");
    expect(w.pin).toBe(`${SHA}\n`);
    const json = JSON.parse(w.releaseJson);
    expect(json.cell).toBe("devsquad");
    expect(json.images).toContainEqual({ from: "release/shell", digest: D("e"), to: "afk/shell", tag: "0123456789ab" });
    expect(json.chart).toEqual({ from: "release/charts/afk-cell", digest: D("e"), to: "afk/charts/afk-cell", tag: "0.1.26" });

    const same = writeRelease(VALUES, release("0.1.25"), "devsquad");
    expect(same.chart).toEqual({ version: "0.1.25", moved: false });
    expect(same.values).toContain(`digest: ${D("2")}`);
    expect(JSON.parse(same.releaseJson).chart).toBeNull();
    // An older release never takes the cells back.
    expect(writeRelease(VALUES, release("0.1.24"), "devsquad").chart).toEqual({ version: "0.1.25", moved: false });
  });

  it("carries a signed release's signatures and the key that verifies them, and nothing of either for an unsigned one (AFK-1874)", () => {
    const r = release("0.1.26");
    const signed = {
      ...r,
      images: Object.fromEntries(Object.entries(r.images).map(([n, i], k) => [n, { ...i, signature: D(String(k + 1)), signedBy: "PEM" }])),
      chart: { ...r.chart!, signature: D("9"), signedBy: "PEM" },
    };
    const json = JSON.parse(writeRelease(VALUES, signed, "devsquad").releaseJson);
    expect(json.key).toBe("PEM");
    expect(json.images[0]).toEqual({ from: "release/hub", digest: D("a"), to: "afk/hub", tag: "0123456789ab", signature: D("1") });
    expect(json.chart).toEqual({ from: "release/charts/afk-cell", digest: D("e"), to: "afk/charts/afk-cell", tag: "0.1.26", signature: D("9") });
    const plain = JSON.parse(writeRelease(VALUES, r, "devsquad").releaseJson);
    expect(plain.key).toBeUndefined();
    expect(plain.images.every((e: Record<string, unknown>) => !("signature" in e))).toBe(true);
  });

  it("publishes the k3s upgrade image as afk/k3s-upgrade where the release built one, and names no other entry for it (AFK-13696)", () => {
    const r = release("0.1.26");
    const withK3s = { ...r, images: { ...r.images, "k3s-upgrade": { repository: "zot.cell/release/k3s-upgrade", digest: D("6"), tag: SHA.slice(0, 12), signature: D("5"), signedBy: "PEM" } } };
    const w = writeRelease(VALUES, withK3s, "devsquad");
    expect(JSON.parse(w.releaseJson).images).toContainEqual({ from: "release/k3s-upgrade", digest: D("6"), to: "afk/k3s-upgrade", tag: "0123456789ab", signature: D("5") });
    // The hub's values name nothing of it: only the node's Plans do.
    expect(w.values).toBe(writeRelease(VALUES, r, "devsquad").values);
    expect(JSON.parse(writeRelease(VALUES, r, "devsquad").releaseJson).images.map((e: { to: string }) => e.to)).not.toContain("afk/k3s-upgrade");
  });

  it("copies the agent's image the chart names with the chart, exactly where the chart moves or is carried, and never an image the release didn't build (AFK-4677)", () => {
    const r = release("0.1.26");
    const withAgent = { ...r, images: { ...r.images, agent: { repository: "zot.cell/release/agent", digest: D("7"), tag: SHA.slice(0, 12), signature: D("8"), signedBy: "PEM" } } };
    const named = { ...withAgent, chart: { ...r.chart!, agentImage: `afk/agent:${SHA.slice(0, 12)}@${D("7")}` } };
    const agentOf = (json: string) => JSON.parse(json).images.find((e: { to: string }) => e.to === "afk/agent");
    const moved = writeRelease(VALUES, named, "devsquad");
    expect(agentOf(moved.releaseJson)).toEqual({ from: "release/agent", digest: D("7"), to: "afk/agent", tag: "0123456789ab", signature: D("8") });
    // Carried: the same chart written again still copies its image.
    expect(agentOf(writeRelease(moved.values, named, "devsquad").releaseJson)).toEqual(agentOf(moved.releaseJson));
    // A chart that doesn't move copies no image, however many the release built.
    expect(agentOf(writeRelease(VALUES, { ...named, chart: { ...named.chart, version: "0.1.24" } }, "devsquad").releaseJson)).toBeUndefined();
    // A chart that names no image copies none.
    expect(agentOf(writeRelease(VALUES, { ...withAgent, chart: r.chart }, "devsquad").releaseJson)).toBeUndefined();
    expect(() => writeRelease(VALUES, { ...named, chart: { ...named.chart, agentImage: `afk/agent:${SHA.slice(0, 12)}@${D("6")}` } }, "devsquad")).toThrow(/isn't an image it built/);
  });

  it("names the chart's agent image, and empties the bundle chart a hub before AFK-7337 named beside it (AFK-4677)", () => {
    const r = release("0.1.26");
    const withAgent = { ...r, images: { ...r.images, agent: { repository: "zot.cell/release/agent", digest: D("7"), tag: SHA.slice(0, 12) } } };
    const image = `afk/agent:${SHA.slice(0, 12)}@${D("7")}`;
    const chartOf = (values: string) => {
      const c = parse(values).cells.chart;
      return { version: c.version, agentImage: c.agentImage, bundleVersion: c.bundleVersion, bundleDigest: c.bundleDigest };
    };
    // Values that never named an image keep no such keys until a chart names one.
    const unnamed = writeRelease(VALUES, r, "devsquad");
    expect(chartOf(unnamed.values)).toEqual({ version: "0.1.26", agentImage: undefined, bundleVersion: undefined, bundleDigest: undefined });
    const first = writeRelease(unnamed.values, { ...withAgent, chart: { ...r.chart!, version: "0.1.27", digest: D("9"), agentImage: image } }, "devsquad");
    expect(chartOf(first.values)).toEqual({ version: "0.1.27", agentImage: image, bundleVersion: undefined, bundleDigest: undefined });
    // Values a hub before AFK-7337 wrote, naming a bundle chart beside the image, have it emptied at the next chart.
    const older = first.values.replace(/^( +)agentImage: .*$/m, (line, pad) => `${line}\n${pad}bundleVersion: 0.1.26\n${pad}bundleDigest: "${D("f")}"`);
    expect(chartOf(older)).toMatchObject({ bundleVersion: "0.1.26", bundleDigest: D("f") });
    const next = writeRelease(older, { ...withAgent, chart: { ...r.chart!, version: "0.1.28", digest: D("8"), agentImage: image } }, "devsquad");
    expect(chartOf(next.values)).toEqual({ version: "0.1.28", agentImage: image, bundleVersion: "", bundleDigest: "" });
    // Values reverted to the chart the hub was delivered take its image with them (AFK-2492).
    const reverted = writeRelease(next.values, { ...r, chart: { ...r.chart!, version: "0.1.20" } }, "devsquad", { version: "0.1.27", digest: D("9"), agentImage: image });
    expect(chartOf(reverted.values)).toEqual({ version: "0.1.27", agentImage: image, bundleVersion: "", bundleDigest: "" });
  });

  it("names the new release beside the hub's and shells' digests where the values quote a scalar, or lack one (AFK-11059)", () => {
    const named = (values: string) => {
      expect(values).toMatch(new RegExp(`digest: ${D("a")} +# afk/hub:0123456789ab`));
      expect(values).toMatch(new RegExp(`digest: ${D("e")} +# afk/shell:0123456789ab`));
    };
    // A release before this one left the bundle chart quoted and empty, beside a quoted digest.
    const quoted = VALUES.replace(`    digest: ${D("2")}\n`, `    digest: '${D("2")}'\n    bundleVersion: ""\n    bundleDigest: ""\n`);
    const w = writeRelease(quoted, release("0.1.26"), "devsquad");
    named(w.values);
    expect(w.values).toContain(`    digest: '${D("f")}'\n    bundleVersion: ""\n    bundleDigest: ""\n`);
    expect(w.values).toContain("    - methods: [GET, HEAD]  # kept as written");
    expect(parse(w.values).cells.chart).toEqual({ version: "0.1.26", digest: D("f"), bundleVersion: "", bundleDigest: "" });
    // Values without the toolchain's image are written whole, and still name the new release.
    named(writeRelease(VALUES.replace("      image: afk/default:old\n", ""), release("0.1.26"), "devsquad").values);
  });

  it("writes the same files when the same release is written again (AFK-2039)", () => {
    // The chart moved: the second write reads the values the first one landed, and still names the chart in release.json.
    const first = writeRelease(VALUES, release("0.1.26"), "devsquad");
    const again = writeRelease(first.values, release("0.1.26"), "devsquad");
    expect(again.values).toBe(first.values);
    expect(again.releaseJson).toBe(first.releaseJson);
    expect(JSON.parse(again.releaseJson).chart).toEqual({ from: "release/charts/afk-cell", digest: D("e"), to: "afk/charts/afk-cell", tag: "0.1.26" });
    expect(again.chart).toEqual({ version: "0.1.26", moved: false });
    // The chart didn't move: nothing about the chart changes either time.
    const unmoved = writeRelease(VALUES, release("0.1.25"), "devsquad");
    const unmovedAgain = writeRelease(unmoved.values, release("0.1.25"), "devsquad");
    expect(unmovedAgain.values).toBe(unmoved.values);
    expect(unmovedAgain.releaseJson).toBe(unmoved.releaseJson);
    // A chart rebuilt under the version named is another chart (AFK-1636): it isn't carried.
    const rebuilt = { ...release("0.1.26"), chart: { ...release("0.1.26").chart!, digest: D("9") } };
    expect(JSON.parse(writeRelease(first.values, rebuilt, "devsquad").releaseJson).chart).toBeNull();
  });

  it("bases the chart on the one the hub was last delivered, not an undelivered write's (AFK-2492)", () => {
    // An undelivered write named 0.1.26; the next build re-packaged the same sources under a new digest.
    const undelivered = writeRelease(VALUES, release("0.1.26"), "devsquad").values;
    const rebuilt = { ...release("0.1.26"), chart: { ...release("0.1.26").chart!, digest: D("9"), manifest: D("8") } };
    const delivered = { version: "0.1.25", digest: D("2") };
    const w = writeRelease(undelivered, rebuilt, "devsquad", delivered);
    expect(w.chart).toEqual({ version: "0.1.26", moved: true });
    expect(w.values).toContain(`digest: ${D("9")}`);
    expect(JSON.parse(w.releaseJson).chart).toEqual({ from: "release/charts/afk-cell", digest: D("8"), to: "afk/charts/afk-cell", tag: "0.1.26" });
    // Written again before it's delivered: the same files.
    const again = writeRelease(w.values, rebuilt, "devsquad", delivered);
    expect(again.values).toBe(w.values);
    expect(again.releaseJson).toBe(w.releaseJson);
    // A build that doesn't move past the delivered chart takes the values back to it, so the hub never names a chart its Zot never got.
    const back = writeRelease(undelivered, release("0.1.25"), "devsquad", delivered);
    expect(back.chart).toEqual({ version: "0.1.25", moved: false });
    expect(back.values).toMatch(/version: 0\.1\.25/);
    expect(back.values).toContain(`digest: ${D("2")}`);
    expect(JSON.parse(back.releaseJson).chart).toBeNull();
    // Once delivered, the same chart is carried as before (AFK-2039).
    const carried = writeRelease(w.values, rebuilt, "devsquad", { version: "0.1.26", digest: D("9") });
    expect(carried.chart).toEqual({ version: "0.1.26", moved: false });
    expect(carried.values).toBe(w.values);
    expect(JSON.parse(carried.releaseJson).chart?.digest).toBe(D("8"));
  });

  it("refuses values that name no sessions to move", () => {
    expect(() => writeRelease("image:\n  digest: x\n", release(null), "devsquad")).toThrow(/cells.sessions/);
  });
});

describe("AFK-1052's order", () => {
  it("holds a runner from fc9fe04 on to a cell chart at least as new as fc9fe04's", () => {
    expect(orderRefusal(false, "0.1.10", "0.1.20")).toBeNull();
    expect(orderRefusal(true, "0.1.20", "0.1.20")).toBeNull();
    expect(orderRefusal(true, "0.1.26", "0.1.20")).toBeNull();
    expect(orderRefusal(true, "0.1.9", "0.1.20")).toMatch(/fc9fe04.*afk-cell 0\.1\.9, older than 0\.1\.20/);
    expect(orderRefusal(true, "0.1.9", null)).toBeNull();
  });
});

describe("a release committed into the installation's repo (AFK-2039)", () => {
  const env = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "afk",
    GIT_AUTHOR_EMAIL: "release@afk.invalid",
    GIT_COMMITTER_NAME: "afk",
    GIT_COMMITTER_EMAIL: "release@afk.invalid",
  };
  const installation = () => {
    const repo = mkdtempSync(path.join(tmpdir(), "afk-release-test-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: { ...process.env, ...env } }).toString().trim();
    git("init", "--quiet", "-b", "main");
    mkdirSync(path.join(repo, "hub"));
    writeFileSync(path.join(repo, "hub", "hub.env"), "AFK_HUB_VALUES=values.yaml\n");
    writeFileSync(path.join(repo, "hub", "values.yaml"), VALUES);
    git("add", "-A");
    git("commit", "--quiet", "-m", "the installation");
    return { repo, git };
  };
  const vet = async () => null;

  for (const [chart, moved] of [
    ["0.1.26", true],
    ["0.1.25", false],
  ] as const) {
    it(`prepares the same build twice with the chart ${moved ? "moved" : "unmoved"}: the second commits nothing and names the first`, async () => {
      const { repo, git } = installation();
      try {
        const first = await commitRelease(repo, "hub", release(chart), "devsquad", env, vet);
        expect(first.changed).toBe(true);
        expect(first.head).toBe(git("rev-parse", "HEAD"));
        const json = readFileSync(path.join(repo, "hub", "release.json"), "utf8");
        const again = await commitRelease(repo, "hub", release(chart), "devsquad", env, vet);
        expect(again).toEqual({ changed: false, head: first.head });
        expect(git("status", "--porcelain")).toBe("");
        expect(readFileSync(path.join(repo, "hub", "release.json"), "utf8")).toBe(json);
        expect(JSON.parse(json).chart?.tag ?? null).toBe(moved ? chart : null);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  }

  it("writes a subject of 72 characters at most, at the longest sha and chart version it writes (AFK-2218)", async () => {
    const { repo, git } = installation();
    try {
      // A 40-character sha and the chart's stamped 0.2.<count>, at a count far past today's.
      expect((await commitRelease(repo, "hub", { ...release("0.2.99999"), sha: "f".repeat(40) }, "devsquad", env, vet)).changed).toBe(true);
      const subject = git("log", "-1", "--format=%s");
      expect(subject).toBe(`The hub runs afk ${"f".repeat(12)}'s release and afk-cell 0.2.99999 (AFK-638)`);
      expect([...subject].length).toBeLessThanOrEqual(72);
      expect(git("log", "-1", "--format=%b")).toContain("afk.commit, afk/hub and the platform images built in its cell, and afk-cell 0.2.99999.");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
    // A version too long to name in the subject is named in the body.
    const long = releaseMessage("f".repeat(40), { version: "10.20.30-rc.40+build.50", moved: true }, "unmoved");
    expect(long[0]).toBe(`The hub runs afk ${"f".repeat(12)}'s release and a new afk-cell (AFK-638)`);
    expect(long.slice(1)).toEqual(["afk.commit, afk/hub and the platform images built in its cell, and afk-cell 10.20.30-rc.40+build.50.", "Not afk-cell: unmoved."]);
    for (const m of [long, releaseMessage("f".repeat(40), { version: "0.2.1", moved: false }, null)]) expect([...m[0]].length).toBeLessThanOrEqual(72);
  });

  it("reads the chart the hub was delivered from the commit it was delivered (AFK-2492)", async () => {
    const { repo, git } = installation();
    try {
      const deliveredAt = git("rev-parse", "HEAD");
      // A write that landed and was never delivered.
      await commitRelease(repo, "hub", release("0.1.26"), "devsquad", env, vet, deliveredAt);
      const rebuilt = { ...release("0.1.26"), sha: "f".repeat(40), chart: { ...release("0.1.26").chart!, digest: D("9"), manifest: D("8") } };
      const next = await commitRelease(repo, "hub", rebuilt, "devsquad", env, vet, deliveredAt);
      expect(next.changed).toBe(true);
      expect(JSON.parse(readFileSync(path.join(repo, "hub", "release.json"), "utf8")).chart).toMatchObject({ digest: D("8"), tag: "0.1.26" });
      expect(readFileSync(path.join(repo, "hub", "values.yaml"), "utf8")).toContain(`digest: ${D("9")}`);
      // Without the delivered commit, the values on main are the base, as before: the rebuilt chart isn't named.
      const { repo: bare, git: gitBare } = installation();
      try {
        await commitRelease(bare, "hub", release("0.1.26"), "devsquad", env, vet);
        await commitRelease(bare, "hub", rebuilt, "devsquad", env, vet);
        expect(JSON.parse(readFileSync(path.join(bare, "hub", "release.json"), "utf8")).chart).toBeNull();
        expect(gitBare("status", "--porcelain")).toBe("");
      } finally {
        rmSync(bare, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("names the release in each staging hub's directory in the same commit (AFK-5514)", async () => {
    const { repo, git } = installation();
    try {
      mkdirSync(path.join(repo, "stg-hub"));
      writeFileSync(path.join(repo, "stg-hub", "hub.env"), "AFK_HUB_VALUES=values.yaml\n");
      writeFileSync(path.join(repo, "stg-hub", "values.yaml"), VALUES);
      git("add", "-A");
      git("commit", "--quiet", "-m", "staging");
      const before = git("rev-parse", "HEAD");
      const written = await commitRelease(repo, "hub", release("0.1.26"), "devsquad", env, vet, null, [{ dir: "stg-hub", deliveredAt: null }]);
      expect(written.changed).toBe(true);
      expect(git("rev-list", "--count", `${before}..HEAD`)).toBe("1");
      for (const f of ["values.yaml", "release.json"]) expect(readFileSync(path.join(repo, "stg-hub", f), "utf8")).toBe(readFileSync(path.join(repo, "hub", f), "utf8"));
      expect(git("show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(["afk.commit", "hub/release.json", "hub/values.yaml", "stg-hub/release.json", "stg-hub/values.yaml"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("stages the release on afk's remote past its push hook, under s/release/ (AFK-3928)", async () => {
    const { repo, git } = installation();
    const bare = `${repo}.git`;
    try {
      execFileSync("git", ["clone", "--quiet", "--bare", repo, bare], { cwd: tmpdir(), env: { ...process.env, ...env } });
      await writePushHook(bare);
      const clone = `${repo}-clone`;
      execFileSync("git", ["clone", "--quiet", bare, clone], { cwd: tmpdir(), env: { ...process.env, ...env } });
      try {
        await commitRelease(clone, "hub", release("0.1.26"), "devsquad", env, vet);
        const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone }).toString().trim();
        // The server holds no session's token, so its push is refused like any unnamed writer's.
        const { AFK_PUSH_PREFIX: _, ...unnamed } = process.env;
        expect(() => execFileSync("git", ["push", "--quiet", "origin", "HEAD:refs/heads/s/release/pushed"], { cwd: clone, env: { ...unnamed, ...env }, stdio: "pipe" })).toThrow(/pre-receive hook declined/);
        await stageRelease(bare, clone, "afk-0123456789ab-x");
        expect(execFileSync("git", ["rev-parse", "refs/heads/s/release/afk-0123456789ab-x"], { cwd: bare }).toString().trim()).toBe(head);
        expect(git("rev-parse", "HEAD")).not.toBe(head);
      } finally {
        rmSync(clone, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("the hub targets a chain delivers before the release target (AFK-5514)", () => {
  const helm = (script: string) => ({ kind: "helm", repo: "afk-deploy", script, context: "c", credential: null, health: null }) as never;
  const targets = [
    { name: "stg-hub", spec: helm("deploy/hub/install.sh stg-hub") },
    { name: "hub", spec: helm("deploy/hub/install.sh hub") },
    { name: "stg-hub-bundle", spec: helm("deploy/cluster-base/install.sh stg-hub") },
    { name: "hub-bundle", spec: helm("deploy/cluster-base/install.sh hub") },
  ];
  const chain = (...steps: string[]) => ({ spec: { artefact: "a", steps: steps.map((target) => ({ target, gates: [] })) } });

  it("names each hub step before it, never the bundle's, nor a chain it isn't on", () => {
    const chains = [chain("stg-hub", "hub"), chain("stg-hub-bundle", "hub-bundle")];
    expect(stagingHubDirs(chains, targets, "hub")).toEqual([{ target: "stg-hub", dir: "stg-hub" }]);
  });

  it("names nothing where the release target is first, or on no chain", () => {
    expect(stagingHubDirs([chain("hub")], targets, "hub")).toEqual([]);
    expect(stagingHubDirs([chain("stg-hub", "hub")], targets, "other")).toEqual([]);
  });
});
