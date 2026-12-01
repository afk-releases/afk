import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Delivery } from "./domain/declared-tools";
import type { DocMeta } from "./domain/documents";
import type { TerraformTargetSpec } from "./domain/releases";

/**
 * A stored delivery card whose delivery moved on is withdrawn (AFK-4457):
 * superseded by a later evaluation, or ended another way, its Accept would
 * run nothing, so the park sweep takes it out of the Inbox and says what
 * replaced it. A card still standing for an evaluated delivery, as the
 * target holds read it, and a card matching no delivery both stay. So is a
 * card whose evaluated delivery's evidence went unmet on a line no wait
 * lifts (AFK-6580), on a Terraform target in memory (`tfc-stub.ts`).
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-delivery-cards-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")) };
const { withdrawSpentDeliveryCards } = await import("./deferred-questions");
const { stuckEvidence } = await import("./park-sweep");
const { evaluateDelivery } = await import("./delivery/deliver");
const { bareRepoPath, prepareBare } = await import("./git-remote");

const sha = (c: string) => c.repeat(40);
const evaluate = (productId: string, version: string, changeText = "~ chart afk") =>
  db.recordEvaluation({ productId, target: "hub", version, changes: [], changeText, pins: {}, sessionId: "s-ops", job: "ops_manager" });

/** A stored card putting a delivery to the user, as `confirmDelivery` draws it. */
const card = (productId: string, d: Pick<Delivery, "target" | "version" | "changeText">) =>
  db.deferQuestion({
    productId,
    todoId: null,
    sessionId: "s-ops",
    question: `Deliver ${d.version.slice(0, 7)} to ${d.target} on afk`,
    options: [{ label: "Accept" }, { label: "Decline" }],
    card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: d.target, version: d.version, changeSet: d.changeText, what: "a change" } },
  });

const product = async () => (await db.createProduct(`cards ${Math.random().toString(36).slice(2)}`)).id;
const read = async (id: string) => (await db.getDeferredQuestion(id))!;

