import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec, ReleaseMove, ReleaseRow, ReleasesPayload } from "./domain/releases";

/**
 * What each place's version carries, kept off the look (AFK-10005): a
 * landed todo's Released step answers from the keep, forking nothing, and
 * the git runs off the look one process at a time. On real git: a product
 * with repos afk and deploy, whose helm target pins afk and names its
 * image, their bare copies where afk keeps them, and a `git`
 * stand-in (`AFK_GIT`) that logs each call's start and end.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-carries-kept-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const nudges = vi.hoisted(() => ({ count: 0 }));
vi.mock("./live", async (original) => ({
  ...(await original<typeof import("./live")>()),
  nudge: () => {
    nudges.count++;
  },
}));

const db = { ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/todo-writes")) };
const { platformJourneyWorld, readJourneyReleased } = await import("./todo-journey");
const kept = await import("./carries-kept");
const { bareRepoPath } = await import("./git-remote");
const { KEPT_WAIT_MS } = await import("./releases-kept");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A `git` stand-in logging each call's start and end, with how many ran at once. */
function counting(): { calls: () => string[]; most: () => number; reset: () => void } {
  const dir = mkdtempSync(path.join(sandbox.home, "git-"));
  const log = path.join(dir, "calls.log");
  const script = path.join(dir, "git.sh");
  writeFileSync(script, `#!/bin/sh\necho "start $*" >> '${log}'\ngit "$@"\ncode=$?\necho "end $*" >> '${log}'\nexit $code\n`, { mode: 0o755 });
  writeFileSync(log, "");
  process.env.AFK_GIT = script;
  const lines = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  return {
    calls: () => lines().filter((l) => l.startsWith("start ")).map((l) => l.slice(6)),
    most: () => {
      let now = 0;
      let most = 0;
      for (const l of lines()) {
        now += l.startsWith("start ") ? 1 : -1;
        most = Math.max(most, now);
      }
      return most;
    },
    reset: () => writeFileSync(log, ""),
  };
}

afterEach(() => {
  delete process.env.AFK_GIT;
  delete process.env.AFK_HISTORY_PLATFORM;
  kept.forgetCarriesKept();
});

/** A product with repos `afk` and `deploy`, a work tree for each, pushed into afk's bare copies, and a helm target `hub` on deploy. */
async function world() {
  const product = await db.createProduct(`carries ${Math.random().toString(36).slice(2)}`);
  const trees: Record<string, string> = {};
  for (const repo of ["afk", "deploy"]) {
    await db.createProductRepo(product.id, repo);
    const bare = bareRepoPath(product.slug, repo);
    mkdirSync(bare, { recursive: true });
    git(bare, "init", "-q", "--bare", "-b", "main");
    const tree = mkdtempSync(path.join(os.tmpdir(), `afk-carries-${repo}-`));
    git(tree, "init", "-q", "-b", "main");
    git(tree, "remote", "add", "origin", bare);
    trees[repo] = tree;
  }
  const spec: HelmTargetSpec = {
    kind: "helm",
    repo: "deploy",
    script: "install.sh",
    context: "colima",
    credential: null,
    health: null,
    source: { repo: "afk", pin: "afk.commit" },
    images: { repo: "afk", from: { app: "values.yaml#image.tag" } },
  };
  await db.putDeliveryTarget(product.id, "hub", spec);
  const withRepos = (await db.getProduct(product.id))!;
  /** Commit files on a repo and push them to its bare copy, unless `push` is false: its full commit. */
  const land = (repo: string, files: Record<string, string>, push = true) => {
    for (const [file, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(trees[repo], file)), { recursive: true });
      writeFileSync(path.join(trees[repo], file), body);
    }
    git(trees[repo], "add", "-A");
    git(trees[repo], ...AUTHOR, "commit", "-qm", `change ${Object.keys(files).join(" ")}`);
    if (push) git(trees[repo], "push", "-q", "origin", "HEAD:main");
    return git(trees[repo], "rev-parse", "HEAD");
  };
  /** A deploy commit pinning `afk` and running its image at the short commit, as a tag names it. */
  const pin = (app: string, push = true) => land("deploy", { "afk.commit": `${app}\n`, "values.yaml": `image:\n  tag: "${app.slice(0, 9)}"\n` }, push);
  /** A todo whose Do landed `sha` on afk. */
  const landed = async (sha: string) => {
    const todo = await db.createTodo(product.id, `Lands ${sha.slice(0, 7)}`, { creator: "human" });
    const landing = await db.createLanding({ productId: product.id, repoName: "afk", sessionId: null, ref: todo.ref, branch: "b", headSha: sha });
    await db.updateLanding(landing.id, { state: "landed", landedSha: sha });
    return (await db.getTodo(todo.id))!;
  };
  return { product: withRepos, land, pin, landed, push: (repo: string) => git(trees[repo], "push", "-q", "origin", "HEAD:main") };
}

