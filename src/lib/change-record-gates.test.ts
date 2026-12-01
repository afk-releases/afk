import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "./domain/releases";

/**
 * The record of changes carries what the `verified` and `range` gates read
 * (AFK-4182), on real git: for each delivery, the commits the record joins
 * to it are exactly the ranges `judgeChain` judged it by, in an ordinary
 * delivery, a rollback, a pin moved sideways and a pin that can't be read
 * where the range starts, and what the gate couldn't read the record says
 * unread.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-change-record-gates-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { monthWindow } = await import("./audit");
const { changeRecord } = await import("./change-record");
const { judgeChain } = await import("./delivery/chain");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const TAKEN = { name: "Admin", as: "Admin", source: "the hub's chart" };
const GIT_HEAVY_BOUND = 45_000;

const nextMonth = (now = new Date()) => monthWindow(`${now.getUTCFullYear() + (now.getUTCMonth() === 11 ? 1 : 0)}-${String(((now.getUTCMonth() + 1) % 12) + 1).padStart(2, "0")}`);

/**
 * An app, and a deploy repo whose afk.commit pins it, with a hub chain gated
 * on verified and range from d0, which pins a0. Every commit after those
 * lands as a change, so the record lists whichever a delivery carried.
 */
async function world() {
  const p = await db.createProduct(`carried ${Math.random().toString(36).slice(2)}`);
  const app = await db.createProductRepo(p.id, "app");
  const deploy = await db.createProductRepo(p.id, "deploy");
  for (const r of [app, deploy]) {
    mkdirSync(r.localPath, { recursive: true });
    git(r.localPath, "init", "-q", "-b", "main");
  }
  const product = (await db.getProduct(p.id))!;
  const cwds = { app: app.localPath, deploy: deploy.localPath };
  const bares = { app: bareRepoPath(product.slug, "app"), deploy: bareRepoPath(product.slug, "deploy") };
  const write = (repo: "app" | "deploy", file: string, text: string, message: string) => {
    writeFileSync(path.join(cwds[repo], file), text);
    git(cwds[repo], "add", file);
    git(cwds[repo], ...AUTHOR, "commit", "-qm", message);
    return git(cwds[repo], "rev-parse", "HEAD");
  };
  const a0 = write("app", "install.sh", "#!/bin/sh\n", "The install script");
  await prepareBare(bares.app, app.localPath);
  const d0 = write("deploy", "afk.commit", `${a0}\n`, "Pin the app");
  await prepareBare(bares.deploy, deploy.localPath);
  const hub: HelmTargetSpec = { kind: "helm", repo: "deploy", script: "install.sh hub", context: "nowhere", credential: null, health: null, source: { repo: "app", pin: "afk.commit" } };
  await db.putDeliveryTarget(product.id, "hub", hub);
  await db.putDeliveryChain(product.id, "hub", { artefact: "hub", steps: [{ target: "hub", gates: [{ gate: "verified" }, { gate: "range" }] }] }, "deploy", d0);
  const target = (await db.getDeliveryTarget(product.id, "hub"))!;
  let n = 0;

  /** A commit on a repo's main, or on a side branch off `from`, fetched to the bare copy and landed as a change. */
  const land = async (repo: "app" | "deploy", file: string, text: string, opts: { side?: string } = {}) => {
    vi.setSystemTime(Date.now() + 60_000);
    if (opts.side) git(cwds[repo], "checkout", "-q", "-b", `side-${++n}`, opts.side);
    const sha = write(repo, file, text, `Change ${++n}`);
    if (opts.side) {
      git(bares[repo], "fetch", "-q", cwds[repo], `+HEAD:refs/heads/side-${n}`);
      git(cwds[repo], "checkout", "-q", "main");
    } else git(bares[repo], "fetch", "-q", cwds[repo], "+main:main");
    const l = await db.createLanding({ productId: product.id, repoName: repo, sessionId: "do", ref: `AFK-${9000 + n}`, branch: "b", headSha: sha });
    await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    return sha;
  };

  /** A delivery of `version` to the hub, asked a second after the last and finished at `at`. */
  const deliver = async (version: string, at: string) => {
    vi.setSystemTime(Date.now() + 1_000);
    const d = await db.recordEvaluation({ productId: product.id, target: "hub", version, changes: [], changeText: "", pins: {}, sessionId: "ops", job: "ops_manager" });
    await db.updateDelivery(d.id, { state: "delivered", finishedAt: at, confirmedAt: at });
    return d.id;
  };

  /**
   * Delivers `version` next month, with the hub's last delivery this month,
   * and answers what the gates judged it by, every commit of each range, and
   * what the record of next month joined to it.
   */
  const compare = async (version: string) => {
    const judged = (await judgeChain({ product, target, version, prior: await db.lastDelivered(product.id, "hub"), schedule: null, git: bares.deploy }))!;
    const later = nextMonth();
    const id = await deliver(version, new Date(Date.parse(later.since) + 86_400_000).toISOString());
    const record = await changeRecord(product, later, TAKEN);
    const gate = new Set(judged.ranges.flatMap((r) => r.shas));
    const carried = new Set(record.changes.filter((c) => c.deliveries.some((d) => d.id === id)).map((c) => c.landing.landedSha));
    return { gate, carried, judged, record, id };
  };
  const thisMonth = () => new Date(Date.now() - 3_600_000).toISOString();

  /** `n` deliveries asked of the hub and never delivered, each a second after the last: rows that push older ones out of its newest 100. */
  const ask = async (version: string, n: number) => {
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(Date.now() + 1_000);
      await db.recordEvaluation({ productId: product.id, target: "hub", version, changes: [], changeText: "", pins: {}, sessionId: "ops", job: "ops_manager" });
    }
  };
  return { product, a0, d0, land, deliver, compare, thisMonth, ask };
}

