import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * Why a product's environments run nowhere when its client's cell reports
 * none (AFK-10258): a cell whose chart names no `environments.domain` says
 * so, never that its chart is old, in each place a session meets it.
 */
process.env.AFK_HOME ??= require("node:fs").mkdtempSync(path.join(require("node:os").tmpdir(), "afk-place-why-"));

const { addCell, reportCell } = await import("../store/bound/cells");
const { createClient, updateClient } = await import("../store/bound/clients");
const { createProduct, createProductRepo, getProduct } = await import("../store/bound/products");
const { noEnvironments, placeOfClient, refreshPlaces } = await import("./place");
const { startCopy, startFollowingCopy } = await import("./copies");
const { assembleProductContext } = await import("../context");

const WHY = /serves no environments: its chart names no environments\.domain/;

async function servedProduct() {
  const tag = Math.random().toString(36).slice(2, 8);
  const client = await createClient(`placewhy ${tag}`);
  const cell = await addCell(`cell-${tag}`, `bare-${tag}`);
  await updateClient(client.id, { cellId: cell.id });
  const p = await createProduct(`placewhy ${tag}`, { clientId: client.id });
  const repo = await createProductRepo(p.id, "app");
  mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
  writeFileSync(path.join(repo.localPath, ".afk/environment.yaml"), "manifests: deploy/\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: repo.localPath, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  git("branch", "s/AFK-1/work");
  await refreshPlaces();
  return { product: (await getProduct(p.id))!, cell, sha: git("rev-parse", "HEAD").trim() };
}

describe("a cell whose chart names no environments domain (AFK-10258)", () => {
  const before = { hub: process.env.AFK_HUB, envs: process.env.AFK_ENVIRONMENTS };
  beforeEach(() => {
    process.env.AFK_HUB = "1";
    process.env.AFK_ENVIRONMENTS = "1";
  });
  afterEach(() => {
    for (const [k, v] of [["AFK_HUB", before.hub], ["AFK_ENVIRONMENTS", before.envs]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("is said to serve no environments, and never to run an old chart", async () => {
    const { product, cell } = await servedProduct();
    const place = placeOfClient(product.clientId);
    expect(place).toEqual({ kind: "none", why: noEnvironments(cell.name) });
    expect(noEnvironments(cell.name)).toMatch(WHY);
    expect(noEnvironments(cell.name)).not.toMatch(/older|AFK-814/);
  });

  it("gives that reason in pinned_copy's refusal", async () => {
    const { product, cell, sha } = await servedProduct();
    await expect(startCopy(product, sha, "session:place-why")).rejects.toThrow(`${product.name}'s environments run nowhere: ${noEnvironments(cell.name)}`);
  });

  it("gives that reason in own_environment's refusal", async () => {
    const { product, cell } = await servedProduct();
    await expect(startFollowingCopy(product, "AFK-1", "work", "session:place-why")).rejects.toThrow(`${product.name}'s environments run nowhere: ${noEnvironments(cell.name)}`);
  });

  it("gives that reason in the briefing's line on where environments run", async () => {
    const { product, cell } = await servedProduct();
    expect(await assembleProductContext(product.id)).toContain(`Environments (.afk/environment.yaml): copies run nowhere: ${noEnvironments(cell.name)}.`);
  });

  it("says nothing of copies running nowhere where the cell serves environments (AFK-10070)", async () => {
    const { product, cell } = await servedProduct();
    await reportCell(cell.id, {
      name: cell.name, provider: null, cluster: null, poolType: null, sessionBudget: 1, chartVersion: null, agentVersion: null, architectures: [],
      environments: { cell: cell.name, domain: "cell.afk.example.com", ingress: "gateway", gateway: { name: "environments", namespace: `afk-cell-${cell.name}` } },
    });
    await refreshPlaces();
    expect(placeOfClient(product.clientId).kind).toBe("cell");
    const text = await assembleProductContext(product.id);
    expect(text).toContain("Environments (.afk/environment.yaml): no integration follows main, so a landing deploys nothing.");
    expect(text).not.toContain("copies run nowhere");
  });
});
