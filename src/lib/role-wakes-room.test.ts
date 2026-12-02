/**
 * Room kept for a role's scheduled wakes (AFK-12491, its plan's Derived 7):
 * a scheduled wake nobody attends waits where no account in its pool has
 * room for its role's stretch once the sessions running there are counted,
 * as a held pool's wake waits; a finding's wake, an attended one and the
 * alert poll's never do. A wait for room counts toward no role-start alert
 * and no pass's held spell.
 *
 * One of the session manager's test files. The scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "./live-session";
import { log } from "./log";
import { platformText } from "./platform-text";
import { roomKeptLine } from "./hold-words";
import { resetRoleStartsForTests, roleStarts } from "./role-start-failures";
import { roleWakes, roomWaits } from "./role-wakes";
import { forgetRoom, readRoom } from "./room-reading";
import { sessionManager } from "./session-manager";
import { createAccount } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { recordLimitReading } from "./store/bound/limit-readings";
import { setPool } from "./store/bound/pools";
import { createProduct, setProductRole } from "./store/bound/products";
import { forgetStretchCosts, readStretchCosts } from "./stretch-costs";
import { initMessage, ScriptedCli, testSpec } from "./session-manager-testing";
import "./session-wire";

const noted = vi.hoisted(() => [] as { holderStatus: string; atRest: boolean }[]);
vi.mock("./store/bound/held-wakes", async (real) => {
  const actual = await real<typeof import("./store/bound/held-wakes")>();
  return {
    ...actual,
    noteHeldWake: async (held: Parameters<typeof actual.noteHeldWake>[0]) => {
      noted.push({ holderStatus: held.holderStatus, atRest: held.atRest });
      return await actual.noteHeldWake(held);
    },
  };
});
// Every account's week at $10 a point, its five hours unpriced.
vi.mock("./projection-pool-read", async (real) => ({
  ...(await real<typeof import("./projection-pool-read")>()),
  usdPerPointOf: async (ids: readonly string[]) => new Map(ids.map((id) => [id, 10])),
  usdPerFiveHourPointOf: async () => new Map<string, number>(),
}));
vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));

const TASK = platformText("Use the afk:design skill.");
const DAY = 24 * 60 * 60_000;
let n = 0;
let spawned: ScriptedCli[];
const realFactory = sessionManager.liveSession;

beforeEach(async () => {
  spawned = [];
  noted.length = 0;
  resetRoleStartsForTests();
  sessionManager.liveSession = (id) => {
    const cli = new ScriptedCli();
    spawned.push(cli);
    return new LiveSession(id, async () => testSpec(), {
      query: (params) => {
        const q = cli.fn(params);
        cli.push(initMessage(`cli-${id}`));
        return q;
      },
    });
  };
  // Every job's stretch at $10, so a role's estimate is $13.
  const now = Date.now();
  await readStretchCosts(now, async () => [{ sessionId: "x", job: "verify", size: null, startAt: now - 3 * 3_600_000, endAt: now - 2 * 3_600_000, usd: 10 }]);
});
afterEach(() => {
  sessionManager.liveSession = realFactory;
  forgetRoom();
  forgetStretchCosts();
  vi.restoreAllMocks();
});

/** A product whose one subscription has $500 of room, `kept` of it held by the sessions running there. */
async function aProduct(kept: number) {
  const k = `${++n}-${Math.random().toString(36).slice(2)}`;
  const account = await createAccount(`Sub ${k}`, `/tokens/sub-${k}`, { provider: "subscription" });
  const client = await createClient(`Roomy ${k}`);
  await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
  await recordLimitReading({ accountId: account.id, window: "seven_day", resetsAt: new Date(Date.now() + 2 * DAY).toISOString(), utilization: 0.5 });
  const product = await createProduct(`Roomy ${k}`, { clientId: client.id });
  await setProductRole(product.id, "ux_manager", true);
  const now = Date.now();
  await readRoom(now, {
    holders: async () => [{ sessionId: `run-${k}`, job: "verify", size: null, todoId: null, accountId: account.id, lastCallAt: now - 60_000, stretchUsd: 1_000, recentUsd: kept, canRunAgain: true }],
    ended: async () => new Set<string>(),
  });
  return { product, client };
}

const owner = (productId: string) => ({ altitude: "product" as const, id: productId });

describe("which wakes ask for room kept (AFK-12491)", () => {
  it("is scheduled work nobody attends, and never a finding's wake, an attended one or one its sweep doesn't mark scheduled", () => {
    expect(roomWaits({ scheduled: true, attended: false })).toBe(true);
    // The vulnerability monitor's Vulnerabilities found wake: scheduled, but a finding's.
    expect(roomWaits({ scheduled: true, attended: false, finding: true })).toBe(false);
    // Run now.
    expect(roomWaits({ scheduled: true, attended: true })).toBe(false);
    // The alert poll's wakes, which pass no `scheduled`.
    expect(roomWaits({ attended: false })).toBe(false);
  });
});

describe("a scheduled wake where no account has room (AFK-12491)", () => {
  it("waits for room in R's words, starting nothing and counting no failed start", async () => {
    const { product, client } = await aProduct(495);
    const info = vi.spyOn(log, "info");
    const r = await roleWakes.wakeRole(owner(product.id), "ux_manager", { label: "UX pass", task: TASK, attended: false, scheduled: true });
    expect(r).toEqual({ ok: false, reason: "held", why: roomKeptLine(client.name), backAt: null, room: true });
    expect(spawned).toHaveLength(0);
    expect(roleStarts(product.id, "ux_manager")).toBeNull();
    expect(info.mock.calls.map((c) => String(c[1]))).toContainEqual(`ux_manager's UX pass wake on ${product.name} waits for room: ${roomKeptLine(client.name)}; said again at most hourly`);
  });

  it("breaks a pass's held spell rather than adding to it", async () => {
    const { product } = await aProduct(495);
    const r = await roleWakes.wakeRole(owner(product.id), "ux_manager", { label: "UX pass", task: TASK, attended: false, scheduled: true, pass: "ux" });
    expect(r).toMatchObject({ reason: "held", room: true });
    expect(noted).toEqual([{ holderStatus: expect.any(String), atRest: false }]);
  });

  it("starts at once for a finding's wake, an attended one and one not marked scheduled", async () => {
    const cases = [
      { label: "Vulnerabilities found", attended: false, scheduled: true, finding: true },
      { label: "Run now", attended: true, scheduled: true },
      { label: "Alert", attended: false },
    ];
    for (const c of cases) {
      const { product } = await aProduct(495);
      expect((await roleWakes.wakeRole(owner(product.id), "ux_manager", { task: TASK, ...c })).ok).toBe(true);
    }
  });

  it("starts at once where its account has room for the role's stretch", async () => {
    const { product } = await aProduct(100);
    const r = await roleWakes.wakeRole(owner(product.id), "ux_manager", { label: "UX pass", task: TASK, attended: false, scheduled: true });
    expect(r.ok).toBe(true);
  });

  it("keeps today's wakeHeld for a caller that doesn't ask for room", async () => {
    const { product } = await aProduct(495);
    expect(await roleWakes.wakeHeld(owner(product.id), "ux_manager")).toBeNull();
    expect(await roleWakes.wakeHeld(owner(product.id), "ux_manager", { room: true })).toMatchObject({ reason: "held", room: true });
  });
});