const cell = (version: string) => ({ version, commit: true, at: null, line: null, empty: null, building: null });
const move = (version: string | null): ReleaseMove => ({ version, commit: !!version, reason: version ? null : "nothing moves", gates: [], quiet: null, deliveryId: null });

/** Releases with one row: the workshop at deploy's main and hub at `hub`, moving `moving` onto it. */
function releases(productId: string, main: string, hub: string, moving: string | null = null): ReleasesPayload {
  const row: ReleaseRow = {
    key: "hub",
    name: "hub",
    line: null,
    repo: "deploy",
    chain: null,
    takes: ["deploy", "afk"],
    places: [
      { name: "Workshop", target: null, carries: { by: "target", target: "hub" } },
      { name: "hub", target: "hub", carries: { by: "target", target: "hub" } },
    ],
    cells: [cell(main), cell(hub)],
    moves: [move(moving)],
    waitsOnYou: false,
    onTheWay: false,
  };
  return { productId, productName: "p", source: "product", placed: true, environmentError: null, serves: [], groups: [{ key: "product", heading: "p", places: [], rows: [row] }] };
}

/** The journey's world, but Releases as given. */
const worldOf = (payload: () => ReleasesPayload) => ({ ...platformJourneyWorld, releases: async () => payload() });

/** Where the todo's afk commit has got to: whether each place is reached. */
const reached = (things: Awaited<ReturnType<typeof readJourneyReleased>>) => things?.find((t) => t.repo === "afk")?.places.map((p) => p.reached) ?? null;

/** Wait until every product's warm has settled. */
async function settled() {
  for (let i = 0; i < 200 && (globalThis as unknown as { __afkCarriesKeptV1: { flights: Map<string, unknown> } }).__afkCarriesKeptV1.flights.size; i++) await new Promise((r) => setTimeout(r, 25));
}

