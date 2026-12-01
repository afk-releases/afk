import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { browserSocket, notTheBoard } from "./design-render";
import { refusedLoopbackPort } from "../../cell-agent/free-ports.fixture.ts";

/** A Chrome's DevTools endpoint that answers /json/version after `delayMs`. */
async function slowChrome(delayMs: number): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => {
    setTimeout(() => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1/devtools/browser/x" }));
    }, delayMs);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  return { server, port: (server.address() as { port: number }).port };
}

let open: Server | null = null;
afterEach(async () => {
  if (open) await new Promise((ok) => open!.close(ok));
  open = null;
});

describe("a session's browser socket (AFK-2208)", () => {
  // A fresh Chrome on a loaded machine took over 1.5 s to answer, and its
  // stills went to a launched browser: one that is up but slow is waited for.
  it("waits for a Chrome that answers slowly", async () => {
    const chrome = await slowChrome(2_000);
    open = chrome.server;
    expect(await browserSocket(chrome.port)).toBe("ws://127.0.0.1/devtools/browser/x");
  }, 15_000);

  it("gives up on one that answers past the wait", async () => {
    const chrome = await slowChrome(1_000);
    open = chrome.server;
    expect(await browserSocket(chrome.port, 200)).toBeNull();
  });

  it("knows at once that nothing listens on a closed port", async () => {
    // Held for the case, where a port a closed server freed is any process's to take (AFK-11448).
    const { port, close } = await refusedLoopbackPort();
    try {
      const at = Date.now();
      expect(await browserSocket(port)).toBeNull();
      expect(Date.now() - at).toBeLessThan(1_000);
    } finally {
      await close();
    }
  });
});

describe("a page that isn't the board (AFK-2820)", () => {
  const page = { status: 200, type: "text/html", text: "", height: null };

  it("takes an HTML page its server answered with a success, or with no status the browser says", () => {
    expect(notTheBoard("the board", page)).toBeNull();
    expect(notTheBoard("the board", { ...page, status: null })).toBeNull();
    expect(notTheBoard("the board", { ...page, status: 304 })).toBeNull();
  });

  it("refuses the design origin's plain-text 404, saying what loaded", () => {
    expect(notTheBoard("the still page", { ...page, status: 404, type: "text/plain", text: "this link has expired or is not afk's\n" })).toBe(
      `the still page answered 404 with text/plain ("this link has expired or is not afk's"), not a board, so it has no still`,
    );
  });

  it("refuses an HTML error page, and a plain-text page with a success", () => {
    expect(notTheBoard("the board", { ...page, status: 410 })).toMatch(/^the board answered 410 with text\/html/);
    expect(notTheBoard("the board", { ...page, type: "text/plain" })).toMatch(/^the board answered 200 with text\/plain/);
  });
});
