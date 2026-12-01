import { describe, expect, it, vi } from "vitest";
import type { PlaceTally } from "../domain/delivery-chains";
import type { HarnessTool, TextTool } from "../harness-tool";
import { BUCKETS, hourOf } from "../route-timings";

/** `list_deliveries` shows what each target's probes answered over the last hour (AFK-4639). */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-list-probes-"));
});

const db = { ...(await import("../store/bound/place-readings")), ...(await import("../store/bound/products")) };
const { deliveryTools } = await import("./delivery");

const tally = (productId: string, target: string, url: string, status: string, at: number, errors = 0): PlaceTally => ({
  productId,
  target,
  url,
  hour: hourOf(at),
  version: "v1",
  status,
  requests: 2,
  errors,
  histogram: new Array(BUCKETS).fill(0),
  bytes: 0,
  bytesMax: 0,
});

function listDeliveries(productId: string): TextTool {
  const tools: HarnessTool[] = deliveryTools({ productId, sessionId: "sess-ops", approve: async () => ({ approved: true }) });
  return tools.find((t) => t.name === "list_deliveries") as TextTool;
}

describe("list_deliveries' probes (AFK-4639)", () => {
  it("lists each target's probes from the hour an hour ago falls in, and only the named target's where one is named", async () => {
    const product = await db.createProduct(`list probes ${Math.random().toString(36).slice(2)}`);
    const now = Date.now();
    await db.addPlaceTallies([
      tally(product.id, "stg", "tcp://db.example.com:5432", "open", now),
      tally(product.id, "prd", "HEAD https://example.com/ 200", "503", now, 2),
      // Three hours back: past what it shows.
      tally(product.id, "stg", "tcp://db.example.com:5432", "refused", now - 3 * 3_600_000, 2),
    ]);
    const all = JSON.parse(await listDeliveries(product.id).run({} as never)) as { probes: { target: string; probe: string; status: string; requests: number; errors: number }[] };
    expect(all.probes.map((p) => [p.target, p.probe, p.status, p.requests, p.errors])).toEqual([
      ["prd", "HEAD https://example.com/ 200", "503", 2, 2],
      ["stg", "tcp://db.example.com:5432", "open", 2, 0],
    ]);
    const stg = JSON.parse(await listDeliveries(product.id).run({ target: "stg" } as never)) as typeof all;
    expect(stg.probes.map((p) => p.target)).toEqual(["stg"]);
  });
});