describe("a todo's Released step, read from what's kept", () => {
  it("forks nothing on a look once a moved version is read off the look, one git at a time", async () => {
    const w = await world();
    const a1 = w.land("afk", { "a.txt": "one" });
    const d1 = w.pin(a1);
    let payload = releases(w.product.id, d1, d1);
    const first = await w.landed(a1);
    const git = counting();
    // The first look starts the warm and waits on it at most KEPT_WAIT_MS; a later look answers.
    await readJourneyReleased(first, worldOf(() => payload));
    await settled();
    expect(reached(await readJourneyReleased(first, worldOf(() => payload)))).toEqual([true, true]);

    // A delivery moves hub to a new deploy commit, pinning a new afk commit that another todo landed.
    const a2 = w.land("afk", { "a.txt": "two" });
    const second = await w.landed(a2);
    const d2 = w.pin(a2);
    payload = releases(w.product.id, d2, d1, d2);
    // Releases' kept reading reads it, and reads what the moved versions carry after it, off the look.
    git.reset();
    kept.warmReleases(w.product, payload, await db.listDeliveryTargets(w.product.id));
    await settled();
    expect(git.calls().length).toBeGreaterThan(0);
    expect(git.most()).toBe(1);

    // Each todo's look then forks nothing, whatever commit it asks.
    git.reset();
    expect(reached(await readJourneyReleased(second, worldOf(() => payload)))).toEqual([true, false]);
    expect(reached(await readJourneyReleased(first, worldOf(() => payload)))).toEqual([true, true]);
    payload = releases(w.product.id, d2, d2);
    expect(reached(await readJourneyReleased(second, worldOf(() => payload)))).toEqual([true, true]);
    expect(git.calls()).toEqual([]);
  });

  it("answers a look whose versions aren't read yet as still being read, and nudges once they are", async () => {
    const w = await world();
    const a1 = w.land("afk", { "a.txt": "one" });
    const d1 = w.pin(a1);
    const todo = await w.landed(a1);
    const payload = releases(w.product.id, d1, d1);
    // A warm the look can't wait out: each git takes longer than the look waits.
    const dir = mkdtempSync(path.join(sandbox.home, "slow-"));
    writeFileSync(path.join(dir, "git.sh"), `#!/bin/sh\nsleep ${(KEPT_WAIT_MS * 2) / 1000}\nexec git "$@"\n`, { mode: 0o755 });
    process.env.AFK_GIT = path.join(dir, "git.sh");
    const before = nudges.count;
    expect(await readJourneyReleased(todo, worldOf(() => payload))).toBeNull();
    await settled();
    expect(nudges.count).toBe(before + 1);
    expect(reached(await readJourneyReleased(todo, worldOf(() => payload)))).toEqual([true, true]);
    // A warm no look waited on nudges nothing.
    kept.forgetCarriesKept();
    kept.warmReleases(w.product, payload, await db.listDeliveryTargets(w.product.id));
    await settled();
    expect(nudges.count).toBe(before + 1);
  });

  it("reads a version the bare copy lacks as not reached, and asks it again at the next warm from Releases", async () => {
    const w = await world();
    const a1 = w.land("afk", { "a.txt": "one" });
    const todo = await w.landed(a1);
    // hub runs a deploy commit the bare copy hasn't been sent yet.
    const d1 = w.pin(a1, false);
    const payload = releases(w.product.id, d1, d1);
    const targets = await db.listDeliveryTargets(w.product.id);
    await readJourneyReleased(todo, worldOf(() => payload));
    await settled();
    expect(reached(await readJourneyReleased(todo, worldOf(() => payload)))).toEqual([false, false]);
    // A look reads that answer as kept: it starts nothing.
    const git = counting();
    await readJourneyReleased(todo, worldOf(() => payload));
    await settled();
    expect(git.calls()).toEqual([]);
    // Once the copy holds it, Releases' next reading asks again.
    w.push("deploy");
    kept.warmReleases(w.product, payload, targets);
    await settled();
    expect(reached(await readJourneyReleased(todo, worldOf(() => payload)))).toEqual([true, true]);
  });

  it("stands a warm whose git never answered for a minute, answering when it's read again", async () => {
    const w = await world();
    const a1 = w.land("afk", { "a.txt": "one" });
    const d1 = w.pin(a1);
    const todo = await w.landed(a1);
    const payload = releases(w.product.id, d1, d1);
    process.env.AFK_GIT = path.join(sandbox.home, "no-such-git");
    await readJourneyReleased(todo, worldOf(() => payload));
    await settled();
    const retryAt = kept.carriesUnreadAt(w.product.id);
    expect(retryAt).not.toBeNull();
    expect(Date.parse(retryAt!)).toBeGreaterThan(Date.now());
    // Inside its minute a look answers unread at once and starts nothing.
    const git = counting();
    expect(await readJourneyReleased(todo, worldOf(() => payload))).toBeNull();
    kept.warmReleases(w.product, payload, await db.listDeliveryTargets(w.product.id));
    await settled();
    expect(git.calls()).toEqual([]);
  });

  it("carries, on afk's own repo, a commit only the store's export put past what a place runs (AFK-6172)", async () => {
    const w = await world();
    process.env.AFK_HISTORY_PLATFORM = w.product.slug;
    const a1 = w.land("afk", { "a.txt": "one" });
    const docs = w.land("afk", { "docs/store/x.md": "exported" });
    const code = w.land("afk", { "a.txt": "two" });
    const d1 = w.pin(a1);
    const payload = releases(w.product.id, d1, d1);
    const exported = await w.landed(docs);
    const changed = await w.landed(code);
    await readJourneyReleased(exported, worldOf(() => payload));
    await settled();
    expect(reached(await readJourneyReleased(exported, worldOf(() => payload)))).toEqual([true, true]);
    expect(reached(await readJourneyReleased(changed, worldOf(() => payload)))).toEqual([false, false]);
    // Not on afk's own product, the export is not carried.
    delete process.env.AFK_HISTORY_PLATFORM;
    expect(reached(await readJourneyReleased(exported, worldOf(() => payload)))).toEqual([false, false]);
  });
});
