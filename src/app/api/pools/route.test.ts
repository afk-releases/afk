import { describe, expect, it, vi } from "vitest";
import { createAccount, markUsageLimit, setAccountShare } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { createProduct } from "@/lib/store/bound/products";
import { SIGHT_HEADER } from "@/lib/access";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";

// The sweep a write nudges is the sweep's own test's business.
vi.mock("@/lib/ready-sweep", () => ({ tick: async () => {}, nudgeTick: () => {} }));
// Every account's week at $10 a point, its five hours unpriced, for room kept (AFK-12491).
vi.mock("@/lib/projection-pool-read", async (real) => ({
  ...(await real<typeof import("@/lib/projection-pool-read")>()),
  usdPerPointOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, 10])),
  usdPerFiveHourPointOf: async () => new Map<string, number>(),
}));

const { GET, PUT } = await import("./route");
const { forgetRoom, readRoom } = await import("@/lib/room-reading");
const { forgetStretchCosts, readStretchCosts } = await import("@/lib/stretch-costs");

const tag = () => Math.random().toString(36).slice(2);
const inDays = (n: number) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString();

type Pool = {
  own: boolean;
  members: { accountId: string; name: string; stopAt: number | null; passed: { kind: string; why: string; credits?: true } | null; running?: number }[];
  pick: { accountId: string | null };
  room?: { size: string; accountId: string | null; name: string | null } | null;
};

const url = (scope: string) => `http://x/api/pools?scope=${encodeURIComponent(scope)}`;
const put = async (scope: string, members: unknown) =>
  (await (await PUT(new Request(url(scope), { method: "PUT", body: JSON.stringify({ members }) }))).json()) as Pool;
const get = async (scope: string) => (await (await GET(new Request(url(scope)))).json()) as Pool;

/**
 * What the pool editor writes (AFK-2757), each edit round-tripped through
 * the pool API: a client's own pool, Stop at, adding, removing, and giving
 * it up for Same as All clients.
 */
describe("PUT and GET /api/pools", () => {
  it("round-trips a client's pool through every edit the editor makes", async () => {
    const client = await createClient(`Pools ${tag()}`);
    const soon = await createAccount(`Soon ${tag()}`, "none:a", { provider: "scripted" });
    const later = await createAccount(`Later ${tag()}`, "none:b", { provider: "scripted" });
    const extra = await createAccount(`Extra ${tag()}`, "none:c", { provider: "scripted" });
    await recordLimitReading({ accountId: soon.id, window: "seven_day", resetsAt: inDays(1), utilization: 0.5 });
    await recordLimitReading({ accountId: later.id, window: "seven_day", resetsAt: inDays(5), utilization: 0.1 });
    const scope = `client:${client.id}`;

    // A pool of its own, listed in the rule's order whatever order it was written in.
    let pool = await put(scope, [{ accountId: later.id }, { accountId: soon.id }]);
    expect(pool.own).toBe(true);
    expect(pool.members.map((m) => m.accountId)).toEqual([soon.id, later.id]);
    expect(pool.pick.accountId).toBe(soon.id);

    // Stop at under the reading holds it at its ceiling, and the pick moves on.
    pool = await put(scope, [{ accountId: soon.id, stopAt: 40 }, { accountId: later.id, stopAt: 100 }]);
    expect((await get(scope)).members.map((m) => [m.accountId, m.stopAt, m.passed?.kind ?? null])).toEqual([
      [soon.id, 40, "ceiling"],
      [later.id, 100, null],
    ]);
    expect(pool.pick.accountId).toBe(later.id);

    // Adding keeps every member's ceiling.
    await put(scope, [{ accountId: soon.id, stopAt: 40 }, { accountId: later.id, stopAt: 100 }, { accountId: extra.id }]);
    expect((await get(scope)).members.map((m) => [m.accountId, m.stopAt])).toEqual([
      [soon.id, 40],
      [later.id, 100],
      [extra.id, 100],
    ]);

    // Removing drops only that one.
    await put(scope, [{ accountId: soon.id, stopAt: 40 }, { accountId: extra.id, stopAt: 100 }]);
    expect((await get(scope)).members.map((m) => m.accountId)).toEqual([soon.id, extra.id]);

    // Same as All clients gives the pool up.
    pool = await put(scope, null);
    expect(pool.own).toBe(false);
    expect((await get(scope)).members.map((m) => m.accountId)).toEqual((await get("all")).members.map((m) => m.accountId));
  });

  it("refuses an own pool emptied, and a Stop at outside 1–100", async () => {
    const client = await createClient(`Pools ${tag()}`);
    const a = await createAccount(`Only ${tag()}`, "none:d", { provider: "scripted" });
    const scope = `client:${client.id}`;
    expect((await PUT(new Request(url(scope), { method: "PUT", body: JSON.stringify({ members: [] }) }))).status).toBe(400);
    expect((await PUT(new Request(url(scope), { method: "PUT", body: JSON.stringify({ members: [{ accountId: a.id, stopAt: 0 }] }) }))).status).toBe(400);
    expect((await get(scope)).own).toBe(false);
  });
});

