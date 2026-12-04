import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { carriedInstructions, repoInstructions, withRepoInstructions } from "./repo-instructions";
import { INSTRUCTIONS_CAP, type RepoInstructions } from "./runner-protocol";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Checkout = { name: string; localPath: string; cloned: boolean };

/** A product's workspace on the hub with these repos, each a checkout whose main has these files committed. */
function workspace(repos: Record<string, Record<string, string>>): Checkout[] {
  const root = mkdtempSync(path.join(tmpdir(), "repo-instructions-"));
  dirs.push(root);
  return Object.entries(repos).map(([name, files]) => {
    const localPath = path.join(root, name);
    mkdirSync(localPath);
    git(localPath, "init", "-q", "-b", "main");
    for (const [file, text] of Object.entries(files)) write(localPath, file, text);
    commit(localPath);
    return { name, localPath, cloned: true };
  });
}

function git(at: string, ...args: string[]): string {
  return execFileSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@app.localhost", "-c", "commit.gpgsign=false", ...args], { cwd: tmpdir(), encoding: "utf8" }).trim();
}

function write(at: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
  writeFileSync(path.join(at, file), text);
}

/** Commits whatever the checkout holds, and returns the commit. */
function commit(at: string): string {
  git(at, "add", "-A");
  git(at, "commit", "-q", "--allow-empty", "-m", "files");
  return git(at, "rev-parse", "HEAD");
}

const head = (c: Checkout) => git(c.localPath, "rev-parse", "HEAD");

describe("each repo's own instructions (AFK-9118)", () => {
  it("takes AGENTS.md where a repo has one, else CLAUDE.md, else nothing, in the repos' order, with the commit read", async () => {
    const repos = workspace({
      api: { "AGENTS.md": "Run the API's checks.\n", "CLAUDE.md": "Not this one.\n" },
      web: { "CLAUDE.md": "Run the web checks.\n" },
      docs: { "README.md": "No instructions here.\n" },
    });
    expect(await repoInstructions(repos)).toEqual([
      { repo: "api", file: "AGENTS.md", commit: head(repos[0]), content: "Run the API's checks.\n", cut: false },
      { repo: "web", file: "CLAUDE.md", commit: head(repos[1]), content: "Run the web checks.\n", cut: false },
    ]);
  });

  it("passes over a repo whose checkout isn't on disk yet, or isn't a git checkout", async () => {
    const [api] = workspace({ api: { "AGENTS.md": "Run the API's checks.\n" } });
    expect(await repoInstructions([{ ...api, cloned: false }])).toEqual([]);
    expect(await repoInstructions([{ name: "gone", localPath: path.join(api.localPath, "missing"), cloned: true }])).toEqual([]);
    const bare = mkdtempSync(path.join(tmpdir(), "repo-instructions-plain-"));
    dirs.push(bare);
    writeFileSync(path.join(bare, "AGENTS.md"), "Never landed anywhere.\n");
    expect(await repoInstructions([{ name: "plain", localPath: bare, cloned: true }])).toEqual([]);
  });

  it("puts a CLAUDE.md's imports of files in the repo in place, one level deep, and leaves the rest as written", async () => {
    const [web] = workspace({
      web: {
        "CLAUDE.md": "@AGENTS.local.md\nSee @docs/rules.md for the rules, and ask @someone.\n```\n@docs/rules.md\n```\n@../elsewhere/secret.md and @~/home.md and @/etc/hostname\n@link.md\n@docs/ and @docs\n",
        "AGENTS.local.md": "Run the web checks.\n",
        "docs/rules.md": "RULES, which import @AGENTS.local.md again.\n",
      },
    });
    symlinkSync("/etc/hostname", path.join(web.localPath, "link.md"));
    commit(web.localPath);
    const [got] = await repoInstructions([web]);
    expect(got.file).toBe("CLAUDE.md");
    expect(got.content).toBe(
      [
        "Run the web checks.",
        "See RULES, which import @AGENTS.local.md again. for the rules, and ask @someone.",
        "```",
        "@docs/rules.md",
        "```",
        "@../elsewhere/secret.md and @~/home.md and @/etc/hostname",
        "@link.md",
        "@docs/ and @docs",
        "",
      ].join("\n"),
    );
  });

  it("follows a link only to another file of the repo's tree, and falls through to the other file where one leaves it (AFK-9193)", async () => {
    const [agents, claude, both, inside, chain] = workspace({ agents: {}, claude: {}, both: { "CLAUDE.md": "Run the checks.\n" }, inside: { "docs/AGENTS.md": "Kept inside.\n" }, chain: { "docs/real.md": "At the end of the chain.\n" } });
    symlinkSync("/etc/hostname", path.join(agents.localPath, "AGENTS.md"));
    symlinkSync("../claude-secret", path.join(claude.localPath, "CLAUDE.md"));
    symlinkSync("../../etc/hostname", path.join(both.localPath, "AGENTS.md"));
    symlinkSync("docs", path.join(inside.localPath, "CLAUDE.md"));
    symlinkSync("docs/AGENTS.md", path.join(inside.localPath, "AGENTS.md"));
    symlinkSync("docs/hop.md", path.join(chain.localPath, "AGENTS.md"));
    symlinkSync("real.md", path.join(chain.localPath, "docs", "hop.md"));
    for (const c of [agents, claude, both, inside, chain]) commit(c.localPath);
    expect((await repoInstructions([agents, claude, both, inside, chain])).map(({ repo, file, content }) => ({ repo, file, content }))).toEqual([
      { repo: "both", file: "CLAUDE.md", content: "Run the checks.\n" },
      { repo: "inside", file: "AGENTS.md", content: "Kept inside.\n" },
      { repo: "chain", file: "AGENTS.md", content: "At the end of the chain.\n" },
    ]);
  });

  it("gives nothing for a root path that is a directory", async () => {
    const [dir] = workspace({ dir: { "AGENTS.md/x": "a directory\n" } });
    expect(await repoInstructions([dir])).toEqual([]);
  });

  it("reads main as landed: never a file the checkout holds uncommitted, ignored or changed (AFK-9193)", async () => {
    const [kept, ignored, untracked] = workspace({ kept: { "AGENTS.md": "As landed.\n" }, ignored: { ".gitignore": "AGENTS.md\n", "CLAUDE.md": "The landed CLAUDE.md.\n" }, untracked: { "README.md": "No instructions.\n" } });
    write(kept.localPath, "AGENTS.md", "An edit nobody landed.\n");
    write(ignored.localPath, "AGENTS.md", "Hidden by .gitignore.\n");
    write(untracked.localPath, "CLAUDE.md", "Never committed.\n");
    expect((await repoInstructions([kept, ignored, untracked])).map(({ repo, file, content }) => ({ repo, file, content }))).toEqual([
      { repo: "kept", file: "AGENTS.md", content: "As landed.\n" },
      { repo: "ignored", file: "CLAUDE.md", content: "The landed CLAUDE.md.\n" },
    ]);
  });

  it("cuts a file past the cap there, and says so", async () => {
    const [big] = workspace({ big: { "AGENTS.md": "y".repeat(INSTRUCTIONS_CAP + 10) } });
    const [got] = await repoInstructions([big]);
    expect(got.cut).toBe(true);
    expect(got.content).toBe("y".repeat(INSTRUCTIONS_CAP));
    const [fits] = workspace({ fits: { "AGENTS.md": "y".repeat(INSTRUCTIONS_CAP) } });
    expect((await repoInstructions([fits]))[0].cut).toBe(false);
    // Far past the cap, the read stops early and still cuts at the cap.
    const [huge] = workspace({ huge: { "AGENTS.md": "z".repeat(INSTRUCTIONS_CAP * 20) } });
    const [far] = await repoInstructions([huge]);
    expect(far.cut).toBe(true);
    expect(far.content).toBe("z".repeat(INSTRUCTIONS_CAP));
  });
});

