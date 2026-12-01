import { describe, expect, it, vi } from "vitest";
import type { HarnessTool, TextTool } from "../harness-tool";
import type { HelmTargetSpec } from "../domain/releases";

/**
 * `deliver`'s withdrawal (AFK-12493): the asking role takes back an
 * evaluation it reads as wrong, from any of its sessions, rather than leaving
 * the confirm wake to send a later session to confirm it. The adapter is a
 * helm stand-in, so nothing reaches a cluster; the Terraform run a withdrawal
 * discards is `delivery.test.ts`'s, on the Terraform Cloud stub.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-withdraw-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = {
  ...(await import("../store/bound/deliveries")),
  ...(await import("../store/bound/products")),
  ...(await import("../store/bound/sessions")),
  ...(await import("../store/bound/delivery-verdicts")),
};
const { deliveryTools } = await import("./delivery");
const { confirmDelivery } = await import("../delivery/deliver");
const { confirmDue } = await import("../proposed-deliveries");
const { changeText } = await import("../delivery/change-set");
const { helmTarget } = await import("../delivery/helm");
const { CONFIRM_DELIVERY_WAKE_TASK } = await import("../wakes");

const ITEM = { adapter: "workload" as const, what: "release bundle", where: "fixture", from: "0.1", to: "0.2" };
const policy = (line: string) => ({
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as never,
  getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${line}\n\`\`\`\n` }) as never,
});

async function world() {
  const p = await db.createProduct(`withdraw ${Math.random().toString(36).slice(2)}`);
  await db.createProductRepo(p.id, "fixture-deploy");
  await db.setProductRole(p.id, "ops_manager", true);
  const product = (await db.getProduct(p.id))!;
  const helm: HelmTargetSpec = { kind: "helm", repo: "fixture-deploy", script: "deploy/install.sh", context: "fixture", credential: null, health: null };
  await db.putDeliveryTarget(product.id, "bundle", helm);
  // The evaluator, the later session the confirm wake starts, and a Do.
  const evaluator = await db.createSession("product", product.id, "Ops manager", "ops_manager");
  const woken = await db.createSession("product", product.id, "Delivery ready", "ops_manager");
  const d = await db.recordEvaluation({ productId: product.id, target: "bundle", version: "a".repeat(40), changes: [ITEM], changeText: changeText([ITEM]), pins: {}, sessionId: evaluator.id, job: "ops_manager" });
  const deliver = (sessionId: string) => deliveryTools({ productId: product.id, sessionId }).find((t) => t.name === "deliver") as TextTool;
  const due = async () => (await confirmDue(product, { underWay: () => false, evidenceNow: async () => null, woken: async () => false })).map((x) => x.id);
  return { product, evaluator, woken, d, deliver, due };
}

describe("deliver's withdrawal (AFK-12493)", () => {
  it("lets a second session of the asking role withdraw an evaluation, which then ends withdrawn and leaves the confirm wake", async () => {
    const w = await world();
    expect(await w.due()).toEqual([w.d.id]);
    const out = JSON.parse(await w.deliver(w.woken.id).run({ delivery: w.d.id, withdraw: "its change set writes one variable where five were meant" } as never));
    expect(out).toMatchObject({ delivery: w.d.id, state: "withdrawn" });
    expect(out.judgement).toBe(`withdrawn by ops_manager session ${w.woken.id}: its change set writes one variable where five were meant`);
    const row = (await db.getDelivery(w.d.id))!;
    expect([row.state, row.sessionId, row.finishedAt !== null]).toEqual(["withdrawn", w.evaluator.id, true]);
    expect(await w.due()).toEqual([]);
    expect((await db.evaluatedDeliveries(w.product.id)).map((x) => x.id)).not.toContain(w.d.id);
    // A confirming call that comes after it, as the evaluator's own would, hands back what it became and runs nothing.
    const confirmed = await confirmDelivery(w.product, w.d.id, { changeSet: w.d.changeText, what: "the bundle" }, { sessionId: w.evaluator.id, job: "ops_manager" }, undefined, { world: policy("deliver: bundle by ops_manager") });
    expect(confirmed.state).toBe("withdrawn");
  });

  it("refuses a session of another job, and an evaluation no longer waiting on its confirming call", async () => {
    const w = await world();
    const todo = await db.createSession("product", w.product.id, "Do", "do");
    await expect(w.deliver(todo.id).run({ delivery: w.d.id, withdraw: "wrong" } as never)).rejects.toThrow(/only the session that asked for it, or another session of its role, may withdraw it/);
    expect((await db.getDelivery(w.d.id))!.state).toBe("evaluated");
    await w.deliver(w.evaluator.id).run({ delivery: w.d.id, withdraw: "wrong" } as never);
    await expect(w.deliver(w.woken.id).run({ delivery: w.d.id, withdraw: "wrong again" } as never)).rejects.toThrow(/is withdrawn, so there is no evaluation to withdraw/);
    await expect(w.deliver(w.woken.id).run({ delivery: w.d.id, withdraw: "x", what: "y" } as never)).rejects.toThrow(/delivery and withdraw alone/);
  });

  it("settles the role verdicts the evaluation asked for, told, so no judge rules on it", async () => {
    const w = await world();
    const asked = await db.askDeliveryVerdict({ productId: w.product.id, target: "bundle", version: w.d.version, deliveryId: w.d.id, judge: "security_lead", digest: "the-digest", lines: [], askerJob: "ops_manager", askerSessionId: w.evaluator.id });
    await w.deliver(w.woken.id).run({ delivery: w.d.id, withdraw: "the secret behind it is malformed" } as never);
    const settled = (await db.getDeliveryVerdict(asked.verdict.id))!;
    expect([settled.outcome, settled.note, settled.toldAt !== null]).toEqual(["superseded", "its delivery was withdrawn: the secret behind it is malformed", true]);
    expect(await db.openDeliveryVerdicts(w.product.id)).toEqual([]);
  });

  it("refuses while a confirming call is under way, naming its step", async () => {
    const w = await world();
    let reading!: () => void;
    const reached = new Promise<void>((r) => (reading = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const stand = [
      vi.spyOn(helmTarget, "evaluate").mockImplementation(async () => {
        reading();
        await held;
        return { items: [ITEM], pins: {} };
      }),
      vi.spyOn(helmTarget, "execute").mockImplementation(async () => {}),
      vi.spyOn(helmTarget, "verify").mockImplementation(async () => {}),
    ];
    try {
      const call = confirmDelivery(w.product, w.d.id, { changeSet: w.d.changeText, what: "the bundle" }, { sessionId: w.evaluator.id, job: "ops_manager" }, undefined, { world: policy("deliver: bundle by ops_manager") });
      await reached;
      await expect(w.deliver(w.woken.id).run({ delivery: w.d.id, withdraw: "wrong" } as never)).rejects.toThrow(/a confirming call is under way on delivery .*, reading bundle as it stands, so it can't be withdrawn now/);
      release();
      expect((await call).state).toBe("delivered");
    } finally {
      for (const s of stand) s.mockRestore();
    }
  });

  it("runs nothing after a card's Accept where the delivery leaves evaluated during the drift read", async () => {
    const w = await world();
    let ran = 0;
    let answered = false;
    const execute = vi.spyOn(helmTarget, "execute").mockImplementation(async () => void ran++);
    // The row moves during the drift read after the Accept, past the call's own check of the state, as any write that moves it from evaluated there would.
    const evaluate = vi.spyOn(helmTarget, "evaluate").mockImplementation(async () => {
      if (answered) await db.updateDelivery(w.d.id, { state: "withdrawn", judgement: "withdrawn meanwhile", finishedAt: new Date().toISOString() }, { from: "evaluated" });
      return { items: [ITEM], pins: {} };
    });
    const stand = [evaluate, vi.spyOn(helmTarget, "verify").mockImplementation(async () => {})];
    try {
      const approve = async () => {
        answered = true;
        return { approved: true };
      };
      const out = await confirmDelivery(w.product, w.d.id, { changeSet: w.d.changeText, what: "the bundle" }, { sessionId: w.evaluator.id, job: "ops_manager" }, approve, { world: policy("deliver: bundle by ops_manager, ask") });
      expect(out.state).toBe("withdrawn");
      expect(ran).toBe(0);
      expect((await db.getDelivery(w.d.id))!.state).toBe("withdrawn");
    } finally {
      execute.mockRestore();
      for (const s of stand) s.mockRestore();
    }
  });

  it("is named by the confirm wake and by deliver's description", async () => {
    const w = await world();
    const tool = w.deliver(w.woken.id) as HarnessTool & { description: string };
    expect(tool.description).toContain("call with the delivery and `withdraw`");
    expect(String(CONFIRM_DELIVERY_WAKE_TASK)).toContain("withdraw it with deliver, giving the delivery and `withdraw`");
  });
});