/**
 * A client's own Admin puts in its pools only the accounts the client may
 * use: those in All clients' pool or shared to it (AFK-3018). An Admin at
 * All clients may put any. No sight header reads as everything, as on a Mac.
 */
describe("which accounts a pool admits", () => {
  const adminOf = (clientId: string) => ({ [SIGHT_HEADER]: JSON.stringify({ all: null, clients: { [clientId]: "admin" }, products: {} }) });
  const putAs = (headers: Record<string, string>, scope: string, members: unknown) =>
    PUT(new Request(url(scope), { method: "PUT", headers, body: JSON.stringify({ members }) }));
  const usableAs = async (headers: Record<string, string>, scope: string) =>
    ((await (await GET(new Request(url(scope), { headers }))).json()) as { usable: { accountId: string }[] }).usable.map((a) => a.accountId);

  it("refuses a client Admin another client's account, and lets an Admin at All clients put it", async () => {
    const mine = await createClient(`Mine ${tag()}`);
    const theirs = await createClient(`Theirs ${tag()}`);
    const foreign = await createAccount(`Theirs ${tag()}`, "none:t", { provider: "scripted" });
    await setAccountShare(foreign.id, theirs.id, 1);
    const scope = `client:${mine.id}`;

    const refused = await putAs(adminOf(mine.id), scope, [{ accountId: foreign.id }]);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toMatch(/only an Admin at All clients/);
    expect((await get(scope)).own).toBe(false);
    expect(await usableAs(adminOf(mine.id), scope)).not.toContain(foreign.id);

    // A product of the client is the client's to fill, under the same rule.
    const product = await createProduct(`Product ${tag()}`, { clientId: mine.id });
    expect((await putAs(adminOf(mine.id), `product:${product.id}`, [{ accountId: foreign.id }])).status).toBe(403);

    // An Admin at All clients is not refused.
    expect((await putAs({}, scope, [{ accountId: foreign.id }])).status).toBe(200);
    expect((await get(scope)).members.map((m) => m.accountId)).toEqual([foreign.id]);
    expect(await usableAs({}, scope)).toContain(foreign.id);
  });

  it("lets a client Admin put an account in All clients' pool or shared to the client, never one weighed 0", async () => {
    const mine = await createClient(`Mine ${tag()}`);
    const shared = await createAccount(`Shared ${tag()}`, `none:s-${tag()}`, { provider: "scripted" });
    const zero = await createAccount(`Zero ${tag()}`, "none:z", { provider: "scripted" });
    await setAccountShare(shared.id, mine.id, 2);
    await setAccountShare(zero.id, mine.id, 0);
    const fromAll = (await get("all")).members[0].accountId;
    const scope = `client:${mine.id}`;

    const usable = await usableAs(adminOf(mine.id), scope);
    expect(usable).toEqual(expect.arrayContaining([fromAll, shared.id]));
    expect(usable).not.toContain(zero.id);
    expect((await putAs(adminOf(mine.id), scope, [{ accountId: fromAll }, { accountId: shared.id }])).status).toBe(200);
    expect((await putAs(adminOf(mine.id), scope, [{ accountId: shared.id }, { accountId: zero.id }])).status).toBe(403);
  });

  it("lets a client Admin keep, lower or remove what an Admin at All clients put there, never raise it", async () => {
    const mine = await createClient(`Mine ${tag()}`);
    const placed = await createAccount(`Placed ${tag()}`, "none:p", { provider: "scripted" });
    const fromAll = (await get("all")).members[0].accountId;
    const scope = `client:${mine.id}`;
    expect((await putAs({}, scope, [{ accountId: placed.id, stopAt: 50 }, { accountId: fromAll }])).status).toBe(200);

    const me = adminOf(mine.id);
    expect((await putAs(me, scope, [{ accountId: placed.id, stopAt: 50 }, { accountId: fromAll, stopAt: 30 }])).status).toBe(200);
    expect((await putAs(me, scope, [{ accountId: placed.id, stopAt: 60 }, { accountId: fromAll }])).status).toBe(403);
    expect((await putAs(me, scope, [{ accountId: placed.id, stopAt: null }, { accountId: fromAll }])).status).toBe(403);
    expect((await putAs(me, scope, [{ accountId: placed.id, stopAt: 40 }, { accountId: fromAll }])).status).toBe(200);
    expect((await get(scope)).members.find((m) => m.accountId === placed.id)?.stopAt).toBe(40);
    expect((await putAs(me, scope, [{ accountId: fromAll }])).status).toBe(200);
    // Once gone, it's an add again.
    expect((await putAs(me, scope, [{ accountId: fromAll }, { accountId: placed.id, stopAt: 40 }])).status).toBe(403);
  });
});

