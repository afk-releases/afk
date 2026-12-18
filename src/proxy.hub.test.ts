import { createSign, generateKeyPairSync } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RoleWorld } from "@/lib/roles";

/*
 * The gate on a hub (AFK-1039): a person reaches only what their roles reach,
 * at the scope each route touches. Tom is a Viewer on Globex Website, Jo a
 * Member there, Ada an Admin at All clients, and Nobody holds no role.
 */

vi.mock("@/lib/hub", () => ({ onHub: () => true }));
vi.mock("@/lib/id-token", async (actual) => ({
  ...(await actual<typeof import("@/lib/id-token")>()),
  idTokenConfig: () => ({}),
  // The token is the subject, so each test names its person by it.
  verifyIdToken: async (token: string) => ({
    ok: true,
    signedIn: { issuer: "https://idp.test", subject: token, name: token, email: null, groups: [] },
  }),
}));
const linkCodes = vi.hoisted(() => [] as (string | null | undefined)[]);
vi.mock("@/lib/hub-sign-in", () => ({
  signInOnHub: async (s: { subject: string }, linkCode?: string | null) => {
    linkCodes.push(linkCode);
    // A chart Admin's first sign-in while a link code waits (AFK-3294).
    if (s.subject === "held" && !linkCode) throw Object.assign(new Error("a link code waits for this sign-in"), { name: "LinkWaiting" });
    return { id: `p-${s.subject}`, name: s.subject };
  },
}));
vi.mock("@/lib/roles", async (actual) => {
  const real = await actual<typeof import("@/lib/roles")>();
  const at = (id: string, role: "viewer" | "member" | "admin", scope: { kind: "all" } | { kind: "product"; id: string }) => ({
    id,
    personId: id,
    role,
    scope,
    grantedBy: null,
    grantedAt: "2026-10-16T00:00:00Z",
  });
  const world: RoleWorld = {
    hub: true,
    chartAdminIds: new Set(),
    chartPending: [],
    macPersonId: null,
    grants: [
      at("p-tom", "viewer", { kind: "product", id: "p-globex" }),
      at("p-jo", "member", { kind: "product", id: "p-globex" }),
      at("p-ada", "admin", { kind: "all" }),
    ] as RoleWorld["grants"],
    mappings: [],
    groups: new Map(),
    productClient: new Map([
      ["p-globex", "c-globex"],
      ["p-till", "c-acme"],
    ]),
  };
  // A pinned copy's board (AFK-4347) has a client with no product yet, too.
  const keptClientIds = async () => ["c-globex", "c-acme", "c-new"];
  // The world itself, so a test can give Proof session its reach on a fixture board (AFK-9601).
  return { ...real, loadRoleWorld: async () => world, keptRoleWorld: async () => world, keptClientIds, testWorld: world };
});
vi.mock("@/lib/scope-of", () => ({
  // A session or a todo named `s-globex`/`GLOB-1` is Globex Website's; anything else Acme's.
  // A team (AFK-14294) is its client's: `t-globex` Globex's, held by Tom; anything else Acme's.
  scopeOfThing: async (kind: string, key: string) =>
    key === "c-globex" || key === "c-acme"
      ? { kind: "client", id: key }
      : kind === "team"
        ? { kind: "client", id: key === "t-globex" ? "c-globex" : "c-acme" }
        : { kind: "product", id: /globex/i.test(key) ? "p-globex" : "p-till" },
  homeOf: async () => "/p/globex-website",
  clientOfProduct: async (id: string) => (id === "p-globex" ? "c-globex" : "c-acme"),
  guestOwns: async () => false,
  holdsTeam: async (teamId: string, personId: string | null) => teamId === "t-globex" && personId === "p-tom",
}));

const { proxy } = await import("./proxy");
const { SIGHT_HEADER } = await import("@/lib/access");

const HOST = "https://afk.dev-squad.test";

function as(person: string, path: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return proxy(
    new NextRequest(`${HOST}${path}`, {
      method: init.method ?? "GET",
      body: init.method && init.method !== "GET" ? "{}" : undefined,
      headers: {
        host: "afk.dev-squad.test",
        "x-afk-door": "people",
        "x-afk-id-token": person,
        "sec-fetch-site": "same-origin",
        origin: HOST,
        ...init.headers,
      },
    }),
  );
}

