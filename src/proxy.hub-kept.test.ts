import { createSign, generateKeyPairSync } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

/*
 * What every request passes on a hub, kept (AFK-3913, Verification standard
 * 2.27): a person's second request sends no statement for their sign-in,
 * link codes, the role world or the route's scope while nothing was
 * written between, nor a second full page load for who they are and the
 * ref prefixes. A write between the two is met by the second.
 */

const ISSUER = "https://idp.test";
vi.hoisted(() => {
  process.env.AFK_HUB_ADMINS = JSON.stringify([{ issuer: "https://idp.test", subject: "ada-3913" }]);
});
vi.mock("@/lib/hub", () => ({ onHub: () => true }));
vi.mock("@/lib/id-token", async (actual) => ({
  ...(await actual<typeof import("@/lib/id-token")>()),
  idTokenConfig: () => ({}),
  // The token is `subject|name|group,group`, so each request names its person.
  verifyIdToken: async (token: string) => {
    const [subject, name, groups] = token.split("|");
    return { ok: true, signedIn: { issuer: ISSUER, subject, name: name ?? subject, email: null, groups: groups ? groups.split(",") : [], signedInAt: "2026-10-31T09:00:00.000Z" } };
  },
}));

const { proxy } = await import("./proxy");
const db = { ...(await import("@/lib/store/bound/clients")), ...(await import("@/lib/store/bound/identity")), ...(await import("@/lib/store/bound/people")), ...(await import("@/lib/store/bound/products")), ...(await import("@/lib/store/bound/roles")), ...(await import("@/lib/store/bound/todo-writes")), ...(await import("@/lib/store/bound/teams")) };
const { countStatements } = await import("@/lib/store/connection");
const { whoYouAre } = await import("@/lib/you");
const { keptUntilWritten } = await import("@/lib/gate-kept");
const { hashToken } = await import("@/lib/sign-in");

const HOST = "https://afk.example.test";

function as(token: string, path: string, method = "GET") {
  return proxy(
    new NextRequest(`${HOST}${path}`, {
      method,
      headers: { host: "afk.example.test", "x-afk-door": "people", "x-afk-id-token": token, "sec-fetch-site": "same-origin", origin: HOST },
    }),
  );
}

/** A request counted as served, with the keeps as the one before left them. */
const counted = (token: string, path: string, method = "GET") => countStatements(() => as(token, path, method), { warm: true });
const passed = (res: Response) => res.headers.get("x-middleware-next") === "1";
const personOf = (res: Response) => res.headers.get("x-middleware-request-x-afk-person");

/** The root layout's reads, as it makes them on a full page load. */
const layout = (person: string) => Promise.all([keptUntilWritten("ref prefixes", () => db.knownTodoPrefixes()), whoYouAre(person, true)]);

let product: { id: string; slug: string };
let todoRef: string;

beforeAll(async () => {
  product = await db.createProduct(`Kept gate ${Math.random()}`);
  todoRef = (await db.createTodo(product.id, "A todo the gate scopes", { creator: "human" })).ref;
  // Tom holds a grant there, and Jo a role through the group mapped there.
  const tom = await db.signInPerson({ issuer: ISSUER, subject: "tom-3913", name: "Tom" });
  await db.grantRole({ personId: tom.id, scope: { kind: "product", id: product.id }, role: "viewer", by: null });
  await db.addGroupMapping({ value: "kept-members", scope: { kind: "product", id: product.id }, role: "member", by: null });
});

