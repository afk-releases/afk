import { describe, expect, it, vi } from "vitest";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * `list_deliveries` shows a confirming call from its start (AFK-5809): its
 * delivery still reads `evaluated` while the call waits in its target's
 * queue or reads the target for drift, which for a Terraform plan takes
 * minutes. The adapter is a stand-in whose drift read waits until the test lets it go.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-list-confirming-"));
});

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { deliveryTools } = await import("./delivery");
const { confirmDelivery } = await import("../delivery/deliver");
const { changeText } = await import("../delivery/change-set");
const { helmTarget } = await import("../delivery/helm");

type Listed = { deliveries: { delivery: string; state: string; confirming?: { since: string; step: string } }[] };

async function listed(productId: string): Promise<Listed["deliveries"]> {
  const tools: HarnessTool[] = deliveryTools({ productId, sessionId: "sess-ops", approve: async () => ({ approved: true }) });
  const list = tools.find((t) => t.name === "list_deliveries") as TextTool;
  return (JSON.parse(await list.run({} as never)) as Listed).deliveries;
}

const POLICY = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as never,
  getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: bundle by do\n```\n" }) as never,
};
const DO = { sessionId: "sess-do", job: "do" };
const ITEM = { adapter: "workload" as const, what: "release bundle", where: "fixture", from: "0.1", to: "0.2" };

describe("list_deliveries' confirming calls (AFK-5809)", () => {
  it("shows the call while its delivery still reads evaluated, with the step it is on, and nothing once it ends", async () => {
    const p = await db.createProduct(`list confirming ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(p.id, "fixture-deploy");
    const product = (await db.getProduct(p.id))!;
    await db.putDeliveryTarget(product.id, "bundle", { kind: "helm", repo: "fixture-deploy", script: "deploy/install.sh", context: "fixture", credential: "unused", health: null });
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
      const d = await db.recordEvaluation({ productId: product.id, target: "bundle", version: "a".repeat(40), changes: [ITEM], changeText: changeText([ITEM]), pins: {}, sessionId: DO.sessionId, job: DO.job });
      expect((await listed(product.id)).find((r) => r.delivery === d.id)?.confirming).toBeUndefined();

      const before = new Date().toISOString();
      const call = confirmDelivery(product, d.id, { changeSet: d.changeText, what: "the bundle" }, DO, undefined, { world: POLICY });
      await reached;
      const during = (await listed(product.id)).find((r) => r.delivery === d.id)!;
      expect(during).toMatchObject({ state: "evaluated", confirming: { step: "reading bundle as it stands" } });
      expect(during.confirming!.since >= before).toBe(true);

      release();
      expect((await call).state).toBe("delivered");
      const after = (await listed(product.id)).find((r) => r.delivery === d.id)!;
      expect([after.state, after.confirming ?? null]).toEqual(["delivered", null]);
    } finally {
      for (const s of stand) s.mockRestore();
    }
  });
});
