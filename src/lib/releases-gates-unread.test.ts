import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DocMeta } from "./domain/documents";
import { type TerraformTargetSpec } from "./domain/releases";

/**
 * A gate judgement whose read keeps failing (AFK-9207): its `still`,
 * `judgementReads`, throws as a statement on a timeout does. With no good
 * reading to answer for it, at the first read or past twice its ttl after a
 * good one, every reader says it couldn't be read and when afk reads it
 * again, never that it is still on its way, and Override refuses naming when.
 */
const state = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-gates-unread-"));
  process.env.AFK_HOME = home;
  return { home, fail: false };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));
vi.mock("./delivery/chain", async (importOriginal) => {
  const real = await importOriginal<typeof import("./delivery/chain")>();
  return {
    ...real,
    judgementReads: async (...args: Parameters<typeof real.judgementReads>) => {
      if (state.fail) throw new Error("canceling statement due to statement timeout");
      return real.judgementReads(...args);
    },
  };
});
vi.mock("./actor", async (importOriginal) => ({ ...(await importOriginal<typeof import("./actor")>()), actorFrom: async () => ({ id: "p-avery", name: "Avery" }) }));
vi.mock("./approvals", async (importOriginal) => ({ ...(await importOriginal<typeof import("./approvals")>()), asApprover: () => ({ group: "production" }), recordDecision: async () => {} }));

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./delivery/deliver");
const { resetTfcStub } = await import("./delivery/tfc-stub");
const { keptStepLines, keptStepWaits, readMove, readReleases, stepTag } = await import("./releases-read");
const { forgetKept, KEPT_FAILED_MS, KEPT_MAX_MS, refreshKept } = await import("./releases-kept");
const { POST: override } = await import("@/app/api/products/[id]/deliveries/[deliveryId]/override/route");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;
const DO = { sessionId: "sess-do", job: "do" };
const token = path.join(state.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");

function commit(cwd: string, text: string, message: string): string {
  mkdirSync(path.join(cwd, "aws"), { recursive: true });
  writeFileSync(path.join(cwd, "aws/main.tf"), text);
  git(cwd, "add", "aws/main.tf");
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

const ops = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
  getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\nsoak: 24h\ndeliver: stg by do\ndeliver: prd by do\n```\n" }),
};
const world = { health: async () => null, onSale: async () => null, head: async () => null };

/** A product whose prd step soaks, with main delivered to stg and a delivery to prd evaluated: its move to prd is judged. */
async function aMove() {
  const p = await db.createProduct(`gates ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const baseline = commit(repo.localPath, TF("first"), "The first bucket");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await prepareBare(bare, repo.localPath);
  for (const name of ["stg", "prd"]) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, name, spec);
  }
  await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }] }] }, "infra", baseline);
  const v = commit(repo.localPath, TF("second"), "A second bucket");
  git(bare, "fetch", "-q", repo.localPath, "+main:main");
  const d = await evaluateDelivery(product, "stg", v, DO, ops);
  expect((await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, undefined, { world: ops })).state).toBe("delivered");
  const prd = await evaluateDelivery(product, "prd", v, DO, ops);
  const move = async () => (await readReleases(product.id, { world, ops, keep: true, waitMs: 10_000 }))!.groups[0].rows[0];
  const press = () =>
    override(new Request("http://afk.test/override", { method: "POST", body: JSON.stringify({ gate: "soak", reason: "a hotfix" }) }), { params: Promise.resolve({ id: product.id, deliveryId: prd.id }) });
  return { product, v, prd, move, press };
}

/** What every reader of the judgement says, with the judgement's read failing. */
async function everyReader(m: Awaited<ReturnType<typeof aMove>>, now: number) {
  const row = await m.move();
  const retryAt = Date.parse(row.moves[1].gatesUnread?.retryAt ?? "");
  // When afk reads it again: a minute after the read that failed.
  expect(retryAt - now).toBeGreaterThan(KEPT_FAILED_MS - 5_000);
  expect(retryAt - now).toBeLessThanOrEqual(KEPT_FAILED_MS + 5_000);
  // Releases' move: no gates still being read.
  expect(row.moves[1].refreshing).toBeUndefined();
  // The move sheet: the delivery's record, under the failure, never under reading gates.
  const sheet = (await readMove(m.product.id, row.key, 1, { keep: true, world, ops }))!;
  // Read by the product's own policy rather than the stand-in, so a judgement of its own, failing as the move's does.
  expect(Date.parse(sheet.gatesUnread?.retryAt ?? "") - now).toBeGreaterThan(KEPT_FAILED_MS - 5_000);
  expect(sheet.recordedAt).toBe(m.prd.createdAt);
  // Override's lines and Install now's pop-out: unread, never undefined (still on its way) or null (can't be judged).
  expect(await keptStepLines(m.product, "prd", m.v, 0)).toEqual({ unread: sheet.gatesUnread!.retryAt });
  expect(await keptStepWaits(m.product, "prd", m.v)).toEqual({ unread: sheet.gatesUnread!.retryAt });
  // Override refuses naming when afk reads the gates again, never asking for another press in a moment.
  const res = await m.press();
  expect(res.status).toBe(409);
  const { error } = (await res.json()) as { error: string };
  expect(error).toMatch(/^prd's gates couldn't be read, so nothing was overridden\. afk reads them again in \d+ seconds: press Override again then$/);
  expect(error).not.toMatch(/in a moment/);
}

beforeEach(() => {
  resetTfcStub();
  forgetKept();
  state.fail = false;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a gate judgement whose read keeps failing (AFK-9207)", () => {
  it("reads as couldn't be read, with when afk reads it again, at its first read", async () => {
    const m = await aMove();
    forgetKept();
    state.fail = true;
    await everyReader(m, Date.now());
  });

  it("reads as couldn't be read past twice its ttl after a good reading", async () => {
    const m = await aMove();
    forgetKept();
    const good = await m.move();
    expect(good.moves[1].gatesUnread).toBeUndefined();
    expect(good.moves[1].gates.find((g) => g.key === "soak")).toBeTruthy();
    state.fail = true;
    // Past twice the longest a judgement stands, no good reading answers for it.
    vi.useFakeTimers({ toFake: ["Date"] });
    const later = Date.now() + 2 * KEPT_MAX_MS + 60_000;
    vi.setSystemTime(later);
    await everyReader(m, later);
  });

  it("draws the good reading, refreshing, where a read after it fails inside twice its ttl", async () => {
    const m = await aMove();
    forgetKept();
    await m.move();
    state.fail = true;
    // A press drops it and reads it again, and that read fails.
    await refreshKept(stepTag(m.product.id, "prd", m.v));
    const row = await m.move();
    expect(row.moves[1].gatesUnread).toBeUndefined();
    expect(row.moves[1].refreshing?.readAt).toBeTruthy();
  });
});