describe("what the record of changes says a delivery carried", () => {
  // Noon on the 15th of this month, so this month's deliveries and next month's never straddle a month's end.
  beforeEach(() => {
    const now = new Date();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 15, 12) });
  });
  afterEach(() => vi.useRealTimers());

  it("is the gates' range in an ordinary delivery: both repos since what the target ran", async () => {
    const w = await world();
    await w.deliver(w.d0, w.thisMonth());
    const a1 = await w.land("app", "install.sh", "#!/bin/sh\none\n");
    const d1 = await w.land("deploy", "afk.commit", `${a1}\n`);
    const { gate, carried, record } = await w.compare(d1);
    expect([...gate].sort()).toEqual([a1, d1].sort());
    expect(carried).toEqual(gate);
    expect(record.unread).toEqual([]);
  }, GIT_HEAVY_BOUND);

  it("is the gates' range in a rollback to a version the target never ran: from the chain's baseline, not what it ran", async () => {
    const w = await world();
    const a1 = await w.land("app", "install.sh", "#!/bin/sh\none\n");
    const d1 = await w.land("deploy", "afk.commit", `${a1}\n`);
    const a2 = await w.land("app", "install.sh", "#!/bin/sh\ntwo\n");
    const d2 = await w.land("deploy", "afk.commit", `${a2}\n`);
    await w.deliver(d2, w.thisMonth());
    const { gate, carried, judged } = await w.compare(d1);
    expect(judged.evidence.find((e) => e.key === "rollback")).toBeDefined();
    expect([...gate].sort()).toEqual([a1, d1].sort());
    expect(carried).toEqual(gate);
  }, GIT_HEAVY_BOUND);

  it("carries nothing in a rollback to a version the target ran before, which the gates read no range for", async () => {
    const w = await world();
    const a1 = await w.land("app", "install.sh", "#!/bin/sh\none\n");
    const d1 = await w.land("deploy", "afk.commit", `${a1}\n`);
    const d2 = await w.land("deploy", "notes.txt", "two\n");
    await w.deliver(d1, new Date(Date.now() - 7_200_000).toISOString());
    await w.deliver(d2, w.thisMonth());
    const { gate, carried, record } = await w.compare(d1);
    expect(gate.size).toBe(0);
    expect(carried.size).toBe(0);
    expect(record.unread).toEqual([]);
  }, GIT_HEAVY_BOUND);

  it("carries nothing in a rollback the target ran before, once more than 100 deliveries asked since push the earlier one past the newest 100", async () => {
    const w = await world();
    const a1 = await w.land("app", "install.sh", "#!/bin/sh\none\n");
    const d1 = await w.land("deploy", "afk.commit", `${a1}\n`);
    const d2 = await w.land("deploy", "notes.txt", "two\n");
    await w.deliver(d1, new Date(Date.now() - 7_200_000).toISOString());
    await w.deliver(d2, w.thisMonth());
    const { gate, carried, id } = await w.compare(d1);
    expect(gate.size).toBe(0);
    expect(carried.size).toBe(0);
    // The month after's deliveries, asked before the record is read again.
    await w.ask(d2, 101);
    const again = await changeRecord(w.product, nextMonth(), TAKEN);
    expect(again.changes.filter((c) => c.deliveries.some((d) => d.id === id))).toEqual([]);
  }, GIT_HEAVY_BOUND);

  // Until AFK-8983 the gate read the newest 100 deliveries, so an earlier delivery past them read as never run, and the
  // record carried the baseline's range. The gate now asks for the target's delivery of the version, however far back.
  it("carries nothing in a rollback the target ran before, where more than 100 deliveries came between when the gate judged it", async () => {
    const w = await world();
    const a1 = await w.land("app", "install.sh", "#!/bin/sh\none\n");
    const d1 = await w.land("deploy", "afk.commit", `${a1}\n`);
    const d2 = await w.land("deploy", "notes.txt", "two\n");
    await w.deliver(d1, new Date(Date.now() - 7_200_000).toISOString());
    await w.ask(d2, 100);
    await w.deliver(d2, w.thisMonth());
    const { gate, carried, judged } = await w.compare(d1);
    expect(judged.evidence.find((e) => e.key === "rollback")?.label).toMatch(/which hub ran before/);
    expect(gate.size).toBe(0);
    expect(carried.size).toBe(0);
  }, GIT_HEAVY_BOUND);

  it("is the gates' range where a pin moves sideways: its own repo's commits, and the gate's why for the pin unread", async () => {
    const w = await world();
    const a1 = await w.land("app", "install.sh", "#!/bin/sh\none\n");
    const d1 = await w.land("deploy", "afk.commit", `${a1}\n`);
    await w.deliver(d1, w.thisMonth());
    // A commit off a0, so after neither a1 nor before it.
    const s1 = await w.land("app", "install.sh", "#!/bin/sh\naside\n", { side: w.a0 });
    const d2 = await w.land("deploy", "afk.commit", `${s1}\n`);
    const { gate, carried, record } = await w.compare(d2);
    expect([...gate]).toEqual([d2]);
    expect(carried).toEqual(gate);
    expect(record.unread).toEqual([expect.stringMatching(/^hub at [0-9a-f]{7}: afk\.commit moves app from .* which isn't after it, so its range can't be read$/)]);
  }, GIT_HEAVY_BOUND);

  it("is the gates' range where the pin can't be read at the range's start: never the source repo's whole history", async () => {
    const w = await world();
    const d1 = await w.land("deploy", "afk.commit", "not a commit\n");
    await w.deliver(d1, w.thisMonth());
    const a1 = await w.land("app", "install.sh", "#!/bin/sh\none\n");
    const d2 = await w.land("deploy", "afk.commit", `${a1}\n`);
    const { gate, carried, record } = await w.compare(d2);
    expect([...gate]).toEqual([d2]);
    expect(carried).toEqual(gate);
    expect(record.unread).toEqual([expect.stringMatching(/^hub at [0-9a-f]{7}: afk\.commit at [0-9a-f]{7} names no commit of app, so where its range starts can't be read$/)]);
  }, GIT_HEAVY_BOUND);
});
