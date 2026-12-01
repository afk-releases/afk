import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * package.sh packs the same chart to the same bytes (AFK-11392), run with
 * the real helm from a copy of the cell's scripts and chart in a repo of
 * its own, so up.sh hands afk-hub the digest it already has where nothing
 * in the chart changed, and a new one where something did.
 */

const CELL = __dirname;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// helm is on the machine in the `charts` check, not in the suite's image.
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** A repo holding package.sh, version.sh and the chart, committed at `at` (seconds since the epoch). */
function repo(): { root: string; commit: (what: string, at: number) => void; pack: () => string } {
  const root = mkdtempSync(path.join(tmpdir(), "afk-package-"));
  dirs.push(root);
  const cell = path.join(root, "deploy/cell");
  mkdirSync(cell, { recursive: true });
  for (const f of ["package.sh", "version.sh"]) copyFileSync(path.join(CELL, f), path.join(cell, f));
  cpSync(path.join(CELL, "chart"), path.join(cell, "chart"), { recursive: true });
  writeFileSync(path.join(root, ".gitignore"), "deploy/cell/dist/\n");
  const git = (args: string[], env: Record<string, string> = {}) =>
    execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@fixture.test", ...args], { cwd: root, env: { ...process.env, ...env }, stdio: "pipe" });
  git(["init", "-q"]);
  const commit = (what: string, at: number) => {
    git(["add", "-A"]);
    git(["commit", "-qm", what], { GIT_AUTHOR_DATE: `@${at} +0000`, GIT_COMMITTER_DATE: `@${at} +0000` });
  };
  const pack = () => {
    const r = spawnSync("bash", [path.join(cell, "package.sh")], { encoding: "utf8", env: { ...process.env, AFK_AGENT_IMAGE: "" } });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    return r.stdout.trim();
  };
  return { root, commit, pack };
}

describe.skipIf(!helm)("package.sh's digest (AFK-11392)", () => {
  it("is the same on a rerun a second later, and after a commit that leaves the chart alone", async () => {
    const r = repo();
    r.commit("the chart", 1_800_000_000);
    const first = r.pack();
    expect(first).toMatch(/^0\.3\.1 sha256:[0-9a-f]{64}$/);
    // helm keeps whole seconds, so a run in the same second would match whatever it stamped.
    await new Promise((done) => setTimeout(done, 1100));
    expect(r.pack()).toBe(first);
    writeFileSync(path.join(r.root, "README.md"), "fixture\n");
    r.commit("not the chart", 1_800_003_600);
    expect(r.pack()).toBe(first);
  });

  it("changes when the chart's contents change", () => {
    const r = repo();
    r.commit("the chart", 1_800_000_000);
    const first = r.pack();
    appendFileSync(path.join(r.root, "deploy/cell/chart/values.yaml"), "# fixture\n");
    r.commit("the chart again", 1_800_003_600);
    const second = r.pack();
    expect(second).toMatch(/^0\.3\.2 sha256:[0-9a-f]{64}$/);
    expect(second.split(" ")[1]).not.toBe(first.split(" ")[1]);
  });
});