describe("a Claude Code session's system prompt with each repo's own instructions (AFK-9193)", () => {
  const api: RepoInstructions = { repo: "api", file: "AGENTS.md", commit: "0123456789abcdef0123456789abcdef01234567", content: "Run the API's checks before you land.\n", cut: false };
  const web: RepoInstructions = { repo: "web", file: "CLAUDE.md", commit: "fedcba9876543210fedcba9876543210fedcba98", content: "x".repeat(INSTRUCTIONS_CAP), cut: true };

  it("is the briefing alone where no repo has instructions", () => {
    expect(withRepoInstructions("The briefing.\n", [])).toBe("The briefing.\n");
  });

  it("puts each repo's after the briefing, saying whose they are, the commit, and where a cut one goes on", () => {
    expect(withRepoInstructions("The briefing.\n", [api])).toBe(
      "The briefing.\n\n# Each repo's own instructions\n\nThe repo api gives these instructions to agents working in it, in the AGENTS.md at its root, as the repo's main has it at 0123456789ab. They hold wherever you work in a clone of api.\n\nRun the API's checks before you land.\n",
    );
    const both = withRepoInstructions("The briefing.", [api, web]);
    expect(both.indexOf("The repo api")).toBeLessThan(both.indexOf("The repo web"));
    expect(both).toContain("in the CLAUDE.md at its root, as the repo's main has it at fedcba987654.");
    expect(both.endsWith(`\n\n${"x".repeat(INSTRUCTIONS_CAP)}\n\n[afk cut this at 50000 characters. Read the rest from CLAUDE.md at the root of your clone of web.]\n`)).toBe(true);
  });

  it("keeps for the record each file, its commit, its length and its cut, never the text", () => {
    expect(carriedInstructions([api, web])).toEqual([
      { repo: "api", file: "AGENTS.md", commit: api.commit, chars: api.content.length, cut: false },
      { repo: "web", file: "CLAUDE.md", commit: web.commit, chars: INSTRUCTIONS_CAP, cut: true },
    ]);
  });
});
