import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { quietStream, streamOf, type Sink } from "./quiet-stream";

describe("quietStream (AFK-4557)", () => {
  it("does nothing on an enqueue, close or error after the reader cancelled", async () => {
    let sink!: Sink;
    const cancel = vi.fn();
    const reader = quietStream({ start: (s) => (sink = s), cancel }).getReader();
    sink.enqueue(new Uint8Array([1]));
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    await reader.cancel("gone");
    expect(cancel).toHaveBeenCalledWith("gone");
    expect(sink.open).toBe(false);
    expect(sink.enqueue(new Uint8Array([2]))).toBe(false);
    expect(() => sink.close()).not.toThrow();
    expect(() => sink.error(new Error("late"))).not.toThrow();
  });
});

describe("streamOf (AFK-4557)", () => {
  it("streams the first bytes, then the source's, to its end", async () => {
    const out = new PassThrough();
    const body = streamOf(out, { first: new Uint8Array(Buffer.from("a")) });
    out.end("bc");
    expect(Buffer.from(await new Response(body).arrayBuffer()).toString()).toBe("abc");
  });

  it("pauses the source past the mark, and once cancelled destroys it and hears nothing more", async () => {
    const out = new PassThrough({ highWaterMark: 4 });
    const cancel = vi.fn();
    const reader = streamOf(out, { highWaterMark: 4, cancel }).getReader();
    out.write(Buffer.alloc(8));
    await new Promise((r) => setTimeout(r, 20));
    expect(out.isPaused()).toBe(true);
    await reader.cancel();
    expect(cancel).toHaveBeenCalledOnce();
    expect(out.destroyed).toBe(true);
    expect(out.listenerCount("data")).toBe(0);
  });
});
