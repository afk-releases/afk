import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MacJob } from "./types";

/** A Mac's side-port socket, as the `ws` server hands it over. */
class FakeSocket extends EventEmitter {
  sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  send(d: string) {
    this.sent.push(d);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
}

let socket: FakeSocket;
const lease = { id: "lease-1", kind: "simulator", state: "leased", macId: "mac-1", sessionId: "s-1" } as MacJob;
const { askMac } = vi.hoisted(() => ({ askMac: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ recording: true })) }));
vi.mock("./coordinator", () => ({ askMac }));
// The Mac dials back a moment after it is asked, so a Mac that refuses answers first, as a real one does.
vi.mock("./streams", async (actual) => ({
  ...(await actual<typeof import("./streams")>()),
  expectMacStream: vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(socket), 0))),
}));
vi.mock("./session-jobs", () => ({
  HTTP_HOLD_MS: 50_000,
  sessionJob: vi.fn(async (sessionId: string, id: string) => {
    if (sessionId !== "s-1" || id !== "lease-1") throw new Error(`no job ${id} of this session's`);
    return lease;
  }),
}));

let { startRecording, stopRecording, StopAgain } = await import("./recordings");

async function started(): Promise<string> {
  const going = startRecording(lease);
  await new Promise((r) => setTimeout(r, 5));
  socket.emit("message", Buffer.from(JSON.stringify({ started: 1 })), false);
  return (await going).recording;
}

async function read(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) out += Buffer.from(chunk).toString();
  return out;
}