const passed = (res: Response) => res.headers.get("x-middleware-next") === "1";
/** The sight the proxy handed the route, as the request it rewrote carries it. */
const sightOf = (res: Response) => res.headers.get(`x-middleware-request-${SIGHT_HEADER}`);
/** Who the proxy named the request as, as the request it passed on carries it. */
const personOf = (res: Response) => res.headers.get("x-middleware-request-x-afk-person");

describe("a person on a hub reaches what their roles reach (AFK-1039)", () => {
  it("lets a Viewer read their product, and nothing outside it", async () => {
    expect(passed(await as("tom", "/api/products/p-globex"))).toBe(true);
    expect(passed(await as("tom", "/api/sessions/s-globex/stream"))).toBe(true);
    expect(passed(await as("tom", "/git/globex-website/web.git/info/refs"))).toBe(true);
    for (const path of ["/api/products/p-till", "/api/sessions/s-till/stream", "/api/todos/ACME-1", "/git/till/api.git/info/refs", "/api/designs/d-till", "/sessions/s-till"]) {
      const res = await as("tom", path);
      expect([path, res.status]).toEqual([path, 403]);
    }
  });

  // AFK-14294: a client's Teams and Inbox open to a role at its products; a team's holder edits it whatever their role.
  it("lets a role at a client's product read its teams and Inbox, and the team's holder alone below steer edit it", async () => {
    for (const path of ["/c/c-globex/teams", "/c/c-globex/inbox", "/api/clients/c-globex/teams", "/api/teams/t-globex"]) {
      expect([path, passed(await as("tom", path))]).toEqual([path, true]);
    }
    for (const path of ["/api/clients/c-acme/teams", "/api/teams/t-acme"]) {
      expect([path, (await as("tom", path)).status]).toEqual([path, 403]);
    }
    expect((await as("tom", "/c/c-globex/activity")).status).toBe(403);
    // Tom, a Viewer at Globex Website, holds t-globex; Jo, a Member there, doesn't.
    expect(passed(await as("tom", "/api/teams/t-globex", { method: "PATCH" }))).toBe(true);
    expect(passed(await as("tom", "/api/teams/t-globex/notes", { method: "POST" }))).toBe(true);
    expect((await as("jo", "/api/teams/t-globex", { method: "PATCH" })).status).toBe(403);
    // Holding it names no holder, and removes nothing.
    expect((await as("tom", "/api/teams/t-globex/holder", { method: "PUT" })).status).toBe(403);
    expect((await as("tom", "/api/teams/t-globex", { method: "DELETE" })).status).toBe(403);
  });

  it("draws a refused page inside afk at its own address, with 403, and keeps an API route's refusal its JSON (AFK-5740)", async () => {
    for (const [person, path] of [["tom", "/p/globex-website/settings"], ["tom", "/sessions/s-till"], ["jo", "/c/globex/products/new"]]) {
      const res = await as(person, path);
      expect([path, res.status]).toEqual([path, 403]);
      expect(res.headers.get("x-middleware-rewrite")).toBe(`${HOST}/refused${path}`);
      // The rewrite comes through the gate again (AFK-1460), so it keeps the token.
      expect(res.headers.get("x-middleware-request-x-afk-id-token")).toBeTruthy();
      // The page decides the address again for the sight it was handed.
      expect(JSON.parse(sightOf(res)!).products).toEqual(person === "tom" ? { "p-globex": "viewer" } : { "p-globex": "member" });
    }
    const api = await as("tom", "/api/products/p-till");
    expect(api.headers.get("x-middleware-rewrite")).toBeNull();
    expect(api.headers.get("content-type")).toMatch(/json/);
    // A page's other methods keep the plain refusal.
    const post = await as("tom", "/p/globex-website/settings", { method: "POST" });
    expect(post.headers.get("x-middleware-rewrite")).toBeNull();
    expect(await post.text()).toMatch(/^afk refused this request: /);
  });

  it("sends a Plan fold's done todos only to a reader whose sight reaches the product (AFK-3814)", async () => {
    expect(passed(await as("tom", "/api/products/p-globex/plan/done?row=upkeep"))).toBe(true);
    for (const person of ["tom", "nobody"]) {
      expect((await as(person, "/api/products/p-till/plan/done?row=upkeep")).status).toBe(403);
    }
  });

  it("sends a Plan row's open todos only to a reader whose sight reaches the product (AFK-4525)", async () => {
    expect(passed(await as("tom", "/api/products/p-globex/plan/todos?row=upkeep"))).toBe(true);
    for (const person of ["tom", "nobody"]) {
      for (const query of ["row=upkeep", "row=upkeep&pace=75", "row=epic%3Ae-till"]) {
        expect([person, query, (await as(person, `/api/products/p-till/plan/todos?${query}`)).status]).toEqual([person, query, 403]);
      }
    }
  });

  it("refuses a Viewer's message, and lets a Member's through", async () => {
    const tom = await as("tom", "/api/sessions/s-globex/message", { method: "POST" });
    expect(tom.status).toBe(403);
    expect((await tom.json()).error).toMatch(/a Viewer reads/);
    expect(passed(await as("jo", "/api/sessions/s-globex/message", { method: "POST" }))).toBe(true);
  });

  it("refuses a Member's change to Settings", async () => {
    expect((await as("jo", "/api/products/p-globex", { method: "PATCH" })).status).toBe(403);
    expect((await as("jo", "/api/cells/local", { method: "PATCH" })).status).toBe(403);
    expect(passed(await as("ada", "/api/cells/local", { method: "PATCH" }))).toBe(true);
  });

  it("lets only an Admin at All clients share an account with a client (AFK-7488)", async () => {
    expect((await as("tom", "/api/accounts/shares", { method: "PUT" })).status).toBe(403);
    expect((await as("jo", "/api/accounts/shares", { method: "PUT" })).status).toBe(403);
    expect((await as("nobody", "/api/accounts/shares", { method: "PUT" })).status).toBe(403);
    expect(passed(await as("ada", "/api/accounts/shares", { method: "PUT" }))).toBe(true);
  });

  it("takes a Viewer from a page at All clients to their own product's", async () => {
    const res = await as("tom", "/backlog");
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`${HOST}/p/globex-website/backlog`);
  });

  it("hands the sign-in a link code from a /link page load alone (AFK-1937)", async () => {
    linkCodes.length = 0;
    expect(passed(await as("ada", "/link?code=abc"))).toBe(true);
    await as("ada", "/backlog?code=abc");
    await as("ada", "/link?code=abc", { method: "POST" });
    await as("ada", "/link");
    expect(linkCodes).toEqual(["abc", null, null, null]);
  });

  it("holds a sign-in at /link while a link code waits for it, as nobody (AFK-3294)", async () => {
    const page = await as("held", "/backlog");
    expect(page.status).toBe(307);
    expect(page.headers.get("location")).toBe(`${HOST}/link`);
    const link = await as("held", "/link", { headers: { "x-afk-person": "person:p-forged" } });
    expect(passed(link)).toBe(true);
    // Nobody: no person, no sight, and the bare layout.
    expect(link.headers.get("x-middleware-request-x-afk-person")).toBeNull();
    expect(sightOf(link)).toBeNull();
    expect(link.headers.get("x-middleware-request-x-afk-no-role")).toBe("1");
    expect(passed(await as("held", "/_next/static/chunks/app.js"))).toBe(true);
    expect((await as("held", "/api/status")).status).toBe(403);
    expect((await as("held", "/git/globex-website/web.git/info/refs")).status).toBe(403);
    expect((await as("held", "/link", { method: "POST" })).status).toBe(403);
    // The code itself goes to the sign-in, which redeems it.
    linkCodes.length = 0;
    await as("held", "/link?code=abc");
    expect(linkCodes).toEqual(["abc"]);
  });

  it("hands the route the person's sight, and never one the request brought", async () => {
    const res = await as("tom", "/api/status", { headers: { [SIGHT_HEADER]: JSON.stringify({ all: "admin", clients: {}, products: {} }) } });
    expect(passed(res)).toBe(true);
    expect(JSON.parse(sightOf(res)!)).toEqual({ all: null, clients: {}, products: { "p-globex": "viewer" } });
  });

  it("still sends someone with no role to the no-role page, and refuses them the API", async () => {
    expect((await as("nobody", "/api/status")).status).toBe(403);
    expect((await as("nobody", "/backlog")).headers.get("x-middleware-rewrite")).toBe(`${HOST}/no-role`);
  });

  it("keeps the token on the rewrite to the no-role page, which the gate checks again (AFK-1460)", async () => {
    const res = await as("nobody", "/p/globex-website");
    expect(res.headers.get("x-middleware-rewrite")).toBe(`${HOST}/no-role`);
    expect(res.headers.get("x-middleware-request-x-afk-id-token")).toBe("nobody");
    // The page itself is reached with the person and no token.
    const page = await as("nobody", "/no-role");
    expect(page.headers.get("x-middleware-request-x-afk-id-token")).toBeNull();
    expect(page.headers.get("x-middleware-request-x-afk-no-role")).toBe("1");
  });

  it("refuses a no-role page reached with a person header and no token", async () => {
    const res = await proxy(new NextRequest(`${HOST}/no-role`, { headers: { "x-afk-door": "people", "x-afk-person": "person:nobody", "x-afk-no-role": "1" } }));
    expect(res.status).toBe(403);
  });
});

