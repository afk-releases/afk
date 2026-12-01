import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { WARM_UP_HEADER, warmUpKey } from "@/lib/warm-up-key";
import { holdForWarmUp } from "@/lib/warm-up";

/*
 * A server's own warm-up at its gate on a hub (AFK-4636): no door header, no
 * ID token, only the key this process holds, and only as asked.
 */
vi.mock("@/lib/hub", () => ({ onHub: () => true }));

const { proxy } = await import("./proxy");

const ORIGIN = "http://127.0.0.1:2350";
const loopback = { "x-forwarded-for": "127.0.0.1", "user-agent": "afk-warm-up" };
const ask = (path: string, headers: Record<string, string>, method = "GET") => new NextRequest(`${ORIGIN}${path}`, { method, headers });
const passed = (res: Response) => res.headers.get("x-middleware-next") === "1";
/** What the gate handed the route, as `NextResponse.next({ request: { headers } })` carries it. */
const handed = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);

describe("the warm-up at the gate (AFK-4636)", () => {
  it("lets this process's warm-up read each route it warms, as a Viewer at All clients and no person", async () => {
    const key = warmUpKey();
    for (const path of ["/api/status", "/api/inbox", "/", "/activity", "/inbox", "/plan"]) {
      const res = await proxy(ask(path, { ...loopback, [WARM_UP_HEADER]: key }));
      expect(passed(res), path).toBe(true);
      expect(handed(res, PERSON_HEADER)).toBe("warm-up");
      expect(JSON.parse(handed(res, SIGHT_HEADER) ?? "null")).toEqual({ all: "viewer", clients: {}, products: {} });
    }
  });

  it("refuses a wrong key, a write, another route and a request from off this server", async () => {
    const key = warmUpKey();
    const cases: [NextRequest, RegExp][] = [
      [ask("/api/status", { ...loopback, [WARM_UP_HEADER]: "0".repeat(key.length) }), /not this server's/],
      [ask("/api/status", { ...loopback, [WARM_UP_HEADER]: "short" }), /not this server's/],
      [ask("/api/release", { ...loopback, [WARM_UP_HEADER]: key }, "POST"), /only reads/],
      [ask("/api/settings", { ...loopback, [WARM_UP_HEADER]: key }), /only the routes it warms/],
      [ask("/api/status", { "x-forwarded-for": "192.0.2.7", [WARM_UP_HEADER]: key }), /own loopback/],
      // A forged loopback first hop, behind the door's own: the nearest hop is the door's.
      [ask("/api/status", { "x-forwarded-for": "127.0.0.1, 192.0.2.7", [WARM_UP_HEADER]: key }), /own loopback/],
    ];
    for (const [req, why] of cases) {
      const res = await proxy(req);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(why);
    }
  });

  it("refuses anything without a door as before, once the key is left off", async () => {
    const res = await proxy(ask("/api/status", loopback));
    expect(res.status).toBe(403);
  });

  it("holds every other request until the warm-up ends, and passes the warm-up's own meanwhile", async () => {
    const hold = holdForWarmUp(Date.now() + 60_000);
    let answered = false;
    const other = proxy(ask("/api/version", loopback)).then((res) => ((answered = true), res));
    const warm = await proxy(ask("/api/status", { ...loopback, [WARM_UP_HEADER]: warmUpKey() }));
    expect(passed(warm)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(answered).toBe(false);
    hold.end();
    await other;
    expect(answered).toBe(true);
  });

  it("serves what it held at the bound, warm or not", async () => {
    holdForWarmUp(Date.now() + 30);
    const started = Date.now();
    await proxy(ask("/api/version", loopback));
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });
});
