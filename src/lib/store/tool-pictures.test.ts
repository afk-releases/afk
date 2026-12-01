import { describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "../domain/chrome-status";
import { Transcript } from "../transcript";
import { openPgDb } from "./connection";
import { pgliteDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";
import { makeSessions } from "./sessions";
import { storedSdkMessage } from "./tool-pictures";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Each tool picture is stored once (AFK-3673): `tool_use_result` keeps what a
 * picture is, and drops the data `message.content` already holds.
 */

const still = (n: number) => `iVBORw0KGgo${"A".repeat(4000)}${n}`;
const image = (n: number) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: still(n) } });
const text = (t: string) => ({ type: "text", text: t });

/** A read_design result: its manifest, then eight stills, each with its title. */
function readDesignResult() {
  const blocks: unknown[] = [text('{"id":"d1","title":"Plan"}')];
  for (let n = 1; n <= 8; n++) blocks.push(text(`Board ${n}`), image(n));
  return {
    type: "user",
    message: { role: "user", content: [{ tool_use_id: "toolu_design", type: "tool_result", content: blocks }] },
    parent_tool_use_id: null,
    session_id: "cli",
    tool_use_result: blocks,
  };
}

/** The built-in Read tool on an image. */
function readImageResult() {
  return {
    type: "user",
    message: { role: "user", content: [{ tool_use_id: "toolu_read", type: "tool_result", content: [image(9)] }] },
    tool_use_result: {
      type: "image",
      file: { base64: still(9), type: "image/png", originalSize: 3000, dimensions: { originalWidth: 390, originalHeight: 844 } },
    },
  };
}

/** An Agent call's result, which sessions read by query_history (AFK-511). */
function agentResult() {
  return {
    type: "user",
    message: { role: "user", content: [{ tool_use_id: "toolu_agent", type: "tool_result", content: [text("found it")] }] },
    tool_use_result: {
      status: "completed",
      content: [text("found it")],
      resolvedModel: "claude-opus-5-5",
      usage: { input_tokens: 10, output_tokens: 5 },
      totalDurationMs: 1200,
    },
  };
}

const assistantCalls = {
  type: "assistant",
  message: {
    content: [
      { type: "tool_use", id: "toolu_design", name: "mcp__harness__read_design", input: { design: "d1" } },
      { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/x/shot.png" } },
      { type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "look", prompt: "look" } },
    ],
  },
};

const occurrences = (json: string, needle: string) => json.split(needle).length - 1;

describe("storedSdkMessage", () => {
  it("drops each picture's data from tool_use_result, keeping its type, source type and media type", () => {
    const message = readDesignResult();
    const stored = storedSdkMessage(message) as ReturnType<typeof readDesignResult>;
    expect(stored.message).toBe(message.message);
    expect(stored.tool_use_result).toHaveLength(17);
    expect(stored.tool_use_result[0]).toBe(message.tool_use_result[0]);
    expect(stored.tool_use_result[2]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png" } });
    const json = JSON.stringify(stored);
    for (let n = 1; n <= 8; n++) expect(occurrences(json, still(n))).toBe(1);
    // The live event is left alone.
    expect(occurrences(JSON.stringify(message), still(1))).toBe(2);
  });

  it("drops the Read tool's file.base64 and keeps the rest of file", () => {
    const stored = storedSdkMessage(readImageResult()) as ReturnType<typeof readImageResult>;
    expect(stored.tool_use_result).toEqual({
      type: "image",
      file: { type: "image/png", originalSize: 3000, dimensions: { originalWidth: 390, originalHeight: 844 } },
    });
    expect(occurrences(JSON.stringify(stored), still(9))).toBe(1);
  });

  it("stores an Agent call's result, a picture message.content doesn't hold, and anything else as it arrives", () => {
    const agent = agentResult();
    expect(storedSdkMessage(agent)).toBe(agent);
    const elsewhere = { ...readDesignResult(), message: { role: "user", content: [{ type: "tool_result", content: [image(99)] }] } };
    expect(storedSdkMessage(elsewhere)).toBe(elsewhere);
    const textOnly = { type: "user", message: { content: "hi" }, tool_use_result: "hi" };
    expect(storedSdkMessage(textOnly)).toBe(textOnly);
    expect(storedSdkMessage(assistantCalls)).toBe(assistantCalls);
    expect(storedSdkMessage(null)).toBeNull();
  });
});

function open() {
  const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
  const identity = makeIdentity(db);
  return { db, products: makeProducts(db, identity, () => false), sessions: makeSessions(db, identity) };
}

async function aSession(store: ReturnType<typeof open>) {
  const product = await store.products.createProduct(`Pictures ${Math.random()}`);
  return store.sessions.createSession("product", product.id, "a pictures check");
}

function folded(events: SessionEvent[]) {
  const t = new Transcript();
  for (const e of events) t.apply(e);
  return t.snapshot();
}

const conversation = () => [assistantCalls, readDesignResult(), readImageResult(), agentResult()];

describe("a session's sdk events", () => {
  it("are stored with each picture once by both writes, and fold as the messages that arrived do", async () => {
    const store = open();
    const direct = await aSession(store);
    const delivered = await aSession(store);
    for (const m of conversation()) await store.sessions.appendSessionEvent(direct.id, "sdk", m);
    await store.sessions.setSessionRunner(delivered.id, "a runner");
    const live = await store.sessions.appendRunnerDelivery(
      delivered.id,
      "a runner",
      conversation().map((message, i) => ({ seq: i + 1, message })),
    );
    // What a delivery hands its live viewers is the message as it came.
    expect(occurrences(JSON.stringify(live[1].event.payload), still(1))).toBe(2);
    for (const id of [direct.id, delivered.id]) {
      const events = await store.sessions.listSessionEvents(id);
      const json = JSON.stringify(events.map((e) => e.payload));
      for (let n = 1; n <= 9; n++) expect(occurrences(json, still(n))).toBe(1);
      expect((events[3].payload as ReturnType<typeof agentResult>).tool_use_result).toEqual(agentResult().tool_use_result);
      const arrived = events.map((e, i) => ({ ...e, payload: conversation()[i] }));
      expect(folded(events)).toEqual(folded(arrived));
    }
  });

  it("leave a row stored before whole, and it folds as one stored now does (Verification standard 2.4)", async () => {
    const store = open();
    const old = await aSession(store);
    const now = await aSession(store);
    const driver = await store.db.driver;
    for (const m of conversation()) {
      await driver.query("INSERT INTO session_events (session_id, type, payload) VALUES ($1, 'sdk', $2::json)", [
        old.id,
        JSON.stringify(m),
      ]);
      await store.sessions.appendSessionEvent(now.id, "sdk", m);
    }
    const before = await store.sessions.listSessionEvents(old.id);
    expect(before.map((e) => e.payload)).toEqual(conversation());
    const after = await store.sessions.listSessionEvents(now.id);
    const bySeq = (events: SessionEvent[]) => events.map((e, i) => ({ ...e, seq: i + 1, createdAt: "" }));
    expect(folded(bySeq(before))).toEqual(folded(bySeq(after)));
  });
});
