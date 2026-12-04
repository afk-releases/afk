import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RangeReview } from "./domain/chrome-status";
import type { PublishTargetSpec } from "./domain/releases";

/**
 * Install now's evidence (AFK-1143; AFK-1751), on real git: the range from
 * what this server runs to what Install now would install, read as a chain
 * step's `verified` and `range` gates read theirs. Each commit says how it
 * is verified, the range review's line says how far a release Verify read,
 * Review now and the daily sweep ask for one, and the Security lead is woken
 * daily for a product's publication.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-release-evidence-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")), ...(await import("./store/bound/range-reviews")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/chains")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { askReleaseReview, keptCommitRangeEvidence, releaseEvidence, INSTALL_NOW_TARGET } = await import("./release-evidence");
const { forgetKept, keptReadsOf } = await import("./releases-kept");
const { askDailyReleaseReview, wakePublications } = await import("./release-review-sweep");
const { recordRangeReview, setRangeReviewStarter } = await import("./range-review");
const { log } = await import("./log");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * Commits on main, one per message, each writing `file.txt` as `git commit`
 * would have, by one `git fast-import`: the fixture's spawns stall with
 * every other in a busy check pod (AFK-5073), so it makes as few as it can.
 * The shas come from the marks it exports into this checkout's own `.git`,
 * which no other case or retry shares.
 */
function commits(cwd: string, messages: string[], onMain: boolean): string[] {
  const at = Math.floor(Date.now() / 1000);
  const data = (s: string) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  const stream = messages
    .map((m, i) => `commit refs/heads/main\nmark :${i + 1}\nauthor session <s@afk.invalid> ${at} +0000\ncommitter session <s@afk.invalid> ${at} +0000\n${data(`${m}\n`)}${i === 0 && onMain ? "from refs/heads/main^0\n" : ""}M 644 inline file.txt\n${data(`${m}\n`)}\n`)
    .join("");
  const marks = path.join(cwd, ".git", "fixture-marks");
  execFileSync("git", ["fast-import", "--quiet", `--export-marks=${marks}`], { cwd, input: stream });
  const sha = new Map(readFileSync(marks, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]));
  return messages.map((_, i) => sha.get(`:${i + 1}`)!);
}

