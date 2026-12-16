import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What a delivery keeps on afk-home (AFK-4765): a helm evaluation's checkout
 * holds the version's tree and none of another branch's objects while it
 * runs, and nothing of it stays once the call ends; a checkout that fails
 * part-way leaves nothing; and the leader's takeover clears what earlier
 * deliveries left, but not a directory made after it.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-checkout-room-"));
  process.env.AFK_HOME = home;
  return { home };
});

// A root of this file's own (AFK-5741): the suite's other files share the
// test root, and a takeover there moves deliveries/ aside mid-checkout.
vi.mock("../repo-path", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  IMAGES_ROOT: require("node:path").join(sandbox.home, "images"),
}));

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { clearDeliveryWork, confirmDelivery, contextFor, endContext, evaluateDelivery } = await import("./deliver");
const { helmTarget } = await import("./helm");
const { treeCheckout } = await import("../agent-images/build");
const { changeText } = await import("./change-set");
const { IMAGES_ROOT } = await import("../repo-path");

const DELIVERIES = path.join(IMAGES_ROOT, "deliveries");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=session", ...args], { cwd, encoding: "utf8" }).trim();

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Every file under `dir`, with its size. */
function files(dir: string): { file: string; size: number }[] {
  const out = execFileSync("find", [dir, "-type", "f", "-printf", "%s %p\\n"], { cwd: dir, encoding: "utf8" }).trim();
  return out ? out.split("\n").map((l) => ({ size: Number(l.split(" ")[0]), file: l.slice(l.indexOf(" ") + 1) })) : [];
}

/** fixture-deploy, whose main holds a script that records what lies under deliveries/ while it runs, and whose other branch holds a 5 MB blob. */
async function world() {
  const p = await db.createProduct(`checkout room ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "fixture-deploy");
  const state = mkdtempSync(path.join(sandbox.home, "state-"));
  mkdirSync(path.join(repo.localPath, "deploy"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(
    path.join(repo.localPath, "deploy/install.sh"),
    `#!/bin/sh\nfind "${path.join(DELIVERIES, p.slug)}" -type f -printf '%s %p\\n' > "${state}/during-$AFK_DELIVERY_MODE"\nexit 0\n`,
    { mode: 0o755 },
  );
  git(repo.localPath, "add", ".");
  git(repo.localPath, "commit", "-qm", "install");
  const version = git(repo.localPath, "rev-parse", "HEAD");
  git(repo.localPath, "checkout", "-q", "-b", "s/AFK-1/core");
  writeFileSync(path.join(repo.localPath, "core"), randomBytes(5 * 1024 * 1024));
  git(repo.localPath, "add", ".");
  git(repo.localPath, "commit", "-qm", "a core");
  git(repo.localPath, "checkout", "-q", "main");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "fixture-deploy");
  await prepareBare(bare, repo.localPath);
  git(bare, "fetch", "-q", repo.localPath, "+refs/heads/*:refs/heads/*");
  expect(git(bare, "branch", "--list", "s/AFK-1/core")).toContain("s/AFK-1/core");
  const credential = path.join(state, "kube.json");
  writeFileSync(credential, JSON.stringify({ kubeconfig: "apiVersion: v1\nkind: Config\n" }));
  const kubectl = path.join(state, "kubectl");
  writeFileSync(kubectl, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("AFK_KUBECTL", kubectl);
  const target = await db.putDeliveryTarget(product.id, "bundle", { kind: "helm", repo: "fixture-deploy", script: "deploy/install.sh", context: "fixture", credential, health: null });
  return { product, target, version, state, repo };
}

