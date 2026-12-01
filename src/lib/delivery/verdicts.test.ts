// AFK-2220. A range's commits carry the todo each one's `Afk-Todo` trailer
// names, and reading it changes nothing about which commits the range holds:
// a commit missing from it is one no review covers.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commitsBetween, docsOnlyPast } from "./verdicts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-range-"));
  dirs.push(dir);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  return { dir, git };
}

describe("commitsBetween", () => {
  it("carries each commit's trailer todo, and holds every commit git log does, merges included", async () => {
    const { dir, git } = repo();
    git("commit", "-q", "--allow-empty", "-m", "Base");
    const from = git("rev-parse", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "A statement\twith a tab (AFK-2)\n\nAfk-Todo: AFK-2\nAfk-Session: s-1");
    git("checkout", "-q", "-b", "side", from);
    git("commit", "-q", "--allow-empty", "-m", "AFK-1: a person's commit");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "Merge side\n\nAfk-Todo: AFK-3, AFK-4", "side");
    const to = git("rev-parse", "HEAD");

    const range = await commitsBetween(dir, from, to, null);
    expect(range.map((c) => c.sha)).toEqual(git("log", "--format=%H", `${from}..${to}`).split("\n"));
    expect(range.map(({ subject, todo }) => ({ subject, todo }))).toEqual(
      expect.arrayContaining([
        { subject: "Merge side", todo: "AFK-3" },
        { subject: "A statement\twith a tab (AFK-2)", todo: "AFK-2" },
        { subject: "AFK-1: a person's commit", todo: null },
      ]),
    );
    expect(range).toHaveLength(3);
    expect(range.every((c) => /^\d{4}-\d\d-\d\dT/.test(c.at))).toBe(true);
  });
});

describe("docsOnlyPast (AFK-6172)", () => {
  it("is a descendant that changes something, and only under docs/store/", async () => {
    const { dir, git } = repo();
    const write = (file: string, text: string) => {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
      git("add", "-A");
      git("commit", "-q", "-m", file);
      return git("rev-parse", "HEAD");
    };
    const base = write("src/app.ts", "// app");
    const docs = write("docs/store/README.md", "# store");
    const more = write("docs/store/adr/0001.md", "# adr");
    expect(await docsOnlyPast(dir, base, docs)).toBe(true);
    expect(await docsOnlyPast(dir, base, more)).toBe(true);
    // Not itself, not backwards, and nothing that changes no path.
    expect(await docsOnlyPast(dir, base, base)).toBe(false);
    expect(await docsOnlyPast(dir, docs, base)).toBe(false);
    git("commit", "-q", "--allow-empty", "-m", "empty");
    expect(await docsOnlyPast(dir, more, git("rev-parse", "HEAD"))).toBe(false);
    // A file moved out of docs/store/, or beside it, is a change the release takes.
    git("mv", "docs/store/README.md", "docs/README.md");
    git("commit", "-q", "-m", "moved");
    expect(await docsOnlyPast(dir, more, git("rev-parse", "HEAD"))).toBe(false);
    const code = write("src/app.ts", "// app, changed");
    expect(await docsOnlyPast(dir, base, code)).toBe(false);
  });
});
