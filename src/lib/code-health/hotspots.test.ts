import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Figure, FileFinding, FunctionFinding } from "./findings";
import { hotspotsOf, LANDINGS_DAYS, landingsByPath, landingsOfLog, LOG_LINES } from "./hotspots";

/** The files at main to split first, and their landings in the 28 days (AFK-11278). */

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function* chunks(...parts: string[]) {
  for (const p of parts) yield p;
}

const C = "\x1e";
const F = "\x1f";
const head = (sha: string, todo = "", session = "") => `${C}${sha}${F}${todo}${F}${session}`;

describe("landingsOfLog", () => {
  it("counts a distinct pair of trailers once, and a commit with neither as a landing of its own", async () => {
    const log = [
      head("c1", "AFK-1", "s1"), "", "a.ts", "b.ts",
      // The same landing's second commit counts no second landing.
      head("c2", "AFK-1", "s1"), "", "a.ts",
      // The same todo in another session is another landing.
      head("c3", "AFK-1", "s2"), "", "a.ts",
      // By hand: each commit is a landing.
      head("c4"), "", "a.ts", "c.ts",
      head("c5"), "", "a.ts",
      // One trailer alone still names its landing.
      head("c6", "", "s3"), "", "c.ts",
      head("c7", "", "s3"), "", "c.ts",
    ].join("\n") + "\n";
    // Split mid-line, as a pipe's chunks are.
    const at = log.indexOf("b.ts") + 2;
    expect(Object.fromEntries(await landingsOfLog(chunks(log.slice(0, at), log.slice(at))))).toEqual({ "a.ts": 4, "b.ts": 1, "c.ts": 2 });
  });

  it("lets the server's thread go as it reads the log past a slice", async () => {
    const log = Array.from({ length: LOG_LINES * 2 }, (_, i) => (i % 2 ? `f${i}.ts` : head(`c${i}`))).join("\n");
    let n = 0;
    let done = false;
    const tick = () => {
      if (done) return;
      n++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const landings = await landingsOfLog(chunks(log));
    done = true;
    expect(landings.size).toBe(LOG_LINES);
    expect(n).toBeGreaterThan(0);
  });
});

describe("landingsByPath", () => {
  it("reads one git log on the bare over the 28 days before the reading, and says why where it can't", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "afk-hotspots-"));
    dirs.push(repo);
    const git = (env: Record<string, string>, ...args: string[]) =>
      execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, ...env } }).trim();
    git({}, "init", "-q", "-b", "main");
    const at = new Date("2026-11-27T12:00:00Z");
    const commit = (file: string, daysAgo: number, message: string) => {
      writeFileSync(path.join(repo, file), `${message}\n`);
      const when = new Date(at.getTime() - daysAgo * 86_400_000).toISOString();
      git({ GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }, "add", "-A");
      git({ GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }, "commit", "-qm", message);
    };
    commit("a.ts", LANDINGS_DAYS + 2, "old\n\nAfk-Todo: AFK-1\nAfk-Session: s0");
    commit("a.ts", 3, "one\n\nAfk-Todo: AFK-2\nAfk-Session: s1");
    commit("b.ts", 2, "two\n\nAfk-Todo: AFK-2\nAfk-Session: s1");
    commit("a.ts", 1, "by hand");
    const bare = path.join(repo, "..", `${path.basename(repo)}.git`);
    dirs.push(bare);
    execFileSync("git", ["clone", "-q", "--bare", repo, bare], { cwd: tmpdir() });
    const sha = git({}, "rev-parse", "HEAD");
    expect(Object.fromEntries((await landingsByPath(bare, sha, at)) as Map<string, number>)).toEqual({ "a.ts": 2, "b.ts": 1 });
    expect(await landingsByPath(bare, "0".repeat(40), at)).toMatchObject({ failed: expect.stringMatching(/^git log over the last 28 days exited 128: /) });
  });
});

const fig = (key: Figure["key"]): Figure => ({ key, before: null, after: 99, limit: 1 });
const fn = (p: string): FunctionFinding => ({ path: p, line: 1, name: "f", isNew: false, figures: [fig("complexity")] });
const file = (p: string, n: number): FileFinding => ({ path: p, isNew: false, figures: Array.from({ length: n }, () => fig("averageComplexity")) });

describe("hotspotsOf", () => {
  it("ranks by findings at main times landings, keeps five, and counts every file with a finding that changed", () => {
    const functions = [...Array(10).fill("big.ts"), ...Array(3).fill("hot.ts"), "own.ts", "e.ts", "f.ts", "g.ts", "still.ts"].map(fn);
    const files = [file("own.ts", 2), file("cold.ts", 1)];
    const landings = new Map(Object.entries({ "big.ts": 1, "hot.ts": 5, "own.ts": 4, "e.ts": 2, "f.ts": 2, "g.ts": 1, "clean.ts": 40 }));
    const { hotspots, changedWithFindings, filesWithFindings } = hotspotsOf({ functions, files }, landings);
    expect(hotspots).toEqual([
      { path: "hot.ts", functions: 3, ownFigures: 0, landings: 5 },
      // One function and two of the file's own figures, times four.
      // Its own figures in the reading's words too (AFK-11279).
      { path: "own.ts", functions: 1, ownFigures: 2, figures: ["average complexity 99.0 (limit 1.0)", "average complexity 99.0 (limit 1.0)"], landings: 4 },
      { path: "big.ts", functions: 10, ownFigures: 0, landings: 1 },
      // A tie goes by path.
      { path: "e.ts", functions: 1, ownFigures: 0, landings: 2 },
      { path: "f.ts", functions: 1, ownFigures: 0, landings: 2 },
    ]);
    // g.ts changed too, past the five; still.ts and cold.ts didn't, and clean.ts has no finding.
    expect(changedWithFindings).toBe(6);
    // Every file holding a finding, changed or not: the six, still.ts and cold.ts (AFK-11279).
    expect(filesWithFindings).toBe(8);
  });

  it("keeps none where no file with a finding changed", () => {
    expect(hotspotsOf({ functions: [fn("a.ts")], files: [] }, new Map([["b.ts", 3]]))).toEqual({ hotspots: [], changedWithFindings: 0, filesWithFindings: 1 });
  });
});