describe("a delivery's checkout (AFK-4765)", () => {
  it("holds the version's tree and no other branch's objects while it runs, and nothing once the call ends", async () => {
    const w = await world();
    const ctx = await contextFor(w.product, w.target, w.version, []);
    try {
      await helmTarget.evaluate(ctx);
    } finally {
      await endContext(ctx);
    }
    const during = readFileSync(path.join(w.state, "during-diff"), "utf8").trim().split("\n");
    expect(during.some((l) => l.endsWith("/deploy/install.sh"))).toBe(true);
    expect(during.some((l) => /\/objects\/(pack\/|[0-9a-f]{2}\/)/.test(l))).toBe(false);
    expect(during.some((l) => l.endsWith("/core"))).toBe(false);
    const bytes = during.reduce((n, l) => n + Number(l.split(" ")[0]), 0);
    expect(bytes).toBeLessThan(1024 * 1024);
    expect(files(path.join(DELIVERIES, w.product.slug))).toEqual([]);
  });

  it("leaves nothing behind when it fails part-way", async () => {
    const w = await world();
    const into = path.join(DELIVERIES, w.product.slug, "bundle", "call-x", "fixture-deploy");
    await expect(treeCheckout(w.product, w.repo, "0".repeat(40), into)).rejects.toThrow(/git checkout failed/);
    expect(existsSync(into)).toBe(false);
    expect(files(path.join(DELIVERIES, w.product.slug))).toEqual([]);
  });
});

describe("a confirmed delivery's directory (AFK-5809)", () => {
  it("is there until execute and verify end, and gone once the call ends", async () => {
    // Stand-ins for the adapter: no checkout, no git, no kubectl. Execute waits as a checkout does, then reads its directory.
    const p = await db.createProduct(`confirm room ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(p.id, "fixture-deploy");
    const product = (await db.getProduct(p.id))!;
    await db.putDeliveryTarget(product.id, "bundle", { kind: "helm", repo: "fixture-deploy", script: "deploy/install.sh", context: "fixture", credential: "unused", health: null });
    const item = { adapter: "workload" as const, what: "release bundle", where: "fixture", from: "0.1", to: "0.2" };
    const seen: { executing?: boolean; verifying?: boolean } = {};
    const stand = [
      vi.spyOn(helmTarget, "evaluate").mockImplementation(async () => ({ items: [item], pins: {} })),
      vi.spyOn(helmTarget, "execute").mockImplementation(async (ctx) => {
        await new Promise((r) => setTimeout(r, 300));
        seen.executing = existsSync(ctx.work);
      }),
      vi.spyOn(helmTarget, "verify").mockImplementation(async (ctx) => {
        seen.verifying = existsSync(ctx.work);
      }),
    ];
    try {
      const d = await db.recordEvaluation({ productId: product.id, target: "bundle", version: "a".repeat(40), changes: [item], changeText: changeText([item]), pins: {}, sessionId: "sess-do", job: "do" });
      const world = {
        opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as never,
        getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: bundle by do\n```\n" }) as never,
      };
      const out = await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "the bundle" }, { sessionId: "sess-do", job: "do" }, undefined, { world });
      expect(out.state).toBe("delivered");
      // Before AFK-5809 the call's own finally deleted its directory as execute began (bc9c19cd's `spawn git ENOENT`).
      expect(seen).toEqual({ executing: true, verifying: true });
      expect(existsSync(path.join(DELIVERIES, product.slug))).toBe(true);
      expect(readdirSync(path.join(DELIVERIES, product.slug, "bundle"))).toEqual([]);
    } finally {
      for (const s of stand) s.mockRestore();
    }
  });
});

describe("the leader's takeover (AFK-4765)", () => {
  it("removes what earlier deliveries left, and leaves a directory made after it", async () => {
    // A root of its own, apart from the one the checkouts above use.
    const root = mkdtempSync(path.join(sandbox.home, "images-"));
    const deliveries = path.join(root, "deliveries");
    const old = path.join(deliveries, "fixture", "hub-bundle", "source-afk", "objects", "pack");
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, "tmp_pack_abc"), randomBytes(1024));
    mkdirSync(path.join(root, ".removing-deliveries-cut-short"));
    const { deleting } = await clearDeliveryWork(root);
    // A delivery resumed by the same takeover makes its own directory at once.
    const fresh = path.join(deliveries, "fixture", "hub-bundle", "call-new");
    mkdirSync(fresh, { recursive: true });
    writeFileSync(path.join(fresh, "kept"), "");
    await deleting;
    expect(existsSync(path.join(fresh, "kept"))).toBe(true);
    expect(existsSync(path.join(deliveries, "fixture", "hub-bundle", "source-afk"))).toBe(false);
    expect(readdirSync(root).filter((n) => n.startsWith(".removing-"))).toEqual([]);
  });
});
