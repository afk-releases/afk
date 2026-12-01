import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CELL_HEADER } from "@/lib/sign-in";

vi.mock("@/lib/cells/joining", () => ({
  cellInPool: async (token: string) => (token === "afkcell.c1" ? "c1" : null),
}));
// The route's hold, cut from 25 s to a test's.
vi.mock("@/lib/cells/pod-boot", async (orig) => {
  const m = await orig<typeof import("@/lib/cells/pod-boot")>();
  return { ...m, tradeBootTicket: (ticket: string, cell: string | null) => m.tradeBootTicket(ticket, cell, 20) };
});

const { POST } = await import("./route");
const { issueBootTicket } = await import("@/lib/cells/pod-boot");
const { RETRY_HEADER, routeRunning, startRouteTimings, takeTallies } = await import("@/lib/route-timings");

/**
 * A pod's runner trading its boot ticket while its gateway doesn't yet carry
 * its session's route (AFK-4498): each held try is answered 503, marked to be
 * tried again, and route timings count it as no error (AFK-4982).
 */
const boot = { sessionId: "s-held", token: "tok" } as never;

function gate() {
  let open!: () => void;
  const until = new Promise<void>((r) => (open = r));
  return { until, open };
}

const trade = (ticket: string) =>
  POST(new Request("http://hub/api/runner/boot", { method: "POST", headers: { authorization: `Bearer ${ticket}`, [CELL_HEADER]: "afkcell.c1" } }));

describe("POST /api/runner/boot", () => {
  it("answers a held trade 503, marked to be tried again, and hands the boot over once the hold lifts", async () => {
    const { until, open } = gate();
    const ticket = issueBootTicket(boot, "c1", 60_000, { until });
    const held = await trade(ticket);
    expect(held.status).toBe(503);
    expect(held.headers.get(RETRY_HEADER)).toBe("held");
    open();
    await until;
    const traded = await trade(ticket);
    expect(traded.status).toBe(200);
    expect(traded.headers.get(RETRY_HEADER)).toBeNull();
    expect(await traded.json()).toEqual(boot);
  });

  it("marks no refusal to be tried again", async () => {
    const refused = await trade("afkboot.no-such-ticket");
    expect(refused.status).toBe(401);
    expect(refused.headers.get(RETRY_HEADER)).toBeNull();
  });

  describe("through the board's server, as route timings read it", () => {
    let server: http.Server;
    const port = process.env.PORT;
    /** Thrown by the route once, for the thrown-error case. */
    let throwOnce = false;

    beforeAll(async () => {
      // As Next's standalone server does: the route's Response written onto Node's, headers by appendHeader.
      server = http.createServer((req, res) => {
        void (async () => {
          try {
            if (throwOnce) {
              throwOnce = false;
              throw new Error("a boot that throws");
            }
            const answer = await POST(new Request(`http://hub${req.url}`, { method: "POST", headers: req.headers as Record<string, string> }));
            res.statusCode = answer.status;
            answer.headers.forEach((value, name) => res.appendHeader(name, value));
            res.end(await answer.text());
          } catch {
            res.statusCode = 500;
            res.end("{}");
          }
        })();
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      process.env.PORT = String((server.address() as AddressInfo).port);
      startRouteTimings();
    });
    afterAll(() => {
      server?.close();
      process.env.PORT = port;
    });
    beforeEach(() => void takeTallies());

    /** One try, as the runner's `tradeTicket` makes it. */
    const tryOnce = async (ticket: string) =>
      await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/runner/boot`, {
        method: "POST",
        headers: { authorization: `Bearer ${ticket}`, [CELL_HEADER]: "afkcell.c1", "content-type": "application/json" },
        body: "{}",
      });

    const errorsOf = (running: ReturnType<typeof routeRunning>) => running.find((r) => r.route === "/api/runner/boot")?.errors ?? 0;

    it("boots a runner after held tries, counting each as a request and none as an error", async () => {
      const { until, open } = gate();
      const ticket = issueBootTicket(boot, "c1", 60_000, { until });
      const errorsBefore = errorsOf(routeRunning());
      // The runner's rule (`tradeTicket` in runner/runner.mts): a 2xx boots, a 4xx exits, anything else is tried again.
      const statuses: number[] = [];
      let booted: unknown = null;
      for (let tries = 0; tries < 10 && booted === null; tries++) {
        if (tries === 2) open();
        const reply = await tryOnce(ticket);
        statuses.push(reply.status);
        if (reply.status >= 200 && reply.status < 300) booted = await reply.json();
        else if (reply.status >= 400 && reply.status < 500) throw new Error(`refused: ${reply.status}`);
        else await reply.text();
      }
      expect(statuses).toEqual([503, 503, 200]);
      expect(booted).toEqual(boot);
      // `finish` fires as the last byte is handed to the socket.
      await new Promise((r) => setTimeout(r, 20));
      const rows = takeTallies().filter((t) => t.route === "/api/runner/boot");
      expect(rows.reduce((n, t) => n + t.requests, 0)).toBe(3);
      expect(rows.reduce((n, t) => n + t.errors, 0)).toBe(0);
      expect(errorsOf(routeRunning())).toBe(errorsBefore);
    });

    it("still counts a boot that throws as an error", async () => {
      const errorsBefore = errorsOf(routeRunning());
      throwOnce = true;
      expect((await tryOnce("afkboot.whatever")).status).toBe(500);
      await new Promise((r) => setTimeout(r, 20));
      const rows = takeTallies().filter((t) => t.route === "/api/runner/boot");
      expect(rows.reduce((n, t) => n + t.errors, 0)).toBe(1);
      expect(errorsOf(routeRunning())).toBe(errorsBefore + 1);
    });
  });
});
