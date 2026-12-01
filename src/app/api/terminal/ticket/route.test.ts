import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * POST /api/terminal/ticket while the listener isn't bound yet (AFK-8254): a
 * new hub leader's door reaches it a second before its boot binds the side
 * port, so the route waits for the port up to its bound rather than answering
 * 503 at once. The listener is bound through a second copy of `pty-state.ts`,
 * as instrumentation's bundle holds its own (Verification standard 2.15).
 */

type Server = { http: null; port: number | null; tickets: Map<string, unknown>; failed?: boolean };
const g = globalThis as unknown as { __afkPtyServer?: Server };

function ticket() {
  return new Request("http://board.test/api/terminal/ticket", { method: "POST", headers: { origin: "http://board.test" } });
}

/** The listener as instrumentation's copy of `pty-state.ts` holds it, set up and not yet bound. */
async function heldBack(): Promise<Server> {
  vi.resetModules();
  const state = await import("@/lib/pty-state");
  state.setPtyServer({ http: null as never, port: null, tickets: new Map() });
  vi.resetModules();
  return state.ptyServer() as unknown as Server;
}

afterEach(() => {
  vi.useRealTimers();
  delete g.__afkPtyServer;
});

describe("a ticket before the terminal's listener is bound", () => {
  it("waits for the bind and answers with the port", async () => {
    const server = await heldBack();
    const { POST } = await import("./route");
    const answer = POST(ticket());
    await new Promise((resolve) => setTimeout(resolve, 120));
    server.port = 65_001;
    const res = await answer;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ticket: string; port: number };
    expect(body.port).toBe(65_001);
    expect(body.ticket).toEqual(expect.any(String));
    expect(server.tickets.size).toBe(1);
  });

  it("answers at once where the port is already bound", async () => {
    const server = await heldBack();
    server.port = 65_002;
    vi.useFakeTimers();
    const { POST } = await import("./route");
    const res = await POST(ticket());
    expect(res.status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers 503 once the bound passes with nothing bound", async () => {
    await heldBack();
    const { POST } = await import("./route");
    vi.useFakeTimers();
    let settled = false;
    const answer = POST(ticket()).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(9_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    const res = await answer;
    expect(res.status).toBe(503);
  });

  it("answers 503 at once where the bind failed", async () => {
    const server = await heldBack();
    server.failed = true;
    vi.useFakeTimers();
    const { POST } = await import("./route");
    const res = await POST(ticket());
    expect(res.status).toBe(503);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers 503 at once where the listener's port is taken", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const { port } = taken.address() as { port: number };
    vi.stubEnv("AFK_PTY_PORT", String(port));
    try {
      vi.resetModules();
      const { startPtyServer } = await import("@/lib/pty-server");
      startPtyServer();
      await vi.waitFor(() => expect(g.__afkPtyServer?.failed).toBe(true));
      vi.resetModules();
      const { POST } = await import("./route");
      const started = Date.now();
      const res = await POST(ticket());
      expect(res.status).toBe(503);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      vi.unstubAllEnvs();
      taken.close();
    }
  });
});
