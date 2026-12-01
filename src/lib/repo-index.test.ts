import { describe, expect, it } from "vitest";
import { parseCommitLog, parsePullList } from "./repo-index";

/* The two parsers are the whole of what is worth testing in the index: the
   caching and the subprocesses are plumbing, but "which commits name AFK-7"
   is the question the feature exists to answer, and getting it wrong is
   silent — a missing row looks exactly like a todo nothing points at.

   Both are pure, so neither of these spawns anything. */

const PREFIXES = ["AFK", "GLOB"];

/** One `git log --format=%H%x1f%s%x1f%b%x1f%cI%x1e` record. */
function record(sha: string, subject: string, body: string, at: string): string {
  return `${sha}\x1f${subject}\x1f${body}\x1f${at}\x1e`;
}

describe("parseCommitLog", () => {
  const REMOTE = "git@github.com:laurence79/afk.git";

  it("indexes a commit under every ref its subject and body name", () => {
    const log =
      record("a".repeat(40), "AFK-7: a todo says what points at it", "", "2026-08-30T10:00:00Z") +
      record("b".repeat(40), "tidy up", "Falls out of AFK-7 and GLOB-3.", "2026-08-29T10:00:00Z");
    const { commits, byRef } = parseCommitLog(log, "afk", REMOTE, PREFIXES);

    expect(commits).toHaveLength(2);
    expect(byRef.get("AFK-7")?.map((c) => c.sha.slice(0, 1))).toEqual(["a", "b"]);
    // A commit naming two refs appears under both.
    expect(byRef.get("GLOB-3")?.map((c) => c.sha.slice(0, 1))).toEqual(["b"]);
  });

  it("keeps AFK-7 out of AFK-70 — the boundary, not the substring", () => {
    const log = record("c".repeat(40), "AFK-70: something else", "", "2026-08-30T10:00:00Z");
    const { byRef } = parseCommitLog(log, "afk", REMOTE, PREFIXES);

    expect(byRef.get("AFK-7")).toBeUndefined();
    expect(byRef.get("AFK-70")).toHaveLength(1);
  });

  it("drops commits naming no ref at all, however many there are", () => {
    const log =
      record("d".repeat(40), "release.sh: a pgrep that matches nothing", "", "2026-08-30T10:00:00Z") +
      record("e".repeat(40), "bump deps", "", "2026-08-29T10:00:00Z");

    expect(parseCommitLog(log, "afk", REMOTE, PREFIXES).commits).toEqual([]);
  });

  it("ignores a prefix it has not been told about", () => {
    // The parse cannot find a ref under a prefix it has not heard of, which
    // is why a prefix added since the index was built counts as staleness.
    const log = record("f".repeat(40), "NOPE-3: not a chosen prefix", "", "2026-08-30T10:00:00Z");

    expect(parseCommitLog(log, "afk", REMOTE, PREFIXES).commits).toEqual([]);
  });

  it("survives a body with newlines in it — the record separator, not the line", () => {
    const body = "Why:\n\n  - because AFK-7 said so\n  - and it reads better\n";
    const log = record("0".repeat(40), "a subject", body, "2026-08-30T10:00:00Z");
    const { commits, byRef } = parseCommitLog(log, "afk", REMOTE, PREFIXES);

    expect(commits).toHaveLength(1);
    expect(commits[0].subject).toBe("a subject");
    expect(byRef.get("AFK-7")).toHaveLength(1);
  });

  it("builds the commit href from the remote, whatever shape it is written in", () => {
    const sha = "9".repeat(40);
    const log = record(sha, "AFK-7: x", "", "2026-08-30T10:00:00Z");

    for (const remote of [REMOTE, "https://github.com/laurence79/afk.git"]) {
      const { commits } = parseCommitLog(log, "afk", remote, PREFIXES);
      expect(commits[0].href).toBe(`https://github.com/laurence79/afk/commit/${sha}`);
    }
  });

  it("leaves the href null when the repo has no remote", () => {
    // The row still renders — muted, unlinked. A checkout with no remote has
    // commits; it just has nowhere to send you.
    const log = record("8".repeat(40), "AFK-7: x", "", "2026-08-30T10:00:00Z");
    const { commits } = parseCommitLog(log, "local", null, PREFIXES);

    expect(commits[0].href).toBeNull();
    expect(commits[0].repo).toBe("local");
  });

  it("counts a commit once however many refs reach it", () => {
    // `--all` walks every ref, and git dedupes by sha; this guards the parse
    // doing the same if it ever sees a repeat.
    const line = record("7".repeat(40), "AFK-7: once", "", "2026-08-30T10:00:00Z");
    const { commits, byRef } = parseCommitLog(line + line, "afk", REMOTE, PREFIXES);

    expect(commits).toHaveLength(1);
    expect(byRef.get("AFK-7")).toHaveLength(1);
  });

  it("returns nothing for empty output rather than throwing", () => {
    expect(parseCommitLog("", "afk", REMOTE, PREFIXES).commits).toEqual([]);
  });
});

describe("parsePullList", () => {
  const pull = (over: Record<string, unknown> = {}) => ({
    number: 212,
    title: "AFK-7: references section on the todo pane",
    body: "",
    state: "MERGED",
    isDraft: false,
    url: "https://github.com/laurence79/afk/pull/212",
    createdAt: "2026-08-28T09:00:00Z",
    mergedAt: "2026-08-30T09:00:00Z",
    ...over,
  });

  it("indexes a pull request under the refs in its title and body", () => {
    const json = JSON.stringify([
      pull(),
      pull({ number: 9, title: "unrelated", body: "closes GLOB-3" }),
    ]);
    const { pulls, byRef } = parsePullList(json, "afk", PREFIXES);

    expect(pulls).toHaveLength(2);
    expect(byRef.get("AFK-7")?.[0].number).toBe(212);
    expect(byRef.get("GLOB-3")?.[0].number).toBe(9);
  });

  it("sits a merged PR where it merged, and an open one where it opened", () => {
    // mergedAt over createdAt is what puts a PR between the commits it
    // carried rather than back at the moment somebody opened it.
    const json = JSON.stringify([
      pull(),
      pull({ number: 213, state: "OPEN", mergedAt: null }),
    ]);
    const { pulls } = parsePullList(json, "afk", PREFIXES);

    expect(pulls[0].at).toBe("2026-08-30T09:00:00Z");
    expect(pulls[1].at).toBe("2026-08-28T09:00:00Z");
  });

  it("reads a draft as draft — it outranks open", () => {
    const json = JSON.stringify([
      pull({ state: "OPEN", isDraft: true, mergedAt: null }),
      pull({ number: 2, state: "OPEN", isDraft: false, mergedAt: null }),
      pull({ number: 3, state: "CLOSED", mergedAt: null }),
      pull({ number: 4, state: "MERGED" }),
    ]);

    expect(parsePullList(json, "afk", PREFIXES).pulls.map((p) => p.state)).toEqual([
      "draft",
      "open",
      "closed",
      "merged",
    ]);
  });

  it("drops pull requests naming no ref", () => {
    const json = JSON.stringify([pull({ title: "bump deps", body: "" })]);

    expect(parsePullList(json, "afk", PREFIXES).pulls).toEqual([]);
  });

  it("returns nothing rather than throwing when gh hands back something else", () => {
    // gh failing is a gap, filed by the caller. Malformed output that still
    // exits zero must not take the whole scan down with it.
    for (const bad of ["", "not json", "{}", "null"]) {
      expect(parsePullList(bad, "afk", PREFIXES).pulls).toEqual([]);
    }
  });
});
