import { describe, expect, it, vi } from "vitest";
import type { FullCopy } from "./full-copy-lines";

const stamped = vi.hoisted(() => [] as { id: string; group: string; patch: Record<string, unknown> }[]);
vi.mock("../store/bound/products", () => ({
  stampCopyWait: async (_by: unknown, id: string, group: string, patch: Record<string, unknown>) => (stamped.push({ id, group, patch }), true),
}));

const { ceilingCopyWait, ceilingReadyRest, copyWaitFor, copyWaitMet, copyWaitReading } = await import("./copy-wait");
const { reportOf } = await import("./full-copies");

/**
 * A Do parked on its own sandbox copy (AFK-10914): the wait it writes on a
 * copy queued or being made, the one the hour ceiling picks, and what the
 * park sweep reads of it each minute.
 */

function copy(o: Partial<FullCopy> = {}): FullCopy {
  return {
    group: "afk-tw-afk-1-kind",
    product: "p",
    ref: "AFK-1",
    holder: "session:s1",
    sha: "0".repeat(40),
    name: "kind",
    nodes: "one",
    state: "queued",
    step: "queued",
    output: "",
    requestedAt: "2026-11-26T01:00:00.000Z",
    ...o,
  };
}
const ahead = copy({ group: "afk-tw-afk-2-kind", ref: "AFK-2", holder: "session:s2", requestedAt: "2026-11-26T00:00:00.000Z" });

describe("a Do's wait on its own sandbox copy (AFK-10914)", () => {
  it("writes the copy's place in the sandbox's queue, and refuses a copy it doesn't hold or that is no longer queued or being made", async () => {
    expect(await copyWaitFor("s1", "kind", [ahead, copy()])).toEqual({ kind: "copy", group: "afk-tw-afk-1-kind", name: "kind", state: "queued", place: 2 });
    expect(await copyWaitFor("s1", "kind", [copy({ state: "installing" })])).toEqual({ kind: "copy", group: "afk-tw-afk-1-kind", name: "kind", state: "installing" });
    await expect(copyWaitFor("s1", "copy", [copy()])).rejects.toThrow(/you hold no copy copy in the sandbox/);
    await expect(copyWaitFor("s2", "kind", [copy()])).rejects.toThrow(/you hold no kind copy/);
    await expect(copyWaitFor("s1", "kind", [copy({ state: "ready" })])).rejects.toThrow(/is ready, not queued or being made/);
  });

  it("puts the ceiling's park on the copy the Do asked for first of those still queued or being made", async () => {
    const second = copy({ group: "afk-tw-afk-1-copy2", name: "copy2", state: "making", requestedAt: "2026-11-26T00:30:00.000Z" });
    const ready = copy({ group: "afk-tw-afk-1-copy", name: "copy", state: "ready", requestedAt: "2026-11-25T23:00:00.000Z" });
    expect(await ceilingCopyWait("s1", [ready, copy(), second])).toEqual({ kind: "copy", group: second.group, name: "copy2", state: "making" });
    expect(await ceilingCopyWait("s1", [ready])).toBeNull();
    // A Verify's copy is not one a Do's wait names.
    expect(await ceilingCopyWait("s1", [copy({ name: "verify" })])).toBeNull();
  });

  it("rests a Do holding only a ready copy of its own for half an hour beside it at the ceiling (AFK-11117)", async () => {
    const now = Date.parse("2026-11-27T05:20:00.000Z");
    expect(await ceilingReadyRest("s1", now, [copy({ state: "ready" })])).toEqual({ at: "2026-11-27T05:50:00.000Z", why: expect.stringContaining("its ready sandbox copy and the run in it kept"), for: "proving" });
    // None for a copy still queued, another session's, or a Verify's.
    const none = [["s1", copy()], ["s2", copy({ state: "ready" })], ["s1", copy({ name: "verify", state: "ready" })]] as const;
    expect(await Promise.all(none.map(([s, c]) => ceilingReadyRest(s, now, [c])))).toEqual([null, null, null]);
  });

  it("reads nothing to write while the copy's state and place stand, and only what changed once they move", () => {
    const wait = { kind: "copy" as const, group: "afk-tw-afk-1-kind", name: "kind" as const, state: "queued" as const, place: 2 };
    expect(copyWaitReading(wait, [ahead, copy()])).toBeNull();
    expect(copyWaitReading(wait, [copy()])).toEqual({ patch: { state: "queued", place: 1 } });
    expect(copyWaitReading(wait, [copy({ state: "making" })])).toEqual({ patch: { state: "making", place: undefined } });
    // Claimed from the queue and stored with no place, it stands.
    expect(copyWaitReading({ ...wait, state: "making", place: null }, [copy({ state: "making" })])).toBeNull();
    expect(copyWaitReading(wait, [copy({ state: "ready" })])).toEqual({ outcome: "ready" });
    expect(copyWaitReading(wait, [copy({ state: "failed" })])).toEqual({ outcome: "failed" });
    expect(copyWaitReading(wait, [copy({ state: "ending" })])).toEqual({ outcome: "gone" });
    expect(copyWaitReading(wait, [])).toEqual({ outcome: "gone" });
  });

  it("writes a move without meeting the wait, and how it ended with the meet", async () => {
    stamped.length = 0;
    const wait = { kind: "copy" as const, group: "afk-tw-afk-1-kind", name: "kind" as const, state: "queued" as const, place: 2 };
    expect(await copyWaitMet(wait, { id: "t1" }, async () => [ahead, copy()])).toBe(false);
    expect(stamped).toEqual([]);
    expect(await copyWaitMet(wait, { id: "t1" }, async () => [copy({ state: "making" })])).toBe(false);
    expect(await copyWaitMet(wait, { id: "t1" }, async () => [copy({ state: "ready" })])).toBe(true);
    expect(stamped).toEqual([
      { id: "t1", group: wait.group, patch: { state: "making", place: null } },
      { id: "t1", group: wait.group, patch: { outcome: "ready" } },
    ]);
  });

  it("is what pinned_copy names to a holder whose copy queues or is being made, beside its place", () => {
    expect(reportOf(copy(), [ahead, copy()])).toMatchObject({ queued: 2, next: expect.stringContaining('queued at place 2 in the sandbox\'s queue, and once room comes it takes 40 minutes or more: park on it with wait_for({ copy: "kind" })') });
    expect(reportOf(copy({ state: "making" }), [copy({ state: "making" })]).next).toContain('still being made, which takes 40 minutes or more: park on it with wait_for({ copy: "kind" }), which keeps its place');
    // A Verify's copy has no such wait.
    expect(reportOf(copy({ name: "verify", state: "making" }), []).next).toBe("still being made, which takes 40 minutes or more: call again to read it.");
  });
  it("tells a Do whose copy is ready how to wait on a long run inside it without losing the copy (AFK-11117)", () => {
    const kind = { memoryGiB: 16, cpus: 6 };
    for (const ready of [copy({ state: "ready", kind }), copy({ name: "copy", state: "ready" })]) {
      const { next } = reportOf(ready, [ready]);
      expect(next).toMatch(/It is kept while you rest_until a time or wait on an answer to your own question, with whatever runs in it: for a run longer than a few minutes, start it detached with its output in a file, and rest_until when to read it, rather than poll on a background timer, which afk parks after an hour on a rest of 30 minutes, the copy kept\. It ends when you land, park on anything else or close, or 24 hours after it was made/);
      expect(next).not.toContain("It ends when you land, rest or close");
    }
    // A Verify's copy ends with its round, as before.
    expect(reportOf(copy({ name: "verify", state: "ready" }), []).next).toContain("It ends when you land, rest or close");
  });
});
