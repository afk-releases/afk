import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashToken } from "@/lib/sign-in";

const RUNNER_TOKEN = "runner-token";
const MAC_TOKEN = "afkmac.signed";

/** The store refusing connections (AFK-2837): every read below throws while it is set. */
const storeOut = vi.hoisted(() => ({ on: false }));
const refused = () => {
  if (storeOut.on) throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
};
vi.mock("@/lib/store/bound/sessions", () => ({
  sessionWithRunnerToken: async (hash: string) => (refused(), hash === hashToken(RUNNER_TOKEN) ? "s1" : null),
}));
// The Mac's one person (AFK-1036), whom loopback and the tailnet both are.
vi.mock("@/lib/people", () => ({
  macPerson: async () => (refused(), { id: "p-mac", name: "Avery Quinn" }),
}));
vi.mock("@/lib/mac-service/joining", () => ({
  macInPool: async (token: string) => (token === MAC_TOKEN ? "m5" : null),
}));

const { proxy } = await import("./proxy");

const USER = "avery@github";
const ROUTE = "http://127.0.0.1:2350/api/products/p1/todos";

function post(headers: Record<string, string>, route = ROUTE) {
  return new NextRequest(route, { method: "POST", body: JSON.stringify({ title: "x" }), headers: { host: "127.0.0.1:2350", ...headers } });
}

const passed = (res: Response) => res.headers.get("x-middleware-next") === "1";

