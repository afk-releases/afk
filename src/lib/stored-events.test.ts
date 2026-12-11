import { describe, expect, it } from "vitest";
import { onStoredEvent, tellStored } from "./stored-events";
import type { SessionEvent } from "./domain/chrome-status";

/** What a write to the store alone tells a session's open streams (AFK-13835). */
describe("an event written to the store alone", () => {
  const event = (sessionId: string): SessionEvent => ({ seq: 1, sessionId, type: "owner_changed", payload: {}, createdAt: "2026-12-11T10:00:00.000Z" });

  it("reaches each listener of its session, past one that throws, and fails nobody's write", () => {
    const heard: string[] = [];
    const stops = [
      onStoredEvent("s1", () => {
        throw new Error("a stream that has gone");
      }),
      onStoredEvent("s1", (e) => heard.push(`s1:${e.type}`)),
      onStoredEvent("s2", (e) => heard.push(`s2:${e.type}`)),
    ];
    expect(() => tellStored(event("s1"))).not.toThrow();
    for (const stop of stops) stop();
    tellStored(event("s1"));
    expect(heard).toEqual(["s1:owner_changed"]);
  });
});
