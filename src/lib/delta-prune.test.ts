import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import { DeltaPruner, pruneMark } from "@/lib/delta-prune";
import { DELTA_SWEEP_CURSOR, DELTA_SWEEP_DONE, DeltaSweep } from "@/lib/delta-sweep";
import { openStore } from "@/lib/store";
import { Transcript } from "@/lib/transcript";
import { TEST_DB } from "./store/test-store";

/**
 * The pruner's one promise (AFK-503): what it deletes changes nothing the
 * transcript fold produces. Every case here folds a stream twice — whole,
 * and without the deltas the pruner called dead — and compares snapshots.
 */

let seq = 0;
function ev(type: string, payload: unknown): SessionEvent {
  return { seq: ++seq, sessionId: "s1", type, payload, createdAt: "2026-10-01T00:00:00Z" };
}
const stream = (event: Record<string, unknown>) => ev("sdk", { type: "stream_event", event });
const start = (index: number, block: Record<string, unknown>) =>
  stream({ type: "content_block_start", index, content_block: block });
const textDelta = (index: number, text: string) =>
  stream({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
const stop = (index: number) => stream({ type: "content_block_stop", index });
const assistant = (content: unknown[]) =>
  ev("sdk", { type: "assistant", message: { content } });
const result = () => ev("sdk", { type: "result", subtype: "success", modelUsage: {} });

/** A message streamed and then landed, in the order the SDK really sends it. */
function message(text: string): SessionEvent[] {
  return [
    stream({ type: "message_start", message: {} }),
    start(0, { type: "text" }),
    textDelta(0, text.slice(0, 3)),
    textDelta(0, text.slice(3)),
    assistant([{ type: "text", text }]),
    stop(0),
    stream({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
    stream({ type: "message_stop" }),
  ];
}

function fold(events: SessionEvent[]) {
  const t = new Transcript();
  for (const e of events) t.apply(e);
  return t.snapshot();
}

function prune(events: SessionEvent[]): { kept: SessionEvent[]; dead: Set<number> } {
  const pruner = new DeltaPruner();
  const dead = new Set<number>();
  for (const e of events) for (const s of pruner.see(e.seq, pruneMark(e.type, e.payload))) dead.add(s);
  return { kept: events.filter((e) => !dead.has(e.seq)), dead };
}

describe("the delta pruner", () => {
  it("deletes a finished turn's deltas and nothing the fold reads", () => {
    const events = [
      ev("user_input", { text: "hi" }),
      ...message("hello there"),
      ...message("and again"),
      result(),
    ];
    const { kept, dead } = prune(events);
    const deltas = events.filter((e) => pruneMark(e.type, e.payload) === "delta" || pruneMark(e.type, e.payload) === "start");
    expect(dead.size).toBe(deltas.length);
    expect(fold(kept)).toEqual(fold(events));
  });

  it("keeps an interrupted message's deltas, which are the only record of its text", () => {
    const events = [
      ...message("first"),
      stream({ type: "message_start", message: {} }),
      start(0, { type: "text" }),
      textDelta(0, "cut o"),
      ev("sdk", { type: "user", message: { content: "[Request interrupted by user]" } }),
      result(),
      // The next turn's assistant must not retire them either: the fold
      // finished that placeholder at the result, so it is no longer streaming.
      ...message("next turn"),
      result(),
    ];
    const { kept } = prune(events);
    expect(kept.some((e) => (e.payload as { event?: { delta?: { text?: string } } }).event?.delta?.text === "cut o")).toBe(true);
    expect(fold(kept)).toEqual(fold(events));
  });

  it("retires a crashed message's deltas at the next assistant, as the fold does", () => {
    const events = [
      start(0, { type: "text" }),
      textDelta(0, "lost to a crash"),
      ev("status", { status: "starting" }),
      ...message("after the revive"),
      result(),
    ];
    const { kept, dead } = prune(events);
    expect(dead.has(events[1].seq)).toBe(true);
    expect(fold(kept)).toEqual(fold(events));
  });

  it("deletes a streamed tool call's input deltas once the call lands", () => {
    const tool = { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } };
    const events = [
      start(0, { type: "tool_use", id: "toolu_1", name: "Bash" }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":' } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"ls"}' } }),
      assistant([tool]),
      stop(0),
      ev("sdk", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "a\nb" }] } }),
      ...message("done"),
      result(),
    ];
    const { kept } = prune(events);
    expect(fold(kept)).toEqual(fold(events));
  });

  it("leaves no cut-off tool input behind for a later turn's stop to find", () => {
    // Found on the live board: a tool call cut off mid-input keeps its
    // deltas, and its buffer used to wait for the next stop on that index,
    // which pruning deletes. The fold now drops buffers with the placeholders.
    const events = [
      start(0, { type: "tool_use", id: "toolu_cut", name: "Bash" }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"comm' } }),
      result(),
      ...message("next turn"),
      result(),
    ];
    const { kept } = prune(events);
    expect(fold(kept)).toEqual(fold(events));
    expect(fold(events).toolJsonBuffers).toEqual([]);
  });

  it("leaves a message still being written alone, so a mid-turn joiner sees it", () => {
    const events = [...message("first"), start(0, { type: "text" }), textDelta(0, "in prog")];
    const { kept, dead } = prune(events);
    expect(dead.has(events.at(-1)!.seq)).toBe(false);
    expect(fold(kept)).toEqual(fold(events));
  });
});

describe("the store's marks", () => {
  it("agree with pruneMark, whatever order the payload's keys are in", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const s = await store.createSession("product", product.id, "t");
    const payloads: [string, unknown][] = [
      ["sdk", { type: "stream_event", event: { type: "content_block_start", index: 0 } }],
      ["sdk", { type: "stream_event", event: { index: 0, type: "content_block_delta" } }],
      ["sdk", { type: "assistant", message: { content: [] } }],
      ["sdk", { duration_api_ms: 1, type: "result" }],
      ["sdk", { type: "user", message: { content: "stream_event result assistant" } }],
      ["status", { status: "idle" }],
      ["sdk", { event: { type: "content_block_stop" }, type: "stream_event" }],
    ];
    for (const [type, payload] of payloads) await store.appendSessionEvent(s.id, type, payload);
    const marks = (await store.readPruneMarks(s.id, 0, 100)).map((r) => r.mark);
    expect(marks).toEqual(payloads.map(([type, payload]) => pruneMark(type, payload)));
  });
});

