import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TerraformTargetSpec } from "./domain/releases";
import { commitFiles, initRepo } from "./git-objects-testing";

/**
 * Releases by version, read from the store and git (AFK-5513): a product's
 * placed targets make its group; each commit delivered there is a version,
 * with what it carries since the one before, read off main's first parents
 * and the landings on it.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-versions-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = {
  ...(await import("./store/bound/deliveries")),
  ...(await import("./store/bound/landings")),
  ...(await import("./store/bound/products")),
  ...(await import("./store/bound/journeys")),
  ...(await import("./store/bound/todo-writes")),
};
const { bareRepoPath } = await import("./git-remote");
const { mirror } = await import("./delivery/delivery-testing");
const { heldRelease, readNextHold, readVersions, releaseTodosNow, resolveCommit, versionsOpenedNow, versionsSeenBy } = await import("./versions-read");
const chains = await import("./store/bound/chains");
const builds = await import("./store/bound/release-builds");
const { putReleaseHold } = await import("./release-hold");
const { forgetKept } = await import("./releases-kept");

const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");
const BY_HUMAN = { creator: "human" as const };

async function aProduct() {
  const p = await db.createProduct(`versions ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(repo.localPath, { recursive: true });
  // Its commits written in process, dated by the test's own clock, so a clock
  // moved ahead (scripts/clock-skew.mts) moves them too and the read's window
  // finds them; afk's remote reads the checkout's objects (AFK-12664).
  initRepo(repo.localPath);
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  const land = async (file: string, message: string, ref: string | null) => {
    const sha = commitFiles(repo.localPath, { [file]: `${message}\n` }, message);
    if (existsSync(bare)) writeFileSync(path.join(bare, "refs", "heads", "main"), `${sha}\n`);
    else await mirror(bare, repo.localPath);
    if (ref) {
      const l = await db.createLanding({ productId: p.id, repoName: "infra", sessionId: null, ref, branch: "b", headSha: sha });
      await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    }
    return sha;
  };
  for (const [name, rung] of [["stg", "staging"], ["prd", "production"]] as const) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, name, { ...spec, place: { installation: "Acme's", rung, group: "infra" } });
  }
  const deliver = async (target: string, version: string, state: "delivered" | "refused", what: string) => {
    const d = await db.recordEvaluation({ productId: p.id, target, version, changes: [{ kind: "terraform", action: "update", address: "aws_s3_bucket.logs" }] as never, changeText: "", pins: {}, sessionId: null, job: "ops_manager", evidence: [] });
    const at = new Date().toISOString();
    await db.updateDelivery(d.id, { state, what, judgement: state === "refused" ? "the soak hasn't passed" : "allowed", confirmedAt: at, finishedAt: at });
  };
  return { product, land, deliver };
}

describe("Releases by version, read", () => {
  it("lists each delivered commit with what it carries", async () => {
    const { product, land, deliver } = await aProduct();
    const first = await land("aws/main.tf", "The first bucket", null);
    await deliver("stg", first, "delivered", "first to stg");
    await deliver("prd", first, "delivered", "first to prd");

    const a = await db.createTodo(product.id, "A second bucket", BY_HUMAN);
    const b = await db.createTodo(product.id, "Docs for the bucket", BY_HUMAN);
    await land("aws/main.tf", "A second bucket", a.ref);
    const second = await land("README.md", "Docs for the bucket", b.ref);
    await deliver("stg", second, "delivered", "second to stg");
    await deliver("prd", second, "refused", "second to prd");

    const read = (await readVersions(product.id))!;
    expect(read).toMatchObject({ view: "versions", placed: true });
    expect(read.groups.map((g) => [g.name, g.train])).toEqual([["infra", false]]);
    const [newest, older] = read.groups[0].versions;
    expect(newest).toMatchObject({ sha: second, repo: "infra", carries: 2, tone: "refused", stands: "Refused for production: the soak hasn't passed" });
    expect(newest.rungs.staging.state).toBe("done");
    expect(newest.rungs.released.state).toBe("absent");
    expect(older).toMatchObject({ sha: first, tone: "settled", stands: "In production", carries: null });
    // Nothing here is the train's, so anyone who reaches the product sees it all.
    expect(versionsSeenBy(read, { all: null, clients: {}, products: { [product.id]: "viewer" } } as never).groups).toHaveLength(1);

  });

  it("keeps one walk of each repo's main, the newest, however often main moves (AFK-15042)", async () => {
    const { product, land, deliver } = await aProduct();
    const walks = () => [...((globalThis as { __afkVersionsGit?: Map<string, unknown> }).__afkVersionsGit?.keys() ?? [])].filter((k) => k.startsWith("fp:") && k.includes(product.slug));
    const first = await land("aws/main.tf", "The first bucket", null);
    await deliver("stg", first, "delivered", "first to stg");
    for (let i = 0; i < 3; i++) {
      const todo = await db.createTodo(product.id, `Docs, take ${i}`, BY_HUMAN);
      const sha = await land("README.md", `Docs, take ${i}`, todo.ref);
      await deliver("stg", sha, "delivered", `take ${i} to stg`);
      forgetKept();
      const read = (await readVersions(product.id))!;
      // The newest version carries its landing, which only a walk of main as it stands now finds.
      expect(read.groups[0].versions[0]).toMatchObject({ sha, carries: 1 });
    }
    expect(walks()).toHaveLength(1);
  });

  it("says a product whose targets declare no place has no versions", async () => {
    const p = await db.createProduct(`versions ${Math.random().toString(36).slice(2)}`);
    expect(await readVersions(p.id)).toMatchObject({ placed: false, groups: [] });
  });
});

/* AFK-12339: releases, the next release, the todos they carry, and a commit resolved to its release. */
describe("Releases by release, read", () => {
  /** first on both places; second (A, the docs' export, B) on staging alone; third (C) on staging, production waiting on it; then D landed and delivered nowhere. */
  async function aWorld() {
    const w = await aProduct();
    const todo = async (title: string) => db.createTodo(w.product.id, title, BY_HUMAN);
    const [a, b, c, d] = [await todo("A"), await todo("B"), await todo("C"), await todo("D")];
    const first = await w.land("aws/main.tf", "first", null);
    await w.deliver("stg", first, "delivered", "first to stg");
    await w.deliver("prd", first, "delivered", "first to prd");
    const landedA = await w.land("aws/a.tf", "A", a.ref);
    // The lander's own landing of the docs' export is no todo, and no release counts it.
    await w.land("docs/store/x.md", "docs", "afk-docs");
    const second = await w.land("aws/b.tf", "B", b.ref);
    await w.deliver("stg", second, "delivered", "second to stg");
    const third = await w.land("aws/c.tf", "C", c.ref);
    await w.deliver("stg", third, "delivered", "third to stg");
    await db.recordEvaluation({ productId: w.product.id, target: "prd", version: third, changes: [], changeText: "", pins: {}, sessionId: null, job: "ops_manager", evidence: [] });
    const landedD = await w.land("aws/d.tf", "D", d.ref);
    return { ...w, first, second, third, landedA, landedD, refs: { a: a.ref, b: b.ref, c: c.ref, d: d.ref } };
  }

  it("counts each release's todos and the next release's, lists the moving release's todos, and names what production takes with it", async () => {
    forgetKept();
    const w = await aWorld();
    const read = (await readVersions(w.product.id))!;
    const [g] = read.groups;
    expect(g.versions.map((v) => [v.sha, v.carries, v.tone])).toEqual([
      [w.third, 1, "moving"],
      [w.second, 2, "settled"],
      [w.first, null, "settled"],
    ]);
    expect(g.next).toEqual({ key: "next:infra", carries: 1, build: null });
    expect(g.todos).toEqual({ key: `infra@${w.third}`, todos: [{ ref: w.refs.c, title: "C", kind: null, sha: w.third, landedAt: expect.any(String) }] });
    expect(g.versions[0].alsoTakes).toEqual({ production: [{ key: `infra@${w.second}`, sha: w.second, carries: 2 }] });
  });

  it("keeps the list's bytes flat as the next release's todos grow", async () => {
    forgetKept();
    const w = await aWorld();
    const bytes = async () => JSON.stringify(await readVersions(w.product.id)).length;
    const before = await bytes();
    // Ten more todos land in one commit of main, after the newest release.
    const sha = await w.land("aws/n.tf", "N", null);
    for (let i = 0; i < 10; i++) {
      const l = await db.createLanding({ productId: w.product.id, repoName: "infra", sessionId: null, ref: (await db.createTodo(w.product.id, `N${i}`, BY_HUMAN)).ref, branch: "b", headSha: sha });
      await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    }
    // The next release's count goes from 1 to 11: one more digit, and nothing else.
    expect((await bytes()) - before).toBe(1);
  });

  it("lists a todo that two groups' moving releases carry once in each, with the commit that carried it there", async () => {
    forgetKept();
    const w = await aProduct();
    for (const [name, rung] of [["stg2", "staging"], ["prd2", "production"]] as const) {
      const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${w.product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
      await db.putDeliveryTarget(w.product.id, name, { ...spec, place: { installation: "Acme's", rung, group: "other" } });
    }
    const first = await w.land("aws/main.tf", "first", null);
    for (const t of ["stg", "stg2"]) await w.deliver(t, first, "delivered", "first");
    const a = await db.createTodo(w.product.id, "A", BY_HUMAN);
    const second = await w.land("aws/a.tf", "A", a.ref);
    for (const t of ["stg", "stg2"]) await w.deliver(t, second, "delivered", "second");
    const read = (await readVersions(w.product.id))!;
    const listed = read.groups.map((g) => [g.name, g.todos?.todos.map((t) => [t.ref, t.sha])]).sort();
    expect(listed).toEqual([
      ["infra", [[a.ref, second]]],
      ["other", [[a.ref, second]]],
    ]);
  });

  it("answers any release's todos, and the next release's, from the kept list, and none for a key it doesn't hold", async () => {
    forgetKept();
    const w = await aWorld();
    expect(await releaseTodosNow(w.product.id, `infra@${w.second}`)).toMatchObject({ view: "todos", train: false, todos: [{ ref: w.refs.b, sha: w.second }, { ref: w.refs.a, sha: w.landedA }] });
    expect(await releaseTodosNow(w.product.id, "next:infra")).toMatchObject({ todos: [{ ref: w.refs.d, sha: w.landedD }] });
    expect(await releaseTodosNow(w.product.id, "infra@nothing")).toBeNull();
  });

  it("resolves a release's commit, a landing between two releases with its todo marked, and one newer than the newest release, to the release that carries it", async () => {
    forgetKept();
    const w = await aWorld();
    const opened = async (commit: string) => ((await versionsOpenedNow(w.product.id, commit)) as { opened?: unknown } | null)?.opened ?? null;
    expect(await opened(w.third.slice(0, 7))).toEqual({ group: "infra", key: `infra@${w.third}`, marked: null, todos: [expect.objectContaining({ ref: w.refs.c })] });
    expect(await opened(w.landedA)).toMatchObject({ key: `infra@${w.second}`, marked: { ref: w.refs.a, sha: w.landedA }, todos: [{ ref: w.refs.b }, { ref: w.refs.a }] });
    expect(await opened(w.landedD)).toMatchObject({ key: "next:infra", marked: { ref: w.refs.d }, todos: [{ ref: w.refs.d }] });
    // The oldest release opens itself, and a commit of nothing of the product's is not found.
    expect(await opened(w.first)).toMatchObject({ key: `infra@${w.first}` });
    expect(await opened("f".repeat(40))).toBeNull();
    expect(await versionsOpenedNow(w.product.id, "not-a-commit")).toBeNull();
  });

  it("names a release staging holds while afk soaks it again after a spell crossed its targets, and the plain hold otherwise (AFK-12235)", () => {
    const release = { key: `infra@${"a".repeat(40)}`, sha: "a".repeat(40) };
    expect(heldRelease({ soak: { state: "again", from: "2026-11-29T13:00:00.000Z" } }, release)).toEqual({ kind: "soaking-again", ...release, from: "2026-11-29T13:00:00.000Z" });
    expect(heldRelease({}, release)).toEqual({ kind: "holds", ...release });
    // A crossing after the re-soak frees staging, so no hold names it; were one read, it holds plainly.
    expect(heldRelease({ soak: { state: "crossed-again", from: "2026-11-29T13:00:00.000Z" } }, release)).toEqual({ kind: "holds", ...release });
  });

  it("resolves a delivery's own version to the release it carried", () => {
    const held = {
      groups: [{ name: "afk", versions: [{ key: `afk@${"a".repeat(40)}`, repo: "afk", sha: "a".repeat(40) }] }],
      deliveries: [{ id: "d1", version: "1".repeat(40), key: `afk@${"a".repeat(40)}` }],
      mains: new Map([["afk", ["a".repeat(40)]]]),
      carried: new Map(),
    };
    expect(resolveCommit(held, "1111111")).toEqual({ group: "afk", key: `afk@${"a".repeat(40)}`, marked: null });
    expect(resolveCommit(held, "2222222")).toBeNull();
  });

  it("on a hub, carries the train's newest build with why it failed, and what keeps staging from taking it, from staging's own hold, then the release hold", async () => {
    forgetKept();
    const w = await aProduct();
    process.env.AFK_HUB = "1";
    process.env.AFK_RELEASE_TARGET = `${w.product.slug}/prd`;
    try {
      await chains.putDeliveryChain(w.product.id, "infra", { artefact: "infra", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [] }] }, "infra", "0".repeat(40));
      const first = await w.land("aws/main.tf", "first", null);
      // A delivery to staging under way, with nothing delivered there before it.
      const running = await db.recordEvaluation({ productId: w.product.id, target: "stg", version: first, changes: [], changeText: "", pins: {}, sessionId: null, job: "ops_manager", evidence: [] });
      await db.updateDelivery(running.id, { state: "running", confirmedAt: new Date().toISOString() });
      expect(await readNextHold(w.product.id)).toEqual({ kind: "running" });
      await db.updateDelivery(running.id, { state: "delivered", finishedAt: new Date().toISOString() });
      await w.deliver("prd", first, "delivered", "first to prd");
      const second = await w.land("aws/b.tf", "second", null);
      const built = await builds.startReleaseBuild({ productId: w.product.id, sha: second, cellId: "cell-1" });
      await builds.finishReleaseBuild(built.id, { state: "built" });
      const failed = await builds.startReleaseBuild({ productId: w.product.id, sha: "e".repeat(40), cellId: "cell-1" });
      await builds.finishReleaseBuild(failed.id, { state: "failed", output: "\nthe hub image's build exited 1\nmore" });
      // Production took staging's candidate: nothing holds staging.
      expect(await readNextHold(w.product.id)).toBeNull();
      await w.deliver("stg", second, "delivered", "second to stg");
      await w.deliver("prd", second, "refused", "second to prd");
      const g = (await readVersions(w.product.id))!.groups[0];
      expect(g).toMatchObject({ train: true, next: { key: "next:infra", build: { sha: "e".repeat(40), state: "failed", why: "the hub image's build exited 1" } } });
      expect(await readNextHold(w.product.id)).toEqual({ kind: "holds", key: `infra@${second}`, sha: second });
      await w.deliver("prd", second, "delivered", "second to prd");
      await putReleaseHold(w.product.id, { until: { kind: "time", at: new Date(Date.now() + 3_600_000).toISOString() }, why: "The cells move to a new pool first.", setAt: new Date().toISOString(), setBy: null });
      expect(await readNextHold(w.product.id)).toEqual({ kind: "release-hold", why: "The cells move to a new pool first." });
    } finally {
      delete process.env.AFK_HUB;
      delete process.env.AFK_RELEASE_TARGET;
    }
  });
});
