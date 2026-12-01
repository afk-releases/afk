import { describe, expect, it } from "vitest";
import { dataFrame, FrameReader, jsonFrame, MAX_FRAME } from "./shell-wire";

/** The frames a hub's server and a shell pod's agent speak over an exec (AFK-1124). */
describe("shell-wire", () => {
  it("reads back what was written, JSON and data alike", () => {
    const reader = new FrameReader();
    const frames = reader.push(Buffer.concat([jsonFrame({ op: "attach", id: "a" }), dataFrame(Buffer.from([0, 1, 255]))]));
    expect(frames).toEqual([
      { kind: "json", message: { op: "attach", id: "a" } },
      { kind: "data", data: Buffer.from([0, 1, 255]) },
    ]);
  });

  /* An exec cuts the stream wherever it likes: one byte at a time is the worst of it. */
  it("reassembles frames that arrive a byte at a time", () => {
    const reader = new FrameReader();
    const bytes = Buffer.concat([dataFrame(Buffer.from("héllo")), jsonFrame({ type: "replayed" })]);
    const frames = [];
    for (const b of bytes) frames.push(...reader.push(Buffer.from([b])));
    expect(frames).toEqual([
      { kind: "data", data: Buffer.from("héllo") },
      { kind: "json", message: { type: "replayed" } },
    ]);
  });

  it("carries bytes of any length as frames of at most MAX_FRAME, and refuses a message past it at the writer (AFK-8997)", () => {
    const big = Buffer.alloc(MAX_FRAME * 2 + 7, 7);
    const frames = new FrameReader().push(dataFrame(big));
    expect(frames.map((f) => (f.kind === "data" ? f.data.length : -1))).toEqual([MAX_FRAME, MAX_FRAME, 7]);
    // Buffer's own compare: toEqual walks 2 MiB a byte at a time, 3.5 s of the file (AFK-10149).
    expect(Buffer.concat(frames.map((f) => (f.kind === "data" ? f.data : Buffer.alloc(0)))).equals(big)).toBe(true);
    expect(() => jsonFrame({ text: "x".repeat(MAX_FRAME) })).toThrow(/past the 1048576 a frame carries/);
    const head = Buffer.from([0x44, 0, 0, 0, 0]);
    head.writeUInt32BE(MAX_FRAME + 1, 1);
    expect(() => new FrameReader().push(head)).toThrow(/out of step/);
  });

  it("refuses a stream that is out of step rather than reading on wrongly", () => {
    expect(() => new FrameReader().push(Buffer.from("hello there"))).toThrow(/out of step/);
  });
});
