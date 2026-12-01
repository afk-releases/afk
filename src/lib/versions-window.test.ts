import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TerraformTargetSpec } from "./domain/releases";

/**
 * Releases by version over its whole window (AFK-8984): the read once took
 * the newest 400 deliveries and walked 3,000 of main's first parents, so a
 * busy fortnight lost its older versions and a version far down main what
 * it carries. It now takes every delivery since the window's first day and
 * walks main back to the day the oldest version's landings are read from.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-versions-window-"));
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
  ...(await import("./store/bound/connection")),
};
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { readVersions } = await import("./versions-read");

const git = (cwd: string, args: string[], input?: string) => execFileSync("git", args, { cwd, encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 }).trim();
const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");

async function aProduct() {
  const p = await db.createProduct(`window ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, ["init", "-q", "-b", "main"]);
  const product = (await db.getProduct(p.id))!;
  const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `stg-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
  await db.putDeliveryTarget(product.id, "stg", { ...spec, place: { installation: "Acme's", rung: "staging", group: "infra" } });
  return { product, repo };
}

/** Delivered moves of these versions to stg, a minute apart and ending now, in one statement. */
async function delivered(productId: string, versions: string[]) {
  await db.connection.db
    .prepare(
      `INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, pins, created_at, finished_at)
       SELECT 'd-' || ? || '-' || v.n, ?, 'stg', v.version, 'delivered', '[{"kind":"terraform"}]', '', '{}', now() - (? - v.n) * interval '1 minute', now() - (? - v.n) * interval '1 minute'
         FROM json_array_elements_text(?::json) WITH ORDINALITY AS v(version, n)`,
    )
    .run(productId, productId, versions.length, versions.length, JSON.stringify(versions));
}

describe("Releases by version over its window (AFK-8984)", () => {
  it("shows every version delivered in the window, past the 400 deliveries it once read", async () => {
    const { product } = await aProduct();
    const versions = Array.from({ length: 450 }, (_, i) => (i + 1).toString(16).padStart(40, "0"));
    await delivered(product.id, versions);
    const read = await readVersions(product.id);
    const group = read!.groups.find((g) => g.name === "infra")!;
    expect(group.versions).toHaveLength(450);
    expect(group.versions.at(-1)!.sha).toBe(versions[0]);
  });

  it("says what a version carries however far down main it sits, past 3,000 first parents", async () => {
    const { product, repo } = await aProduct();
    // 3,100 commits of main in one fast-import, dated through the last day.
    const start = Math.floor(Date.now() / 1000) - 86_400;
    const lines: string[] = [];
    for (let i = 1; i <= 3_100; i++) lines.push("commit refs/heads/main", `committer t <t@t> ${start + i * 20} +0000`, "data 1", "x", `M 644 inline f${i}`, "data 1", "y", "");
    git(repo.localPath, ["fast-import", "--quiet"], lines.join("\n") + "\n");
    git(repo.localPath, ["checkout", "-q", "main"]);
    await prepareBare(bareRepoPath(product.slug, "infra"), repo.localPath);
    const shas = git(repo.localPath, ["rev-list", "--first-parent", "main"]).split("\n");
    const [newest, landed, oldest] = [shas[0], shas[1], shas.at(-1)!];
    const l = await db.createLanding({ productId: product.id, repoName: "infra", sessionId: null, ref: "AFK-1", branch: "b", headSha: landed });
    await db.updateLanding(l.id, { state: "landed", landedSha: landed });
    await delivered(product.id, [oldest, newest]);
    const read = await readVersions(product.id);
    const top = read!.groups.find((g) => g.name === "infra")!.versions.find((v) => v.sha === newest)!;
    expect(top.carries).toBe(1);
  });
});
