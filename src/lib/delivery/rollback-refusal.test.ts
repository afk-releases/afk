/**
 * afk's refused rollback beside a Delivery item on the breached target
 * (AFK-15292), on a real store and real git: the refusal goes on the record
 * through the rollback's own world, and the item and its evaluation stand.
 */

import { beforeAll, describe, expect, it, vi } from "vitest";
import type { TargetsBreach } from "./targets-gate";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-rollback-refusal-"));
});

// The subject's git starts from a small process of the file's own (AFK-6046).
vi.mock("node:child_process", async (actual) => (await import("../exec-relay-testing")).execFileStandIn(await actual()));

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deferred-questions")), ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/sessions")), ...(await import("../store/bound/products")) };
const { startRepos, world } = await import("../proposed-deliveries-testing");
const { policy } = await import("./delivery-testing");
const { parseOpsSchedule } = await import("../ops-schedule");
const { evaluateDelivery } = await import("./deliver");
const { AFK_ROLLBACK_JOB } = await import("./gate");
const { platformRollbackWorld, rollBackBreaches } = await import("./rollback");

beforeAll(startRepos);

const LINES = "deliver: hub by ops_manager\nwatch: 30m\nrollback: hub";

describe("afk's refused rollback of a target a Delivery item stands on (AFK-15292)", () => {
  /** hub ran `ran` in turn, the last breached, and the ops manager's item for a newer version waits on a person. */
  async function breached(before: boolean) {
    const w = await world();
    const { sha: newer } = await w.landDeploy({ "hub/values.yaml": "b: 2" });
    const { sha: carded } = await w.landDeploy({ "hub/values.yaml": "b: 3" });
    let last = "";
    for (const version of before ? [w.deploy0, newer] : [newer]) {
      const at = new Date().toISOString();
      last = (await w.evaluated("hub", version)).id;
      await db.updateDelivery(last, { state: "delivered", confirmedAt: at, finishedAt: at });
    }
    const ops = await db.createSession("product", w.product.id, "Candidate held", "ops_manager");
    const standing = await db.recordEvaluation({ productId: w.product.id, target: "hub", version: carded, changes: [], changeText: "~ release", pins: {}, sessionId: ops.id, job: "ops_manager" });
    const item = await db.deferQuestion({
      productId: w.product.id,
      todoId: null,
      sessionId: ops.id,
      question: `Deliver ${carded.slice(0, 7)} to hub`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "afk", target: "hub", version: carded, changeSet: standing.changeText, what: "the next release" } },
    });
    const breach: TargetsBreach = { id: last, target: "hub", label: "targets: 1 route over Q1 1 s; roll back first", detail: ["GET /: p95 4,000 ms"] };
    const gates = policy(LINES);
    const { schedule } = parseOpsSchedule(`\`\`\`ops-schedule\n${LINES}\n\`\`\`\n`)!;
    const real = await platformRollbackWorld();
    const act = () => rollBackBreaches(w.product, schedule, [breach], { ...real, evaluate: (p, target, version, who) => evaluateDelivery(p, target, version, who, gates) });
    const byAfk = () => db.listDeliveries(w.product.id, { target: "hub", job: AFK_ROLLBACK_JOB, limit: null });
    const incidents = async () => (await db.listOpenTodosForProduct(w.product.id)).filter((t) => t.incident);
    return { standing, item, act, byAfk, incidents };
  }

  it.each([
    { refused: "by the item itself, which holds the target", before: true, why: /waits on the user's card, and an evaluation now would void it/ },
    { refused: "as the target ran nothing before", before: false, why: /and it ran none/ },
  ])("records it refused $refused, once, and leaves the item and its evaluation as they were", async ({ before, why }) => {
    const w = await breached(before);
    expect(await w.act()).toMatchObject([{ state: "refused", why: expect.stringMatching(why) }]);
    expect(await db.getDelivery(w.standing.id)).toEqual(w.standing);
    expect(await db.getDeferredQuestion(w.item.id)).toMatchObject({ answeredAt: null, withdrawnAt: null });
    // The refusal is the record that the breach was acted on: a second tick adds no row and no incident.
    expect(await w.act()).toMatchObject([{ state: "refused", why: expect.stringMatching(why) }]);
    expect(await w.byAfk()).toMatchObject([{ state: "refused", judgement: expect.stringMatching(why), what: expect.stringMatching(/^afk's rollback: /) }]);
    expect(await w.incidents()).toHaveLength(1);
  });
});
