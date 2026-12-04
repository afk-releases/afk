import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RangeReview } from "../domain/chrome-status";
import type { DocMeta } from "../domain/documents";
import type { PublishTargetSpec } from "../domain/releases";
import { GITLEAKS_FOUND_EXIT } from "../public-guard";

/**
 * A `publish` target (AFK-1652) end to end against the stand-in public repo
 * (`stub://`, a bare repo under afk's home) and real git: a mirror of main
 * that starts from one clean root (AFK-1045), a fast-forward published, a
 * rollback and a non-fast-forward refused, a guard finding refused, and a
 * chain whose range review holds a range back until a release Verify passes
 * it.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-publish-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/chains")), ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")), ...(await import("../store/bound/range-reviews")), ...(await import("../store/bound/sessions")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./deliver");
const { mirrorRef, setPublishGuardForTests, stubRepoPath } = await import("./publish");
const { targetProblem, targetWhere, describeTarget } = await import("./targets");
const { recordRangeReview, setRangeReviewStarter } = await import("../range-review");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, file: string, text: string, message: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

function policy(block: string) {
  return {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
    getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${block}\n\`\`\`\n` }),
  };
}

const POLICY = policy("deliver: public by security_lead, do");
const DO = { sessionId: "sess-do", job: "do" };

/**
 * The bound of the cases that spawn the most git: each world, landing and
 * publication runs real git, about 60 commands a case. A stall of the
 * lander's process spawns stretches each (AFK-5259): with every git command
 * held 0.3 s, these six went past or near the suite's 15 s in five
 * whole-file runs, and the slowest, the fast-forward case, took 26.8 s.
 */
const GIT_HEAVY_BOUND = 45_000;

const CLEAN = { names: [], identifiers: [], messages: [], unread: [], secrets: { state: "passed" as const, output: "no leaks found" } };
const guarded: { from: string | null; sha: string }[] = [];

/**
 * A product whose public repo `app` lands on afk's remote, with a publish
 * target `public` on the stand-in, the step of chain `public` naming
 * verified and range, without which nothing publishes (AFK-12702).
 */
