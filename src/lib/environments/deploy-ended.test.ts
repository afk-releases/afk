import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * An environment ended while its install ran in its cell (AFK-10922): the end
 * removed its row and its namespace, the install made the namespace again, and
 * no clock could end it without a row. The deploy takes it down again once its
 * install returns.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-env-ended-"));
  process.env.AFK_ENVIRONMENTS = "1";
});

const cell = vi.hoisted(() => ({
  kind: "cell" as const,
  cellId: "cell-1",
  environments: { cell: "devsquad", domain: "cell.afk.example.com", ingress: "gateway", gateway: { name: "environments", namespace: "afk-cell-devsquad" } },
}));
// Armed, the second read of the place from then on waits for the test: deployEnvironment's is the first, deployOnce's the second.
const place = vi.hoisted(() => ({ skip: -1, held: null as null | (() => void), release: null as null | (() => void) }));
vi.mock("./place", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  placeOfClient: () => cell,
  placeOfClientNow: async () => {
    if (place.skip > 0) place.skip--;
    else if (place.skip === 0) {
      place.skip = -1;
      await new Promise<void>((r) => {
        place.release = r;
        place.held?.();
      });
    }
    return cell;
  },
}));
const seen = vi.hoisted(() => ({ acts: [] as string[], installing: null as null | (() => void), release: null as null | (() => void) }));
vi.mock("../cells/environments", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  deployInCell: async () => {
    seen.acts.push("install");
    await new Promise<void>((r) => {
      seen.release = r;
      seen.installing?.();
    });
    return {};
  },
  actInCell: async (_names: unknown, _product: unknown, env: string, action: string) => {
    seen.acts.push(`${action} ${env}`);
    return {};
  },
}));

const db = { ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { deployEnvironment, removeEnvironmentNow } = await import("./deploy");
const { getEnvironment } = await import("../store/bound/environments");

async function product() {
  const p = await db.createProduct(`ended ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
  mkdirSync(path.join(repo.localPath, "deploy"), { recursive: true });
  writeFileSync(path.join(repo.localPath, ".afk/environment.yaml"), "manifests: deploy/\n");
  writeFileSync(path.join(repo.localPath, "deploy/web.yaml"), "kind: ConfigMap\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: repo.localPath, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  const fresh = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(fresh.slug, "app"), repo.localPath);
  return fresh;
}

describe("an environment ended while it deploys (AFK-10922)", () => {
  it("has its namespace taken down again once the install that outlived its row returns", async () => {
    seen.acts = [];
    const p = await product();
    const installing = new Promise<void>((r) => (seen.installing = r));
    const { done } = await deployEnvironment(p, "do-copy-0ada684-6b47", { requestedBy: "fixture", holder: "session:fixture" });
    await installing;
    // The end, as `pinned_copy`'s end and the copies' clock make it: namespace, then row.
    await removeEnvironmentNow(p, "do-copy-0ada684-6b47");
    expect(await getEnvironment(p.id, "do-copy-0ada684-6b47")).toBeNull();
    expect(seen.acts).toEqual(["install", "env-remove do-copy-0ada684-6b47"]);
    seen.release!();
    await done.catch(() => {});
    expect(seen.acts).toEqual(["install", "env-remove do-copy-0ada684-6b47", "env-remove do-copy-0ada684-6b47"]);
  });

  it("asks its cell to install nothing where it was ended before the install", async () => {
    seen.acts = [];
    const p = await product();
    // An install asked for anyway returns at once, so the acts say it was asked.
    seen.installing = () => seen.release!();
    const held = new Promise<void>((r) => (place.held = r));
    place.skip = 1;
    const { done } = await deployEnvironment(p, "do-copy-0ada684-6b48", { requestedBy: "fixture", holder: "session:fixture" });
    await held;
    await removeEnvironmentNow(p, "do-copy-0ada684-6b48");
    place.release!();
    await done.catch(() => {});
    expect(await getEnvironment(p.id, "do-copy-0ada684-6b48")).toBeNull();
    expect(seen.acts).toEqual(["env-remove do-copy-0ada684-6b48", "env-remove do-copy-0ada684-6b48"]);
  });

  it("leaves the namespace of one whose row still stands", async () => {
    seen.acts = [];
    const p = await product();
    const installing = new Promise<void>((r) => (seen.installing = r));
    const { done } = await deployEnvironment(p, "do-copy-1b2c3d4-0001", { requestedBy: "fixture", holder: "session:fixture" });
    await installing;
    seen.release!();
    const row = await done;
    expect(row.state).toBe("deployed");
    expect(seen.acts).toEqual(["install"]);
  });
});
