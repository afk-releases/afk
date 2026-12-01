import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TerraformTargetSpec } from "../domain/releases";
import type { DeliveryCard } from "../session-channels";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * `set_chains` (AFK-3125): one change across several delivery chains is one
 * card, and one Accept writes every chain on it, or none of them. A chain
 * whose spec is null is removed on that card (AFK-7334).
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-set-chains-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/chains")), ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { deliveryTools } = await import("./delivery");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A product with one repo `infra` on main and four Terraform targets. */
async function aProduct() {
  const p = await db.createProduct(`set chains ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(path.join(repo.localPath, "aws"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, "aws/main.tf"), "# nothing\n");
  git(repo.localPath, "add", ".");
  git(repo.localPath, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "First");
  const head = git(repo.localPath, "rev-parse", "HEAD");
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "infra"), repo.localPath);
  for (const name of ["a-stg", "a-prd", "b-stg", "b-prd"]) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: name, repo: "infra", directory: "aws", credential: "/nowhere", config: null, health: null };
    await db.putDeliveryTarget(product.id, name, spec);
  }
  return { product, head };
}

const chain = (prefix: string, gates: { gate: "soak" | "window" }[] = [{ gate: "soak" }]) => ({
  artefact: `${prefix}'s infrastructure`,
  steps: [{ target: `${prefix}-stg`, gates: [] }, { target: `${prefix}-prd`, gates }],
});

function setChains(productId: string, approve: (card: DeliveryCard) => Promise<{ approved: boolean; stored?: string }>): TextTool {
  const tools: HarnessTool[] = deliveryTools({ productId, sessionId: "sess-ops", approve });
  return tools.find((t) => t.name === "set_chains") as TextTool;
}

describe("set_chain's words (AFK-9442)", () => {
  it("name the alerts and no-eval gates, and how a step names the cell-start watch and a cell", () => {
    const text = deliveryTools({ productId: "p", sessionId: "s" }).find((t) => t.name === "set_chain")!.description;
    expect(text).toContain("`alerts` (AFK-9442: no alert group it names reads bad");
    expect(text).toContain("`cell-start:<cell id>` for the cell-start watch");
    expect(text).toContain("`no-eval` (AFK-9442: no eval ran in the cell it names, by id, for the last 15 minutes");
  });
  it("name the changes gate and what its patterns read (AFK-9593)", () => {
    const text = deliveryTools({ productId: "p", sessionId: "s" }).find((t) => t.name === "set_chain")!.description;
    expect(text).toContain("`changes` (AFK-9593: patterns over the change set's items");
    expect(text).toContain("waits for the user as a Delivery on every deliver: line");
  });
});

