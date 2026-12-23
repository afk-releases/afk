import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";
import { longExplorationEvents, Q3_ENTRIES, RESULT_TOP, seedPicture, seedTranscript, type SeedEvent } from "./hub-seed-long-exploration";

/**
 * The long exploration a copy carries (AFK-14901): Q3's 10,000 events in
 * AFK-14150's shape, as exploration AFK-14886's plan gives it, so the session
 * pane's work is proved at a real transcript's size.
 */

type Block = { type: string; name?: string; input?: unknown; text?: string; thinking?: string; content?: unknown };
const blockOf = (e: SeedEvent) => ((e.payload.message as { content?: Block[] } | undefined)?.content ?? [])[0];
const at = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.floor(q * (xs.length - 1))];
const near = (got: number, want: number, within: number) => expect(Math.abs(got - want) / want, `${got} against ${want}`).toBeLessThan(within);

describe("a long exploration's events (AFK-14901)", () => {
  const events = longExplorationEvents(Q3_ENTRIES, { id: "p1", name: "Ada" });
  const blocks = events.map(blockOf);
  const calls = blocks.filter((b) => b?.type === "tool_use");
  const results = blocks.filter((b) => b?.type === "tool_result");
  const resultText = (b: Block) => (typeof b.content === "string" ? b.content : (b.content as { text: string }[])[0].text);
  const turns = events.filter((e) => e.payload.type === "result").length;

  it("hold Q3's 10,000 within 5%, in whole turns, and the same on every seed", () => {
    expect(events.length).toBeLessThanOrEqual(Q3_ENTRIES);
    expect(events.length).toBeGreaterThan(Q3_ENTRIES * 0.95);
    expect(events.at(-1)!.payload.type).toBe("result");
    expect(JSON.stringify(longExplorationEvents(500))).toBe(JSON.stringify(longExplorationEvents(500)));
  });

  it("take about 21 calls a turn, a person's message every fifth turn, and an empty thinking block before about 55% of calls", () => {
    near(calls.length / turns, 21, 0.1);
    const people = events.filter((e) => e.type === "user_input");
    expect(people.length).toBe(Math.ceil(turns / 5));
    expect(people[0].payload.person).toEqual({ id: "p1", name: "Ada" });
    const thinking = blocks.filter((b) => b?.type === "thinking");
    near(thinking.length / calls.length, 0.55, 0.05);
    expect(thinking.every((b) => b.thinking === "")).toBe(true);
    // The CLI's own system events, which were 41% of AFK-14150's.
    near(events.filter((e) => e.payload.type === "system").length / events.length, 0.41, 0.1);
  });

  it("are mostly Bash, then afk's document, todo and design tools, Read and Write", () => {
    const count = (name: string) => calls.filter((c) => c.name === name).length;
    expect(count("Bash") / calls.length).toBeGreaterThan(0.4);
    const afkTools = calls.filter((c) => c.name!.startsWith("mcp__harness__")).length;
    expect(afkTools).toBeGreaterThan(count("Read"));
    expect(count("Read")).toBeGreaterThan(count("Write"));
    expect(count("Write")).toBeGreaterThan(0);
    for (const tool of ["read_doc", "read_todo", "read_design", "search_docs", "search_todos", "edit_doc"]) expect(count(`mcp__harness__${tool}`)).toBeGreaterThan(0);
  });

  it("size inputs, results and texts as AFK-14150's were", () => {
    const inputs = calls.map((c) => JSON.stringify(c.input).length);
    near(at(inputs, 0.5), 239, 0.1);
    near(at(inputs, 0.9), 1669, 0.1);
    const sizes = results.map(resultText).map((t) => t.length);
    near(at(sizes, 0.5), 1369, 0.1);
    near(at(sizes, 0.9), 11763, 0.1);
    expect(Math.max(...sizes)).toBe(RESULT_TOP);
    const texts = blocks.filter((b) => b?.type === "text").map((b) => b.text!);
    near(at(texts.map((t) => t.length), 0.5), 768, 0.1);
    near(at(texts.map((t) => t.length), 0.9), 3630, 0.1);
    // Markdown as a session writes it: lists, code fences and tables.
    expect(texts.some((t) => /^- /m.test(t))).toBe(true);
    expect(texts.some((t) => t.includes("```ts\n"))).toBe(true);
    expect(texts.some((t) => t.includes("|---|---|---|"))).toBe(true);
  });

  it("carry a picture in about one result in twenty, the SDK's own output beside each Bash result", () => {
    const pictured = results.filter((b) => Array.isArray(b.content));
    near(pictured.length / results.length, 0.05, 0.3);
    const picture = seedPicture();
    expect(Buffer.from(picture, "base64").subarray(1, 4).toString("ascii")).toBe("PNG");
    near(picture.length, 100_000, 0.1);
    expect((pictured[0].content as { source: { data: string } }[])[1].source.data).toBe(picture);
    const toolOf = new Map(calls.map((c) => [(c as { id?: string }).id, c.name]));
    const answered = events.filter((e) => blockOf(e)?.type === "tool_result");
    const withOutput = answered.filter((e) => e.payload.tool_use_result);
    expect(withOutput.length).toBe(calls.filter((c) => c.name === "Bash").length);
    for (const e of withOutput) {
      expect(toolOf.get((blockOf(e) as { tool_use_id?: string }).tool_use_id)).toBe("Bash");
      expect((e.payload.tool_use_result as { stdout: string }).stdout).toBe(resultText(blockOf(e)));
    }
  });

  it("are written in order, a second apart from the first stamp", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const product = await store.createProduct(`Long ${Math.random()}`);
    const session = await store.createSession("product", product.id, "A long exploration");
    const few = events.slice(0, 1_200);
    const from = new Date("2026-01-05T09:00:00.000Z");
    expect(await seedTranscript(conn.db, session.id, few, from)).toBe(1_200);
    const stored = await store.listSessionEvents(session.id);
    expect(stored.map((e) => e.type)).toEqual(few.map((e) => e.type));
    expect(stored.map((e) => e.payload)).toEqual(few.map((e) => e.payload));
    expect(new Date(stored[0].createdAt).toISOString()).toBe(from.toISOString());
    expect(new Date(stored[1_199].createdAt).getTime() - from.getTime()).toBe(1_199_000);
  });
});