describe("an environment's driver on its board (AFK-1367)", () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const host = "afk.dev-squad.test";
  const sign = (body: string) => `${body}.${createSign("sha256").update(body).sign(pair.privateKey).toString("hex")}`;
  const iat = Math.floor(Date.now() / 1000);
  const token = sign(`afkenv1.${host}.${iat}.${iat + 3600}`);
  // afk-integration's own sign-in, and the hub's key it takes a driver with.
  const env = { AFK_OIDC_OWN: "1", AFK_ENVIRONMENT_DRIVER_KEY: key, AFK_ENVIRONMENT_HOST: host };
  beforeAll(() => void Object.assign(process.env, env));
  afterAll(() => {
    for (const k of Object.keys(env)) delete process.env[k];
  });
  const driving = (path: string, init: { method?: string; token?: string } = {}) =>
    proxy(
      new NextRequest(`${HOST}${path}`, {
        method: init.method ?? "GET",
        body: init.method && init.method !== "GET" ? "{}" : undefined,
        headers: { host, "x-afk-door": "people", authorization: `Bearer ${init.token ?? token}` },
      }),
    );

  it("steers as a Member everywhere, is never sent to sign in, and never changes Settings", async () => {
    const page = await driving("/backlog");
    expect(passed(page)).toBe(true);
    expect(JSON.parse(sightOf(page)!)).toEqual({ all: "member", clients: {}, products: {} });
    expect(passed(await driving("/api/sessions/s-till/message", { method: "POST" }))).toBe(true);
    expect((await driving("/api/products/p-globex", { method: "PATCH" })).status).toBe(403);
    expect((await driving("/api/cells/local", { method: "PATCH" })).status).toBe(403);
    expect((await driving("/git/till/api.git/info/refs")).status).toBe(403);
    // An Admin route of a client: integration's driver is never an Admin (AFK-4347).
    expect((await driving("/api/clients/c-acme/connections/check", { method: "POST" })).status).toBe(403);
    expect((await driving("/api/clients/c-acme", { method: "PATCH" })).status).toBe(403);
  });

  it("is an Admin of a pinned copy's clients, as the copy's deploy says, and never of All clients (AFK-4347)", async () => {
    process.env.AFK_ENVIRONMENT_COPY = "1";
    try {
      const page = await driving("/backlog");
      expect(passed(page)).toBe(true);
      expect(JSON.parse(sightOf(page)!)).toEqual({
        all: "member",
        clients: { "c-globex": "admin", "c-acme": "admin", "c-new": "admin" },
        products: { "p-globex": "admin", "p-till": "admin" },
      });
      expect(passed(await driving("/api/clients/c-acme/connections/check", { method: "POST" }))).toBe(true);
      expect(passed(await driving("/api/clients/c-new", { method: "PATCH" }))).toBe(true);
      expect(passed(await driving("/api/products/p-globex", { method: "PATCH" }))).toBe(true);
      // The installation's own Settings stay out of reach, and a machine's routes and git too.
      expect((await driving("/api/cells/local", { method: "PATCH" })).status).toBe(403);
      expect((await driving("/api/kill-switch", { method: "POST" })).status).toBe(403);
      expect((await driving("/git/till/api.git/info/refs")).status).toBe(403);
    } finally {
      delete process.env.AFK_ENVIRONMENT_COPY;
    }
  });

  it("stays a Member where the copy flag is anything but 1, or where the board takes no driver", async () => {
    process.env.AFK_ENVIRONMENT_COPY = "true";
    try {
      expect((await driving("/api/clients/c-acme/connections/check", { method: "POST" })).status).toBe(403);
    } finally {
      delete process.env.AFK_ENVIRONMENT_COPY;
    }
    const { driverIsCopyAdmin } = await import("@/lib/gateway/environment-driver");
    expect(driverIsCopyAdmin({ AFK_ENVIRONMENT_COPY: "1" })).toBe(false);
    expect(driverIsCopyAdmin({ ...env, AFK_ENVIRONMENT_COPY: "1" })).toBe(true);
  });

  it("refuses a token another hub signed, or one for another host", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const body = `afkenv1.${host}.${iat}.${iat + 3600}`;
    const forged = `${body}.${createSign("sha256").update(body).sign(other.privateKey).toString("hex")}`;
    expect((await driving("/api/status", { token: forged })).status).toBe(403);
    expect((await driving("/api/status", { token: sign(`afkenv1.demo-${host}.${iat}.${iat + 3600}`) })).status).toBe(403);
  });
});