describe("a hub's gate keeps what it read (AFK-3913)", () => {
  it("sends no statement on a person's second request while nothing was written", async () => {
    for (const path of [`/api/products/${product.id}`, `/p/${product.slug}/todos`, `/api/todos/${todoRef}`]) {
      const first = await as("tom-3913|Tom", path);
      expect([path, first.status, first.headers.get("location"), passed(first)]).toEqual([path, 200, null, true]);
      const second = await counted("tom-3913|Tom", path);
      expect(passed(second.value)).toBe(true);
      expect([path, second.statements]).toEqual([path, []]);
    }
  });

  it("sends none on a chart Admin's second request, link codes included", async () => {
    // Signed in already, as a chart Admin is: the sign-in is held, and checks link codes.
    await as("ada-3913|Ada", "/api/status");
    expect(passed(await as("ada-3913|Ada", "/api/status"))).toBe(true);
    const second = await counted("ada-3913|Ada", "/api/status");
    expect(second.statements).toEqual([]);
    // A product's Settings, which only an Admin reaches.
    expect(passed(await as("ada-3913|Ada", `/p/${product.slug}/settings`))).toBe(true);
    expect((await counted("ada-3913|Ada", `/p/${product.slug}/settings`)).statements).toEqual([]);
  });

  it("sends none on a second full page load for who you are and the ref prefixes", async () => {
    const tom = (await db.personByIdentity(ISSUER, "tom-3913"))!;
    const first = await layout(`person:${tom.id}`);
    const second = await countStatements(() => layout(`person:${tom.id}`), { warm: true });
    expect(second.statements).toEqual([]);
    expect(second.value).toEqual(first);
    expect(second.value[1].roles?.roles).toEqual([{ role: "viewer", scope: expect.stringContaining("Kept gate") }]);
  });

  it("meets a role removed between two requests", async () => {
    const mine = await db.signInPerson({ issuer: ISSUER, subject: "rae-3913", name: "Rae" });
    const grant = await db.grantRole({ personId: mine.id, scope: { kind: "product", id: product.id }, role: "viewer", by: null });
    expect(passed(await as("rae-3913|Rae", `/api/products/${product.id}`))).toBe(true);
    expect((await counted("rae-3913|Rae", `/api/products/${product.id}`)).statements).toEqual([]);
    await db.removeRoleGrant(grant.id, null);
    expect((await as("rae-3913|Rae", `/api/products/${product.id}`)).status).toBe(403);
    // The layout meets it too.
    expect((await whoYouAre(`person:${mine.id}`, true)).roles?.roles).toEqual([]);
  });

  // AFK-14294: a person whose roles are only at a client's products reaches its Teams through the kept product-to-client lookups.
  it("sends none on a product-only reader's second look at a client's Teams and a team, and meets the team or the role removed", async () => {
    const client = await db.createClient(`Kept teams ${Math.random()}`);
    const shop = await db.createProduct(`Kept shop ${Math.random()}`, { clientId: client.id });
    const sal = await db.signInPerson({ issuer: ISSUER, subject: "sal-14294", name: "Sal" });
    const grant = await db.grantRole({ personId: sal.id, scope: { kind: "product", id: shop.id }, role: "viewer", by: null });
    // A role elsewhere too, so losing this one leaves a person with a role, refused here rather than sent to the no-role page.
    await db.grantRole({ personId: sal.id, scope: { kind: "product", id: product.id }, role: "viewer", by: null });
    const team = await db.createTeam({ clientId: client.id, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
    for (const path of [`/c/${client.slug}/teams`, `/api/teams/${team.id}`]) {
      expect([path, passed(await as("sal-14294|Sal", path))]).toEqual([path, true]);
      expect([path, (await counted("sal-14294|Sal", path)).statements]).toEqual([path, []]);
    }
    await db.removeTeam(team.id);
    expect((await as("sal-14294|Sal", `/api/teams/${team.id}`)).status).toBe(403);
    await db.removeRoleGrant(grant.id, null);
    expect((await as("sal-14294|Sal", `/c/${client.slug}/teams`)).status).toBe(403);
  });

  // Who holds a team decides an `addressed` write, so the gate reads it afresh at each call, never kept (the Security standard's *Routes*).
  it("reads who holds a team afresh on each of its holder's writes, and meets a new holder at once", async () => {
    const client = await db.createClient(`Held team ${Math.random()}`);
    const shop = await db.createProduct(`Held shop ${Math.random()}`, { clientId: client.id });
    const hal = await db.signInPerson({ issuer: ISSUER, subject: "hal-14294", name: "Hal" });
    await db.grantRole({ personId: hal.id, scope: { kind: "product", id: shop.id }, role: "viewer", by: null });
    const team = await db.createTeam({ clientId: client.id, name: "Identity and access", people: [], holderPersonId: hal.id, productIds: [], by: null });
    const path = `/api/teams/${team.id}`;
    expect(passed(await as("hal-14294|Hal", path, "PATCH"))).toBe(true);
    const again = await counted("hal-14294|Hal", path, "PATCH");
    expect([passed(again.value), again.statements.some((sql) => /FROM teams/.test(sql))]).toEqual([true, true]);
    await db.setTeamHolder(team.id, null);
    expect((await as("hal-14294|Hal", path, "PATCH")).status).toBe(403);
  });

  it("meets a group mapping changed between two requests", async () => {
    expect(passed(await as("jo-3913|Jo|kept-members", `/api/products/${product.id}`))).toBe(true);
    expect((await counted("jo-3913|Jo|kept-members", `/api/products/${product.id}`)).statements).toEqual([]);
    const mapping = (await db.listGroupMappings()).find((m) => m.value === "kept-members")!;
    await db.removeGroupMapping(mapping.id);
    expect((await as("jo-3913|Jo|kept-members", `/api/products/${product.id}`)).status).toBe(403);
  });

  it("meets a link code made between two requests", async () => {
    expect(passed(await as("ada-3913|Ada", "/api/status"))).toBe(true);
    const someone = await db.signInPerson({ issuer: ISSUER, subject: "lin-3913", name: "Lin" });
    await db.mintLinkCode(someone.id, hashToken(`code-${Math.random()}`), new Date(Date.now() + 86_400_000).toISOString());
    const second = await counted("ada-3913|Ada", "/api/status");
    expect(second.statements.some((t) => /person_link_codes/.test(t))).toBe(true);
  });

  it("meets the person's name changed between two full page loads", async () => {
    const kit = await db.signInPerson({ issuer: ISSUER, subject: "kit-3913", name: "Kit" });
    await db.grantRole({ personId: kit.id, scope: { kind: "all" }, role: "viewer", by: null });
    const person = personOf(await as("kit-3913|Kit", "/api/status"));
    expect(person).toBe(`person:${kit.id}`);
    expect((await layout(person!))[1].name).toBe("Kit");
    await db.signInPerson({ issuer: ISSUER, subject: "kit-3913", name: "Kit Carver" });
    expect((await layout(person!))[1].name).toBe("Kit Carver");
  });

  it("reads again once the store hears it may have missed a write, as a LISTEN that reconnects says", async () => {
    expect(passed(await as("tom-3913|Tom", `/api/products/${product.id}`))).toBe(true);
    expect((await counted("tom-3913|Tom", `/api/products/${product.id}`)).statements).toEqual([]);
    (globalThis as unknown as { __afkConnection: { db: { heard(p: string | undefined): void } } }).__afkConnection.db.heard(undefined);
    expect((await counted("tom-3913|Tom", `/api/products/${product.id}`)).statements.length).toBeGreaterThan(0);
  });

  it("sends none on a pinned copy's driver's second request, and meets a client made between (AFK-4347)", async () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const host = "afk.example.test";
    const iat = Math.floor(Date.now() / 1000);
    const body = `afkenv1.${host}.${iat}.${iat + 3600}`;
    const token = `${body}.${createSign("sha256").update(body).sign(pair.privateKey).toString("hex")}`;
    const env = {
      AFK_OIDC_OWN: "1",
      AFK_ENVIRONMENT_DRIVER_KEY: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      AFK_ENVIRONMENT_HOST: host,
      AFK_ENVIRONMENT_COPY: "1",
    };
    Object.assign(process.env, env);
    try {
      const driving = () => proxy(new NextRequest(`${HOST}/api/products/${product.id}`, { headers: { host, "x-afk-door": "people", authorization: `Bearer ${token}` } }));
      const sightOf = (res: Response) => JSON.parse(res.headers.get("x-middleware-request-x-afk-sight")!);
      const first = await driving();
      expect(passed(first)).toBe(true);
      expect(sightOf(first).products[product.id]).toBe("admin");
      const second = await countStatements(driving, { warm: true });
      expect(passed(second.value)).toBe(true);
      expect(second.statements).toEqual([]);
      const made = await db.createClient(`Kept copy client ${Math.random()}`);
      const third = await countStatements(driving, { warm: true });
      expect(third.statements.length).toBeGreaterThan(0);
      expect(sightOf(third.value).clients[made.id]).toBe("admin");
      expect(sightOf(third.value).all).toBe("member");
    } finally {
      for (const k of Object.keys(env)) delete process.env[k];
    }
  });
  it("sends none on a proof's steps' second request, and meets the fixture seed's stamp written or removed between (AFK-7224)", async () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const host = "stg.afk.example.test";
    const iat = Math.floor(Date.now() / 1000);
    const body = `afkenv1.${host}.${iat}.${iat + 3600}.steps`;
    const token = `${body}.${createSign("sha256").update(body).sign(pair.privateKey).toString("hex")}`;
    const env = {
      AFK_OIDC_OWN: "1",
      AFK_ENVIRONMENT_DRIVER_KEY: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      AFK_ENVIRONMENT_HOST: host,
      AFK_ENVIRONMENT_STAGING: "1",
    };
    Object.assign(process.env, env);
    const { setSetting, deleteSetting } = await import("@/lib/store/bound/settings");
    try {
      const driving = () => proxy(new NextRequest(`${HOST}/api/products/${product.id}`, { headers: { host, "x-afk-door": "driver", authorization: `Bearer ${token}` } }));
      await deleteSetting("tier_seed");
      expect((await driving()).status).toBe(403);
      // The stamp written between two requests is met by the second.
      await setSetting("tier_seed", "seeded");
      const stamped = await countStatements(driving, { warm: true });
      expect(passed(stamped.value)).toBe(true);
      const second = await countStatements(driving, { warm: true });
      expect(passed(second.value)).toBe(true);
      expect(second.statements).toEqual([]);
      // And the stamp removed between two requests is met by the second.
      await deleteSetting("tier_seed");
      const removed = await countStatements(driving, { warm: true });
      expect(removed.statements.length).toBeGreaterThan(0);
      expect(removed.value.status).toBe(403);
    } finally {
      await deleteSetting("tier_seed");
      for (const k of Object.keys(env)) delete process.env[k];
    }
  });
});
