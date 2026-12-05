import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "@/lib/sign-in";

/*
 * Which runner outbox posts the board's server answers before Next
 * (AFK-13190, on the Security lead's terms): only what proxy.ts's gate would
 * pass as that session's runner. On a hub, session s1 is Acme's, whose
 * client cell c1 serves; TOKEN is s1's runner token, RESEARCH a research
 * pod's.
 */

const TOKEN = "s1-runner-token";
const RESEARCH = "research-token";
const CELL_1 = "afkcell.c1";
const CELL_2 = "afkcell.c2";

vi.mock("@/lib/hub", () => ({ onHub: () => true }));
vi.mock("@/lib/store/bound/clients", () => ({ getClient: async (id: string) => (id === "c-acme" ? { id, cellId: "c1" } : null) }));
vi.mock("@/lib/store/bound/sessions", () => ({
  sessionWithRunnerToken: async (hash: string) => (hash === hashToken(TOKEN) ? "s1" : null),
  runnerOf: async () => null,
}));
vi.mock("@/lib/scope-of", () => ({
  scopeOfSession: async (id: string) => (id === "s1" ? { kind: "product", id: "p-till" } : null),
  clientOfProduct: async (id: string) => (id === "p-till" ? "c-acme" : null),
  clientOfSession: async (id: string) => (id === "s1" || id === "r1" ? "c-acme" : null),
  scopeOfThing: async () => ({ kind: "product", id: "p-till" }),
  homeOf: async () => "/",
}));
vi.mock("@/lib/cells/joining", () => ({ cellInPool: async (token: string) => (token === CELL_1 ? "c1" : token === CELL_2 ? "c2" : null) }));
vi.mock("@/lib/research/tokens", () => ({
  researchParent: (id: string) => (id === "r1" ? "s1" : null),
  researchWithToken: (hash: string) => (hash === hashToken(RESEARCH) ? "r1" : null),
}));

const { proxy } = await import("../proxy");
const { beforeNext } = await import("./runner-events-gate");
const { WARM_UP_HEADER } = await import("./warm-up-key");

const g = globalThis as unknown as { __afkMoved?: string | null; __afkLeadership?: unknown; __afkWarmHold?: Promise<void> | null };

afterEach(() => {
  g.__afkMoved = null;
  g.__afkLeadership = undefined;
  g.__afkWarmHold = null;
  vi.unstubAllEnvs();
});

type Ask = { method?: string; path?: string; headers?: Record<string, string> };

/** A runner's post as the door hands it on: its machines route, its token and its cell's. */
function asked({ method = "POST", path = "/api/runner/s1/events", headers = {} }: Ask = {}) {
  return {
    method,
    path,
    headers: { host: "afk.dev-squad.test", "x-afk-door": "machines", authorization: `Bearer ${TOKEN}`, "x-afk-cell": CELL_1, "user-agent": "node", ...headers },
  };
}

/** Whether proxy.ts's gate passes it on to the route, as its gate would. */
async function proxyPasses(a: ReturnType<typeof asked>): Promise<boolean> {
  const body = a.method === "GET" || a.method === "HEAD" ? undefined : "{}";
  const res = await proxy(new NextRequest(`https://afk.dev-squad.test${a.path}`, { method: a.method, body, headers: a.headers }));
  return res.headers.get("x-middleware-next") === "1";
}

const taken = (a: ReturnType<typeof asked>) => beforeNext(a.method, a.path, Object.fromEntries(Object.entries(a.headers).map(([k, v]) => [k.toLowerCase(), v])));

describe("a runner's outbox post before Next (AFK-13190)", () => {
  const table: [string, Ask, string | null][] = [
    ["its own runner's post", {}, "s1"],
    ["another session's route", { path: "/api/runner/s2/events" }, null],
    ["a GET", { method: "GET" }, null],
    ["another of its routes", { path: "/api/runner/s1/hello" }, null],
    ["a trailing slash", { path: "/api/runner/s1/events/" }, null],
    ["a doubled slash", { path: "/api/runner//s1/events" }, null],
    ["a percent in the id", { path: "/api/runner/s%31/events" }, null],
    ["a dot segment", { path: "/api/runner/./s1/events" }, null],
    ["a query", { path: "/api/runner/s1/events?x=1" }, null],
    ["no bearer", { headers: { authorization: "" } }, null],
    ["a token no session holds", { headers: { authorization: "Bearer someone-else" } }, null],
    ["a cell that doesn't serve its client", { headers: { "x-afk-cell": CELL_2 } }, null],
    ["no cell token", { headers: { "x-afk-cell": "" } }, null],
    ["the door's people route", { headers: { "x-afk-door": "people" } }, null],
    ["no door route", { headers: { "x-afk-door": "" } }, null],
    ["an environment's driver token", { headers: { authorization: "Bearer afkenv1.x.y" } }, null],
    ["a warm-up key", { headers: { [WARM_UP_HEADER]: "not-this-servers" } }, null],
    ["a research pod's post", { path: "/api/runner/r1/events", headers: { authorization: `Bearer ${RESEARCH}` } }, null],
    ["a browser's cross-site post with the runner's bearer", { headers: { origin: "https://evil.test", "sec-fetch-site": "cross-site" } }, "s1"],
  ];

  it.each(table)("%s: taken only where the proxy passes it as that runner", async (_name, ask, want) => {
    const a = asked(ask);
    const id = await taken(a);
    expect(id).toBe(want);
    // None the proxy would refuse is taken.
    if (id) expect(await proxyPasses(a)).toBe(true);
  });

  it("goes on to Next on a store moved away", async () => {
    expect(await taken(asked())).toBe("s1");
    g.__afkMoved = "this board moved to another hub";
    expect(await taken(asked())).toBeNull();
  });

  it("goes on to Next while this server stands by", async () => {
    vi.stubEnv("AFK_LEADER_LEASE", "1");
    g.__afkLeadership = { serving: () => false, leading: () => false };
    expect(await taken(asked())).toBeNull();
    g.__afkLeadership = { serving: () => true, leading: () => true };
    expect(await taken(asked())).toBe("s1");
  });

  it("waits behind a warm-up running, as the proxy does", async () => {
    let end!: () => void;
    g.__afkWarmHold = new Promise<void>((r) => (end = r));
    let id: string | null | undefined;
    const held = taken(asked()).then((v) => (id = v));
    await new Promise((r) => setTimeout(r, 20));
    expect(id).toBeUndefined();
    end();
    expect(await held).toBe("s1");
  });
});
