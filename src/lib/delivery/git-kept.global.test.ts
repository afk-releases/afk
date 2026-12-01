import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What the delivery gates keep of git between full commits is kept once per
 * process (AFK-10005, Verification standard 2.15): Releases' judgements, a
 * delivery's evaluation and the journey's warm load these modules in
 * different bundles. Each is loaded twice under `vi.resetModules`, and what
 * one copy read the other answers without asking git, through an `AFK_GIT`
 * stand-in that logs each call. Releases' judgement slots are one board-wide
 * bound in the same way. Its own file, because it resets the module registry.
 */
const home = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const dir = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-git-kept-global-"));
  process.env.AFK_HOME = dir;
  return dir;
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

afterEach(() => {
  delete process.env.AFK_GIT;
  vi.resetModules();
});

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A repo with a pin file and a journeys file at one commit, and a `git` stand-in logging each call. */
function repo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afk-git-kept-repo-"));
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(path.join(dir, ".afk"), { recursive: true });
  writeFileSync(path.join(dir, ".afk/journeys.yaml"), "journeys: []\n");
  writeFileSync(path.join(dir, "app.commit"), "not yet\n");
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "one");
  const sha = git(dir, "rev-parse", "HEAD");
  writeFileSync(path.join(dir, "app.commit"), `${sha}\n`);
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "pin it");
  const pinned = git(dir, "rev-parse", "HEAD");
  const log = path.join(home, `calls-${path.basename(dir)}`);
  const standIn = path.join(home, `git-${path.basename(dir)}.sh`);
  writeFileSync(standIn, `#!/bin/sh\necho "$*" >> '${log}'\nexec git "$@"\n`, { mode: 0o755 });
  writeFileSync(log, "");
  process.env.AFK_GIT = standIn;
  return { dir, sha, pinned, calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

describe("what the delivery gates keep of git, across bundles", () => {
  it("answers one copy of keptGit from what the other asked", async () => {
    const r = repo();
    vi.resetModules();
    const one = await import("./git-kept");
    vi.resetModules();
    const other = await import("./git-kept");
    expect(other.keptGit).not.toBe(one.keptGit);
    one.forgetGitKept();
    expect((await one.keptGit(r.dir, ["show", `${r.pinned}:app.commit`])).stdout.trim()).toBe(r.sha);
    expect((await other.keptGit(r.dir, ["show", `${r.pinned}:app.commit`])).stdout.trim()).toBe(r.sha);
    expect(r.calls()).toEqual([`show ${r.pinned}:app.commit`]);
  });

  it("answers one copy of declarationsAt from what the other read", async () => {
    const r = repo();
    vi.resetModules();
    const one = await import("../journey-changes");
    vi.resetModules();
    const other = await import("../journey-changes");
    (await import("./git-kept")).forgetGitKept();
    const at = await one.declarationsAt(r.dir, r.sha);
    expect(at.state).not.toBe("unread");
    const asked = r.calls().length;
    expect(await other.declarationsAt(r.dir, r.sha)).toEqual(at);
    expect(r.calls()).toHaveLength(asked);
  });

  it("answers one copy of buildPlaces from what the other read", async () => {
    const r = repo();
    vi.resetModules();
    const one = await import("./journeys-gates");
    vi.resetModules();
    const other = await import("./journeys-gates");
    (await import("./git-kept")).forgetGitKept();
    const product = { slug: "fixture", repos: [{ name: "deploy" }, { name: "app" }] } as unknown as Parameters<typeof one.buildPlaces>[0]["product"];
    const target = { spec: { kind: "helm", source: { repo: "app", pin: "app.commit" } } } as unknown as NonNullable<Parameters<typeof one.buildPlaces>[0]["target"]>;
    const ask = { product, repo: "deploy", git: r.dir, version: r.pinned, target };
    const built = await one.buildPlaces(ask);
    expect(built).toMatchObject([{ repo: "deploy", sha: r.pinned }, { repo: "app", sha: r.sha }]);
    // Git's own answers gone too: only the build kept by the first copy can answer the second.
    const keptGit = globalThis as unknown as { __afkGitKeptV1: { answers: Map<string, unknown> } };
    keptGit.__afkGitKeptV1.answers.clear();
    const asked = r.calls().length;
    expect(await other.buildPlaces(ask)).toEqual(built);
    expect(r.calls()).toHaveLength(asked);
  });

  it("holds Releases' judgements to one board-wide bound, whichever copy judges", async () => {
    vi.resetModules();
    const one = await import("../releases-read");
    vi.resetModules();
    const other = await import("../releases-read");
    expect(other.judging).not.toBe(one.judging);
    let release!: () => void;
    const held = one.judging(() => new Promise<void>((r) => (release = r)));
    let ran = false;
    const waiting = other.judging(async () => {
      ran = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(ran).toBe(one.JUDGED_AT_ONCE > 1);
    release();
    await held;
    await waiting;
    expect(ran).toBe(true);
  });
});