async function world() {
  const p = await db.createProduct(`publish ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  await db.updateProductRepo(p.id, "app", { public: true });
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const first = commit(repo.localPath, "README.md", "afk\n", "The first commit");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "app");
  await prepareBare(bare, repo.localPath);
  const spec: PublishTargetSpec = { kind: "publish", repo: "app", to: `stub://acme/app-${product.slug}`, branch: "main" };
  expect(targetProblem(product, "public", spec)).toBeNull();
  await db.putDeliveryTarget(product.id, "public", spec);
  await db.setProductRole(p.id, "security_lead", true);
  await db.putDeliveryChain(product.id, "public", { artefact: "afk", steps: [{ target: "public", gates: [{ gate: "verified" }, { gate: "range" }] }] }, "app", first);
  const land = (text: string, message = "A change", file = "README.md") => {
    const sha = commit(repo.localPath, file, text, message);
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return sha;
  };
  const stub = stubRepoPath(spec.to);
  const head = () => {
    try {
      return execFileSync("git", ["rev-parse", "--verify", "--quiet", "refs/heads/main"], { cwd: stub, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  /** The commit of main the public branch mirrors, from its head's trailer. */
  const mirrors = () => {
    const h = head();
    return h ? git(stub, "log", "-1", "--format=%(trailers:key=Published-from,valueonly)", h) : null;
  };
  return { product: (await db.getProduct(p.id))!, repo, bare, first, land, stub, head, mirrors, spec };
}

/** Evaluate and confirm `version` on `public`; `passRange` passes the release Verify its evaluation asks for first, as a role would. */
async function publish(product: Awaited<ReturnType<typeof world>>["product"], version: string, who = DO, passRange = true) {
  const asked = started.length;
  const d = await evaluateDelivery(product, "public", version, who, POLICY);
  if (passRange && started.length > asked) await passReview(product.id, started[asked].id);
  return confirmDelivery(product, d.id, { changeSet: d.changeText, what: "publish" }, who, undefined, { world: POLICY });
}

/** A release Verify's session takes review `id` and passes it. */
async function passReview(productId: string, id: string) {
  const s = await db.createSession("product", productId, "Verify the range", "verify");
  expect(await db.startRangeReviewRow(id, s.id)).toBe(true);
  await recordRangeReview(s.id, { verdict: "pass", findings: [] });
}

const started: RangeReview[] = [];
beforeEach(() => {
  guarded.length = 0;
  started.length = 0;
  setPublishGuardForTests(async (_ctx, _repo, from, sha) => {
    guarded.push({ from, sha });
    return { sha, ...CLEAN };
  });
  setRangeReviewStarter(async (r) => {
    started.push(r);
  });
});
afterEach(() => setPublishGuardForTests(null));

describe("a publish target", () => {
  it("is declared only on a public repo, and its stand-in only on the tier", async () => {
    const w = await world();
    expect(targetWhere(w.spec)).toBe(`publishes app to ${w.spec.to} main`);
    expect(describeTarget("public", w.spec)[1]).toMatch(/fast-forward only: never a force push/);
    const closed = { ...w.product, repos: w.product.repos.map((r) => ({ ...r, public: false })) };
    expect(targetProblem(closed, "public", w.spec)).toMatch(/isn't marked public/);
    expect(targetProblem(w.product, "public", { ...w.spec, to: "not a repo" })).toMatch(/isn't owner\/repo/);
    const vitest = process.env.VITEST;
    delete process.env.VITEST;
    try {
      expect(targetProblem(w.product, "public", w.spec)).toMatch(/stand-in for a public repo, and this afk is not the tier/);
      expect(targetProblem(w.product, "public", { ...w.spec, to: "acme/app" })).toBeNull();
    } finally {
      process.env.VITEST = vitest;
    }
  });

  it("publishes a fast-forward, listing the commits it carries, and reads the branch back", async () => {
    const w = await world();
    const first = await publish(w.product, w.first);
    expect(first.state).toBe("delivered");
    expect(first.delivery.changes[0]).toMatchObject({ adapter: "publish", what: "main", where: w.spec.to, from: null, to: w.first });
    expect(w.mirrors()).toBe(w.first);
    // The first publication carries none of main's history, so only its tree is read.
    expect(guarded).toEqual([{ from: w.first, sha: w.first }]);
    const root = w.head()!;

    const a = w.land("afk two\n", "Second");
    const b = w.land("afk three\n", "Third");
    const asked = started.length;
    const second = await evaluateDelivery(w.product, "public", "main", DO, POLICY);
    await passReview(w.product.id, started[asked].id);
    expect(second.version).toBe(b);
    expect(second.changes[0]).toMatchObject({ from: root, to: b });
    expect(second.changes[0].detail).toEqual(["2 commits mirrored, fast-forward only:", `${a.slice(0, 7)} Second`, `${b.slice(0, 7)} Third`]);
    // The guard read the tree at the version, and the messages of what it mirrors.
    expect(guarded.at(-1)).toEqual({ from: w.first, sha: b });
    const out = await confirmDelivery(w.product, second.id, { changeSet: second.changeText, what: "two commits" }, DO, undefined, { world: POLICY });
    expect(out.state).toBe("delivered");
    expect(out.delivery.output).toContain(`the mirror of ${b.slice(0, 7)}`);
    expect(w.mirrors()).toBe(b);
    expect(git(w.stub, "rev-list", "--count", "main")).toBe("3");

    // At what it runs already, there is nothing to publish.
    const again = await evaluateDelivery(w.product, "public", "main", DO, POLICY);
    expect(again.changes).toEqual([]);
  }, GIT_HEAVY_BOUND);

  it("refuses a rollback, a commit off main, and a public branch something else wrote", async () => {
    const w = await world();
    w.land("afk two\n", "Second");
    const two = w.land("afk three\n", "Third");
    expect((await publish(w.product, two)).state).toBe("delivered");
    // Back to an older commit: nothing published is taken back.
    await expect(evaluateDelivery(w.product, "public", w.first, DO, POLICY)).rejects.toThrow(/doesn't descend from: a publication only ever moves forward/);

    // A commit on afk's remote but not on main.
    git(w.repo.localPath, "checkout", "-q", "-b", "side");
    const side = commit(w.repo.localPath, "side.md", "x\n", "On a side branch");
    git(w.bare, "fetch", "-q", w.repo.localPath, "+side:side");
    git(w.repo.localPath, "checkout", "-q", "main");
    await expect(evaluateDelivery(w.product, "public", side, DO, POLICY)).rejects.toThrow(/is not on app's main, and only main is published/);

    // Someone pushed the public repo past afk: never published over.
    const elsewhere = mkdtempSync(path.join(tmpdir(), "afk-publish-elsewhere-"));
    git(elsewhere, "clone", "-q", "-b", "main", w.stub, "c");
    const c = path.join(elsewhere, "c");
    commit(c, "README.md", "not afk's\n", "A stray write");
    git(c, "push", "-q", "origin", "HEAD:main");
    const three = w.land("afk four\n", "Fourth");
    await expect(evaluateDelivery(w.product, "public", three, DO, POLICY)).rejects.toThrow(/a commit app's main doesn't hold and no publication wrote: something other than a delivery wrote it/);
  }, GIT_HEAVY_BOUND);

  it("refuses a non-fast-forward at the push, should the branch move between judging and executing", async () => {
    const w = await world();
    expect((await publish(w.product, w.first)).state).toBe("delivered");
    const two = w.land("afk two\n", "Second");
    const d = await evaluateDelivery(w.product, "public", two, DO, POLICY);
    // Rewritten under it: the stand-in's main now holds a commit afk's doesn't.
    const elsewhere = mkdtempSync(path.join(tmpdir(), "afk-publish-nff-"));
    git(elsewhere, "clone", "-q", "-b", "main", w.stub, "c");
    const c = path.join(elsewhere, "c");
    commit(c, "README.md", "rewritten\n", "Rewritten");
    git(c, "push", "-q", "origin", "HEAD:main");
    const stray = git(c, "rev-parse", "HEAD");
    // The confirming call sees the branch moved: the change set reads differently, and the fresh evaluation refuses it.
    await expect(confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "two" }, DO, undefined, { world: POLICY })).rejects.toThrow(/something other than a delivery wrote it/);
    expect(w.head()).toBe(stray);
    // And the push itself is a plain one: git refuses a non-fast-forward of its own accord.
    const { publishTarget } = await import("./publish");
    const ctx = { product: w.product, target: (await db.getDeliveryTarget(w.product.id, "public"))!, version: two, prior: null, work: w.stub, log: () => {} };
    await expect(publishTarget.execute(ctx, { items: [], pins: {} })).rejects.toThrow(/rejected|non-fast-forward|fetch first/);
    expect(w.head()).toBe(stray);
  }, GIT_HEAVY_BOUND);

  it("refuses a version the public guard finds anything in, its tree or a commit's message", async () => {
    const w = await world();
    setPublishGuardForTests(async (_ctx, _repo, _from, sha) => ({
      sha,
      ...CLEAN,
      names: [{ path: "notes/x.md", line: 3, kind: "another client's name" }],
      messages: [{ path: `the message of commit ${sha.slice(0, 12)}`, line: 1, kind: "another client's product name or slug" }],
    }));
    await expect(evaluateDelivery(w.product, "public", w.first, DO, POLICY)).rejects.toThrow(/its tree names another client at notes\/x.md:3.*a commit it carries says so in its message/);
    setPublishGuardForTests(async (_ctx, _repo, _from, sha) => ({ sha, ...CLEAN, secrets: { state: "failed", output: "leaks found: 1", exitCode: GITLEAKS_FOUND_EXIT } }));
    await expect(evaluateDelivery(w.product, "public", w.first, DO, POLICY)).rejects.toThrow(/gitleaks found a secret in its tree/);
    // A scan that stopped, or was killed at its limit, refuses as one that couldn't read the tree, never as a secret found (AFK-2586).
    setPublishGuardForTests(async (_ctx, _repo, _from, sha) => ({ sha, ...CLEAN, secrets: { state: "failed", output: "Failed to load config", exitCode: 1 } }));
    await expect(evaluateDelivery(w.product, "public", w.first, DO, POLICY)).rejects.toThrow(/gitleaks stopped with exit 1 before it finished, so its tree wasn't read whole for secrets:\nFailed to load config/);
    setPublishGuardForTests(async (_ctx, _repo, _from, sha) => ({ sha, ...CLEAN, secrets: { state: "failed", output: "Killed", exitCode: 137, killed: "it was killed at its memory limit of 1g" } }));
    const killed = ((await evaluateDelivery(w.product, "public", w.first, DO, POLICY).catch((e: unknown) => e)) as Error).message;
    expect(killed).toMatch(/gitleaks couldn't finish, as it was killed at its memory limit of 1g, and a retry meets the same limit/);
    expect(killed).not.toMatch(/found a secret/);
    expect(w.head()).toBeNull();
    // A refused evaluation is on the record, as any failed one is.
    expect((await db.listDeliveries(w.product.id, { target: "public" }))[0]).toMatchObject({ state: "failed" });
  });

  it("holds a range back until a release Verify passes it, which reads the commits no Verify read", async () => {
    const w = await world();
    const a = w.land("afk two\n", "Second");
    const b = w.land("afk three\n", "Third");

    // No review yet: refused, and one asked for, naming both commits, since neither had a Verify at its Do.
    const unreviewed = await publish(w.product, b, DO, false);
    expect(unreviewed.state).toBe("refused");
    expect(unreviewed.delivery.judgement).toMatch(/range review: a release Verify for public \(chain public\) is reading 2 commits/);
    expect(started.map((r) => r.ranges[0].unverified?.map((c) => c.sha))).toEqual([[b, a]]);
    expect(w.head()).toBeNull();

    // It passes, and the range is published.
    await passReview(w.product.id, started[0].id);
    const out = await publish(w.product, b, DO, false);
    expect(out.state).toBe("delivered");
    expect(w.mirrors()).toBe(b);
  }, GIT_HEAVY_BOUND);
});

describe("a publish target's mirror of main (AFK-1045)", () => {
  it("starts from one clean root holding main's tree, so none of main's history is published", async () => {
    const w = await world();
    w.land("secret-free, but private history\n", "A commit from before publishing", "old.md");
    const v = w.land("afk at publishing\n", "The state it is published at");
    expect((await publish(w.product, v)).state).toBe("delivered");

    const root = w.head()!;
    expect(git(w.stub, "rev-list", "--count", "main")).toBe("1");
    expect(git(w.stub, "rev-parse", `${root}^{tree}`)).toBe(git(w.bare, "rev-parse", `${v}^{tree}`));
    const log = git(w.stub, "log", "--format=%an <%ae>%n%B", "main");
    expect(log).not.toMatch(/A commit from before publishing|The state it is published at|The first commit/);
    expect(log).toMatch(/^afk <noreply@/);
    expect(w.mirrors()).toBe(v);
    // afk's bare repo keeps the mirror, and main itself is untouched.
    expect(git(w.bare, "rev-parse", mirrorRef("public"))).toBe(root);
    expect(git(w.bare, "rev-parse", "main")).toBe(v);
  }, GIT_HEAVY_BOUND);

  it("mirrors each later commit with its tree, message and author, naming the commit it mirrors", async () => {
    const w = await world();
    expect((await publish(w.product, w.first)).state).toBe("delivered");
    const a = w.land("afk two\n", "Second\n\nWhy it changed.\n\nAfk-Todo: AFK-9");
    const b = w.land("afk three\n", "Third");
    expect((await publish(w.product, b)).state).toBe("delivered");

    const mirrored = git(w.stub, "rev-list", "--reverse", "main").split("\n");
    expect(mirrored).toHaveLength(3);
    for (const [i, of] of [[1, a], [2, b]] as const) {
      const m = mirrored[i];
      expect(git(w.stub, "rev-parse", `${m}^{tree}`)).toBe(git(w.bare, "rev-parse", `${of}^{tree}`));
      expect(git(w.stub, "log", "-1", "--format=%an %ae %aI", m)).toBe(git(w.bare, "log", "-1", "--format=%an %ae %aI", of));
      expect(git(w.stub, "log", "-1", "--format=%(trailers:key=Published-from,valueonly)", m)).toBe(of);
    }
    // The lander's own trailers stay in the one trailer block, the mirror's beside them.
    expect(git(w.stub, "log", "-1", "--format=%B", mirrored[1])).toBe(`Second\n\nWhy it changed.\n\nAfk-Todo: AFK-9\nPublished-from: ${a}`);
    expect(git(w.stub, "log", "-1", "--format=%s", mirrored[2])).toBe("Third");
  }, GIT_HEAVY_BOUND);

  it("refuses a public branch emptied after a publication, rather than pushing the whole mirror unread", async () => {
    const w = await world();
    expect((await publish(w.product, w.first)).state).toBe("delivered");
    git(w.stub, "update-ref", "-d", "refs/heads/main");
    const two = w.land("afk two\n", "Second");
    await expect(evaluateDelivery(w.product, "public", two, DO, POLICY)).rejects.toThrow(/is empty, but afk has published app to it before.*a person decides/);
    expect(w.head()).toBeNull();
  });

  it("refuses a public branch whose head no publication wrote, though a mirror afk holds has the same tree", async () => {
    const w = await world();
    expect((await publish(w.product, w.first)).state).toBe("delivered");
    // The mirror's ref lost: the head is no longer one afk knows it wrote, so nothing is published over it.
    git(w.bare, "update-ref", "-d", mirrorRef("public"));
    const two = w.land("afk two\n", "Second");
    await expect(evaluateDelivery(w.product, "public", two, DO, POLICY)).rejects.toThrow(/no publication wrote: something other than a delivery wrote it/);
  });
});
