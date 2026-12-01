import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryChainSpec } from "../domain/delivery-chains";
import type { DocMeta } from "../domain/documents";
import type { Product } from "../domain/products";
import type { TerraformTargetSpec } from "../domain/releases";

/**
 * A shared cluster's gate (AFK-1141) end to end, on Terraform Cloud targets
 * that live in memory (`tfc-stub.ts`) and real git: a cluster target hosting
 * another product's stg waits while that product's promotion is open, an
 * override lets it past on the record, a window the hosted step names binds
 * it, a hosted target in no chain binds only the open promotion, and a
 * rollback passes.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-hosted-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/chains")), ...(await import("../store/bound/clients")), ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./deliver");
const { hostsProblem, judgeHosted } = await import("./hosted");
const { describeTarget } = await import("./targets");
const { resetTfcStub } = await import("./tfc-stub");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function policy(block: string) {
  return {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
    getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${block}\n\`\`\`\n` }),
  };
}

const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");
const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;
// Every product in the suite reads this one policy: Mon-Fri 08:00-10:00 UTC is its only window.
const POLICY = policy(["window: Mon-Fri 08:00-10:00 UTC", "deliver: stg by do", "deliver: dev by do"].join("\n"));
const DO = { sessionId: "sess-do", job: "do" };

/** A product with one repo and Terraform targets on the stub. */
async function product(name: string, targets: string[], hosts: TerraformTargetSpec["hosts"] = null) {
  const p = await db.createProduct(`${name} ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(path.join(repo.localPath, "aws"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  const land = (text: string) => {
    writeFileSync(path.join(repo.localPath, "aws/main.tf"), text);
    git(repo.localPath, "add", "aws/main.tf");
    git(repo.localPath, ...AUTHOR, "commit", "-qm", "Change the bucket");
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return git(repo.localPath, "rev-parse", "HEAD");
  };
  writeFileSync(path.join(repo.localPath, "aws/main.tf"), TF("first"));
  git(repo.localPath, "add", "aws/main.tf");
  git(repo.localPath, ...AUTHOR, "commit", "-qm", "First");
  await prepareBare(bare, repo.localPath);
  for (const t of targets) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${t}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null, hosts };
    await db.putDeliveryTarget(product.id, t, spec);
  }
  return { product, bare, land };
}

/** shop with a stg in a chain whose step names `gates`, and platform whose dev hosts it. */
async function world(gates: DeliveryChainSpec["steps"][number]["gates"] | null) {
  const hosted = await product("shop", ["stg"]);
  if (gates) await db.putDeliveryChain(hosted.product.id, "backend", { artefact: "backend", steps: [{ target: "stg", gates }] }, "infra", git(hosted.bare, "rev-parse", "main"));
  const cluster = await product("platform", ["dev"], [{ product: hosted.product.slug, target: "stg" }]);
  return { hosted, cluster, key: `hosted:${hosted.product.slug}/stg` };
}

async function deliver(p: Product, target: string, version: string) {
  const d = await evaluateDelivery(p, target, version, DO, POLICY);
  return confirmDelivery(p, d.id, { changeSet: d.changeText, what: `to ${target}` }, DO, undefined, { world: POLICY });
}

beforeEach(() => {
  resetTfcStub();
});

describe("a cluster target hosting another product's target", () => {
  it("waits while the hosted promotion is open, and a Production approver's override lets it past on the record", async () => {
    const w = await world(null);
    // shop's stg delivery is evaluated and not yet confirmed: its promotion is open.
    const open = await evaluateDelivery(w.hosted.product, "stg", w.hosted.land(TF("shop-two")), DO, POLICY);

    const v = w.cluster.land(TF("platform-two"));
    const d = await evaluateDelivery(w.cluster.product, "dev", v, DO, POLICY);
    expect(d.evidence).toHaveLength(1);
    expect(d.evidence[0]).toMatchObject({ key: w.key, met: false, overridable: true });
    expect(d.evidence[0].label).toMatch(/its promotion of [0-9a-f]{7} is open \(evaluated 0m ago, awaiting its confirming call\)/);
    const refused = await confirmDelivery(w.cluster.product, d.id, { changeSet: d.changeText, what: "to dev" }, DO, undefined, { world: POLICY });
    expect(refused.state).toBe("refused");
    expect(refused.delivery.judgement).toMatch(/^dev's hosted targets aren't met: hosts .*'s stg: its promotion .* is open.*A Production approver may override/);

    // Once shop's promotion ends, the cluster's delivery goes.
    expect((await confirmDelivery(w.hosted.product, open.id, { changeSet: open.changeText, what: "to stg" }, DO, undefined, { world: POLICY })).state).toBe("delivered");
    const out = await deliver(w.cluster.product, "dev", v);
    expect(out.state).toBe("delivered");
    expect(out.delivery.evidence[0]).toMatchObject({ key: w.key, met: true });
    expect(out.delivery.judgement).toMatch(/dev's hosted targets met: hosts .*'s stg: no promotion open/);

    // Another promotion opens; a Production approver overrides the line for the next version.
    await evaluateDelivery(w.hosted.product, "stg", w.hosted.land(TF("shop-three")), DO, POLICY);
    const v2 = w.cluster.land(TF("platform-three"));
    await db.recordDeliveryOverride({ productId: w.cluster.product.id, target: "dev", version: v2, gate: w.key, reason: "the node pool is failing", by: { id: "p1", name: "Avery" } });
    const forced = await deliver(w.cluster.product, "dev", v2);
    expect(forced.state).toBe("delivered");
    expect(forced.delivery.evidence[0]).toMatchObject({ met: true, override: { by: "Avery", reason: "the node pool is failing" } });
  });

  it("reads a window or watch only where the hosted chain's step names it", async () => {
    const shut = new Date("2026-10-17T12:00:00Z"); // a Saturday: no window open
    const opened = new Date("2026-10-19T09:00:00Z"); // Monday, inside 08:00-10:00
    const named = await world([{ gate: "window" }]);
    const target = (await db.getDeliveryTarget(named.cluster.product.id, "dev"))!;
    const v = named.cluster.land(TF("platform-window"));
    const judge = (at: Date, w = named, t = target) => judgeHosted({ product: w.cluster.product, target: t, version: v, prior: null, git: w.cluster.bare, world: POLICY, at });
    const [closed] = await judge(shut);
    expect(closed).toMatchObject({ met: false, overridable: true });
    expect(closed.label).toMatch(/outside .*'s promotion windows: the next opens 2026-10-19T08:00:00.000Z/);
    expect(closed.detail).toEqual(["Mon-Fri 08:00-10:00 UTC"]);
    expect((await judge(opened))[0].met).toBe(true);

    // A hosted target in no chain binds only the open promotion: no chain means no change.
    const plain = await world(null);
    const plainTarget = (await db.getDeliveryTarget(plain.cluster.product.id, "dev"))!;
    const [line] = await judge(shut, plain, plainTarget);
    expect(line).toMatchObject({ met: true });
    expect(line.label).toMatch(/no promotion open, and its gates are clear \(in no chain\)/);
  });

  it("passes a rollback of the cluster target, past an open hosted promotion", async () => {
    const w = await world(null);
    const a = w.cluster.land(TF("platform-a"));
    expect((await deliver(w.cluster.product, "dev", a)).state).toBe("delivered");
    const b = w.cluster.land(TF("platform-b"));
    expect((await deliver(w.cluster.product, "dev", b)).state).toBe("delivered");
    await evaluateDelivery(w.hosted.product, "stg", w.hosted.land(TF("shop-open")), DO, POLICY);
    const back = await deliver(w.cluster.product, "dev", a);
    expect(back.state).toBe("delivered");
    expect(back.delivery.evidence).toEqual([]);
  });

  it("refuses a declaration naming a product or target its client doesn't have, and says itself on the card", async () => {
    const w = await world(null);
    const spec = (await db.getDeliveryTarget(w.cluster.product.id, "dev"))!.spec as TerraformTargetSpec;
    expect(await hostsProblem(w.cluster.product, spec)).toBeNull();
    expect(await hostsProblem(w.cluster.product, { ...spec, hosts: [{ product: w.hosted.product.slug, target: "prd" }] })).toMatch(/has no delivery target prd/);
    expect(await hostsProblem(w.cluster.product, { ...spec, hosts: [{ product: "nobody", target: "stg" }] })).toMatch(/no other product nobody/);
    expect(await hostsProblem(w.cluster.product, { ...spec, hosts: [{ product: w.cluster.product.slug, target: "dev" }] })).toMatch(/no other product/);
    // Another client's product is out of reach: reading its chains would need a grant.
    const other = await db.createClient(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await db.createProduct(`theirs ${Math.random().toString(36).slice(2)}`, { clientId: other.id });
    await db.putDeliveryTarget(theirs.id, "stg", spec);
    expect(await hostsProblem(w.cluster.product, { ...spec, hosts: [{ product: theirs.slug, target: "stg" }] })).toMatch(/no other product/);
    expect(describeTarget("dev", spec).at(-1)).toBe(
      `hosts ${w.hosted.product.slug}'s stg: a delivery here waits while one's promotion is open (a delivery to it running, or evaluated in the last hour), or a window or watch its chain step names is shut`,
    );
  });
});