/** afk's own product, with this server built from its first commit and two landed since: the first by a Do whose Verify passed it. */
async function afk() {
  const p = await db.createProduct(`afk ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "afk");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const [running, a, b] = commits(repo.localPath, ["AFK-1 What this server runs", "AFK-2 First change\n\nAfk-Session: sess-do", "AFK-3 Caught up from the git of record"], false);
  const landing = await db.createLanding({ productId: p.id, repoName: "afk", sessionId: "sess-do", ref: "AFK-2", branch: "b", headSha: a, verificationId: "verify-1" });
  await db.updateLanding(landing.id, { state: "landed", landedSha: a });
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "afk"), repo.localPath);
  process.env.NEXT_PUBLIC_AFK_VERSION = running.slice(0, 7);
  process.env.AFK_RELEASE_TARGET = `${product.slug}/hub`;
  const land = (message: string) => {
    const [sha] = commits(repo.localPath, [message], true);
    git(bareRepoPath(product.slug, "afk"), "fetch", "-q", repo.localPath, "+main:main");
    return sha;
  };
  /** `n` empty commits on main at once, as a long run of landings brings them. */
  const empties = (n: number) => {
    const at = Math.floor(Date.now() / 1000);
    const stream = Array.from({ length: n }, (_, i) => `commit refs/heads/main\ncommitter s <s@afk.invalid> ${at} +0000\ndata ${`Empty ${i}`.length}\nEmpty ${i}\n${i === 0 ? "from refs/heads/main^0\n" : ""}\n`).join("");
    execFileSync("git", ["fast-import", "--quiet"], { cwd: repo.localPath, input: stream });
    git(bareRepoPath(product.slug, "afk"), "fetch", "-q", repo.localPath, "+main:main");
    return git(repo.localPath, "rev-parse", "main");
  };
  return { product, running, a, b, land, empties };
}

const started: RangeReview[] = [];
beforeEach(() => {
  forgetKept();
  started.length = 0;
  setRangeReviewStarter(async (r) => {
    started.push(r);
  });
});

afterEach(() => {
  delete process.env.NEXT_PUBLIC_AFK_VERSION;
  delete process.env.AFK_RELEASE_TARGET;
});

/** A release Verify's session records its verdict on the review it was started for. */
async function pass(r: RangeReview) {
  const s = await db.createSession("product", r.productId, "Verify the range", "verify");
  expect(await db.startRangeReviewRow(r.id, s.id)).toBe(true);
  expect(await recordRangeReview(s.id, { verdict: "pass", findings: [] })).toMatchObject({ outcome: "passed" });
}

describe("Install now's evidence", () => {
  it("says how each commit is verified, and that no release Verify has read the range yet", async () => {
    const w = await afk();
    const e = (await releaseEvidence(w.b))!;
    expect(e.commits.map((c) => [c.sha, c.how])).toEqual([
      [w.b, "range"],
      [w.a, "do"],
    ]);
    expect(e.line).toMatch(/^2 commits since [0-9a-f]{7}: 1 verified at its Do and 1 read by the range review$/);
    expect(e.range).toMatchObject({ met: false, label: expect.stringMatching(/no release Verify has read these 2 commits yet; one is asked each day, and Review now asks one at once$/) });
    expect(e).toMatchObject({ ok: false, reviewing: false, askable: true });
    // Reading asks nothing: the range moves at every landing.
    expect(started).toEqual([]);
  });

  it("knows the lander's commit of what a landing's checks handed back by its landing's record, and leaves it to the range review (AFK-2564)", async () => {
    const w = await afk();
    const c = w.land("AFK-5 A Do's change\n\nAfk-Session: sess-do5");
    const r = w.land("Regenerate what copies handed back\n\nAfk-Todo: AFK-5");
    // A commit a branch wrote with the same words, and no record, is only `range`.
    const forged = w.land("Regenerate what copies handed back\n\nAfk-Todo: AFK-6");
    const landing = await db.createLanding({ productId: w.product.id, repoName: "afk", sessionId: "sess-do5", ref: "AFK-5", branch: "c", headSha: c, verificationId: "verify-5" });
    await db.updateLanding(landing.id, { state: "landed", landedSha: r, result: { regenerated: { sha: r, checks: ["copies"], paths: ["file.txt"] } } });
    const e = (await releaseEvidence(forged))!;
    expect(e.commits.map((x) => [x.sha, x.how])).toEqual([
      [forged, "range"],
      [r, "regenerated"],
      [c, "do"],
      [w.b, "range"],
      [w.a, "do"],
    ]);
    expect(e.line).toMatch(/: 2 verified at their Do and 3 read by the range review, 1 of which is the lander's regeneration of what its checks handed back$/);
    expect(await askReleaseReview(forged)).toMatchObject({ asked: true });
    expect(started[0].ranges[0].unverified?.map((u) => u.sha).sort()).toEqual([forged, r, w.b].sort());
  });

  it("asks a release Verify on Review now, once, naming the commit no Verify read, and says how far it read once main moves", async () => {
    const w = await afk();
    const first = await askReleaseReview(w.b);
    expect(first.asked).toBe(true);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ target: INSTALL_NOW_TARGET, ranges: [{ repo: "afk", to: w.b, commits: 2, unverified: [{ sha: w.b }] }] });
    expect(await askReleaseReview(w.b)).toMatchObject({ asked: false, why: expect.stringMatching(/already under way/) });
    expect((await releaseEvidence(w.b))!).toMatchObject({ reviewing: true, askable: false, ok: false });

    await pass(started[0]);
    expect((await releaseEvidence(w.b))!).toMatchObject({ ok: true, askable: false, range: { met: true, label: expect.stringMatching(/a release Verify passed 2 commits since/) } });
    expect(await askReleaseReview(w.b)).toMatchObject({ asked: false, why: expect.stringMatching(/already passed/) });

    // Main moves: the review read to b, and one commit since.
    const c = w.land("AFK-4 A later change");
    const later = (await releaseEvidence(c))!;
    expect(later.range).toMatchObject({ met: false, label: expect.stringMatching(new RegExp(`passed the range to ${w.b.slice(0, 7)}; no release Verify has read the commit since$`)) });
    expect(later.askable).toBe(true);
  });

  it("asks one a day from the release review sweep, and nothing on a server that isn't a release", async () => {
    const w = await afk();
    const now = Date.now();
    expect(await askDailyReleaseReview(new Date(now), async () => w.b)).toBe(true);
    expect(await askDailyReleaseReview(new Date(now + 3_600_000), async () => w.b)).toBe(false);
    await pass(started[0]);
    const c = w.land("AFK-4 A later change");
    expect(await askDailyReleaseReview(new Date(now + 25 * 3_600_000), async () => c)).toBe(true);
    expect(started.at(-1)?.ranges[0].to).toBe(c);

    process.env.NEXT_PUBLIC_AFK_VERSION = "tier-abc1234";
    expect(await releaseEvidence(w.b)).toBeNull();
    expect(await askDailyReleaseReview(new Date(now + 50 * 3_600_000), async () => c)).toBe(false);
  });

  it("starts one release Verify for Review now beside the daily sweep, and for two Review nows of different tips (AFK-2337)", async () => {
    const w = await afk();
    const [now, daily] = await Promise.all([askReleaseReview(w.b), askDailyReleaseReview(new Date(), async () => w.b)]);
    expect(started).toHaveLength(1);
    expect([now.asked, daily].filter(Boolean)).toHaveLength(1);
    if (!now.asked) expect(now).toMatchObject({ review: { id: started[0].id }, why: expect.stringMatching(/already under way/) });

    // Another product's tips: Review now at b and at c at once, where neither covers the other, still one under way.
    const v = await afk();
    started.length = 0;
    const c = v.land("AFK-4 A later change");
    const asks = await Promise.all([askReleaseReview(v.b), askReleaseReview(c), askReleaseReview(v.b), askReleaseReview(c)]);
    expect(started).toHaveLength(1);
    expect(asks.filter((a) => a.asked)).toHaveLength(1);
    for (const a of asks.filter((x) => !x.asked)) expect(a).toMatchObject({ review: { id: started[0].id }, why: expect.stringMatching(/already under way/) });
    expect((await db.rangeReviewsFor(v.product.id, INSTALL_NOW_TARGET)).filter((x) => x.state === "queued")).toHaveLength(1);
  });
});

describe("a range past 500 commits (AFK-2331)", () => {
  it("judges every commit of it, and names every one no Verify read to the release Verify", async () => {
    const w = await afk();
    const tip = w.empties(501);
    const e = (await releaseEvidence(tip))!;
    expect(e.commits).toHaveLength(503);
    expect(e.line).toMatch(/^503 commits since [0-9a-f]{7}: 1 verified at its Do and 502 read by the range review$/);
    expect(e.range.label).toMatch(/these 503 commits yet/);
    expect(await askReleaseReview(tip)).toMatchObject({ asked: true });
    expect(started[0].ranges[0]).toMatchObject({ to: tip, commits: 503 });
    expect(started[0].ranges[0].unverified).toHaveLength(502);
    // A move's range on Releases reads it whole too.
    const kept = (await keptCommitRangeEvidence(w.product, null, "afk", w.running, tip, 10_000))!;
    expect("evidence" in kept.value && kept.value.evidence.commits).toHaveLength(503);
  });
});

describe("a move's range, kept (AFK-2331)", () => {
  /** One look at the range, waited for whole. */
  const look = async (w: Awaited<ReturnType<typeof afk>>, to: string) => (await keptCommitRangeEvidence(w.product, null, "afk", w.running, to, 10_000))!;
  const reads = (w: Awaited<ReturnType<typeof afk>>) => keptReadsOf(`range:${w.product.id}:`);

  it("is read once while nothing it read moves, and again for a landing in the range or a release Verify of its tip", async () => {
    // Another product, in the store alone: the range reads only its landing row.
    const other = { product: await db.createProduct(`other ${Math.random().toString(36).slice(2)}`) };
    const w = await afk();
    const c = w.land("AFK-4 Outside the range");
    const first = await look(w, w.b);
    expect("evidence" in first.value && first.value.evidence.commits.map((x) => x.sha)).toEqual([w.b, w.a]);
    await look(w, w.b);
    expect(reads(w)).toBe(1);
    // A landing at a commit outside the range, or on another product, drops nothing.
    const outside = await db.createLanding({ productId: w.product.id, repoName: "afk", sessionId: "sess-c", ref: "AFK-4", branch: "c", headSha: c, verificationId: "verify-c" });
    await db.updateLanding(outside.id, { state: "landed", landedSha: c });
    const elsewhere = await db.createLanding({ productId: other.product.id, repoName: "afk", sessionId: "sess-o", ref: "AFK-9", branch: "o", headSha: w.b, verificationId: "verify-o" });
    await db.updateLanding(elsewhere.id, { state: "landed", landedSha: w.b });
    await look(w, w.b);
    expect(reads(w)).toBe(1);
    // A landing at one of its commits reads it again.
    const inside = await db.createLanding({ productId: w.product.id, repoName: "afk", sessionId: "sess-b", ref: "AFK-3", branch: "b2", headSha: w.b, verificationId: "verify-b" });
    await db.updateLanding(inside.id, { state: "landed", landedSha: w.b });
    await look(w, w.b);
    expect(reads(w)).toBe(2);
    // A release Verify asked to its tip reads it again.
    expect(await askReleaseReview(w.b)).toMatchObject({ asked: true });
    const reviewed = await look(w, w.b);
    expect(reads(w)).toBe(3);
    expect("evidence" in reviewed.value && reviewed.value.evidence.reviewing).toBe(true);
  });

  it("keeps a read git failed as its words for a minute, then reads it again", async () => {
    const w = await afk();
    const missing = "0".repeat(40);
    const failed = await look(w, missing);
    expect(failed.value).toEqual({ failed: expect.stringMatching(/^reading [0-9a-f]{7}\.\.0000000 failed/) });
    await look(w, missing);
    expect(reads(w)).toBe(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      await look(w, missing);
      expect(reads(w)).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the Security lead's publication", () => {
  /** A product publishing app to a stub mirror through target `public`, with no chain yet. */
  async function publishing() {
    const p = await db.createProduct(`pub ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(p.id, "app");
    const spec: PublishTargetSpec = { kind: "publish", repo: "app", to: "stub://acme/app", branch: "main" };
    await db.putDeliveryTarget(p.id, "public", spec);
    return p;
  }

  it("wakes it once a day on a product with a publish target its chain gates, and not where the role is off", async () => {
    const p = await publishing();
    await db.putDeliveryChain(p.id, "public", { artefact: "app's source", steps: [{ target: "public", gates: [{ gate: "verified" }, { gate: "range" }] }] }, "app", "0".repeat(40));
    const woken: string[] = [];
    const wake = async (productId: string) => {
      if (productId === p.id) woken.push(productId);
      return { ok: true as const, sessionId: "s" };
    };
    const now = Date.now();
    await wakePublications(new Date(now), wake);
    expect(woken).toEqual([]);
    await db.setProductRole(p.id, "security_lead", true);
    await wakePublications(new Date(now), wake);
    await wakePublications(new Date(now + 3_600_000), wake);
    expect(woken).toEqual([p.id]);
    await wakePublications(new Date(now + 25 * 3_600_000), wake);
    expect(woken).toEqual([p.id, p.id]);
  });

  it("wakes nothing for a publish target no chain gates with verified and range, and names the chain it needs (AFK-12702)", async () => {
    const p = await publishing();
    await db.setProductRole(p.id, "security_lead", true);
    const woken: string[] = [];
    const wake = async (productId: string) => {
      if (productId === p.id) woken.push(productId);
      return { ok: true as const, sessionId: "s" };
    };
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      const now = Date.now();
      await wakePublications(new Date(now), wake);
      expect(woken).toEqual([]);
      expect(warn.mock.calls.filter(([, line]) => String(line).startsWith(`${p.slug}:`)).map(([, line]) => line)).toEqual([
        `${p.slug}: the Security lead isn't woken for its publication today, since deliver refuses every publish target: public publishes app to stub://acme/app, and no delivery chain has it as a step, so no verified or range gate holds what it publishes: set_chain a chain whose step public names verified and range first`,
      ]);
      // A step naming neither gates nothing either; once it names verified and range, the next day's wake goes.
      await db.putDeliveryChain(p.id, "public", { artefact: "app's source", steps: [{ target: "public", gates: [{ gate: "window" }] }] }, "app", "0".repeat(40));
      await wakePublications(new Date(now + 25 * 3_600_000), wake);
      expect(woken).toEqual([]);
      await db.putDeliveryChain(p.id, "public", { artefact: "app's source", steps: [{ target: "public", gates: [{ gate: "verified" }, { gate: "range" }] }] }, "app", "0".repeat(40));
      await wakePublications(new Date(now + 50 * 3_600_000), wake);
      expect(woken).toEqual([p.id]);
    } finally {
      warn.mockRestore();
    }
  });
});
