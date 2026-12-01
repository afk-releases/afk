import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DocMeta } from "../domain/documents";
import { branchTip, commitFiles, initRepo, writeCommit } from "../git-objects-testing";

/**
 * A hub delivery's store lines (AFK-2607): the afk commit each release runs,
 * as `<hub>/release.json#commit` names it, read against the store steps'
 * AFK-2024 marks in afk's own git. Forward, a release adding a step whose
 * `oldest` the running release lacks breaks that release for the roll; back,
 * a release lacking the `oldest` of a step the store has run, from any
 * release the hub delivered, breaks the hub until it moves forward again.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-store-steps-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { evaluateDelivery } = await import("./deliver");
const { STORE_STEPS, contractingSteps, storeSteps } = await import("./store-steps");

const DO = { sessionId: "sess-do", job: "do" };
const POLICY = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-11-01T00:00:00.000Z" }) as unknown as DocMeta,
  getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: hub by do\n```\n" }),
};

const BASE = `${STORE_STEPS}/20261020000000_base.sql`;
const STOP = `${STORE_STEPS}/20261028073757_rank-stop.sql`;
const DROP = `${STORE_STEPS}/20261030000356_todos-rank-drop.sql`;

/** The checkout's mirror on afk's remote, reading the checkout's objects in place, as the lander keeps it. */
async function mirror(bare: string, checkout: string): Promise<void> {
  initRepo(bare, { bare: true, alternates: path.join(checkout, ".git", "objects") });
  writeFileSync(path.join(bare, "refs", "heads", "main"), `${branchTip(path.join(checkout, ".git"))}\n`);
  await prepareBare(bare, checkout);
}

/**
 * afk with three releases: a0 holds the base step, a1 adds the step that
 * stops reading `todos.rank`, and a2 drops it, marked with a1's step as its
 * `oldest`. afk-deploy's d0, d1 and d2 each name one in hub/release.json, and
 * a hub target installs them.
 */