describe("a proof's steps on a staging hub (AFK-7224)", () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const host = "stg.afk.dev-squad.test";
  const sign = (body: string) => `${body}.${createSign("sha256").update(body).sign(pair.privateKey).toString("hex")}`;
  const iat = Math.floor(Date.now() / 1000);
  const steps = sign(`afkenv1.${host}.${iat}.${iat + 3600}.steps`);
  const proof = sign(`afkenv1.${host}.${iat}.${iat + 3600}.proof`);
  const env = { AFK_OIDC_OWN: "1", AFK_ENVIRONMENT_DRIVER_KEY: key, AFK_ENVIRONMENT_HOST: host, AFK_ENVIRONMENT_STAGING: "1" };
  beforeAll(() => void Object.assign(process.env, env));
  afterAll(() => {
    for (const k of Object.keys(env)) delete process.env[k];
  });
  const driving = (path: string, init: { method?: string; token?: string } = {}) =>
    proxy(
      new NextRequest(`${HOST}${path}`, {
        method: init.method ?? "GET",
        body: init.method && init.method !== "GET" ? "{}" : undefined,
        headers: { host, "x-afk-door": "driver", authorization: `Bearer ${init.token ?? steps}` },
      }),
    );
  const stamped = async (on: boolean) => {
    const { setSetting, deleteSetting } = await import("@/lib/store/bound/settings");
    if (on) await setSetting("tier_seed", "seeded");
    else await deleteSetting("tier_seed");
  };

  it("is an Admin of the board's clients and products, never of All clients, where its store holds the fixture seed's stamp", async () => {
    await stamped(true);
    const page = await driving("/p/globex-website/activity");
    expect(passed(page)).toBe(true);
    expect(JSON.parse(sightOf(page)!)).toEqual({
      all: "member",
      clients: { "c-globex": "admin", "c-acme": "admin", "c-new": "admin" },
      products: { "p-globex": "admin", "p-till": "admin" },
    });
    // A fixture role switched off and on, and a client's own Settings.
    expect(passed(await driving("/api/products/p-globex/roles", { method: "PATCH" }))).toBe(true);
    expect(passed(await driving("/api/clients/c-acme", { method: "PATCH" }))).toBe(true);
    // A proof's read-only driver on the same board stays a Member that reads.
    const read = await driving("/p/globex-website/activity", { token: proof });
    expect(JSON.parse(sightOf(read)!)).toEqual({ all: "member", clients: {}, products: {} });
  });

  it("reaches no route the manifest keeps for an Admin at All clients, by any method", async () => {
    await stamped(true);
    const { API_ROUTES, PAGES } = await import("@/lib/route-manifest");
    const concrete = (route: string) => route.replace(/\[\[\.\.\.[^\]]+\]\]/g, "x").replace(/\[[^\]]+\]/g, "x");
    const installation = [
      ...Object.entries(API_ROUTES).flatMap(([r, methods]) => Object.entries(methods).filter(([, rule]) => rule?.need === "adminAll").map(([m]) => [m, r] as const)),
      ...Object.entries(PAGES).filter(([, rule]) => rule.need === "adminAll").map(([r]) => ["GET", r] as const),
    ];
    expect(installation.length).toBeGreaterThan(20);
    const reached: string[] = [];
    for (const [method, route] of installation) if ((await driving(concrete(route), { method })).status !== 403) reached.push(`${method} ${route}`);
    expect(reached).toEqual([]);
  });

  it("is refused on a board whose store holds no fixture seed's stamp", async () => {
    await stamped(false);
    const res = await driving("/p/globex-website/activity");
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/fixture board alone/);
    await stamped(true);
  });
});

