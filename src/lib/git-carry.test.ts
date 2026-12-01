import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { carryRefusal, exportRepos, importRepos, pinnedToOldZot } from "./git-carry";
import { PRE_RECEIVE_HOOK } from "./push-hook";

/**
 * afk's git remote carried from the M5 to the hub at the switch (AFK-3357):
 * only once the M5's store holds its moved mark, each repo whole or not at
 * all, the hub's copy the M5's exactly, and a second run changing nothing.
 */

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
const scratch = () => mkdtempSync(path.join(tmpdir(), "git-carry-"));
const refs = (bare: string) => git(bare, "for-each-ref", "--format=%(objectname) %(refname)").split("\n").filter(Boolean).sort();

/** A bare repo as the M5's remote holds one: main, a tag, and sessions' branches under `s/`. */
function m5Repo(): string {
  const root = scratch();
  const work = path.join(root, "work");
  const bare = path.join(root, "afk.git");
  git(root, "init", "--quiet", "-b", "main", work);
  writeFileSync(path.join(work, "README"), "one\n");
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", "one");
  git(work, "tag", "v1");
  for (const b of ["s/AFK-1/fix", "s/AFK-2/feature"]) {
    git(work, "checkout", "--quiet", "-b", b, "main");
    writeFileSync(path.join(work, b.replace(/\//g, "-")), `${b}\n`);
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", b);
  }
  git(work, "checkout", "--quiet", "main");
  git(root, "clone", "--quiet", "--bare", work, bare);
  // A clone --bare copies every branch as a head, as afk's remote holds them.
  return bare;
}

async function exported(repos: { slug: string; repo: string; bare: string }[]) {
  const chunks: Buffer[] = [];
  const out = await exportRepos(repos, async (c) => void chunks.push(Buffer.from(c)));
  return { out, stream: Buffer.concat(chunks) };
}

/** The stream as a pipe hands it over: in pieces that cut through headers and bundles. */
async function* pieces(b: Buffer, size = 4093): AsyncGenerator<Buffer> {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}

const MARK = { hub: "https://afk.example.com", at: "2026-10-28T20:00:00.000Z", by: "Laurence" };

describe("carryRefusal", () => {
  it("refuses both halves on a store with no moved mark", () => {
    expect(carryRefusal("export", null)).toMatch(/no moved mark.*switch-off-m5/);
    expect(carryRefusal("import", null, { AFK_HUB: "1", AFK_URL: MARK.hub })).toMatch(/no moved mark/);
  });

  it("lets the M5 export once marked, and only the hub the mark names import", () => {
    expect(carryRefusal("export", MARK, {})).toBeNull();
    expect(carryRefusal("import", MARK, { AFK_HUB: "1", AFK_URL: `${MARK.hub}/` })).toBeNull();
    expect(carryRefusal("import", MARK, { AFK_HUB: "1", AFK_URL: "https://rehearsal.example.com" })).toMatch(/not that hub/);
    expect(carryRefusal("import", MARK, { AFK_URL: MARK.hub })).toMatch(/not that hub/);
  });
});

describe("exportRepos and importRepos", () => {
  it("carries a repo with its s/ branches, making the hub's copy the M5's exactly", async () => {
    const source = m5Repo();
    const hub = path.join(scratch(), "afk", "afk.git");
    const { out, stream } = await exported([{ slug: "afk", repo: "afk", bare: source }]);
    expect(out).toMatchObject({ sent: 1, refs: 4, missing: [], empty: [] });

    const got = await importRepos(pieces(stream), async (slug, repo) => (slug === "afk" && repo === "afk" ? hub : null), scratch());
    expect(got).toMatchObject({ complete: true, refused: [], unsent: [], carried: [{ repo: "afk/afk", refs: 4, branches: 2, changed: true }] });
    expect(refs(hub)).toEqual(refs(source));
    expect(git(hub, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    // The hub's own push hook, never one carried from the M5.
    expect(readFileSync(path.join(hub, "hooks", "pre-receive"), "utf8")).toBe(PRE_RECEIVE_HOOK);
  });

  it("removes refs only the hub had, and a second run changes nothing", async () => {
    const source = m5Repo();
    const hub = path.join(scratch(), "afk.git");
    git(path.dirname(hub), "clone", "--quiet", "--bare", source, hub);
    git(hub, "branch", "s/FIX-9/fixture-only", "main");
    const { stream } = await exported([{ slug: "afk", repo: "afk", bare: source }]);

    const first = await importRepos(pieces(stream), async () => hub, scratch());
    expect(first.carried).toEqual([{ repo: "afk/afk", refs: 4, branches: 2, changed: true }]);
    expect(refs(hub)).toEqual(refs(source));

    const again = await importRepos(pieces(stream), async () => hub, scratch());
    expect(again).toMatchObject({ complete: true, refused: [], carried: [{ repo: "afk/afk", refs: 4, changed: false }] });
    expect(refs(hub)).toEqual(refs(source));
  });

  it("refuses a repo the store doesn't have, or whose bytes are off, and keeps the rest whole", async () => {
    const a = m5Repo();
    const b = m5Repo();
    const { stream } = await exported([
      { slug: "afk", repo: "afk", bare: a },
      { slug: "gone", repo: "old", bare: b },
    ]);
    const into = scratch();
    const got = await importRepos(pieces(stream), async (slug, repo) => (slug === "afk" ? path.join(into, `${repo}.git`) : null), scratch());
    expect(got.complete).toBe(true);
    expect(got.carried.map((c) => c.repo)).toEqual(["afk/afk"]);
    expect(got.refused).toEqual([{ repo: "gone/old", why: "the store has no such repo" }]);

    // One byte flipped deep in the first bundle: that repo is refused, untouched.
    const bad = Buffer.from(stream);
    bad[bad.indexOf(10) + 200] ^= 0xff;
    const hub = path.join(scratch(), "afk.git");
    const spoiled = await importRepos(pieces(bad), async (slug) => (slug === "afk" ? hub : null), scratch());
    expect(spoiled.refused[0]).toEqual({ repo: "afk/afk", why: "its bytes do not match its hash" });
    expect(existsSync(hub)).toBe(false);
  });

  it("reads a stream cut short as incomplete, and keeps only the repos that came whole", async () => {
    const a = m5Repo();
    const b = m5Repo();
    const { stream } = await exported([
      { slug: "afk", repo: "afk", bare: a },
      { slug: "afk", repo: "afk-deploy", bare: b },
    ]);
    const into = scratch();
    const got = await importRepos(pieces(stream.subarray(0, stream.length - 300)), async (_s, repo) => path.join(into, `${repo}.git`), scratch());
    expect(got.complete).toBe(false);
    expect(got.carried.map((c) => c.repo)).toEqual(["afk/afk"]);
    expect(existsSync(path.join(into, "afk-deploy.git"))).toBe(false);
  });

  it("names repos with no bare copy or no ref, and sends nothing for them", async () => {
    const root = scratch();
    const empty = path.join(root, "empty.git");
    git(root, "init", "--quiet", "--bare", empty);
    const { out, stream } = await exported([
      { slug: "afk", repo: "never", bare: path.join(root, "never.git") },
      { slug: "afk", repo: "empty", bare: empty },
    ]);
    expect(out).toMatchObject({ sent: 0, missing: ["afk/never"], empty: ["afk/empty"] });
    const got = await importRepos(pieces(stream), async () => null, scratch());
    expect(got.complete).toBe(true);
    expect(got.unsent.map((u) => u.repo)).toEqual(["afk/never", "afk/empty"]);
  });
});

describe("pinnedToOldZot", () => {
  it("names the evaluated and running deliveries with an image on the M5's Zot", () => {
    const zot = "127.0.0.1:5050";
    const got = pinnedToOldZot(
      [
        { id: "d1", target: "integration", state: "evaluated", pins: { "image.web": `${zot}/products/x/env-web@sha256:ab`, "built.web": "on the M5" } },
        { id: "d2", target: "demo", state: "running", pins: { "image.web": "zot.cell.example/products/x/env-web@sha256:cd" } },
        { id: "d3", target: "demo", state: "delivered", pins: { "image.web": `${zot}/products/x/env-web@sha256:ef` } },
        { id: "d4", target: "prd", state: "running", pins: { "image.a": `${zot}/a@sha256:1`, "image.b": `${zot}/b@sha256:2` } },
      ],
      zot,
    );
    expect(got).toEqual([
      { id: "d1", target: "integration", state: "evaluated", images: 1 },
      { id: "d4", target: "prd", state: "running", images: 2 },
    ]);
  });
});
