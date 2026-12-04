import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

// The home volume's step of deploy/hub/import.sh (AFK-2636): the import pod
// runs as uid 1000 and doesn't own its home volume's root, so `cp -a home/.
// /data/` failed setting the root's times (AFK-10245, and AFK-3808's live
// move), and the import stopped before Secrets, OpenBao and the server. The
// step's own script, run here on two directories, copies each entry and
// leaves the volume's root as it is.
const IMPORT = path.join(__dirname, "../../../deploy/hub/import.sh");

/** The script the step hands the import pod, read from import.sh. */
function homeStep(): string {
  const lines = readFileSync(IMPORT, "utf8").split("\n");
  const at = lines.findIndex((l) => l === 'echo "== The home volume"');
  const line = lines.slice(at).find((l) => l.startsWith("in_pod move sh -ec '"));
  if (at < 0 || !line) throw new Error("import.sh has no home volume step");
  return line.slice("in_pod move sh -ec '".length, line.lastIndexOf("'"));
}

describe("import.sh's home volume step", () => {
  const OLD = new Date("2001-01-01T00:00:00Z");

  const run = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-import-home-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const home = path.join(dir, "stage/home");
    const data = path.join(dir, "data");
    mkdirSync(path.join(home, "git/fixture.git"), { recursive: true });
    mkdirSync(data);
    writeFileSync(path.join(home, "git/fixture.git/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(home, ".hidden"), "kept\n");
    symlinkSync("git/fixture.git", path.join(home, "repo"));
    utimesSync(path.join(home, "git/fixture.git/HEAD"), OLD, OLD);
    utimesSync(home, OLD, OLD);
    writeFileSync(path.join(data, "stale"), "the fresh hub's\n");
    const script = homeStep().replaceAll("/work/stage/home", home).replaceAll("/data", data);
    const r = spawnSync("sh", ["-ec", script], { cwd: tmpdir(), encoding: "utf8" });
    return { r, home, data };
  };

  it("replaces the volume's contents with the archive's, entry by entry", () => {
    const { r, home, data } = run();
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(path.join(data, "stale"))).toBe(false);
    expect(readFileSync(path.join(data, "git/fixture.git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(readFileSync(path.join(data, ".hidden"), "utf8")).toBe("kept\n");
    expect(lstatSync(path.join(data, "repo")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(data, "repo"))).toBe("git/fixture.git");
    expect(statSync(path.join(data, "git/fixture.git/HEAD")).mtime.getTime()).toBe(OLD.getTime());
    expect(existsSync(home)).toBe(false);
  });

  it("never sets the times of the volume's root, which the pod may not own", () => {
    const { r, data } = run();
    expect(r.status, r.stderr).toBe(0);
    expect(statSync(data).mtime.getTime()).not.toBe(OLD.getTime());
  });
});
