import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import { slimEvent, slimEvents } from "@/lib/slim-event";
import { Transcript } from "@/lib/transcript";

/**
 * What a browser is sent of a session's events (AFK-3672): no picture's
 * bytes and no `tool_use_result`, and the same transcript as the events
 * themselves would fold to.
 */

const PNG = "iVBORw0KGgo".repeat(50_000);
const SECRET = "[redacted: stripe test key …4f2a]";

let seq = 0;
function ev(type: string, payload: unknown): SessionEvent {
  return { seq: ++seq, sessionId: "s1", type, payload, createdAt: "2026-10-29T13:24:00Z" };
}

/** A `read_design` call and its result as the SDK hands them over: the result twice. */
function readDesign(): SessionEvent[] {
  const blocks = [
    { type: "text", text: `Design "Plan" v3, boards: 2. ${SECRET}` },
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
  ];
  return [
    ev("sdk", {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "d1", name: "mcp__harness__read_design", input: { design: "x" } }] },
    }),
    ev("sdk", {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "d1", content: blocks }] },
      tool_use_result: blocks,
    }),
    ev("sdk", {
      type: "user",
      message: { content: [{ type: "text", text: "a look" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: PNG } }] },
    }),
    ev("user_input", { text: "thanks" }),
  ];
}

const size = (events: SessionEvent[]) => JSON.stringify(events).length;

describe("slimEvent", () => {
  it("drops every picture's data and tool_use_result, keeping what each picture is", () => {
    const [, result, look] = readDesign();
    const slim = slimEvent(result).payload as Record<string, { content: { content: unknown[] }[] }>;
    expect(slim).not.toHaveProperty("tool_use_result");
    expect(slim.message.content[0].content).toEqual([
      { type: "text", text: `Design "Plan" v3, boards: 2. ${SECRET}` },
      { type: "image", source: { type: "base64", media_type: "image/png" } },
      { type: "image", source: { type: "base64", media_type: "image/png" } },
    ]);
    const slimLook = slimEvent(look).payload as { message: { content: unknown[] } };
    expect(slimLook.message.content[1]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg" } });
    expect(JSON.stringify(slimEvent(result)).length).toBeLessThan(1_000);
  });

  it("leaves the stored event alone, and returns an event with nothing to drop as it is", () => {
    const events = readDesign();
    const before = JSON.stringify(events);
    slimEvents(events);
    expect(JSON.stringify(events)).toBe(before);
    expect(slimEvent(events[0])).toBe(events[0]);
    expect(slimEvent(events[3])).toBe(events[3]);
  });

  it("folds to the same items as the events themselves, counting a secret once", () => {
    const events = readDesign();
    const raw = new Transcript();
    const slim = new Transcript();
    for (const e of events) raw.apply(e);
    for (const e of slimEvents(events)) slim.apply(e);
    expect(slim.snapshot().items).toEqual(raw.snapshot().items);
    // The raw result counts its secret once per copy, in content and in tool_use_result.
    expect(raw.redactions).toBe(2);
    expect(slim.redactions).toBe(1);
    expect(size(slimEvents(events))).toBeLessThan(size(events) / 1000);
  });

  it("shows each slimmed picture as [image], as the fold always has", () => {
    const t = new Transcript();
    for (const e of slimEvents(readDesign())) t.apply(e);
    const tool = t.snapshot().items.find((i) => i.kind === "tool");
    expect(tool).toMatchObject({ result: `Design "Plan" v3, boards: 2. ${SECRET}\n[image]\n[image]` });
  });
});