describe("the gate refuses another site's page (AFK-842)", () => {
  let user: string | undefined;
  beforeAll(() => {
    user = process.env.AFK_USER;
    process.env.AFK_USER = USER;
  });
  afterAll(() => {
    if (user === undefined) delete process.env.AFK_USER;
    else process.env.AFK_USER = user;
  });

  // What a no-cors fetch from another origin's page carries, whether it reaches afk through Serve or on loopback.
  const serve = { "tailscale-user-login": USER, "x-forwarded-for": "100.64.0.7", "x-forwarded-host": "mac.tail1234.ts.net" };
  const loopback = { "x-forwarded-for": "127.0.0.1" };

  it("refuses a cross-site POST with 403, through Serve or on loopback", async () => {
    for (const [via, page] of [[serve, "https://evil.example"], [loopback, "http://localhost:4877"]] as const) {
      const res = await proxy(post({ ...via, "sec-fetch-site": via === serve ? "cross-site" : "same-site", origin: page }));
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/may not act/);
    }
  });

  it("lets the same POST through from the board's own pages", async () => {
    const res = await proxy(post({ ...serve, "sec-fetch-site": "same-origin", origin: "https://mac.tail1234.ts.net" }));
    expect(passed(res)).toBe(true);
    expect(res.status).toBe(200);
  });

  it("lets another site's page read, since a read changes nothing", async () => {
    const res = await proxy(new NextRequest(ROUTE, { headers: { ...loopback, "sec-fetch-site": "cross-site", origin: "https://evil.example" } }));
    expect(passed(res)).toBe(true);
  });

  it("lets a runner and a Mac agent through, on loopback or off it", async () => {
    // A runner's token reaches its own routes alone (AFK-639), and a Mac's its agent's (AFK-1138).
    for (const [bearer, route] of [[RUNNER_TOKEN, "http://127.0.0.1:2350/api/runner/s1/hello"], [MAC_TOKEN, "http://127.0.0.1:2350/api/macs/agent/poll"]]) {
      for (const via of [loopback, { "x-forwarded-for": "100.64.0.9" }]) {
        const res = await proxy(post({ ...via, authorization: `Bearer ${bearer}`, "sec-fetch-mode": "cors", "user-agent": "node" }, route));
        expect(passed(res)).toBe(true);
      }
    }
  });

  it("refuses a runner's token off its own routes (AFK-639)", async () => {
    const res = await proxy(post({ "x-forwarded-for": "100.64.0.9", authorization: `Bearer ${RUNNER_TOKEN}`, "user-agent": "node" }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/only the routes of its own runner/);
  });

  it("refuses a Mac's token off its agent's routes (AFK-1138)", async () => {
    const res = await proxy(post({ "x-forwarded-for": "100.64.0.9", authorization: `Bearer ${MAC_TOKEN}`, "user-agent": "node" }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/a Mac's token reaches only the routes of its agent/);
  });

  it("lets curl on this Mac through", async () => {
    expect(passed(await proxy(post(loopback)))).toBe(true);
  });
});

describe("a held runner's hello through a store outage (AFK-2837)", () => {
  const HELD = "held-runner-token";
  /** The runner links this server holds, by session, as `runner-link.ts` keeps them. */
  const links = ((globalThis as unknown as { __afkRunnerLinks?: Map<string, { token: string }> }).__afkRunnerLinks ??= new Map());
  const hello = (session: string, token: string, via: Record<string, string>, what = "hello") =>
    proxy(post({ ...via, authorization: `Bearer ${token}`, "user-agent": "node" }, `http://127.0.0.1:2350/api/runner/${session}/${what}`));
  const loopback = { "x-forwarded-for": "127.0.0.1" };
  const offMac = { "x-forwarded-for": "100.64.0.9" };

  beforeAll(() => {
    links.set("s2", { token: HELD });
    storeOut.on = true;
  });
  afterAll(() => {
    links.delete("s2");
    storeOut.on = false;
  });

  it("passes the hello of a runner the server holds, on loopback or off it", async () => {
    for (const via of [loopback, offMac]) {
      const res = await hello("s2", HELD, via);
      expect(passed(res)).toBe(true);
      expect(res.status).toBe(200);
    }
  });

  it("answers no 200 to a runner it doesn't hold, a wrong token, another route, or a dropped link", async () => {
    for (const via of [loopback, offMac]) {
      await expect(hello("s1", RUNNER_TOKEN, via)).rejects.toThrow(/ECONNREFUSED/);
      await expect(hello("s2", "not-the-token", via)).rejects.toThrow(/ECONNREFUSED/);
      await expect(hello("s3", HELD, via)).rejects.toThrow(/ECONNREFUSED/);
      await expect(hello("s2", HELD, via, "events")).rejects.toThrow(/ECONNREFUSED/);
    }
    links.delete("s2");
    try {
      await expect(hello("s2", HELD, loopback)).rejects.toThrow(/ECONNREFUSED/);
    } finally {
      links.set("s2", { token: HELD });
    }
  });
});

describe("a tailnet login reaches a route only through Serve (AFK-2407)", () => {
  let user: string | undefined;
  beforeAll(() => {
    user = process.env.AFK_USER;
    process.env.AFK_USER = USER;
  });
  afterAll(() => {
    if (user === undefined) delete process.env.AFK_USER;
    else process.env.AFK_USER = user;
  });

  const A_ROUTE = "http://127.0.0.1:2350/api/record-retention";
  const mintVia = (headers: Record<string, string>) =>
    new NextRequest(A_ROUTE, { method: "POST", headers: { host: "127.0.0.1:2350", "sec-fetch-site": "same-origin", ...headers } });

  it("keeps Serve's login, and drops one sent to loopback", async () => {
    const serve = await proxy(mintVia({ "tailscale-user-login": USER, "x-forwarded-for": "100.64.0.7" }));
    expect(serve.headers.get("x-middleware-request-tailscale-user-login")).toBe(USER);
    const forged = await proxy(mintVia({ "tailscale-user-login": USER, "x-forwarded-for": "127.0.0.1" }));
    expect(passed(forged)).toBe(true);
    expect(forged.headers.get("x-middleware-request-x-afk-person")).toBe("person:p-mac");
    expect(forged.headers.get("x-middleware-request-tailscale-user-login")).toBeNull();
  });
});

describe("nothing frames the board (AFK-1154)", () => {
  let user: string | undefined;
  beforeAll(() => {
    user = process.env.AFK_USER;
    process.env.AFK_USER = USER;
  });
  afterAll(() => {
    if (user === undefined) delete process.env.AFK_USER;
    else process.env.AFK_USER = user;
  });

  // The CSP carries a nonce of its own per request (AFK-1245), so it is matched rather than compared.
  const BOARD_CSP = /^script-src 'nonce-[A-Za-z0-9+/]{22}==' 'strict-dynamic'; worker-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'$/;
  const framing = (res: Response) => ({
    csp: res.headers.get("content-security-policy"),
    xfo: res.headers.get("x-frame-options"),
    referrer: res.headers.get("referrer-policy"),
  });
  const refused = { csp: expect.stringMatching(BOARD_CSP), xfo: "DENY", referrer: "same-origin" };
  const get = (url: string, headers: Record<string, string> = { "x-forwarded-for": "127.0.0.1" }) =>
    new NextRequest(url, { headers: { host: "127.0.0.1:2350", ...headers } });

  it("sends both headers on a page, an API route and a /_next/ asset", async () => {
    for (const path of ["/", "/api/products/p1/todos", "/_next/static/chunks/main.js", "/icon.png"]) {
      const res = await proxy(get(`http://127.0.0.1:2350${path}`));
      expect(passed(res)).toBe(true);
      expect(framing(res)).toEqual(refused);
    }
  });

  it("hands the page the same nonce the response names, fresh each request (AFK-1245)", async () => {
    // A client's own CSP header is replaced, so no request picks its nonce.
    const first = await proxy(get("http://127.0.0.1:2350/", { "x-forwarded-for": "127.0.0.1", "content-security-policy": "script-src 'nonce-mine'" }));
    const csp = first.headers.get("content-security-policy");
    expect(first.headers.get("x-middleware-request-content-security-policy")).toBe(csp);
    expect(csp).not.toMatch(/nonce-mine/);
    const second = await proxy(get("http://127.0.0.1:2350/"));
    expect(second.headers.get("content-security-policy")).toMatch(BOARD_CSP);
    expect(second.headers.get("content-security-policy")).not.toBe(csp);
  });

  it("leaves a stored file's own CSP to its route, and still refuses a frame", async () => {
    const res = await proxy(get("http://127.0.0.1:2350/api/assets/a1"));
    expect(framing(res)).toEqual({ ...refused, csp: null });
  });

  it("sends them on a refusal too", async () => {
    const res = await proxy(get("http://127.0.0.1:2350/", { "x-forwarded-for": "100.64.0.9" }));
    expect(res.status).toBe(403);
    expect(framing(res)).toEqual(refused);
  });
});

describe("a copy's stand-in platform (AFK-10220)", () => {
  const nobody = { "x-forwarded-for": "10.0.0.9", "x-afk-person": "person:p-forged" };
  const get = (path: string) => new NextRequest(`http://127.0.0.1:2350${path}`, { headers: { host: "127.0.0.1:2350", ...nobody } });

  it("passes its /stand-in/ paths unsigned on a copy, as nobody, and nothing else", async () => {
    vi.stubEnv("AFK_TIER", "1");
    try {
      const res = await proxy(get("/stand-in/sign-in"));
      expect(passed(res)).toBe(true);
      // Nothing a request says of who it is rides on.
      expect(res.headers.get("x-middleware-request-x-afk-person")).toBeNull();
      expect((await proxy(get("/api/version"))).status).toBe(403);
      expect((await proxy(get("/stand-in-not/x"))).status).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gates them as any page anywhere but a copy", async () => {
    expect((await proxy(get("/stand-in/sign-in"))).status).toBe(403);
  });
});