describe("set_chains", () => {
  it("puts every chain on one card, and writes them all on its Accept", async () => {
    const { product, head } = await aProduct();
    await db.putDeliveryChain(product.id, "a", chain("a"), "infra", head);
    const cards: DeliveryCard[] = [];
    const out = JSON.parse(await setChains(product.id, async (c) => (cards.push(c), { approved: true })).run({ chains: [{ name: "a", spec: chain("a", [{ gate: "window" }]) }, { name: "b", spec: chain("b") }] } as never));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "chains", chains: [{ action: "change", name: "a" }, { action: "declare", name: "b", current: null }] });
    expect(out).toMatchObject({ approved: true, chains: [{ chain: "a", baseline: head }, { chain: "b", baseline: head }] });
    expect((await db.getDeliveryChain(product.id, "a"))!.spec.steps[1].gates).toEqual([{ gate: "window" }]);
    expect((await db.getDeliveryChain(product.id, "b"))!.spec).toEqual(chain("b"));
  });

  it("writes none of them where one moved while the card waited", async () => {
    const { product, head } = await aProduct();
    await db.putDeliveryChain(product.id, "a", chain("a"), "infra", head);
    const run = setChains(product.id, async () => {
      await db.putDeliveryChain(product.id, "a", chain("a", [{ gate: "window" }]), "infra", head);
      return { approved: true };
    });
    await expect(run.run({ chains: [{ name: "a", spec: chain("a", []) }, { name: "b", spec: chain("b") }] } as never)).rejects.toThrow(/changed while the card was open, .*nothing was written/);
    expect(await db.getDeliveryChain(product.id, "b")).toBeNull();
  });

  it("writes nothing on a No or a stored card", async () => {
    const { product } = await aProduct();
    const no = JSON.parse(await setChains(product.id, async () => ({ approved: false })).run({ chains: [{ name: "a", spec: chain("a") }, { name: "b", spec: chain("b") }] } as never));
    expect(no).toMatchObject({ approved: false });
    expect(await setChains(product.id, async () => ({ approved: false, stored: "stored" })).run({ chains: [{ name: "a", spec: chain("a") }, { name: "b", spec: chain("b") }] } as never)).toBe("stored");
    expect(await db.listDeliveryChains(product.id)).toEqual([]);
  });

  it("refuses a chain named twice, or two chains claiming one target, before any card", async () => {
    const { product } = await aProduct();
    const approve = vi.fn(async () => ({ approved: true }));
    await expect(setChains(product.id, approve).run({ chains: [{ name: "a", spec: chain("a") }, { name: "a", spec: chain("b") }] } as never)).rejects.toThrow(/a is named twice/);
    await expect(setChains(product.id, approve).run({ chains: [{ name: "a", spec: chain("a") }, { name: "b", spec: chain("a") }] } as never)).rejects.toThrow(/a-stg is a step of the chain a already/);
    expect(approve).not.toHaveBeenCalled();
  });

  it("removes several chains on one card, a batch of removals alone included (AFK-7334)", async () => {
    const { product, head } = await aProduct();
    await db.putDeliveryChain(product.id, "a", chain("a"), "infra", head);
    await db.putDeliveryChain(product.id, "b", chain("b"), "infra", head);
    const cards: DeliveryCard[] = [];
    const out = JSON.parse(await setChains(product.id, async (c) => (cards.push(c), { approved: true })).run({ chains: [{ name: "a", spec: null }, { name: "b", spec: null }] } as never));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      kind: "chains",
      chains: [
        { action: "remove", name: "a", proposed: null, spec: null },
        { action: "remove", name: "b", proposed: null, spec: null },
      ],
    });
    expect((cards[0] as { chains: { current: string[] }[] }).chains[0].current.length).toBeGreaterThan(0);
    expect(out).toEqual({ approved: true, chains: [{ chain: "a", removed: true }, { chain: "b", removed: true }] });
    expect(await db.listDeliveryChains(product.id)).toEqual([]);
  });

  it("lets a chain declared in the same call take a removed chain's targets", async () => {
    const { product, head } = await aProduct();
    await db.putDeliveryChain(product.id, "a", chain("a"), "infra", head);
    const out = JSON.parse(await setChains(product.id, async () => ({ approved: true })).run({ chains: [{ name: "a", spec: null }, { name: "a2", spec: chain("a") }] } as never));
    expect(out).toMatchObject({ approved: true, chains: [{ chain: "a", removed: true }, { chain: "a2", baseline: head }] });
    expect((await db.listDeliveryChains(product.id)).map((c) => c.name)).toEqual(["a2"]);
  });

  it("removes none of them where one moved while the card waited", async () => {
    const { product, head } = await aProduct();
    await db.putDeliveryChain(product.id, "a", chain("a"), "infra", head);
    await db.putDeliveryChain(product.id, "b", chain("b"), "infra", head);
    const run = setChains(product.id, async () => {
      await db.putDeliveryChain(product.id, "b", chain("b", [{ gate: "window" }]), "infra", head);
      return { approved: true };
    });
    await expect(run.run({ chains: [{ name: "a", spec: null }, { name: "b", spec: null }] } as never)).rejects.toThrow(/changed while the card was open, .*nothing was written/);
    expect((await db.listDeliveryChains(product.id)).map((c) => c.name).sort()).toEqual(["a", "b"]);
  });

  it("refuses a removal of a chain the product doesn't have, before any card", async () => {
    const { product, head } = await aProduct();
    await db.putDeliveryChain(product.id, "a", chain("a"), "infra", head);
    const approve = vi.fn(async () => ({ approved: true }));
    await expect(setChains(product.id, approve).run({ chains: [{ name: "a", spec: null }, { name: "nope", spec: null }] } as never)).rejects.toThrow(/has no delivery chain nope/);
    expect(approve).not.toHaveBeenCalled();
    expect(await db.getDeliveryChain(product.id, "a")).not.toBeNull();
  });
});