describe("the historic sweep", () => {
  it("prunes every session once, quietly, and then says it is done", async () => {
    let nudges = 0;
    const store = openStore(TEST_DB, { onWrite: () => nudges++ });
    const product = await store.createProduct("Widget");
    const sessions = await Promise.all([0, 1, 2].map(async (i) =>
      await store.createSession("product", product.id, `s${i}`),
    ));
    const streams = await Promise.all(sessions.map(async (s, i) => {
      seq = 0;
      const events = [...message(`turn ${i}`), result(), start(0, { type: "text" }), textDelta(0, "live")];
      return await Promise.all(events.map(async (e) => ({ ...e, seq: (await store.appendSessionEvent(s.id, e.type, e.payload)).seq })));
    }));
    const before = nudges;
    const sweep = new DeltaSweep(store);
    sweep.chunk = 3; // several steps per session
    while (await sweep.step());
    expect(await store.getSetting(DELTA_SWEEP_DONE)).not.toBeNull();
    expect(Number(await store.getSetting(DELTA_SWEEP_CURSOR))).toBeGreaterThan(0);
    // Only the done flag nudged.
    expect(nudges - before).toBe(1);
    for (const [i, s] of sessions.entries()) {
      const left = await store.listSessionEvents(s.id);
      const { kept } = prune(streams[i]);
      expect(left.map((e) => e.seq)).toEqual(kept.map((e) => e.seq));
      expect(fold(left)).toEqual(fold(streams[i]));
    }
  });
});
