import { describe, expect, it } from "vitest";
import { COMMIT_LOG_FORMAT, isReleaseVersion, parseCommits, sameCommit } from "./release-state";

const MAIN = "e18225822fe635acb650586c30c2de7d2870c166";

describe("versions and shas", () => {
  it("counts a sha as a release and dev as not", () => {
    expect(isReleaseVersion("e0043eb")).toBe(true);
    expect(isReleaseVersion("dev")).toBe(false);
    expect(isReleaseVersion("unknown")).toBe(false);
    expect(isReleaseVersion(undefined)).toBe(false);
  });

  it("matches a short sha against a long one, and refuses a stub", () => {
    expect(sameCommit("e182258", MAIN)).toBe(true);
    expect(sameCommit(MAIN, "e182258")).toBe(true);
    expect(sameCommit("e0043eb", MAIN)).toBe(false);
    expect(sameCommit("e18", MAIN)).toBe(false);
    expect(sameCommit(null, MAIN)).toBe(false);
  });

  it("reads git log's tab-separated commits, with the todo each one's Afk-Todo trailer names (AFK-2220)", () => {
    expect(parseCommits("e182258\tAFK-157\ta statement\twith a tab (AFK-157)\n8c78354\t\tAFK-156: c\n1a2b3c4\tAFK-7, AFK-8\tTwo todos (AFK-8)\n")).toEqual([
      { sha: "e182258", subject: "a statement\twith a tab (AFK-157)", todo: "AFK-157" },
      { sha: "8c78354", subject: "AFK-156: c", todo: null },
      { sha: "1a2b3c4", subject: "Two todos (AFK-8)", todo: "AFK-7" },
    ]);
  });

  it("reads the format it names from a real git log", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "afk-commits-"));
    try {
      const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "AFK-1: a person's commit");
      git("commit", "-q", "--allow-empty", "-m", "The lander's commit (AFK-2)\n\nIts body.\n\nAfk-Todo: AFK-2\nAfk-Session: s-1");
      expect(parseCommits(git("log", `--format=${COMMIT_LOG_FORMAT}`))).toEqual([
        { sha: expect.stringMatching(/^[0-9a-f]{7,}$/), subject: "The lander's commit (AFK-2)", todo: "AFK-2" },
        { sha: expect.stringMatching(/^[0-9a-f]{7,}$/), subject: "AFK-1: a person's commit", todo: null },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
