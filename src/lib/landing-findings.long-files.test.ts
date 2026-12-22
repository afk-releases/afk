import { execFileSync } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readChange } from "./landing-change";
import { crossesLongLine, dependenciesOfChange, describeLongFiles, lineCount, longFilesOfChange, type PackageLookup } from "./landing-findings";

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

  it("reads every grown file in one git, and the base of each long one in one more, however many files (AFK-14743)", async () => {
    const dir = repo();
    const files = (n: number, at: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/f${i}.ts`, lines(at + i)]));
    const base = commit(dir, { ...files(6, 1_995), "pnpm-lock.yaml": "lockfileVersion: '9.0'\npackages: {}\n", "a/package-lock.json": "{}\n" }, "main");
    const head = commit(
      dir,
      { ...files(6, 1_999), "pnpm-lock.yaml": "lockfileVersion: '9.0'\npackages:\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-x}\n", "a/package-lock.json": "{}\n\n", "b/package-lock.json": "{}\n" },
      "grows",
    );
    const change = await readChange(dir, base, head);
    const lookup: PackageLookup = async () => ({ publishedAt: "2018-04-09T01:10:45Z", installScripts: [] });
    const started = await starts(async () => {
      expect((await longFilesOfChange(dir, change)).split("\n")).toHaveLength(5);
      expect(await dependenciesOfChange(dir, change, lookup, new Date("2026-10-18T09:00:00Z"))).toContain("pnpm-lock.yaml: left-pad 1.3.0 (new)");
    });
    // The heads, the bases of the four now past the line, the attributes of those four, then every lockfile at both ends.
    expect(started).toEqual(["cat-file", "cat-file", "read-tree", "check-attr", "cat-file"]);
  });
});

/** The git subcommands `run` starts, in order. */
async function starts(run: () => Promise<void>): Promise<string[]> {
  const started: string[] = [];
  const counted = (m: unknown) => {
    const p = (m as { process?: { spawnfile?: string; spawnargs?: string[] } }).process;
    if (p?.spawnfile === "git") started.push(p.spawnargs?.[1] ?? "");
  };
  subscribe("tracing:child_process.spawn:start", counted);
  try {
    await run();
  } finally {
    unsubscribe("tracing:child_process.spawn:start", counted);
  }
  return started;
}
