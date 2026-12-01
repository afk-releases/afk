import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MacJob } from "./types";

/** A Mac's side-port socket, as the `ws` server hands it over. */
class FakeSocket extends EventEmitter {
  closed = false;
  close() {
    this.closed = true;
  }
}

let socket: FakeSocket;
const build = { id: "build-1", kind: "build", state: "done", macId: "mac-1", result: { app: "/out/App.app" } } as unknown as MacJob;
const { askMac } = vi.hoisted(() => ({ askMac: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ sent: true })) }));
vi.mock("./coordinator", () => ({ askMac }));
vi.mock("./streams", async (actual) => ({ ...(await actual<typeof import("./streams")>()), expectMacStream: vi.fn(async () => socket) }));

const { fetchJobFile } = await import("./files");
const { STREAM_IDLE_MS } = await import("./streams");

async function read(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) out += Buffer.from(chunk).toString();
  return out;
}

/** A job's file, sent up a Mac's socket (AFK-4446). */
describe("fetching a job's file", () => {
  beforeEach(() => {
    socket = new FakeSocket();
  });

  it("streams what the Mac sends, whole", async () => {
    const { name, body } = await fetchJobFile(build, "app");
    expect(name).toBe("App.app.tar.gz");
    socket.emit("message", Buffer.from("tar-"));
    socket.emit("message", Buffer.from("bytes"));
    socket.emit("close", 1000, Buffer.from(""));
    expect(await read(body)).toBe("tar-bytes");
  });

  it("fetches a build's whole log from its Mac, past the tail its row keeps, and refuses one for a lease (AFK-8995)", async () => {
    const whole = Array.from({ length: 5000 }, (_, i) => `line ${i} of a long build`).join("\n");
    expect(whole.length).toBeGreaterThan(64_000);
    const { name, contentType, body } = await fetchJobFile(build, "log");
    expect([name, contentType]).toEqual(["build-1.log", "text/plain; charset=utf-8"]);
    expect(askMac).toHaveBeenLastCalledWith("mac-1", "send", expect.objectContaining({ jobId: "build-1", what: "log" }), expect.any(Number));
    socket.emit("message", Buffer.from(whole));
    socket.emit("close", 1000, Buffer.from(""));
    expect(await read(body)).toBe(whole);
    const lease = { id: "lease-1", kind: "simulator", state: "leased", macId: "mac-1" } as unknown as MacJob;
    await expect(fetchJobFile(lease, "log")).rejects.toThrow("job lease-1 is not a build or a test, which keep a log");
  });

  it("errors a send that broke off, so it never reads short as whole", async () => {
    const { body } = await fetchJobFile(build, "app");
    socket.emit("message", Buffer.from("tar"));
    socket.emit("close", 4000, Buffer.from("the Mac went away"));
    await expect(read(body)).rejects.toThrow(/the Mac went away/);
  });

  it("closes the socket once its reader cancels, and hears nothing after", async () => {
    const { body } = await fetchJobFile(build, "app");
    const reader = body.getReader();
    socket.emit("message", Buffer.from("tar"));
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("tar");
    await reader.cancel();
    expect(socket.closed).toBe(true);
    expect(() => socket.emit("message", Buffer.from("late"))).not.toThrow();
    expect(() => socket.emit("close", 1000, Buffer.from(""))).not.toThrow();
    expect(() => socket.emit("error", new Error("late"))).not.toThrow();
  });

  it("ends a send whose Mac goes quiet past STREAM_IDLE_MS in afk's words, never reading short as whole (AFK-8181)", async () => {
    vi.useFakeTimers();
    try {
      const { body } = await fetchJobFile(build, "app");
      const reader = body.getReader();
      // A long send that keeps coming is never cut, however long it takes in all.
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS - 1);
        socket.emit("message", Buffer.from("x"));
        expect(Buffer.from((await reader.read()).value!).toString()).toBe("x");
      }
      const ended = reader.read();
      ended.catch(() => {});
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS);
      await expect(ended).rejects.toThrow(/the Mac sent nothing of app for 50 s/);
      expect(socket.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
