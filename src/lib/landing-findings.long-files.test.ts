import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readChange } from "./landing-change";
import { crossesLongLine, describeLongFiles, lineCount, longFilesOfChange } from "./landing-findings";

/** The lander's `long-files` finding (AFK-2360), over a git fixture. */

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-long-files-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

function commit(dir: string, files: Record<string, string | Buffer | null>, message: string): string {
  for (const [f, text] of Object.entries(files)) {
    const p = path.join(dir, f);
    if (text === null) rmSync(p);
    else {
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
  }
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n") + "\n";

describe("long-files", () => {
  it("counts lines as wc does, plus an unterminated last one", () => {
    expect([lineCount(""), lineCount("a"), lineCount("a\n"), lineCount("a\nb"), lineCount(lines(2_000))]).toEqual([0, 1, 1, 2, 2_000]);
  });

  it("crosses only from at most 2,000 lines, or from nothing, to more", () => {
    expect([crossesLongLine(2_000, 2_001), crossesLongLine(null, 2_001), crossesLongLine(2_001, 2_500), crossesLongLine(null, 2_000), crossesLongLine(1_000, 2_000)]).toEqual([true, true, false, false, false]);
  });

  it("fires for a file crossing and a new one over, never for one already over that grows or what is skipped", async () => {
    const dir = repo();
    const base = commit(
      dir,
      {
        "src/crossing.ts": lines(1_990),
        "src/already.ts": lines(2_500),
        "src/short.ts": lines(10),
        "src/__snapshots__/a.test.ts.snap": lines(1_000),
        "gen/api.ts": lines(1_000),
        "data/blob.bin": lines(1_000),
        "pnpm-lock.yaml": lines(1_000),
        ".gitattributes": "gen/** linguist-generated\ndata/*.bin -diff\n",
      },
      "main",
    );
    const head = commit(
      dir,
      {
        "src/crossing.ts": lines(2_010),
        "src/already.ts": lines(2_900),
        "src/short.ts": lines(20),
        "src/new.ts": lines(2_100),
        "src/__snapshots__/a.test.ts.snap": lines(3_000),
        "gen/api.ts": lines(3_000),
        "data/blob.bin": lines(3_000),
        "pnpm-lock.yaml": lines(3_000),
        "Cargo.lock": lines(3_000),
        "testdata/big.golden": lines(3_000),
        "img.png": Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]), Buffer.from(lines(3_000))]),
      },
      "the change",
    );
    const out = await longFilesOfChange(dir, await readChange(dir, base, head));
    expect(out.split("\n")).toEqual([
      "2 files taken past 2,000 lines, the length a session reads in one go, for the reviewers to weigh:",
      "src/crossing.ts: 1,990 → 2,010 lines",
      "src/new.ts: new, 2,100 lines",
    ]);
  });

  it("reads a bare repo, as a Verify does, and says plainly when there is nothing", async () => {
    const dir = repo();
    const base = commit(dir, { "src/a.ts": lines(2_500) }, "main");
    const head = commit(dir, { "src/a.ts": lines(2_600), "src/b.ts": lines(2_000) }, "grows");
    const bare = mkdtempSync(path.join(tmpdir(), "afk-long-files-bare-"));
    dirs.push(bare);
    git(bare, "clone", "-q", "--bare", dir, ".");
    expect(await longFilesOfChange(bare, await readChange(bare, base, head))).toBe("nothing found: no file taken past 2,000 lines");
    expect(describeLongFiles([])).toMatch(/^nothing found/);
  });
});
