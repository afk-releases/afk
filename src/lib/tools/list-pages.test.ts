import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * `list_deliveries` and `list_tools` past 100 (AFK-8984): each once gave at
 * most 100 rows with no way to the rest. Now each answers a page and, where
 * older rows follow, `more.before`, which reads the next page; walking every
 * page reaches every row once, in order. Each burst is made at one held
 * time, so only the insertion tiebreak puts the rows in order.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-list-pages-"));
});

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")), ...(await import("../store/bound/tools")) };
const { deliveryTools } = await import("./delivery");
const { declaredToolTools } = await import("./declared-tools");
const { keptOutput, RECORD_LINES } = await import("../declared-tools");

const run = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(await (tools.find((t) => t.name === name) as TextTool).run(args as never));

/** Every page of a list, by its `more.before`, and the rows each gave. */
async function walk(read: (before?: string) => Promise<{ rows: string[]; more?: { before: string } }>) {
  const all: string[] = [];
  let before: string | undefined;
  for (let pages = 0; pages < 20; pages++) {
    const got = await read(before);
    all.push(...got.rows);
    if (!got.more) return all;
    before = got.more.before;
  }
  throw new Error("more pages than rows");
}

/** Holds Date alone at one instant, so every row a burst writes shares its time. */
const holdClock = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-23T01:00:00.000Z"));
};

describe("list pages past the old most (AFK-8984)", () => {
  afterEach(() => vi.useRealTimers());

  it("list_deliveries reaches every delivery, past 100, a page at a time", async () => {
    const p = await db.createProduct(`list pages ${Math.random().toString(36).slice(2)}`);
    const made: string[] = [];
    holdClock();
    for (let i = 0; i < 130; i++) {
      const d = await db.recordEvaluation({ productId: p.id, target: "stg", version: String(i).padStart(40, "0"), changes: [], changeText: "", pins: {}, sessionId: null, job: null });
      made.push(d.id);
    }
    expect(new Set((await db.listDeliveries(p.id, { limit: null })).map((d) => d.createdAt)).size).toBe(1);
    const tools = deliveryTools({ productId: p.id, sessionId: "sess-ops", approve: async () => ({ approved: true }) });
    const seen = await walk(async (before) => {
      const got = await run(tools, "list_deliveries", { limit: 100, ...(before ? { before } : {}) });
      return { rows: got.deliveries.map((d: { delivery: string }) => d.delivery), more: got.more };
    });
    expect(seen).toEqual([...made].reverse());
  });

  it("list_tools reaches every call, past 100, a page at a time", async () => {
    const p = await db.createProduct(`tool pages ${Math.random().toString(36).slice(2)}`);
    const made: string[] = [];
    holdClock();
    for (let i = 0; i < 130; i++) {
      const c = await db.recordToolCall({ productId: p.id, tool: "terraform-plan", step: "hub-infra", args: { i }, command: ["plan"], sessionId: "s-ops", job: "ops_manager", state: "ok" });
      made.push(c.id);
    }
    expect(new Set((await db.listToolCalls(p.id, { limit: null })).map((c) => c.startedAt)).size).toBe(1);
    const tools = declaredToolTools({ productId: p.id, sessionId: "s-ops" });
    const seen = await walk(async (before) => {
      const got = await run(tools, "list_tools", { limit: 100, ...(before ? { before } : {}) });
      return { rows: got.calls.map((c: { call: string }) => c.call), more: got.more };
    });
    expect(seen).toEqual([...made].reverse());
  });
});

describe("a declared tool's output in its record (AFK-8984)", () => {
  it("keeps the head and the tail past RECORD_LINES, and says how many lines it cut between them", () => {
    const out = Array.from({ length: 1_000 }, (_, i) => `line ${i}`).join("\n");
    const kept = keptOutput(out).split("\n");
    expect(kept).toHaveLength(RECORD_LINES + 1);
    expect(kept[0]).toBe("line 0");
    expect(kept[RECORD_LINES / 2]).toBe("… 800 lines cut here; the first and last 100 are kept …");
    expect(kept.at(-1)).toBe("line 999");
    expect(keptOutput("one\ntwo")).toBe("one\ntwo");
  });
});