/* AFK-10848: the editor tells a seat its credits hold from one a stamp with its own reason holds. */
describe("a Kiro seat's credits in GET /api/pools", () => {
  it("carries credits on a seat out of credits, and none on a seat its cloud lock holds", async () => {
    const client = await createClient(`Seats ${tag()}`);
    const kiro = { provider: "kiro" as const, providerSettings: { region: "eu-central-1" } };
    const spent = await createAccount(`Spent ${tag()}`, "none:spent", kiro);
    const locked = await createAccount(`Locked ${tag()}`, "none:locked", kiro);
    await markUsageLimit(spent.id, inDays(3));
    await markUsageLimit(locked.id, inDays(1), "Locked's Kiro organization locks steering in Kiro's cloud config.");
    const scope = `client:${client.id}`;
    await put(scope, [{ accountId: spent.id }, { accountId: locked.id }]);
    const passed = Object.fromEntries((await get(scope)).members.map((m) => [m.accountId, m.passed]));
    expect(passed[spent.id]).toMatchObject({ kind: "usage", credits: true });
    expect(passed[locked.id]).toMatchObject({ kind: "usage", why: "Locked's Kiro organization locks steering in Kiro's cloud config." });
    expect(passed[locked.id]).not.toHaveProperty("credits");
  });
});

/**
 * The New work line's pick for a new Do of size M with room kept for each
 * account's running sessions (AFK-12491), read from what the leader keeps.
 */
describe("GET /api/pools with room kept (AFK-12491)", () => {
  it("names the account a Do of size M goes to past one whose room its running sessions keep, and how many run there", async () => {
    const client = await createClient(`Pools ${tag()}`);
    const soon = await createAccount(`Soon ${tag()}`, `none:room-a-${tag()}`, { provider: "scripted" });
    const later = await createAccount(`Later ${tag()}`, `none:room-b-${tag()}`, { provider: "scripted" });
    await recordLimitReading({ accountId: soon.id, window: "seven_day", resetsAt: inDays(1), utilization: 0.5 });
    await recordLimitReading({ accountId: later.id, window: "seven_day", resetsAt: inDays(5), utilization: 0.5 });
    const scope = `client:${client.id}`;
    await put(scope, [{ accountId: soon.id }, { accountId: later.id }]);
    const now = Date.now();
    // Every job's stretch at $10, so an M Do needs $13; Soon has $500 of room, $495 of it kept for its two sessions.
    await readStretchCosts(now, async () => [{ sessionId: "x", job: "verify", size: null, startAt: now - 3 * 3_600_000, endAt: now - 2 * 3_600_000, usd: 10 }]);
    const running = (sessionId: string, accountId: string, usd: number) => ({ sessionId, job: "verify", size: null, todoId: null, accountId, lastCallAt: now - 60_000, stretchUsd: 1_000, recentUsd: usd, canRunAgain: true });
    try {
      // No reading yet: no room line, and the pick as today.
      expect((await get(scope)).room).toBeNull();
      await readRoom(now, { holders: async () => [running("r1", soon.id, 300), running("r2", soon.id, 195)], ended: async () => new Set<string>() });
      const pool = await get(scope);
      expect(pool.pick.accountId).toBe(soon.id);
      expect(pool.room).toEqual({ size: "M", accountId: later.id, name: later.name });
      expect(pool.members.map((m) => m.running)).toEqual([2, undefined]);
      // With both kept full, none takes a Do of size M.
      await readRoom(now, { holders: async () => [running("r1", soon.id, 495), running("r2", later.id, 495)], ended: async () => new Set<string>() });
      expect((await get(scope)).room).toEqual({ size: "M", accountId: null, name: null });
    } finally {
      forgetRoom();
      forgetStretchCosts();
    }
  });
});

/** Proof session, a proof's steps on staging's fixture board (AFK-13307): a fixture product's pool alone, of accounts its client may use. */
describe("PUT /api/pools as Proof session (AFK-13307)", () => {
  it("sets a product's pool, and refuses a client's and All clients'", async () => {
    const client = await createClient(`Proof pools ${tag()}`);
    const product = await createProduct(`proof-pools-${tag()}`, { clientId: client.id });
    const shared = await createAccount(`Shared ${tag()}`, `none:s-${tag()}`, { provider: "scripted" });
    const elsewhere = await createAccount(`Elsewhere ${tag()}`, `none:e-${tag()}`, { provider: "scripted" });
    await setAccountShare(shared.id, client.id, 1);
    const proof = { [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: { [client.id]: "admin" }, products: { [product.id]: "admin" } }), [PRESSED_BY_HEADER]: "AFK-9601" };
    const putAs = (scope: string, members: unknown) => PUT(new Request(url(scope), { method: "PUT", headers: proof, body: JSON.stringify({ members }) }));
    expect((await putAs(`product:${product.id}`, [{ accountId: shared.id }])).status).toBe(200);
    expect((await get(`product:${product.id}`)).members.map((m) => m.accountId)).toEqual([shared.id]);
    // An account its client may not use, as for any client's Admin.
    expect((await putAs(`product:${product.id}`, [{ accountId: elsewhere.id }])).status).toBe(403);
    for (const scope of [`client:${client.id}`, "all"]) {
      const res = await putAs(scope, [{ accountId: shared.id }]);
      expect([scope, res.status, ((await res.json()) as { error: string }).error]).toEqual([scope, 403, "afk refused this request: Proof session sets a fixture product's pool alone, never a client's or All clients'."]);
    }
    expect((await get(`client:${client.id}`)).own).toBe(false);
  });
});
