import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";

/**
 * `sessionWarmth` (AFK-700) dates a session by its newest top-level assistant
 * turn, the one write that warms the prompt cache, never by its newest event
 * (AFK-8246): an idle end's own `session_ended`, or an adoption's `status`,
 * would otherwise read a session cold for an hour as warm.
 */
describe("sessionWarmth", () => {
  it("dates a session by its newest top-level turn, not by what was written after it", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
    const product = await store.createProduct("Warmth");
    const session = await store.createSession("product", product.id, "Ops", "ops_manager");
    await store.appendSessionEvent(session.id, "sdk", {
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [], usage: { input_tokens: 2, cache_read_input_tokens: 299_990, output_tokens: 8 } },
    });
    const turnAt = "2026-11-18T08:30:05.000Z";
    await sql("UPDATE session_events SET created_at = ? WHERE session_id = ?", turnAt, session.id);
    // A subagent's turn, an adoption's status and the idle end, all after it.
    await store.appendSessionEvent(session.id, "sdk", { type: "assistant", parent_tool_use_id: "toolu_sub", message: { usage: { input_tokens: 5_000 } } });
    await store.appendSessionEvent(session.id, "status", { status: "idle" });
    await store.appendSessionEvent(session.id, "session_ended", { by: "afk", idle: true });

    const warmth = await store.sessionWarmth(session.id);
    expect(Date.parse(warmth.lastAt!)).toBe(Date.parse(turnAt));
    expect(warmth.contextTokens).toBe(300_000);
  });

  it("reads no time where no top-level turn was written", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct("Warmth, unturned");
    const session = await store.createSession("product", product.id, "Ops", "ops_manager");
    await store.appendSessionEvent(session.id, "status", { status: "starting" });
    expect(await store.sessionWarmth(session.id)).toEqual({ lastAt: null, contextTokens: 0 });
  });

  it("reads a Kiro session's context from its newest afk_context share of the window (AFK-10254)", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct("Warmth, Kiro");
    const session = await store.createSession("todo", product.id, "Do", "do");
    await store.appendSessionEvent(session.id, "sdk", { type: "system", subtype: "afk_context", percent: 12, context_window: 1_000_000 });
    await store.appendSessionEvent(session.id, "sdk", { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "a" }] } });
    // A later reading without a window takes the window the earlier one gave.
    await store.appendSessionEvent(session.id, "sdk", { type: "system", subtype: "afk_context", percent: 24.5 });
    expect((await store.sessionWarmth(session.id)).contextTokens).toBe(245_000);
  });

  it("reads a turn's usage where it carries one, ahead of any afk_context", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct("Warmth, usage first");
    const session = await store.createSession("todo", product.id, "Do", "do");
    await store.appendSessionEvent(session.id, "sdk", { type: "system", subtype: "afk_context", percent: 50, context_window: 1_000_000 });
    await store.appendSessionEvent(session.id, "sdk", { type: "assistant", parent_tool_use_id: null, message: { usage: { input_tokens: 10, output_tokens: 5 } } });
    expect((await store.sessionWarmth(session.id)).contextTokens).toBe(15);
  });

  it("reads an afk_context that never gave a window, as Kiro's Auto's never does, against a 1M window", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct("Warmth, no window");
    const session = await store.createSession("todo", product.id, "Do", "do");
    await store.appendSessionEvent(session.id, "sdk", { type: "assistant", parent_tool_use_id: null, message: { content: [] } });
    await store.appendSessionEvent(session.id, "sdk", { type: "system", subtype: "afk_context", percent: 21.5 });
    expect((await store.sessionWarmth(session.id)).contextTokens).toBe(215_000);
  });
});
