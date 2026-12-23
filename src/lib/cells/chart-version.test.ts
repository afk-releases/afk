import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CHART_PATH, CHART_YAML, chartVersionOf, compareVersions, countedPaths, shippedFilesOf, stampedTree, stampedVersion, UNCOUNTED, UNSTAMPED } from "./chart-version";

/**
 * afk-cell's stamped version (AFK-2563): nobody writes it, every change to
 * what the chart ships moves it, and the shell's derivation and the hub's
 * agree.
 */

const ROOT = path.resolve(__dirname, "../../..");
const REAL_CHART = readFileSync(path.join(ROOT, CHART_YAML), "utf8");

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@afk.invalid", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" }).trim();
}

/** A repo carrying the real chart's Chart.yaml and deploy/cell/version.sh, whose history then writes `commits`; each commit's sha, in order. */
function repo(commits: Record<string, string>[]): { dir: string; shas: string[] } {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  const write = (files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), t);
    }
    git(dir, "add", "-A");
  };
  write({ [CHART_YAML]: REAL_CHART, "deploy/cell/version.sh": readFileSync(path.join(ROOT, "deploy/cell/version.sh"), "utf8") });
  git(dir, "commit", "-qm", "the chart");
  const shas = commits.map((files, i) => {
    write(files);
    git(dir, "commit", "-qm", `c${i}`);
    return git(dir, "rev-parse", "HEAD");
  });
  return { dir, shas };
}

/** What deploy/cell/version.sh prints at a commit of `dir`. */
const byShell = (dir: string, sha: string) => execFileSync("bash", [path.join(dir, "deploy/cell/version.sh"), sha], { cwd: dir, encoding: "utf8" }).trim();

describe("afk-cell's version in the tree", () => {
  it("is the placeholder, in Chart.yaml and the values, which sorts below every real version", () => {
    expect(chartVersionOf(REAL_CHART)).toBe(UNSTAMPED);
    expect(readFileSync(path.join(ROOT, CHART_PATH, "values.yaml"), "utf8")).toMatch(/^chart:\n {2}version: 0\.0\.0-unstamped$/m);
    expect(compareVersions(UNSTAMPED, "0.1.0")).toBeLessThan(0);
    expect(compareVersions("0.2.1", "0.1.91")).toBeGreaterThan(0);
    // The epoch that left tests out of the count (AFK-6076) sorts above every version counted with them.
    expect(compareVersions("0.3.1", "0.2.348")).toBeGreaterThan(0);
  });

  it("names the files the chart ships, each under a directory the count reads", () => {
    const files = shippedFilesOf(REAL_CHART);
    expect(files).toEqual(["cell-agent/agent.mts", "cell-agent/templates.mts", "cell-agent/gateway.mts", "cell-agent/release-verify.mts", "cell-agent/forwarder-admission.mts", "cell-agent/webhook-path.mts", "cell-agent/tree-shares.mts"]);
    expect(countedPaths(files)).toEqual([CHART_PATH, "cell-agent"]);
    for (const f of files) expect(countedPaths(files).some((d) => f.startsWith(`${d}/`))).toBe(true);
    // Nothing the chart ships, nor the Dockerfile or any file it copies, is left out of the count (AFK-6076).
    const copied = [...readFileSync(path.join(ROOT, "cell-agent/Dockerfile"), "utf8").matchAll(/^COPY (.+) \S+$/gm)].flatMap((m) => m[1].split(/\s+/).map((f) => `cell-agent/${f}`));
    expect(copied.length).toBeGreaterThan(0);
    // Asked of git with the pathspecs the count takes, so a pathspec added to UNCOUNTED is held too:
    // in a repo of those paths, since the suite runs where the tree has no .git.
    const kept = [...files, ...copied, "cell-agent/Dockerfile"];
    const left = ["cell-agent/agent.test.ts", "cell-agent/gateway.envoy.test.ts", "cell-agent/kube-api.fixture.ts"];
    const { dir } = repo([Object.fromEntries([...kept, ...left].map((f) => [f, `${f}\n`]))]);
    const counted = git(dir, "ls-files", "--", ...countedPaths(files), ...UNCOUNTED).split("\n");
    for (const f of kept) expect(counted, f).toContain(f);
    for (const f of left) expect(counted, f).not.toContain(f);
  });

  it("is what afk-cell's agent runs: its image alone, hashed into its pod, and never source the chart carries (AFK-7337)", () => {
    const text = readFileSync(path.join(ROOT, CHART_PATH, "templates/agent.yaml"), "utf8");
    expect(text).toContain('{{- $image := .Values.agentImage | default "" }}');
    expect(text).not.toMatch(/Files\.Get|binaryData|agent\.br|name: unpack/);
    expect(text).toContain("checksum/source: {{ $image | sha256sum }}");
    // Kept for a hub from before AFK-7337, which packs the tree it stamps only where the chart names it, and copies the source in as it is otherwise.
    expect(REAL_CHART).toMatch(/^ {2}afk\.dev-squad\.com\/packs: agent\.br$/m);
    // Integration's slim cell runs the agent from the hub image, so its chart carries none of it.
    expect(existsSync(path.join(ROOT, "deploy/integration/chart/files"))).toBe(false);
    expect(readFileSync(path.join(ROOT, "deploy/integration/chart/templates/cell.yaml"), "utf8")).not.toMatch(/Files\.Get/);
  });

  it("orders versions by semver, not as strings", () => {
    expect(compareVersions("0.1.10", "0.1.9")).toBeGreaterThan(0);
    expect(compareVersions("0.1.61", "0.1.61")).toBe(0);
  });
});

