// @vitest-environment jsdom
//
// scripts/transcript-bench.mts (AFK-14901): its arguments, its sums, and what
// it sets in the page, run here on fixture fibers and a stand-in stream.

import { describe, expect, it } from "vitest";
import { blockingMs, IN_PAGE, median, openingOf, perKey, readArgs } from "./transcript-bench.mts";

type Bench = {
  renders: number;
  commits: number;
  frame: string | null;
  sources: EventTarget[];
  feed: (id: string) => void;
  stop: () => void;
  fed: number;
};

describe("transcript-bench", () => {
  it("reads its arguments, the page defaulting to the session's own", () => {
    expect(readArgs(["--url", "https://copy.test/", "--session", "s1"])).toEqual({ url: "https://copy.test", session: "s1", page: "/sessions/s1", keys: 30, engines: ["chromium", "webkit"] });
    expect(readArgs(["--url", "u", "--session", "s1", "--page", "/explorations?session=s1", "--keys", "12", "--engine", "chromium"])).toMatchObject({ page: "/explorations?session=s1", keys: 12, engines: ["chromium"] });
    expect(() => readArgs(["--url", "u"])).toThrow(/usage/);
    expect(() => readArgs(["--url", "u", "--session", "s", "--engine", "gecko"])).toThrow(/--engine/);
    expect(() => readArgs(["--url", "u", "--session", "s", "--keys", "0"])).toThrow(/--keys/);
  });

  it("sums the blocking time past 50 ms a task, and takes a median", () => {
    expect(blockingMs([40, 60, 150.5])).toBe(110.5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(openingOf([40, 60, 150.5])).toEqual({ longestTaskMs: 150.5, blockingMs: 110.5, longTasks: 3 });
    expect(openingOf([])).toEqual({ longestTaskMs: 0, blockingMs: 0, longTasks: 0 });
  });

  it("gives each CDP duration a key, in milliseconds", () => {
    const before = { TaskDuration: 1, ScriptDuration: 0.5, RecalcStyleDuration: 0.1, LayoutDuration: 0.2 };
    const after = { TaskDuration: 1.3, ScriptDuration: 0.6, RecalcStyleDuration: 0.16, LayoutDuration: 0.23 };
    expect(perKey(before, after, 10)).toEqual({ mainThreadMs: 30, scriptMs: 10, styleMs: 6, layoutMs: 3 });
  });

  it("counts the components that did work at a commit, skipping a subtree that bailed out", () => {
    // A stand-in EventSource, which jsdom lacks, for the wrapper to extend.
    (window as unknown as { EventSource: unknown }).EventSource = class extends EventTarget {};
    new Function(IN_PAGE)();
    const b = (window as unknown as { __bench: Bench }).__bench;
    const hook = (window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__: { inject: (r: unknown) => number; onCommitFiberRoot: (id: number, root: unknown) => void } }).__REACT_DEVTOOLS_GLOBAL_HOOK__;
    const id = hook.inject({});
    const kept = { tag: 0, flags: 1, child: null, sibling: null, alternate: null };
    // A memo that bailed out: its child is its alternate's, so the component under it isn't visited.
    const bailed = { tag: 14, flags: 0, child: kept, sibling: null, alternate: { child: kept } };
    const host = { tag: 5, flags: 1, child: null, sibling: bailed, alternate: null };
    const worked = { tag: 0, flags: 1, child: host, sibling: null, alternate: null };
    const idle = { tag: 11, flags: 0, child: null, sibling: null, alternate: null };
    worked.sibling = idle as never;
    hook.onCommitFiberRoot(id, { current: { tag: 3, flags: 0, child: worked, sibling: null, alternate: null } });
    expect([b.renders, b.commits]).toEqual([1, 1]);
  });

  it("keeps the stream's first state frame and feeds it text deltas, newest seq last", async () => {
    const b = (window as unknown as { __bench: Bench }).__bench;
    const Wrapped = (window as unknown as { EventSource: new (url: string) => EventTarget }).EventSource;
    const es = new Wrapped("/api/sessions/s1/stream");
    const heard: { seq: number; payload: { event: { type: string } } }[] = [];
    es.addEventListener("message", (e) => heard.push(JSON.parse((e as MessageEvent).data)));
    es.dispatchEvent(new MessageEvent("state", { data: "first" }));
    es.dispatchEvent(new MessageEvent("state", { data: "second" }));
    expect(b.frame).toBe("first");
    b.feed("s1");
    await new Promise((r) => setTimeout(r, 120));
    b.stop();
    expect(heard.slice(0, 3).map((e) => e.payload.event.type)).toEqual(["message_start", "content_block_start", "content_block_delta"]);
    expect(heard.length).toBeGreaterThan(4);
    expect(heard.every((e, i) => i === 0 || e.seq > heard[i - 1].seq)).toBe(true);
    expect(b.fed).toBe(heard.length - 2);
  });
});
