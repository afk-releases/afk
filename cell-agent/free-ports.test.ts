import { connect, createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { refusedLoopbackPort } from "./free-ports.fixture.ts";

/** What a listen on `port` at `host` (every address where none) meets: "listening", or its error's code. */
function listenOn(port: number, host?: string): Promise<string> {
  const s = createServer();
  return new Promise((resolve) => {
    s.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
    s.listen(port, host, () => s.close(() => resolve("listening")));
  });
}

/** What a connect to `port` at `host` meets: "connected", or its error's code. */
function connectTo(port: number, host = "127.0.0.1"): Promise<string> {
  return new Promise((resolve) => {
    const c = connect(port, host);
    c.once("connect", () => (c.destroy(), resolve("connected")));
    c.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
  });
}

// Linux alone, as the helper says.
describe.runIf(process.platform === "linux")("a refused port on 127.0.0.1 (AFK-11448)", () => {
  it("refuses a connect, and no listen can take it, until it is let go", async () => {
    const { host, port, close } = await refusedLoopbackPort();
    try {
      expect(host).toBe("127.0.0.1");
      expect(await connectTo(port)).toBe("ECONNREFUSED");
      expect(await connectTo(port, "localhost")).toBe("ECONNREFUSED");
      for (const at of ["127.0.0.1", "::", "0.0.0.0", undefined, "127.0.0.2"]) expect([at, await listenOn(port, at)]).toEqual([at, "EADDRINUSE"]);
    } finally {
      await close();
    }
    expect(await listenOn(port, "127.0.0.1")).toBe("listening");
  });
  it("picks another port where another socket shares the one connect() gave it (AFK-11721)", async () => {
    const seen: number[] = [];
    // The first pick reads as shared with a TIME-WAIT of another connection's, as /proc/net/tcp lists one.
    const holders = (port: number) => (seen.push(port), seen.length === 1 ? ["own", "beside", `TIME-WAIT on ${port}`] : ["own", "beside"]);
    const { port, close } = await refusedLoopbackPort(holders);
    try {
      expect(seen).toHaveLength(2);
      expect(port).toBe(seen[1]);
      expect(port).not.toBe(seen[0]);
      expect(await connectTo(port)).toBe("ECONNREFUSED");
    } finally {
      await close();
    }
  });

  it("throws naming the holders once 20 picks were each shared", async () => {
    let picks = 0;
    await expect(refusedLoopbackPort(() => (picks++, ["own", "beside", "TIME-WAIT"]))).rejects.toThrow(/each of 20 ports connect\(\) picked was shared; the last, \d+, by:\nown\nbeside\nTIME-WAIT/);
    expect(picks).toBe(20);
  });

  it("keeps the first pick where the sockets can't be read", async () => {
    let picks = 0;
    const { port, close } = await refusedLoopbackPort(() => (picks++, undefined));
    try {
      expect(picks).toBe(1);
      expect(await connectTo(port)).toBe("ECONNREFUSED");
    } finally {
      await close();
    }
  });
});
