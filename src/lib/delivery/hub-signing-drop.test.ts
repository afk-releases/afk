import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Delivery } from "../domain/declared-tools";

/**
 * A hub delivery of an unsigned release after a signed one (AFK-3947): the
 * change set carries a destructive item saying the cells that check
 * signatures will refuse new session pods, read from the delivered repo's
 * hub/release.json at the version and at what the hub last received.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-signing-drop-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { contextFor } = await import("./deliver");
const { helmTarget, signingDrop, signingDropItem } = await import("./helm");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const release = (key?: string) => JSON.stringify({ commit: "0".repeat(40), cell: "example", images: [], chart: null, ...(key ? { key } : {}) });
const KEY = "-----BEGIN PUBLIC KEY-----\nMFkw\n-----END PUBLIC KEY-----\n";

/** Commits in `dir`, each writing hub/release.json (or leaving it, for null), returning their shas. */
function commits(dir: string, releases: (string | null)[]): string[] {
  mkdirSync(path.join(dir, "hub"), { recursive: true });
  return releases.map((r, i) => {
    writeFileSync(path.join(dir, "hub", "values.yaml"), `n: ${i}\n`);
    if (r !== null) writeFileSync(path.join(dir, "hub", "release.json"), r);
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=session", "-c", "user.email=s@afk.invalid", "commit", "-qm", `c${i}`);
    return git(dir, "rev-parse", "HEAD");
  });
}

function installation(...releases: (string | null)[]): { dir: string; shas: string[] } {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-signing-drop-repo-"));
  git(dir, "init", "-q", "-b", "main");
  return { dir, shas: commits(dir, releases) };
}

describe("signingDropItem", () => {
  it("flags a release with no key after one with a key, as destructive", () => {
    const item = signingDropItem(release(), release(KEY), "hub");
    expect(item).toMatchObject({ what: "afk's release signatures", from: "signed by the release key", to: "unsigned", destructive: true });
    expect(item!.detail!.join("\n")).toMatch(/refuses every new session pod/);
  });

  it("says nothing where the release stays signed, was never signed, or either side names none", () => {
    expect(signingDropItem(release(KEY), release(KEY), "hub")).toBeNull();
    expect(signingDropItem(release(KEY), release(), "hub")).toBeNull();
    expect(signingDropItem(release(), release(), "hub")).toBeNull();
    expect(signingDropItem(release(), null, "hub")).toBeNull();
    expect(signingDropItem(null, release(KEY), "hub")).toBeNull();
  });

  it("reads a blank key as none", () => {
    expect(signingDropItem(release(), JSON.stringify({ key: "  " }), "hub")).toBeNull();
    expect(signingDropItem(JSON.stringify({ key: "" }), release(KEY), "hub")).not.toBeNull();
  });
});

describe("a release.json's key, read by the hub's signingDropItem and by the cell fence's live-release-key.mts (AFK-4181)", () => {
  it("is signed for the one exactly where it hands the other's cell a key", async () => {
    const { decide } = await import("../../../deploy/cell/live-release-key.mts");
    const texts = [
      release(),
      release(KEY),
      JSON.stringify({ key: "  " }),
      JSON.stringify({ key: "" }),
      JSON.stringify({ key: `\n${KEY}` }),
      JSON.stringify({ key: 5 }),
      JSON.stringify({ key: null }),
      JSON.stringify({ commit: "0".repeat(40), images: [{ to: "afk/runner", tag: "abc" }], key: KEY }),
    ];
    for (const text of texts) {
      // signingDropItem reads `before` as signed where an unsigned release after it is a drop.
      const signed = signingDropItem(release(), text, "hub") !== null;
      // As a fence's first install runs it: no live hub's runner to check, and no Zot.
      const { pem } = await decide(JSON.parse(text), "", "");
      expect(pem !== null, text).toBe(signed);
    }
    expect(signingDropItem(release(), release(KEY), "hub")).not.toBeNull();
  });
});

describe("signingDrop", () => {
  it("compares the version's hub/release.json with the one the hub last received", async () => {
    const { dir, shas } = installation(release(KEY), release(), release(KEY));
    const [signed, unsigned, signedAgain] = shas;
    expect(await signingDrop(dir, "deploy/hub/install.sh hub", unsigned, signed)).toMatchObject({ to: "unsigned", destructive: true });
    expect(await signingDrop(dir, "deploy/hub/install.sh hub", signedAgain, unsigned)).toBeNull();
    expect(await signingDrop(dir, "deploy/hub/install.sh hub", signedAgain, signed)).toBeNull();
  });

  it("is only a hub install's, and only after a delivery", async () => {
    const { dir, shas } = installation(release(KEY), release());
    const [signed, unsigned] = shas;
    expect(await signingDrop(dir, "deploy/hub/install.sh hub", unsigned, null)).toBeNull();
    expect(await signingDrop(dir, "deploy/cluster-base/install.sh hub", unsigned, signed)).toBeNull();
    expect(await signingDrop(dir, "deploy/hub/install.sh other", unsigned, signed)).toBeNull();
  });
});

describe("a hub delivery's change set (AFK-3947)", () => {
  /** afk-deploy whose install script changes one thing, and a hub target installing it. */
  async function world(...releases: string[]) {
    const p = await db.createProduct(`signing ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "afk-deploy");
    mkdirSync(path.join(repo.localPath, "deploy/hub"), { recursive: true });
    git(repo.localPath, "init", "-q", "-b", "main");
    writeFileSync(path.join(repo.localPath, "deploy/hub/install.sh"), `#!/bin/sh\n[ "$AFK_DELIVERY_MODE" = diff ] && echo "### afk-publish afk/hub:abc1234 sha256:${"a".repeat(64)} -"\nexit 0\n`, { mode: 0o755 });
    const shas = commits(repo.localPath, releases);
    const product = (await db.getProduct(p.id))!;
    await prepareBare(bareRepoPath(product.slug, "afk-deploy"), repo.localPath);
    const cred = path.join(sandbox.home, `cred-${p.id}.json`);
    writeFileSync(cred, JSON.stringify({ kubeconfig: "apiVersion: v1\nkind: Config\n" }));
    const kubectl = path.join(sandbox.home, "kubectl");
    writeFileSync(kubectl, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("AFK_KUBECTL", kubectl);
    const target = await db.putDeliveryTarget(product.id, "hub", { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "afk-example", credential: cred, health: null });
    return { product, target, shas };
  }

  it("leads with the signatures' drop where the hub last received a signed release, and only then", async () => {
    const w = await world(release(KEY), release());
    const [signed, unsigned] = w.shas;
    const ctx = await contextFor(w.product, w.target, unsigned, []);
    const after = await helmTarget.evaluate({ ...ctx, prior: { version: signed } as Delivery });
    expect(after.items[0]).toMatchObject({ adapter: "image", what: "afk's release signatures", to: "unsigned", destructive: true });
    expect(after.items[1]).toMatchObject({ what: "afk/hub:abc1234" });
    const first = await helmTarget.evaluate({ ...ctx, prior: null });
    expect(first.items.map((i) => i.what)).toEqual(["afk/hub:abc1234"]);
  });
});