async function world() {
  const p = await db.createProduct(`store ${Math.random().toString(36).slice(2)}`);
  const afk = await db.createProductRepo(p.id, "afk");
  const deploy = await db.createProductRepo(p.id, "afk-deploy");
  initRepo(afk.localPath);
  const a0 = commitFiles(afk.localPath, { [BASE]: "CREATE TABLE todos (rank int);\n" }, "a0");
  const a1 = commitFiles(afk.localPath, { [STOP]: "SELECT 1;\n" }, "a1");
  const a2 = commitFiles(afk.localPath, { [DROP]: "-- contracts: 20261028073757 every reader of todos.rank is gone\nALTER TABLE todos DROP COLUMN rank;\n" }, "a2");
  // afk-deploy by git itself, so the install scripts keep their mode.
  const git = (...args: string[]) => execFileSync("git", args, { cwd: deploy.localPath, encoding: "utf8" }).trim();
  mkdirSync(deploy.localPath, { recursive: true });
  git("init", "-q", "-b", "main");
  const release = (commit: string) => JSON.stringify({ commit, cell: "example", images: [], chart: null });
  const commit = (json: string, message: string) => {
    writeFileSync(path.join(deploy.localPath, "hub/release.json"), json);
    git("add", "-A");
    git("-c", "user.name=session", "-c", "user.email=s@afk.invalid", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  // The scripts change nothing, so the evaluation is its evidence alone.
  for (const dir of ["deploy/hub", "deploy/cell", "hub"]) mkdirSync(path.join(deploy.localPath, dir), { recursive: true });
  for (const script of ["deploy/hub/install.sh", "deploy/cell/install.sh"]) writeFileSync(path.join(deploy.localPath, script), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const d0 = commit(release(a0), "d0");
  const d1 = commit(release(a1), "d1");
  const d2 = commit(release(a2), "d2");
  const unpinned = commit("{}", "no commit");
  const product = (await db.getProduct(p.id))!;
  await mirror(bareRepoPath(product.slug, "afk"), afk.localPath);
  await prepareBare(bareRepoPath(product.slug, "afk-deploy"), deploy.localPath);
  const cred = path.join(sandbox.home, `cred-${p.id}.json`);
  writeFileSync(cred, JSON.stringify({ kubeconfig: "apiVersion: v1\nkind: Config\n" }));
  const kubectl = path.join(sandbox.home, "kubectl");
  writeFileSync(kubectl, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("AFK_KUBECTL", kubectl);
  await db.putDeliveryTarget(product.id, "hub", { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "afk-example", credential: cred, health: null });
  let minute = 0;
  /** The hub's record: each version delivered in turn. */
  const delivered = async (...versions: string[]) => {
    for (const version of versions) {
      const d = await db.recordEvaluation({ productId: product.id, target: "hub", version, changes: [], changeText: "", pins: {}, sessionId: null, job: "do" });
      await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date(Date.UTC(2026, 10, 1, 0, ++minute)).toISOString() });
    }
  };
  const store = async (version: string) => (await evaluateDelivery(product, "hub", version, DO, POLICY)).evidence.filter((e) => e.key.startsWith("store"));
  return { product, afkGit: bareRepoPath(product.slug, "afk"), afkCheckout: afk.localPath, a: [a0, a1, a2], d: [d0, d1, d2], unpinned, delivered, store };
}

describe("a hub delivery's evaluation says where its release is too old for the store", () => {
  it("forward: names the running release that breaks for the roll, and no more", { timeout: 60_000 }, async () => {
    const w = await world();
    await w.delivered(w.d[0]);
    const lines = await w.store(w.d[2]);
    expect(lines.map((l) => [l.key, l.met, l.informs])).toEqual([["store", true, true], ["store:roll", false, true]]);
    expect(lines[1].label).toBe(`afk ${w.a[0].slice(0, 7)}, which hub runs, is too old for 1 step afk ${w.a[2].slice(0, 7)} adds, so its pods break for the length of the roll, and once it has run, ${w.a[0].slice(0, 7)} is no rollback for hub`);
    expect(lines[1].detail).toEqual([`20261030000356_todos-rank-drop contracts what releases before 20261028073757 read or write (every reader of todos.rank is gone), and afk ${w.a[0].slice(0, 7)} lacks 20261028073757`]);
  });

  it("forward from a release that carries the step's oldest: met, with no roll line", { timeout: 60_000 }, async () => {
    const w = await world();
    await w.delivered(w.d[0], w.d[1]);
    expect((await w.store(w.d[2])).map((l) => [l.key, l.met, l.label])).toEqual([["store", true, `afk ${w.a[2].slice(0, 7)} runs on every step hub's store has run, by the marks of the 2 afk releases it delivered`]]);
  });

  it("back: a release lacking a step's oldest breaks the hub, and one carrying it doesn't", { timeout: 60_000 }, async () => {
    const w = await world();
    await w.delivered(w.d[0], w.d[1], w.d[2]);
    const [line] = await w.store(w.d[0]);
    expect(line).toMatchObject({ key: "store", met: false, informs: true, label: `afk ${w.a[0].slice(0, 7)} is too old for hub's store: 1 step it has run contracts what afk ${w.a[0].slice(0, 7)} still reads or writes, so hub breaks until it moves forward again` });
    expect(line.detail).toEqual([`20261030000356_todos-rank-drop contracts what releases before 20261028073757 read or write (every reader of todos.rank is gone), and afk ${w.a[0].slice(0, 7)} lacks 20261028073757`]);
    expect((await w.store(w.d[1])).map((l) => [l.key, l.met])).toEqual([["store", true]]);
  });

  it("back past a rollback: the store keeps the steps of every release the hub delivered, not only the one it runs", { timeout: 60_000 }, async () => {
    const w = await world();
    await w.delivered(w.d[0], w.d[2], w.d[1]);
    expect((await w.store(w.d[0])).map((l) => [l.key, l.met])).toEqual([["store", false]]);
  });

  it("reads a release.json naming no afk commit as unread, failing closed", { timeout: 60_000 }, async () => {
    const w = await world();
    await w.delivered(w.d[1]);
    expect(await w.store(w.unpinned)).toEqual([expect.objectContaining({ key: "store", met: false, detail: [`hub/release.json at ${w.unpinned.slice(0, 7)} names no afk commit`] })]);
  });

  it("says nothing of a target that is no hub", { timeout: 60_000 }, async () => {
    const w = await world();
    await db.putDeliveryTarget(w.product.id, "hub", { kind: "helm", repo: "afk-deploy", script: "deploy/cell/install.sh fixture", context: "afk-example", credential: null, health: null });
    expect(await w.store(w.d[2])).toEqual([]);
  });
});

describe("the store's steps against a release, read by git", () => {
  it("takes the steps the store has run from the release heads no other one descends from", { timeout: 60_000 }, async () => {
    const w = await world();
    const [a0, a1, a2] = w.a;
    // A release off a1 that never carried the drop: with a2, two heads.
    const side = writeCommit(path.join(w.afkCheckout, ".git"), { files: { [`${STORE_STEPS}/20261101000000_side.sql`]: "SELECT 1;\n" }, message: "side\n", parent: a1 });
    expect(await storeSteps(w.afkGit, a1, a1, [a0, a2, side])).toMatchObject({ ran: 4, roll: [], after: [] });
    expect((await storeSteps(w.afkGit, a0, a1, [a0, a2, side])).after!.map((s) => s.step)).toEqual(["20261030000356_todos-rank-drop"]);
    expect(await storeSteps(w.afkGit, a0, null, [])).toEqual({ to: a0, from: null, ran: 0, roll: [], after: [] });
  });

  it("reads a build's contracting steps as afk's prepare does, naming each by its file (AFK-9441)", { timeout: 60_000 }, async () => {
    const w = await world();
    const [a0, a1, a2] = w.a;
    expect((await contractingSteps(w.afkGit, a0, a2, [a0])).map((s) => s.file)).toEqual([DROP]);
    expect(await contractingSteps(w.afkGit, a0, a2, [a1])).toEqual([]);
    expect(await contractingSteps(w.afkGit, "0".repeat(40), a2, [a1])).toEqual([{ file: `${STORE_STEPS} past 0000000`, step: "the steps past 0000000", oldest: "unread", why: "" }]);
  });
});