describe("a delivery's card once its delivery moves on (AFK-4457)", () => {
  it("keeps the card of a delivery still evaluated, and withdraws it once another version supersedes it, naming what replaced it", async () => {
    const p = await product();
    const first = await evaluate(p, sha("1"));
    const q = await card(p, first);
    expect(await withdrawSpentDeliveryCards()).toBe(0);
    const next = await evaluate(p, sha("2"), "~ chart afk, newer");
    expect((await db.getDelivery(first.id))!.state).toBe("superseded");
    expect(await withdrawSpentDeliveryCards()).toBe(1);
    const withdrawn = await read(q.id);
    expect(withdrawn.withdrawnAt).not.toBeNull();
    expect(withdrawn.withdrawnReason).toBe(
      `delivery ${first.id.slice(0, 8)} of hub at 1111111 was superseded by delivery ${next.id.slice(0, 8)} at 2222222, so an Accept would run nothing`,
    );
    // The fresh evaluation's own card stands.
    const fresh = await card(p, next);
    expect(await withdrawSpentDeliveryCards()).toBe(0);
    expect((await read(fresh.id)).withdrawnAt).toBeNull();
  });

  it("keeps a card while the same change set, evaluated again, still waits", async () => {
    const p = await product();
    const first = await evaluate(p, sha("3"));
    const q = await card(p, first);
    await evaluate(p, sha("3"));
    expect((await db.getDelivery(first.id))!.state).toBe("superseded");
    expect(await withdrawSpentDeliveryCards()).toBe(0);
    expect((await read(q.id)).withdrawnAt).toBeNull();
  });

  it("says why where a prepare superseded it, and where another call took it on", async () => {
    const p = await product();
    const prepared = await evaluate(p, sha("a"));
    const q1 = await card(p, prepared);
    await db.updateDelivery(prepared.id, { state: "superseded", judgement: "afk 964591a's release was prepared in its place", finishedAt: new Date().toISOString() });
    const ran = await evaluate(p, sha("b"));
    const q2 = await card(p, ran);
    await db.updateDelivery(ran.id, { state: "delivered", what: "Install now", confirmedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
    expect(await withdrawSpentDeliveryCards()).toBe(2);
    expect((await read(q1.id)).withdrawnReason).toBe(
      `delivery ${prepared.id.slice(0, 8)} of hub at aaaaaaa was superseded by delivery ${ran.id.slice(0, 8)} at bbbbbbb: afk 964591a's release was prepared in its place, so an Accept would run nothing`,
    );
    expect((await read(q2.id)).withdrawnReason).toBe(
      `delivery ${ran.id.slice(0, 8)} of hub at bbbbbbb was confirmed by another call and is delivered, so an Accept would run nothing`,
    );
  });

  it("leaves an accepted card for its identical call, and a card no delivery matches", async () => {
    const p = await product();
    const d = await evaluate(p, sha("c"));
    const accepted = await card(p, d);
    await db.answerDeferredQuestion(accepted.id, ["Accept"], null);
    const unmatched = await card(p, { target: "hub", version: sha("d"), changeText: "~ x" });
    await evaluate(p, sha("e"));
    expect(await withdrawSpentDeliveryCards()).toBe(0);
    expect((await read(accepted.id)).withdrawnAt).toBeNull();
    expect((await read(unmatched.id)).withdrawnAt).toBeNull();
  });

  it("reads each target's recent deliveries in one statement, newest first", async () => {
    const p = await product();
    const a = await evaluate(p, sha("5"));
    const b = await evaluate(p, sha("6"));
    expect((await db.recentDeliveriesOf([{ productId: p, target: "hub" }])).map((d) => d.id)).toEqual([b.id, a.id]);
    expect((await db.recentDeliveriesOf([{ productId: p, target: "hub" }], 1)).map((d) => d.id)).toEqual([b.id]);
    expect(await db.recentDeliveriesOf([])).toEqual([]);
  });
});

describe("a delivery's card once its evidence goes unmet (AFK-6580)", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const token = path.join(sandbox.home, "tfc-token");
  const POLICY = {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
    getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: stg by ops_manager\ndeliver: prd by ops_manager, ask\n```\n" }),
  };

  /** A product with one repo and two Terraform targets, stg and prd, in no chain yet; a commit on main. */
  async function fences() {
    writeFileSync(token, "a-tfc-token-for-the-stub");
    const p = await db.createProduct(`fences ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "infra");
    mkdirSync(path.join(repo.localPath, "aws"), { recursive: true });
    git(repo.localPath, "init", "-q", "-b", "main");
    writeFileSync(path.join(repo.localPath, "aws/main.tf"), `resource "aws_s3_bucket" "logs" {\n  bucket = "logs"\n}\n`);
    git(repo.localPath, "add", ".");
    git(repo.localPath, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "The bucket");
    const product = (await db.getProduct(p.id))!;
    await prepareBare(bareRepoPath(product.slug, "infra"), repo.localPath);
    for (const name of ["stg", "prd"]) {
      const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
      await db.putDeliveryTarget(product.id, name, spec);
    }
    return { product, version: git(repo.localPath, "rev-parse", "HEAD") };
  }

  it("withdraws the card of a delivery evaluated with its evidence met once a chain step is put before its target, naming the line", async () => {
    // 11 Nov 2026: the fence evaluated and carded with every line met, then a chain made stg its step before.
    const { product, version } = await fences();
    const d = await evaluateDelivery(product, "prd", version, { sessionId: "s-ops", job: "ops_manager" }, POLICY);
    expect(d.evidence).toEqual([]);
    const q = await card(product.id, d);
    expect(await withdrawSpentDeliveryCards(undefined, stuckEvidence)).toBe(0);
    expect((await read(q.id)).withdrawnAt).toBeNull();

    await db.putDeliveryChain(product.id, "fences", { artefact: "fences", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [] }] }, "infra", version);
    expect(await withdrawSpentDeliveryCards(undefined, stuckEvidence)).toBe(1);
    expect((await db.getDelivery(d.id))!.state).toBe("evaluated");
    expect((await read(q.id)).withdrawnReason).toBe(
      `delivery ${d.id.slice(0, 8)} of prd at ${version.slice(0, 7)} would be refused: hasn't passed stg: fences delivers prd only what reached stg first, so an Accept would run nothing`,
    );
  });

  it("leaves a card whose unmet lines a wait lifts, and one whose evidence can't be read", async () => {
    const p = await product();
    const d = await evaluate(p, sha("7"));
    const waits = await card(p, d);
    expect(await withdrawSpentDeliveryCards(undefined, async () => [])).toBe(0);
    expect(await withdrawSpentDeliveryCards(undefined, async () => Promise.reject(new Error("the bare repo is gone")))).toBe(0);
    expect((await read(waits.id)).withdrawnAt).toBeNull();
  });
});