describe("Proof session on a staging hub's fixture board (AFK-9601)", () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const host = "stg.afk.dev-squad.test";
  const sign = (body: string) => `${body}.${createSign("sha256").update(body).sign(pair.privateKey).toString("hex")}`;
  const iat = Math.floor(Date.now() / 1000);
  const withRef = sign(`afkenv1.${host}.${iat}.${iat + 3600}.steps.AFK-9601`);
  const bare = sign(`afkenv1.${host}.${iat}.${iat + 3600}.steps`);
  const env = { AFK_OIDC_OWN: "1", AFK_ENVIRONMENT_DRIVER_KEY: key, AFK_ENVIRONMENT_HOST: host, AFK_ENVIRONMENT_STAGING: "1" };
  let world: RoleWorld;
  beforeAll(async () => {
    Object.assign(process.env, env);
    const { setSetting } = await import("@/lib/store/bound/settings");
    await setSetting("tier_seed", "seeded");
    world = ((await import("@/lib/roles")) as unknown as { testWorld: RoleWorld }).testWorld;
  });
  afterAll(() => {
    for (const k of Object.keys(env)) delete process.env[k];
    world.fixture = null;
  });
  const driving = (path: string, init: { method?: string; token?: string; headers?: Record<string, string> } = {}) =>
    proxy(
      new NextRequest(`${HOST}${path}`, {
        method: init.method ?? "GET",
        body: init.method && init.method !== "GET" ? "{}" : undefined,
        headers: { host, "x-afk-door": "driver", authorization: `Bearer ${init.token ?? withRef}`, ...init.headers },
      }),
    );
  const pressedBy = (res: Response) => res.headers.get("x-middleware-request-x-afk-pressed-by");

  it("names Proof session, with the leasing session's ref, on what it answers, and records each press", async () => {
    world.fixture = { personId: "p-proof", clientIds: ["c-globex", "c-acme", "c-new"] };
    const { listProofSessionPresses } = await import("@/lib/store/bound/people");
    for (const [method, path] of [
      ["POST", "/api/sessions/s-globex/answer"],
      ["POST", "/api/questions/q-globex/answer"],
      ["POST", "/api/products/p-globex/amendments/a1"],
      ["POST", "/api/sessions/s-globex/message"],
      // A fixture repo's Pull requests item, live (AFK-11839): the route refuses Proof session every other card.
      ["POST", "/api/sessions/s-globex/permission"],
      ["GET", "/api/inbox"],
      ["PATCH", "/api/todos/GLOB-1"],
    ]) {
      const res = await driving(path, { method });
      expect([method, path, passed(res), personOf(res), pressedBy(res)]).toEqual([method, path, true, "person:p-proof", "AFK-9601"]);
      expect((await listProofSessionPresses(1))[0]).toMatchObject({ ref: "AFK-9601", personId: "p-proof", method, path });
    }
  });

  it("stays the steps' machine everywhere else, and is refused what stays a person's", async () => {
    world.fixture = { personId: "p-proof", clientIds: ["c-globex", "c-acme", "c-new"] };
    const page = await driving("/p/globex-website/activity");
    expect([passed(page), personOf(page), pressedBy(page)]).toEqual([true, `driver:steps:${host}`, null]);
    for (const [method, path] of [
      ["POST", "/api/sessions/s-globex/override"],
      ["POST", "/api/sessions/s-globex/owner"],
      ["POST", "/api/todos/GLOB-1/paste"],
      ["POST", "/api/todos/GLOB-1/hand-back"],
      ["POST", "/api/by-eye/b1/accept"],
      ["POST", "/api/products/p-globex/deliveries/d1/override"],
    ]) {
      expect([method, path, (await driving(path, { method })).status]).toEqual([method, path, 403]);
    }
  });

  it("names Proof session on a replay's fixture settings, held to the fixture's scope where a person needs Admin at All clients, and refuses them a token with no ref (AFK-13307)", async () => {
    world.fixture = { personId: "p-proof", clientIds: ["c-globex", "c-acme", "c-new"] };
    for (const [method, path] of [
      ["PUT", "/api/pools?scope=product:p-globex"],
      ["GET", "/api/settings/models?product=p-globex"],
      ["PATCH", "/api/settings/models"],
      ["GET", "/api/todos/GLOB-1/account"],
      ["PATCH", "/api/todos/GLOB-1/account"],
      ["PATCH", "/api/todos/GLOB-1/tools"],
      ["POST", "/api/accounts/a1/check"],
    ]) {
      const res = await driving(path, { method });
      expect([method, path, passed(res), personOf(res), pressedBy(res)]).toEqual([method, path, true, "person:p-proof", "AFK-9601"]);
      expect([method, path, (await driving(path, { method, token: bare })).status]).toEqual([method, path, 403]);
    }
    // All clients' pool stays an Admin at All clients'.
    expect((await driving("/api/pools?scope=all", { method: "PUT" })).status).toBe(403);
  });

  it("names Proof session on a fixture product's uses of its client's connections, refuses them a token with no ref, and keeps every client-level route and callback (AFK-13709)", async () => {
    world.fixture = { personId: "p-proof", clientIds: ["c-globex", "c-acme", "c-new"] };
    for (const [method, path] of [
      ["GET", "/api/products/p-globex/connections"],
      ["POST", "/api/products/p-globex/connections"],
      ["PATCH", "/api/products/p-globex/connections/u1"],
      ["DELETE", "/api/products/p-globex/connections/u1"],
    ]) {
      const res = await driving(path, { method });
      expect([method, path, passed(res), personOf(res), pressedBy(res)]).toEqual([method, path, true, "person:p-proof", "AFK-9601"]);
      expect([method, path, (await driving(path, { method, token: bare })).status]).toEqual([method, path, 403]);
    }
    for (const [method, path] of [
      ["POST", "/api/clients/c-globex/connections"],
      ["PATCH", "/api/clients/c-globex/connections/k1"],
      ["DELETE", "/api/clients/c-globex/connections/k1"],
      ["POST", "/api/clients/c-globex/connections/k1/land"],
      ["POST", "/api/clients/c-globex/connections/github"],
      ["GET", "/api/connections/github/callback"],
      ["GET", "/api/connections/github-app/callback"],
      ["POST", "/api/connections/k1/give"],
    ]) {
      expect([method, path, (await driving(path, { method })).status]).toEqual([method, path, 403]);
    }
  });

  it("names Proof session on the read of its steps' own records, and refuses it a token with no ref (AFK-13874)", async () => {
    world.fixture = { personId: "p-proof", clientIds: ["c-globex", "c-acme", "c-new"] };
    const res = await driving("/api/proof-session/records");
    expect([passed(res), personOf(res), pressedBy(res)]).toEqual([true, "person:p-proof", "AFK-9601"]);
    expect((await driving("/api/proof-session/records", { token: bare })).status).toBe(403);
    expect((await driving("/api/proof-session/records", { method: "POST" })).status).toBe(403);
  });

  it("leaves a steps token with no ref the steps driver, refused every route Proof session answers", async () => {
    world.fixture = { personId: "p-proof", clientIds: ["c-globex", "c-acme", "c-new"] };
    expect((await driving("/api/sessions/s-globex/answer", { method: "POST", token: bare })).status).toBe(403);
    const inbox = await driving("/api/inbox", { token: bare });
    expect([passed(inbox), personOf(inbox)]).toEqual([true, `driver:steps:${host}`]);
  });

  it("answers nothing on a board with no Proof session, and takes no ref a request sends", async () => {
    world.fixture = null;
    const res = await driving("/api/sessions/s-globex/answer", { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/no Proof session/);
    const forged = await driving("/p/globex-website/activity", { headers: { "x-afk-pressed-by": "AFK-1" } });
    expect([passed(forged), pressedBy(forged)]).toEqual([true, null]);
  });
});