/** A lease recorded on its own Mac (AFK-695): started there, stopped from afk, the clip back on the same socket. */
describe("recording a lease", () => {
  beforeEach(() => {
    socket = new FakeSocket();
    askMac.mockClear();
  });

  it("answers once the Mac has started, and stopping streams the clip back", async () => {
    const id = await started();
    const stopping = stopRecording("s-1", "lease-1", id);
    expect(socket.sent).toEqual([JSON.stringify({ stop: true })]);
    socket.emit("message", Buffer.from("mp4-"), true);
    socket.emit("message", Buffer.from("bytes"), true);
    socket.emit("close", 1000, Buffer.from(""));
    const { turns, clip, refetched } = await stopping;
    expect(refetched).toBe(false);
    expect(await read(clip)).toBe("mp4-bytes");
    // An agent from before AFK-677 sends no turns: the clip's first byte answers none.
    expect(turns).toEqual([]);
  });

  it("answers the screen's turns the Mac sends before the clip (AFK-677)", async () => {
    const id = await started();
    const stopping = stopRecording("s-1", "lease-1", id);
    const said = [{ orientation: 1, at: 100 }, { orientation: 3, at: 200 }];
    socket.emit("message", Buffer.from(JSON.stringify({ turns: [...said, { orientation: "x" }] })), false);
    const { turns, clip } = await stopping;
    expect(turns).toEqual(said);
    socket.emit("message", Buffer.from("mp4"), true);
    socket.emit("close", 1000, Buffer.from(""));
    expect(await read(clip)).toBe("mp4");
  });

  it("is stopped only by its own session, and only once", async () => {
    const id = await started();
    await expect(stopRecording("s-2", "lease-1", id)).rejects.toThrow(/no recording/);
    const stopping = stopRecording("s-1", "lease-1", id);
    socket.emit("message", Buffer.from(JSON.stringify({ turns: [] })), false);
    await stopping;
    // Stopped once, a second stop asks its Mac, which has nothing kept.
    askMac.mockRejectedValueOnce(new Error(`no recording ${id} of lease lease-1 is kept on this Mac`));
    await expect(stopRecording("s-1", "lease-1", id)).rejects.toThrow(/no recording .* is running, and its Mac has not kept it/);
  });

  it("hears nothing once its reader cancels, as a frame already in flight arrives (AFK-4446)", async () => {
    const id = await started();
    const stopping = stopRecording("s-1", "lease-1", id);
    socket.emit("message", Buffer.from("mp4"), true);
    const { clip } = await stopping;
    const reader = clip.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("mp4");
    await reader.cancel();
    expect(socket.closed).toEqual({ code: undefined, reason: undefined });
    expect(() => socket.emit("message", Buffer.from("late"), true)).not.toThrow();
    expect(() => socket.emit("close", 1000, Buffer.from(""))).not.toThrow();
  });

  it("errors a clip that broke off, so it never reads short as whole", async () => {
    const id = await started();
    const stopping = stopRecording("s-1", "lease-1", id);
    socket.emit("message", Buffer.from("mp4"), true);
    socket.emit("close", 4000, Buffer.from("the lease ended"));
    const { clip } = await stopping;
    await expect(read(clip)).rejects.toThrow(/the lease ended/);
  });

  it("says why, where it ended before it was stopped and its Mac kept nothing", async () => {
    const id = await started();
    socket.emit("close", 4000, Buffer.from("the recording ended: device shut down"));
    askMac.mockRejectedValueOnce(new Error(`no recording ${id} of lease lease-1 is kept on this Mac`));
    await expect(stopRecording("s-1", "lease-1", id)).rejects.toThrow(
      /ended before it was stopped: the recording ended: device shut down, and its Mac has not kept it: no recording/,
    );
  });

  it("throws away a recording of the lease nobody stopped when a new one starts on it (AFK-956)", async () => {
    const orphan = await started();
    const old = socket;
    socket = new FakeSocket();
    const id = await started();
    expect(id).not.toBe(orphan);
    // 4000: its Mac stops it and throws it away, so the new one is not refused.
    expect(old.closed?.code).toBe(4000);
    askMac.mockRejectedValueOnce(new Error(`no recording ${orphan} of lease lease-1 is kept on this Mac`));
    await expect(stopRecording("s-1", "lease-1", orphan)).rejects.toThrow(/no recording .* is running/);
    const stopping = stopRecording("s-1", "lease-1", id);
    expect(socket.sent).toEqual([JSON.stringify({ stop: true })]);
    socket.emit("close", 1000, Buffer.from(""));
    expect(await read((await stopping).clip)).toBe("");
  });

  it("refuses a lease given back while its Mac has yet to end it (AFK-5199)", async () => {
    await expect(startRecording({ ...lease, stopRequestedAt: "2026-11-29T11:00:00.000Z" })).rejects.toThrow(/is not a simulator lease that is up/);
    expect(askMac).not.toHaveBeenCalled();
  });

  it("refuses where the Mac could not start it", async () => {
    const going = startRecording(lease);
    await new Promise((r) => setTimeout(r, 5));
    socket.emit("close", 4000, Buffer.from("no lease lease-1 on this Mac"));
    await expect(going).rejects.toThrow(/could not record: no lease lease-1 on this Mac/);
  });

  it("gives up on one that never starts with 4000, so its Mac throws it away rather than keep it", async () => {
    vi.useFakeTimers();
    try {
      const going = startRecording(lease);
      going.catch(() => {});
      await vi.advanceTimersByTimeAsync(60_001);
      await expect(going).rejects.toThrow(/did not start/);
      expect(socket.closed?.code).toBe(4000);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** afk restarting while a lease records (AFK-928): the Mac keeps the recording, and a stop fetches it again. */
describe("a recording across afk restarting", () => {
  beforeEach(() => {
    socket = new FakeSocket();
    askMac.mockClear();
  });

  /** A fresh afk: nothing of the old one's in memory, its sockets gone. */
  async function restart(): Promise<void> {
    socket.emit("close", 1006, Buffer.from(""));
    delete (globalThis as { __afkMacRecordings?: unknown }).__afkMacRecordings;
    vi.resetModules();
    ({ startRecording, stopRecording, StopAgain } = await import("./recordings"));
    socket = new FakeSocket();
  }

  it("hands back its clip when the server restarted mid-recording, saying it was fetched again", async () => {
    const id = await started();
    expect(askMac.mock.calls[0][2]).toMatchObject({ jobId: "lease-1", recording: id });
    await restart();
    const stopping = stopRecording("s-1", "lease-1", id);
    await new Promise((r) => setTimeout(r, 5));
    // The lease's Mac is asked for that recording, and dials back a new socket for it.
    expect(askMac.mock.calls.at(-1)?.slice(0, 2)).toEqual(["mac-1", "recording"]);
    expect(askMac.mock.calls.at(-1)?.[2]).toMatchObject({ jobId: "lease-1", recording: id });
    // It sends at once, unasked: the fetch is the stop.
    expect(socket.sent).toEqual([]);
    socket.emit("message", Buffer.from(JSON.stringify({ turns: [{ orientation: 1, at: 5 }] })), false);
    socket.emit("message", Buffer.from("whole-clip"), true);
    socket.emit("close", 1000, Buffer.from(""));
    const { turns, clip, refetched } = await stopping;
    expect(refetched).toBe(true);
    expect(turns).toEqual([{ orientation: 1, at: 5 }]);
    expect(await read(clip)).toBe("whole-clip");
  });

  it("fetches again one whose clip broke off mid-stop", async () => {
    const id = await started();
    const stopping = stopRecording("s-1", "lease-1", id);
    socket.emit("message", Buffer.from("half"), true);
    const first = await stopping;
    await restart();
    await expect(read(first.clip)).rejects.toThrow(/stopped sending/);
    const fetching = stopRecording("s-1", "lease-1", id);
    await new Promise((r) => setTimeout(r, 5));
    socket.emit("message", Buffer.from("all of it"), true);
    socket.emit("close", 1000, Buffer.from(""));
    const again = await fetching;
    expect(again.refetched).toBe(true);
    expect(await read(again.clip)).toBe("all of it");
  });

  it("still refuses another session's, and says so where the Mac kept nothing", async () => {
    const id = await started();
    await restart();
    await expect(stopRecording("s-2", "lease-1", id)).rejects.toThrow(/no job lease-1 of this session's/);
    expect(askMac).toHaveBeenCalledTimes(1);
    askMac.mockRejectedValueOnce(new Error(`no recording ${id} of lease lease-1 is kept on this Mac`));
    await expect(stopRecording("s-1", "lease-1", id)).rejects.toThrow(/its Mac has not kept it: no recording .* kept on this Mac/);
  });
});

/** A stop held to its door's cut (AFK-8181): before the clip, one deadline from the request's arrival; after, a bound on the Mac's quiet. */
describe("a stop the Mac is slow to answer", () => {
  beforeEach(() => {
    socket = new FakeSocket();
    askMac.mockClear();
    askMac.mockImplementation(async () => ({ recording: true }));
  });

  it("asks to be sent again by its deadline while the Mac still finishes the take, and lets the socket go so the Mac keeps it", async () => {
    const id = await started();
    vi.useFakeTimers();
    try {
      const stopping = stopRecording("s-1", "lease-1", id, Date.now() + 50_000);
      stopping.catch(() => {});
      await vi.advanceTimersByTimeAsync(49_999);
      expect(socket.closed).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await expect(stopping).rejects.toBeInstanceOf(StopAgain);
      // Not 4000, which would throw the take away.
      expect(socket.closed).toEqual({ code: undefined, reason: undefined });
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks to be sent again where the Mac is still sending it on the socket afk let go", async () => {
    const id = await started();
    socket.emit("close", 1006, Buffer.from(""));
    askMac.mockRejectedValueOnce(new Error(`recording ${id} is being sent already`));
    await expect(stopRecording("s-1", "lease-1", id)).rejects.toBeInstanceOf(StopAgain);
  });

  it("takes the fetch's dial-back and the turns from one deadline", async () => {
    const id = await started();
    socket.emit("close", 1006, Buffer.from(""));
    vi.useFakeTimers();
    try {
      // The Mac answers the fetch at 30 s and dials back, then sends nothing.
      askMac.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r({ recording: true }), 30_000)));
      const stopping = stopRecording("s-1", "lease-1", id, Date.now() + 50_000);
      stopping.catch(() => {});
      await vi.advanceTimersByTimeAsync(50_000);
      await expect(stopping).rejects.toThrow(StopAgain);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a clip whose Mac goes quiet past STREAM_IDLE_MS in afk's words, and keeps the take", async () => {
    const { STREAM_IDLE_MS } = await import("./streams");
    const id = await started();
    vi.useFakeTimers();
    try {
      const stopping = stopRecording("s-1", "lease-1", id);
      socket.emit("message", Buffer.from("mp4"), true);
      const { clip } = await stopping;
      const reader = clip.getReader();
      expect(Buffer.from((await reader.read()).value!).toString()).toBe("mp4");
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS - 1);
      socket.emit("message", Buffer.from("-more"), true);
      expect(Buffer.from((await reader.read()).value!).toString()).toBe("-more");
      const ended = reader.read();
      ended.catch(() => {});
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS);
      await expect(ended).rejects.toThrow(/sent nothing of the recording for 50 s/);
      expect(socket.closed).toEqual({ code: undefined, reason: undefined });
    } finally {
      vi.useRealTimers();
    }
  });
});