describe("the stamped version", () => {
  it("rises with every change to what the chart ships, and with nothing else", async () => {
    const { dir, shas } = repo([
      { "cell-agent/agent.mts": "a\n" },
      { "src/app/page.tsx": "x\n" },
      { [`${CHART_PATH}/templates/zot.yaml`]: "z\n" },
      // A shipped file's directory counts, so a file joining the list was already counted.
      { "cell-agent/notes.mts": "n\n" },
      // A test or a fixture beside the agent ships nothing, so moves nothing (AFK-6076).
      { "cell-agent/agent.test.ts": "t\n" },
      { "cell-agent/gateway.envoy.test.ts": "e\n", "cell-agent/kube-api.fixture.ts": "f\n" },
      // The Dockerfile builds the image the chart names, so it moves it.
      { "cell-agent/Dockerfile": "FROM x\n" },
      { "cell-agent/agent.mts": "b\n", "cell-agent/agent.test.ts": "u\n" },
    ]);
    const v = await Promise.all(shas.map(async (s) => (await stampedVersion(dir, s)).version));
    expect(v).toEqual(["0.3.2", "0.3.2", "0.3.3", "0.3.4", "0.3.4", "0.3.4", "0.3.5", "0.3.6"]);
    for (const sha of shas) expect(byShell(dir, sha)).toBe((await stampedVersion(dir, sha)).version);
  });

  it("is what deploy/cell/version.sh counts, at every commit", async () => {
    const { dir, shas } = repo([{ "cell-agent/gateway.mts": "g\n" }, { "README.md": "r\n" }, { "cell-agent/fence.test.ts": "t\n" }, { "cell-agent/cell.fixture.ts": "f\n" }, { [`${CHART_PATH}/values.yaml`]: "v: 1\n" }]);
    for (const sha of shas) expect(byShell(dir, sha)).toBe((await stampedVersion(dir, sha)).version);
  });

  it("counts main's first-parent history, so two branches merged give each change its own version", async () => {
    const { dir, shas } = repo([{ "cell-agent/agent.mts": "a\n" }]);
    git(dir, "checkout", "-q", "-b", "side");
    writeFileSync(path.join(dir, "cell-agent/templates.mts"), "s\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "side");
    git(dir, "checkout", "-q", "main");
    writeFileSync(path.join(dir, "cell-agent/gateway.mts"), "m\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "main");
    const before = (await stampedVersion(dir, "HEAD")).version;
    git(dir, "-c", "user.email=t@afk.invalid", "-c", "user.name=t", "merge", "-q", "--no-ff", "-m", "merge", "side");
    const after = (await stampedVersion(dir, "HEAD")).version;
    expect([(await stampedVersion(dir, shas[0])).version, before, after]).toEqual(["0.3.2", "0.3.3", "0.3.4"]);
    expect(byShell(dir, "HEAD")).toBe(after);
  });

  it("is refused in a shallow clone, whose count would look real", async () => {
    const { dir } = repo([{ "cell-agent/agent.mts": "a\n" }, { "cell-agent/agent.mts": "b\n" }]);
    const shallow = mkdtempSync(path.join(tmpdir(), "afk-shallow-"));
    dirs.push(shallow);
    git(shallow, "clone", "-q", "--depth", "1", `file://${dir}`, ".");
    await expect(stampedVersion(shallow, "HEAD")).rejects.toThrow(/shallow/);
    expect(() => execFileSync("bash", [path.join(shallow, "deploy/cell/version.sh")], { cwd: shallow, stdio: "pipe" })).toThrow();
  });
});

describe("the tree a release build packages", () => {
  const SHIPS = Object.fromEntries(shippedFilesOf(REAL_CHART).map((f, i) => [f, `${"x".repeat(i)}${f}\n`]));
  const stamp = async (chartYaml: string) => {
    const { dir, shas } = repo([{ ...SHIPS, [CHART_YAML]: chartYaml }]);
    const bare = mkdtempSync(path.join(tmpdir(), "afk-bare-"));
    dirs.push(bare);
    git(bare, "clone", "-q", "--bare", dir, ".");
    const refs = git(bare, "for-each-ref");
    const t = await stampedTree(bare, shas[0]);
    expect(git(bare, "for-each-ref")).toBe(refs);
    const stamped = git(bare, "show", `${t.tree}:${CHART_YAML}`);
    expect(chartVersionOf(stamped)).toBe("0.3.2");
    expect(stamped.replace(/^version:.*$/m, "")).toBe(chartYaml.trim().replace(/^version:.*$/m, ""));
    // git archive takes it as it takes <sha>^{tree}, which is how a cell is offered it.
    expect(execFileSync("git", ["-C", bare, "archive", "--format=tar", `${t.tree}^{tree}`], { cwd: tmpdir() }).length).toBeGreaterThan(0);
    return { bare, sha: shas[0], t };
  };

  it("is the commit's, with only Chart.yaml's version stamped, and gives the packager none of the agent's source to copy (AFK-7337)", async () => {
    const { bare, sha, t } = await stamp(REAL_CHART);
    expect(t).toMatchObject({ version: "0.3.2", files: [], image: "agent" });
    expect(git(bare, "diff", "--name-only", `${sha}^{tree}`, t.tree)).toBe(CHART_YAML);
  });
});
