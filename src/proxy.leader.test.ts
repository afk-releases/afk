import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLeadership } from "@/lib/leader-gate";
import type { Leadership } from "@/lib/leader";
import { WARM_UP_HEADER, warmUpKey } from "@/lib/warm-up-key";

/*
 * The gate on a hub's server that doesn't lead, or hasn't finished taking
 * over (AFK-5772): the door's slice can still name a pod whose container
 * restarted, so everything the door sends there is answered 503 at once,
 * with a Retry-After its sender heeds, and only the server's own warm-up
 * passes.
 */
vi.mock("@/lib/hub", () => ({ onHub: () => true }));

const { proxy } = await import("./proxy");

const ORIGIN = "http://10.244.0.1:2350";
const ask = (path: string, headers: Record<string, string> = {}, method = "GET") => new NextRequest(`${ORIGIN}${path}`, { method, headers });
const standing = (leading: boolean, serving: boolean): Leadership => ({ leading: () => leading, serving: () => serving, since: () => (leading ? 1 : null) });
const g = globalThis as unknown as { __afkLeadership?: Leadership };

afterEach(() => {
  delete process.env.AFK_LEADER_LEASE;
  delete g.__afkLeadership;
});

// What the door sends: a runner's hello and its other posts, a cell agent's poll, afk's remote, and people's pages and reads.
const DOOR: [string, string][] = [
  ["/api/runner/s1/hello", "POST"],
  ["/api/runner/s1/inbox", "POST"],
  ["/api/runner/boot", "POST"],
  ["/api/cells/agent/poll", "POST"],
  ["/git/afk/afk.git/info/refs", "GET"],
  ["/api/activity", "GET"],
  ["/activity", "GET"],
];

describe("a hub server that doesn't serve yet (AFK-5772)", () => {
  for (const [label, s] of [
    ["standing by", standing(false, false)],
    ["leading but still taking over", standing(true, false)],
  ] as const) {
    it(`answers everything the door sends 503 at once, with Retry-After, while ${label}`, async () => {
      process.env.AFK_LEADER_LEASE = "1";
      setLeadership(s);
      for (const [path, method] of DOOR) {
        const res = await proxy(ask(path, { "x-forwarded-for": "10.244.1.7" }, method));
        expect(res.status, path).toBe(503);
        expect(res.headers.get("retry-after"), path).toBe("1");
        expect(res.headers.get("x-middleware-next"), path).toBeNull();
      }
      const api = await proxy(ask("/api/runner/s1/hello", {}, "POST"));
      expect((await api.json()).error).toMatch(label === "standing by" ? /standing by/ : /taking over/);
    });
  }

  it("answers 503 before this process has stood for the lease at all", async () => {
    process.env.AFK_LEADER_LEASE = "1";
    expect((await proxy(ask("/api/cells/agent/poll", {}, "POST"))).status).toBe(503);
  });

  it("lets its own warm-up through while it stands by", async () => {
    process.env.AFK_LEADER_LEASE = "1";
    setLeadership(standing(false, false));
    const res = await proxy(ask("/api/status", { "x-forwarded-for": "127.0.0.1", "user-agent": "afk-warm-up", [WARM_UP_HEADER]: warmUpKey() }));
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("passes the door's requests on to the sign-in gate once it leads and has taken over, and wherever the lease is off", async () => {
    for (const lease of ["1", undefined]) {
      if (lease) process.env.AFK_LEADER_LEASE = lease;
      else delete process.env.AFK_LEADER_LEASE;
      setLeadership(lease ? standing(true, true) : standing(false, false));
      const res = await proxy(ask("/api/runner/s1/hello", {}, "POST"));
      expect(res.status, String(lease)).not.toBe(503);
      expect(res.headers.get("retry-after")).toBeNull();
    }
  });

  it("a warm standby holds what the door sends until it serves, then puts it to the same sign-in gate (AFK-8527)", async () => {
    process.env.AFK_LEADER_LEASE = "1";
    let serving = false;
    let release!: (serves: boolean) => void;
    setLeadership({ ...standing(false, false), serving: () => serving, hold: () => new Promise<boolean>((r) => (release = r)) });
    // A page asked by nobody the gate knows: held, then refused by the gate as it would be at the leader.
    const page = proxy(ask("/api/activity", { "x-forwarded-for": "10.244.1.7" }));
    let settled = false;
    void page.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    serving = true;
    release(true);
    const res = await page;
    expect(res.status).not.toBe(503);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers.get("x-middleware-next")).toBeNull();
  });

  it("answers 503 at once where a warm standby's hold ends unserved, or it holds nothing (AFK-8527)", async () => {
    process.env.AFK_LEADER_LEASE = "1";
    setLeadership({ ...standing(false, false), hold: () => Promise.resolve(false) });
    expect((await proxy(ask("/api/runner/s1/hello", {}, "POST"))).status).toBe(503);
    setLeadership({ ...standing(false, false), hold: () => null });
    expect((await proxy(ask("/api/runner/s1/hello", {}, "POST"))).status).toBe(503);
  });
});
