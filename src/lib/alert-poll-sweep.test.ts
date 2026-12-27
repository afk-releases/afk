import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type AlertReading, type AlertSourceRow } from "@/lib/store/alert-poll";
import { createAccount } from "@/lib/store/bound/accounts";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, markAlertsRead, recordAlertReading, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { createCredential, credentialsForProductJob } from "@/lib/store/bound/credentials";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct, listProducts, setProductRole } from "@/lib/store/bound/products";
import { listSessionsFor, createSession } from "@/lib/store/bound/sessions";
import { collectFromCredentials, describeCollectorError, sweepAlertPoll, tellOpsManager, type AlertPollWorld, type AlertSaid, type AlertTold } from "./alert-poll-sweep";
import { collectUptimeRobotState } from "./alert-collectors/uptimerobot";
import { writeNewCredential } from "./credential-files";
import { SESSION_CREDENTIAL_JOBS } from "./domain/credentials";
import { type RoleWakeResult } from "./domain/sessions";
import { productTools } from "./harness-mcp";
import type { TextTool } from "./harness-tool";
import { agentPodReported, agentRestartsGroupKey, forgetAgentPods } from "./cells/agent-restarts";
import { gatewayConfigGroupKey, gatewayConfigReadings } from "./cells/gateway-config";
import { addCell } from "@/lib/store/bound/cells";
import type { Cell } from "./cells/types";
import { UNCLEAN_GROUP_KEY } from "./server-readings";

/**
 * Against a scripted world, the same idiom `pass-schedule-sweep.test.ts`
 * uses: the one door to the ops manager is a list this suite writes to, and `collect` is
 * scripted per source id rather than touching a network. Every product
 * shares the store this whole suite runs in
 * (`pass-schedule-sweep.test.ts`'s own note), so each test filters by the
 * product it made — and `listActiveProducts` really does return every
 * product any earlier test in this file left behind, `sweepAlertPoll`
 * polls every one of them, and a leftover's source with no scripted
 * collector throws and is read as its own persistent `__collector__` bad
 * group (AFK-363). That group can cross the wake threshold on some other
 * test's tick, so what the door does is queued **per product**, not as one
 * flat queue: a stray wake for a leftover product must never consume the
 * result a test scripted for its own. Where nothing is queued the door wakes
 * a session "s1". A door queued `held` keeps the run for a turn end, one per
 * product as `whenTurnEnds`' key keeps it, until `turnEnds` runs it.
 */
function world(collectBySource: Map<number, () => Promise<AlertReading[] | null>>) {
  /** Each word said: the session it told, or null for a wake, and the session it preferred (AFK-8902). */
  const woken: { productId: string; task: string; live: string | null; prefer?: string }[] = [];
  /** The sessions this suite says have ended (AFK-4468); every other session reads as live. */
  const ended = new Set<string>();
  /** When each session this suite names started (AFK-11509); any other reads as gone from the store. */
  const starts = new Map<string, string>();
  /** The hub's unclean ends: when the next process found each, and the dead process's last write. */
  const uncleanEnds: { foundAt: string; lastAt: string }[] = [];
  /** When each session this suite names last ended a turn (AFK-13281); any other ended none. */
  const lastTurns = new Map<string, string>();
  /** When a session went to `error` or lost its runner (AFK-13281). */
  const failures: string[] = [];
  const doorByProduct = new Map<string, AlertTold[]>();
  const held = new Map<string, (r: Exclude<AlertTold, { held: true }>) => Promise<void>>();
  function queueTell(productId: string, result: AlertTold) {
    const queue = doorByProduct.get(productId) ?? [];
    queue.push(result);
    doorByProduct.set(productId, queue);
  }
  function queueWakeResult(productId: string, result: RoleWakeResult) {
    queueTell(productId, result.ok ? { woke: result.sessionId } : { refused: result.reason });
  }
  async function say(productId: string, r: Exclude<AlertTold, { held: true }>, s: (live: string | null) => Promise<AlertSaid | null>, settled: (r: Exclude<AlertTold, { held: true }>) => Promise<void>, prefer?: string) {
    const live = "told" in r ? r.told : null;
    const said = await s(live);
    if (!said) {
      await settled({ dropped: true });
      return { dropped: true } as const;
    }
    woken.push({ productId, task: said.message, live, ...(prefer ? { prefer } : {}) });
    await settled(r);
    return r;
  }
  /** The turn end a held run waits for: what the door does then. */
  async function turnEnds(productId: string, r: Exclude<AlertTold, { held: true }>) {
    const run = held.get(productId);
    held.delete(productId);
    await run?.(r);
  }
  const w: AlertPollWorld = {
    listActiveProducts: async () => await listProducts("active"),
    listAlertSources,
    listAlertGroupStates,
    recordAlertReading,
    markAlertGroupWoken,
    sessionEnded: async (sessionId) => ended.has(sessionId),
    sessionStarted: async (sessionId) => starts.get(sessionId) ?? null,
    uncleanEndsSince: async (sinceIso) => uncleanEnds.filter((e) => e.foundAt >= sinceIso).map((e) => e.lastAt),
    lastTurnEnded: async (sessionId) => lastTurns.get(sessionId) ?? null,
    sessionFailedSince: async (sinceIso) => failures.some((at) => at >= sinceIso),
    collect: async (source: AlertSourceRow) => {
      const fn = collectBySource.get(source.id);
      if (!fn) throw new Error(`no scripted collector for source ${source.id}`);
      return fn();
    },
    tell: async (productId, s, settled, prefer) => {
      const result = doorByProduct.get(productId)?.shift() ?? { woke: "s1" };
      if ("held" in result) {
        if (!held.has(productId)) held.set(productId, async (r) => void (await say(productId, r, s, settled, prefer)));
        return result;
      }
      return await say(productId, result, s, settled, prefer);
    },
  };
  return { w, woken, queueWakeResult, queueTell, turnEnds, ended, starts, uncleanEnds, lastTurns, failures };
}

function forProduct<T extends { productId: string }>(woken: T[], id: string): T[] {
  return woken.filter((x) => x.productId === id);
}

describe("sweepAlertPoll", () => {
  it("does not poll, and does not wake, a product with the ops manager off", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken } = world(new Map());

    await sweepAlertPoll(new Date(), w);

    expect(forProduct(woken, product.id)).toEqual([]);
    expect(await listAlertGroupStates(product.id)).toEqual([]);
  });

  it("does not wake a product with no sources configured", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const { w, woken } = world(new Map());

    await sweepAlertPoll(new Date(), w);

    expect(forProduct(woken, product.id)).toEqual([]);
  });

  it("skips a source with no credential configured, silently — collect returns null", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken } = world(new Map([[source.id, async () => null]]));

    await sweepAlertPoll(new Date(), w);

    expect(await listAlertGroupStates(product.id)).toEqual([]);
    expect(forProduct(woken, product.id)).toEqual([]);
  });

  it("does not wake on a single bad reading — not yet persistent", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken } = world(
      new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad: true }]]]),
    );

    await sweepAlertPoll(new Date(), w);

    expect(forProduct(woken, product.id)).toEqual([]);
    const states = await listAlertGroupStates(product.id);
    expect(states.find((s) => s.groupKey === "g")?.consecutiveBadReads).toBe(1);
  });

  it("wakes once a reading has been bad for two consecutive ticks", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken } = world(
      new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad: true }]]]),
    );

    await sweepAlertPoll(new Date(), w);
    await sweepAlertPoll(new Date(), w);

    expect(forProduct(woken, product.id)).toHaveLength(1);
    expect(forProduct(woken, product.id)[0].live).toBeNull();
    const states = await listAlertGroupStates(product.id);
    expect(states.find((s) => s.groupKey === "g")?.lastWokenState).toBe("bad");
  });

  it("tells a cell's gateway config past the warning once, however many polls it stays there (AFK-6374)", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "gateway_behind", label: "Cells' gateways taking their orders" });
    const at = "2026-11-21T00:30:00.000Z";
    const standIn = { id: "cfg", name: "Stand-in", kind: "hosted", lastSeenAt: at, forgottenAt: null, gatewayConfig: { bytes: 800 * 1024, largest: "lds.yaml", largestBytes: 600_000, at } } as Cell;
    const { w, woken } = world(new Map([[source.id, async () => gatewayConfigReadings([standIn], () => false)]]));

    for (let i = 0; i < 4; i++) await sweepAlertPoll(new Date(), w);

    expect(forProduct(woken, product.id)).toHaveLength(1);
    const states = await listAlertGroupStates(product.id);
    expect(states.find((s) => s.groupKey === gatewayConfigGroupKey("cfg"))).toMatchObject({ state: "bad", lastWokenState: "bad" });
  });

  it("a source that throws is read as its own bad group, __collector__, under the same persistence rule", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken } = world(
      new Map([
        [
          source.id,
          async () => {
            throw new Error("ECONNREFUSED");
          },
        ],
      ]),
    );

    await sweepAlertPoll(new Date(), w);
    expect(forProduct(woken, product.id)).toEqual([]); // one tick: not yet persistent

    await sweepAlertPoll(new Date(), w);
    expect(forProduct(woken, product.id)).toHaveLength(1);

    const collectorHealth = (await listAlertGroupStates(product.id)).find((s) => s.groupKey === "__collector__");
    expect(collectorHealth?.state).toBe("bad");
  });

  it("keeps a failed fetch's cause, and an AggregateError's per-address attempts, on the __collector__ reading", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "uptimerobot", label: "Platform" });
    const connectError = (address: string) =>
      Object.assign(new Error(`connect ETIMEDOUT ${address}:443`), { code: "ETIMEDOUT", address, port: 443 });
    // undici's shape: a bare "fetch failed" TypeError whose cause is what actually failed.
    const failingFetch = (async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new AggregateError([connectError("192.0.2.1"), connectError("2001:db8::1")], ""), {
          code: "ETIMEDOUT",
        }),
      });
    }) as unknown as typeof fetch;
    const { w } = world(
      new Map([[source.id, async () => await collectUptimeRobotState({ apiKey: "k" }, null, failingFetch)]]),
    );

    await sweepAlertPoll(new Date(), w);

    const collectorHealth = (await listAlertGroupStates(product.id)).find((s) => s.groupKey === "__collector__");
    expect(collectorHealth?.details).toEqual({
      error: "fetch failed",
      cause: {
        message: "",
        code: "ETIMEDOUT",
        errors: [
          { message: "connect ETIMEDOUT 192.0.2.1:443", code: "ETIMEDOUT", address: "192.0.2.1", port: 443 },
          { message: "connect ETIMEDOUT 2001:db8::1:443", code: "ETIMEDOUT", address: "2001:db8::1", port: 443 },
        ],
      },
    });
  });

  it("reads a single cause's code and message beside fetch's own, and a non-Error as its string", () => {
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.uptimerobot.com"), { code: "ENOTFOUND" });
    expect(describeCollectorError(new TypeError("fetch failed", { cause }))).toEqual({
      error: "fetch failed",
      cause: { message: "getaddrinfo ENOTFOUND api.uptimerobot.com", code: "ENOTFOUND" },
    });
    expect(describeCollectorError(new Error("UptimeRobot getMonitors: 500 oops"))).toEqual({
      error: "UptimeRobot getMonitors: 500 oops",
    });
    expect(describeCollectorError("boom")).toEqual({ error: "boom" });
  });

  it("a clean poll after a collector failure clears the __collector__ mark", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    let fail = true;
    const { w } = world(
      new Map([
        [
          source.id,
          async () => {
            if (fail) throw new Error("ECONNREFUSED");
            return [];
          },
        ],
      ]),
    );

    await sweepAlertPoll(new Date(), w);
    fail = false;
    await sweepAlertPoll(new Date(), w);

    const collectorHealth = (await listAlertGroupStates(product.id)).find((s) => s.groupKey === "__collector__");
    expect(collectorHealth?.state).toBe("ok");
  });

  it("wakes exactly once per product per tick for several groups changing together", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken } = world(
      new Map([
        [
          source.id,
          async () => [
            { groupKey: "g1", label: "g1", bad: true },
            { groupKey: "g2", label: "g2", bad: true },
          ],
        ],
      ]),
    );

    await sweepAlertPoll(new Date(), w);
    await sweepAlertPoll(new Date(), w); // both groups now persistent

    expect(forProduct(woken, product.id)).toHaveLength(1);
    const states = await listAlertGroupStates(product.id);
    expect(states.find((s) => s.groupKey === "g1")?.lastWokenState).toBe("bad");
    expect(states.find((s) => s.groupKey === "g2")?.lastWokenState).toBe("bad");
  });

  it("leaves a group's lastWokenState untouched when the wake is refused, so the next tick retries", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken, queueWakeResult } = world(
      new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad: true }]]]),
    );
    queueWakeResult(product.id, { ok: false, reason: "already-live" });

    await sweepAlertPoll(new Date(), w);
    await sweepAlertPoll(new Date(), w); // persistent now, wake refused

    expect(forProduct(woken, product.id)).toHaveLength(1);
    expect((await listAlertGroupStates(product.id)).find((s) => s.groupKey === "g")?.lastWokenState).toBeNull();

    await sweepAlertPoll(new Date(), w); // retried, this time it succeeds

    expect(forProduct(woken, product.id)).toHaveLength(2);
    expect((await listAlertGroupStates(product.id)).find((s) => s.groupKey === "g")?.lastWokenState).toBe("bad");
  });

  it("marks no group woken and mints no session while the ops manager's whole pool is held (AFK-3440)", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const held = await createAccount(`Held ${Math.random()}`, `/tokens/held-${Math.random()}`);
    await recordLimitReading({ accountId: held.id, window: "seven_day", resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), utilization: 1 });
    await setPool({ kind: "product", id: product.id }, [{ accountId: held.id }]);
    const { w } = world(new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad: true }]]]));
    const results: AlertTold[] = [];
    const scripted = w.tell;
    // This product's door is the real one, as the sweep's own world makes it.
    w.tell = async (productId, say, settled) => {
      if (productId !== product.id) return await scripted(productId, say, settled);
      const result = await tellOpsManager(productId, say, settled);
      results.push(result);
      return result;
    };

    await sweepAlertPoll(new Date(), w);
    await sweepAlertPoll(new Date(), w); // persistent now, and the pool is held

    expect(results).toEqual([{ refused: "held" }]);
    expect((await listAlertGroupStates(product.id)).find((s) => s.groupKey === "g")?.lastWokenState).toBeNull();
    expect(await listSessionsFor("product", product.id)).toEqual([]);
  });

  it("wakes immediately on recovery, once a group was woken bad before", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    let bad = true;
    const { w, woken } = world(
      new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad }]]]),
    );

    await sweepAlertPoll(new Date(), w);
    await sweepAlertPoll(new Date(), w); // persistent, wakes
    expect(forProduct(woken, product.id)).toHaveLength(1);

    bad = false;
    await sweepAlertPoll(new Date(), w); // recovers, wakes again at once — no persistence gate on the way back

    expect(forProduct(woken, product.id)).toHaveLength(2);
    expect((await listAlertGroupStates(product.id)).find((s) => s.groupKey === "g")?.lastWokenState).toBe("ok");
  });

  /*
   * AFK-633: a recovery wake reads all-ok, every group's `since` its last
   * read — so `read_alerts` says what each group last woke the ops manager
   * as, and when, and the group the wake was for is the one woken then.
   */
  it("names the recovered group in read_alerts after a recovery wake", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "uptimerobot", label: "UptimeRobot" });
    let bad = true;
    const { w } = world(
      new Map([
        [
          source.id,
          async () => [
            { groupKey: "api", label: "api", bad },
            { groupKey: "web", label: "web", bad: false },
          ],
        ],
      ]),
    );

    await sweepAlertPoll(new Date("2026-10-09T10:28:44Z"), w);
    await sweepAlertPoll(new Date("2026-10-09T10:33:44Z"), w); // persistent, wakes as bad
    bad = false;
    await sweepAlertPoll(new Date("2026-10-09T11:18:34Z"), w); // recovers, wakes again

    const ops = await createSession("product", product.id, "Alert", "ops_manager");
    const readAlerts = (await productTools(product.id, ops.id)).find((t) => t.name === "read_alerts") as TextTool;
    const { groups } = JSON.parse(await readAlerts.run({} as never));
    expect(groups.every((g: { state: string }) => g.state === "ok")).toBe(true);
    expect(groups.find((g: { groupKey: string }) => g.groupKey === "api")).toMatchObject({
      lastWokenState: "ok",
      lastWokenAt: "2026-10-09T11:18:34.000Z",
    });
    expect(groups.find((g: { groupKey: string }) => g.groupKey === "web")).toMatchObject({
      lastWokenState: null,
      lastWokenAt: null,
    });
    const latest = groups.map((g: { lastWokenAt: string | null }) => g.lastWokenAt).filter(Boolean).sort().at(-1);
    expect(groups.filter((g: { lastWokenAt: string | null }) => g.lastWokenAt === latest).map((g: { groupKey: string }) => g.groupKey)).toEqual(["api"]);
  });

  it("does not wake again for a group already told, ok and unchanged", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken } = world(new Map([[source.id, async () => []]]));

    await sweepAlertPoll(new Date(), w);
    await sweepAlertPoll(new Date(), w);
    await sweepAlertPoll(new Date(), w);

    // three clean ticks: only the synthetic __collector__ group ever exists, and it starts (and stays) ok
    expect(forProduct(woken, product.id)).toEqual([]);
  });

  /*
   * AFK-4468: a wake counts as sent only once the session it started has
   * called read_alerts. One whose session ends first — AFK-4398's runner
   * died before its first turn — is sent again for the same groups.
   */
  it("sends a wake again at the next tick when its session ended before reading the alerts", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken, queueWakeResult, ended } = world(
      new Map([[source.id, async () => [{ groupKey: "hub-server", label: "hub-server", bad: true }]]]),
    );
    queueWakeResult(product.id, { ok: true, sessionId: "died-before-its-first-turn" });
    queueWakeResult(product.id, { ok: true, sessionId: "second" });

    await sweepAlertPoll(new Date("2026-11-02T13:13:12Z"), w);
    await sweepAlertPoll(new Date("2026-11-02T13:18:12Z"), w); // persistent, wakes
    const group = async () => (await listAlertGroupStates(product.id)).find((s) => s.groupKey === "hub-server");
    expect(await group()).toMatchObject({ lastWokenState: "bad", wokenSessionId: "died-before-its-first-turn" });

    await sweepAlertPoll(new Date("2026-11-02T13:23:12Z"), w); // still live: nothing to send again
    expect(forProduct(woken, product.id)).toHaveLength(1);

    ended.add("died-before-its-first-turn");
    await sweepAlertPoll(new Date("2026-11-02T13:28:12Z"), w);

    expect(forProduct(woken, product.id)).toHaveLength(2);
    expect(await group()).toMatchObject({
      lastWokenState: "bad",
      lastWokenAt: "2026-11-02T13:28:12.000Z",
      wokenSessionId: "second",
    });
  });

  it("does not send a wake again once its session called read_alerts, and read_alerts names the wake", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken, queueWakeResult, ended } = world(
      new Map([[source.id, async () => [{ groupKey: "api", label: "api", bad: true }]]]),
    );
    const ops = await createSession("product", product.id, "Alert", "ops_manager");
    queueWakeResult(product.id, { ok: true, sessionId: ops.id });

    await sweepAlertPoll(new Date("2026-11-02T13:13:12Z"), w);
    await sweepAlertPoll(new Date("2026-11-02T13:18:12Z"), w); // persistent, wakes ops

    const readAlerts = (await productTools(product.id, ops.id)).find((t) => t.name === "read_alerts") as TextTool;
    const { groups } = JSON.parse(await readAlerts.run({} as never));
    const latest = groups.map((g: { lastWokenAt: string | null }) => g.lastWokenAt).filter(Boolean).sort().at(-1);
    expect(latest).toBe("2026-11-02T13:18:12.000Z");
    expect(groups.filter((g: { lastWokenAt: string | null }) => g.lastWokenAt === latest).map((g: { groupKey: string }) => g.groupKey)).toEqual(["api"]);
    expect((await listAlertGroupStates(product.id)).find((s) => s.groupKey === "api")?.wokenSessionId).toBeNull();

    ended.add(ops.id);
    await sweepAlertPoll(new Date("2026-11-02T13:23:12Z"), w);

    expect(forProduct(woken, product.id)).toHaveLength(1);
  });

  it("leaves a lost wake's groups as they were when sending it again is refused as already-live", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken, queueWakeResult, ended } = world(
      new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad: true }]]]),
    );
    queueWakeResult(product.id, { ok: true, sessionId: "lost" });
    queueWakeResult(product.id, { ok: false, reason: "already-live" });
    queueWakeResult(product.id, { ok: true, sessionId: "third" });

    await sweepAlertPoll(new Date("2026-11-02T13:13:12Z"), w);
    await sweepAlertPoll(new Date("2026-11-02T13:18:12Z"), w); // wakes "lost"
    ended.add("lost");
    await sweepAlertPoll(new Date("2026-11-02T13:23:12Z"), w); // sent again, refused

    expect(forProduct(woken, product.id)).toHaveLength(2);
    expect((await listAlertGroupStates(product.id)).find((s) => s.groupKey === "g")).toMatchObject({
      lastWokenAt: "2026-11-02T13:18:12.000Z",
      wokenSessionId: "lost",
    });

    await sweepAlertPoll(new Date("2026-11-02T13:28:12Z"), w); // retried, this time it goes

    expect(forProduct(woken, product.id)).toHaveLength(3);
    expect((await listAlertGroupStates(product.id)).find((s) => s.groupKey === "g")?.wokenSessionId).toBe("third");
  });

  it("still tells of a group going bad when it recovered while that wake was lost, then tells the recovery", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    let bad = true;
    const { w, woken, queueWakeResult, ended } = world(
      new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad }]]]),
    );
    queueWakeResult(product.id, { ok: true, sessionId: "lost" });
    queueWakeResult(product.id, { ok: true, sessionId: "told-bad" });
    queueWakeResult(product.id, { ok: true, sessionId: "told-ok" });
    const group = async () => (await listAlertGroupStates(product.id)).find((s) => s.groupKey === "g");

    await sweepAlertPoll(new Date("2026-11-02T13:13:12Z"), w);
    await sweepAlertPoll(new Date("2026-11-02T13:18:12Z"), w); // wakes "lost" as bad
    ended.add("lost");
    bad = false;
    await sweepAlertPoll(new Date("2026-11-02T14:48:00Z"), w); // reads ok; the lost bad wake goes again, as bad

    expect(forProduct(woken, product.id)).toHaveLength(2);
    expect(await group()).toMatchObject({ state: "ok", lastWokenState: "bad", wokenSessionId: "told-bad" });

    await markAlertsRead(product.id, "told-bad"); // it read the alerts, so the bad wake reached it
    ended.add("told-bad");
    await sweepAlertPoll(new Date("2026-11-02T14:53:00Z"), w); // then the recovery, as for any group told bad

    expect(forProduct(woken, product.id)).toHaveLength(3);
    expect(await group()).toMatchObject({ state: "ok", lastWokenState: "ok", wokenSessionId: "told-ok" });
  });

  /*
   * AFK-4671: a live ops manager session no longer holds an alert back. The
   * poll tells it through the one door, at the first tick a group needs it,
   * and marks the group with that session, as a wake's.
   */
  it("tells a live ops manager session of a persistent bad group at once, not again, and its recovery the same way", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    let bad = true;
    const { w, woken, queueTell } = world(new Map([[source.id, async () => [{ groupKey: "repack", label: "afk.git held unrepacked", bad }]]]));
    queueTell(product.id, { told: "ops-live" });
    queueTell(product.id, { told: "ops-live" });
    const group = async () => (await listAlertGroupStates(product.id)).find((s) => s.groupKey === "repack");

    await sweepAlertPoll(new Date("2026-11-03T02:28:00Z"), w);
    await sweepAlertPoll(new Date("2026-11-03T02:33:00Z"), w); // persistent: told the live session

    expect(forProduct(woken, product.id)).toEqual([expect.objectContaining({ live: "ops-live" })]);
    expect(forProduct(woken, product.id)[0].task).toContain("- afk.git held unrepacked: bad.");
    expect(await group()).toMatchObject({ lastWokenState: "bad", lastWokenAt: "2026-11-03T02:33:00.000Z", wokenSessionId: "ops-live" });

    await sweepAlertPoll(new Date("2026-11-03T02:38:00Z"), w);
    await sweepAlertPoll(new Date("2026-11-03T02:43:00Z"), w);
    expect(forProduct(woken, product.id)).toHaveLength(1);

    bad = false;
    await sweepAlertPoll(new Date("2026-11-03T02:48:00Z"), w); // recovered: told the same session at once

    expect(forProduct(woken, product.id)).toHaveLength(2);
    expect(forProduct(woken, product.id)[1]).toMatchObject({ live: "ops-live" });
    expect(forProduct(woken, product.id)[1].task).toContain("- afk.git held unrepacked: ok.");
    expect(await group()).toMatchObject({ lastWokenState: "ok", lastWokenAt: "2026-11-03T02:48:00.000Z", wokenSessionId: "ops-live" });
  });

  /*
   * AFK-8902: a recovery goes to the session told of its bad while that
   * session is live, in a word of its own that prefers it; a recovery whose
   * bad's session ended, and a bad beside it, go in the usual word. The bad
   * tells here read the alerts, as a session working them does, so the
   * wake's mark is cleared before the groups recover.
   */
  it("splits the word: each recovery to the live session told of its bad, the rest by the usual route", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const bad = new Set(["a", "b", "c", "d"]);
    const { w, woken, ended } = world(new Map([[source.id, async () => ["a", "b", "c", "d"].map((g) => ({ groupKey: g, label: g, bad: bad.has(g) }))]]));
    const groups = async () => new Map((await listAlertGroupStates(product.id)).map((g) => [g.groupKey, g]));
    await sweepAlertPoll(new Date("2026-11-21T13:41:00Z"), w);
    await sweepAlertPoll(new Date("2026-11-21T13:46:00Z"), w); // persistent: a, b, c, d told bad to "s1"
    for (const [key, session] of [["a", "x"], ["b", "y"], ["c", "gone"], ["d", "x"]] as const) {
      await markAlertGroupWoken((await groups()).get(key)!.id, "bad", "2026-11-21T13:46:00.000Z", session);
      await markAlertsRead(product.id, session);
    }
    ended.add("gone");
    woken.length = 0;

    bad.clear();
    await sweepAlertPoll(new Date("2026-11-21T13:51:00Z"), w); // a, b, c and d recover

    const words = forProduct(woken, product.id);
    expect(words.map((x) => x.prefer ?? "none").sort()).toEqual(["none", "x", "y"]);
    const toX = words.find((x) => x.prefer === "x")!.task;
    expect(toX).toContain("- a: ok.");
    expect(toX).toContain("- d: ok.");
    expect(words.find((x) => x.prefer === "y")?.task).toContain("- b: ok.");
    const usual = words.find((x) => !x.prefer)!;
    expect(usual.task).toContain("- c: ok.");
    expect(usual.task).not.toMatch(/- [abd]: /);
    const after = await groups();
    expect(["a", "b", "c", "d"].map((g) => after.get(g)).every((g) => g!.lastWokenState === "ok" && g!.toldSessionId === "s1")).toBe(true);
  });

  it("tells a recovery beside a due bad to the live session told of it, and the bad by the usual route", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    let recovered = false;
    const { w, woken, queueTell } = world(new Map([[source.id, async () => [{ groupKey: "a", label: "a", bad: !recovered }, { groupKey: "b", label: "b", bad: recovered }]]]));
    queueTell(product.id, { told: "x" });
    await sweepAlertPoll(new Date("2026-11-21T13:41:00Z"), w);
    await sweepAlertPoll(new Date("2026-11-21T13:46:00Z"), w); // a told bad to x
    await markAlertsRead(product.id, "x");

    recovered = true;
    queueTell(product.id, { woke: "fresh" });
    queueTell(product.id, { told: "x" });
    await sweepAlertPoll(new Date("2026-11-21T13:51:00Z"), w); // a recovers; b bad once
    await sweepAlertPoll(new Date("2026-11-21T13:56:00Z"), w); // b persistent

    const words = forProduct(woken, product.id).slice(1);
    expect(words).toEqual([
      expect.objectContaining({ prefer: "x", task: expect.stringContaining("- a: ok.") }),
      expect.objectContaining({ live: "x", task: expect.stringContaining("- b: bad.") }),
    ]);
    expect(words[1].prefer).toBeUndefined();
    expect((await listAlertGroupStates(product.id)).find((g) => g.groupKey === "a")).toMatchObject({ lastWokenState: "ok", toldSessionId: "fresh" });
  });

  it("wakes the role for a recovery whose bad's session has ended, preferring none", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    let bad = true;
    const { w, woken, queueTell, ended } = world(new Map([[source.id, async () => [{ groupKey: "a", label: "a", bad }]]]));
    queueTell(product.id, { woke: "first" });
    await sweepAlertPoll(new Date("2026-11-21T13:41:00Z"), w);
    await sweepAlertPoll(new Date("2026-11-21T13:46:00Z"), w);
    await markAlertsRead(product.id, "first");
    ended.add("first");

    bad = false;
    queueTell(product.id, { woke: "second" });
    await sweepAlertPoll(new Date("2026-11-21T13:51:00Z"), w);

    expect(forProduct(woken, product.id)[1]).toMatchObject({ live: null, task: expect.stringContaining("- a: ok.") });
    expect(forProduct(woken, product.id)[1].prefer).toBeUndefined();
    expect((await listAlertGroupStates(product.id)).find((g) => g.groupKey === "a")).toMatchObject({ lastWokenState: "ok", wokenSessionId: "second", toldSessionId: "second" });
  });

  /*
   * AFK-11509: the hub's unclean end reads bad for an hour after each end, so
   * its recovery says only that the hour passed. Where the session told of
   * the bad started after the episode's last end and has ended, it worked
   * the whole episode, and the recovery is marked heard with no word.
   */
  describe("a recovery of the hub's unclean end", () => {
    /** `toldAt` is the tick that tells the bad, after one five minutes before it, and `recoveredAt` the tick that reads it ok. */
    type Episode = { told: string | null; started?: string; ends: { foundAt: string; lastAt: string }[]; toldAt?: string; recoveredAt?: string; turnEnded?: string; failedAt?: string };
    /** What the scripted world holds of the session told of the bad: its start and its last turn's end, and any session's failure. */
    function scriptTold(t: ReturnType<typeof world>, told: string, opts: Episode) {
      if (opts.started) t.starts.set(told, opts.started);
      if (opts.turnEnded) t.lastTurns.set(told, opts.turnEnded);
      if (opts.failedAt) t.failures.push(opts.failedAt);
    }
    async function episode(opts: Episode) {
      const toldAt = Date.parse(opts.toldAt ?? "2026-11-28T08:41:21Z");
      const recoveredAt = Date.parse(opts.recoveredAt ?? "2026-11-28T09:43:46Z");
      const product = await createProduct(`Alert ${Math.random()}`);
      await setProductRole(product.id, "ops_manager", true);
      const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Hub" });
      let bad = true;
      const t = world(new Map([[source.id, async () => [{ groupKey: UNCLEAN_GROUP_KEY, label: "unclean end", bad }]]]));
      const group = async () => (await listAlertGroupStates(product.id)).find((g) => g.groupKey === UNCLEAN_GROUP_KEY)!;
      t.queueTell(product.id, { woke: opts.told ?? "unheard" });
      await sweepAlertPoll(new Date(toldAt - 5 * 60_000), t.w);
      await sweepAlertPoll(new Date(toldAt), t.w); // persistent: the bad is told
      if (opts.told) {
        await markAlertsRead(product.id, opts.told);
        scriptTold(t, opts.told, opts);
      } else {
        await markAlertGroupWoken((await group()).id, "bad", new Date(toldAt).toISOString(), null);
      }
      t.ended.add(opts.told ?? "unheard");
      t.uncleanEnds.push(...opts.ends);
      t.woken.length = 0;
      bad = false;
      t.queueTell(product.id, { woke: "fresh" });
      await sweepAlertPoll(new Date(recoveredAt), t.w);
      return { words: forProduct(t.woken, product.id), group: await group(), tick: () => sweepAlertPoll(new Date(recoveredAt + 5 * 60_000), t.w), again: async () => forProduct(t.woken, product.id) };
    }

    it("wakes no one where the ended session told of the bad started after the last end, and marks it heard (9 and 28 Nov)", async () => {
      const e = await episode({
        told: "heard",
        started: "2026-11-28T08:41:21.000Z",
        ends: [
          { foundAt: "2026-11-28T08:41:08.422Z", lastAt: "2026-11-28T08:35:36.427Z" },
          { foundAt: "2026-11-28T08:42:28.645Z", lastAt: "2026-11-28T08:36:55.452Z" },
        ],
      });

      expect(e.words).toEqual([]);
      expect(e.group).toMatchObject({ state: "ok", lastWokenState: "ok", lastWokenAt: "2026-11-28T09:43:46.000Z", wokenSessionId: null, toldSessionId: null });
      await e.tick();
      expect(await e.again()).toEqual([]);
    });

    it("wakes the role where an unclean end came after that session started (8 Nov)", async () => {
      const e = await episode({
        told: "heard",
        started: "2026-11-28T05:14:07.000Z",
        ends: [{ foundAt: "2026-11-28T05:18:30.000Z", lastAt: "2026-11-28T05:17:57.000Z" }],
      });

      expect(e.words).toEqual([expect.objectContaining({ live: null, task: expect.stringContaining("- unclean end: ok.") })]);
      expect(e.group).toMatchObject({ lastWokenState: "ok", wokenSessionId: "fresh" });
    });

    it("wakes the role where an end's last write came within a write of that session's start", async () => {
      const e = await episode({
        told: "heard",
        started: "2026-11-28T08:41:21.000Z",
        ends: [{ foundAt: "2026-11-28T08:41:40.000Z", lastAt: "2026-11-28T08:40:50.000Z" }],
      });

      expect(e.words).toEqual([expect.objectContaining({ live: null })]);
      expect(e.group).toMatchObject({ lastWokenState: "ok", wokenSessionId: "fresh" });
    });

    it("wakes the role where no session heard the bad", async () => {
      const e = await episode({ told: null, ends: [] });

      expect(e.words).toEqual([expect.objectContaining({ live: null, task: expect.stringContaining("- unclean end: ok.") })]);
      expect(e.group).toMatchObject({ lastWokenState: "ok", wokenSessionId: "fresh" });
    });

    /*
     * AFK-13281: a session told of the bad mid-episode, which ended its last
     * turn once the last end could be read, with no session in error and no
     * runner lost since the first end, worked it too, wherever it started.
     */
    const dec6 = {
      told: "heard",
      started: "2026-12-06T03:43:28.477Z",
      toldAt: "2026-12-06T04:38:57.000Z",
      recoveredAt: "2026-12-06T05:40:21.000Z",
      turnEnded: "2026-12-06T04:45:37.440Z",
      ends: [
        { foundAt: "2026-12-06T04:28:29.774Z", lastAt: "2026-12-06T04:27:33.528Z" },
        { foundAt: "2026-12-06T04:33:39.376Z", lastAt: "2026-12-06T04:32:59.776Z" },
        { foundAt: "2026-12-06T04:38:31.953Z", lastAt: "2026-12-06T04:37:34.436Z" },
        { foundAt: "2026-12-06T04:38:55.732Z", lastAt: "2026-12-06T04:38:09.376Z" },
      ],
    };

    it("wakes no one where the told session started an hour before the last end and ended its last turn after it (6 Dec)", async () => {
      const e = await episode(dec6);

      expect(e.words).toEqual([]);
      expect(e.group).toMatchObject({ state: "ok", lastWokenState: "ok", lastWokenAt: "2026-12-06T05:40:21.000Z", wokenSessionId: null, toldSessionId: null });
      await e.tick();
      expect(await e.again()).toEqual([]);
    });

    const dec27 = {
      told: "heard",
      started: "2026-12-27T04:40:19.539Z",
      toldAt: "2026-12-27T04:40:19.000Z",
      recoveredAt: "2026-12-27T05:46:00.000Z",
      turnEnded: "2026-12-27T04:54:20.972Z",
      ends: [
        { foundAt: "2026-12-27T04:35:29.917Z", lastAt: "2026-12-27T04:35:17.476Z" },
        { foundAt: "2026-12-27T04:43:08.850Z", lastAt: "2026-12-27T04:41:59.919Z" },
      ],
    };

    it("wakes no one where the told session started between the ends and ended its last turn after the last (27 Dec)", async () => {
      const e = await episode(dec27);

      expect(e.words).toEqual([]);
      expect(e.group).toMatchObject({ state: "ok", lastWokenState: "ok", wokenSessionId: null });
    });

    it("wakes the role where the told session ended its last turn before the last end could be read", async () => {
      const e = await episode({ ...dec6, turnEnded: "2026-12-06T04:39:09.375Z" });

      expect(e.words).toEqual([expect.objectContaining({ live: null, task: expect.stringContaining("- unclean end: ok.") })]);
      expect(e.group).toMatchObject({ lastWokenState: "ok", wokenSessionId: "fresh" });
    });

    it("wakes the role where a session went to error during the episode (from its first end)", async () => {
      const e = await episode({ ...dec6, failedAt: "2026-12-06T04:27:33.528Z" });

      expect(e.words).toEqual([expect.objectContaining({ live: null, task: expect.stringContaining("- unclean end: ok.") })]);
      expect(e.group).toMatchObject({ lastWokenState: "ok", wokenSessionId: "fresh" });
    });

    it("spares the wake where a session went to error only before the episode's first end", async () => {
      const e = await episode({ ...dec6, failedAt: "2026-12-06T04:27:33.527Z" });

      expect(e.words).toEqual([]);
    });

    it("wakes the role where a runner was lost after the episode's first end, though before the told session started", async () => {
      const e = await episode({ ...dec27, failedAt: "2026-12-27T04:38:00.000Z" });

      expect(e.words).toEqual([expect.objectContaining({ live: null })]);
    });

    it("wakes the role where the store no longer holds that session's start", async () => {
      const e = await episode({ told: "heard", ends: [] });

      expect(e.words).toEqual([expect.objectContaining({ live: null })]);
      expect(e.group).toMatchObject({ lastWokenState: "ok", wokenSessionId: "fresh" });
    });
  });

  it("marks nothing while a finishing session holds the word, holds it once, and marks what the turn end says", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken, queueTell, turnEnds } = world(new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad: true }]]]));
    queueTell(product.id, { held: true });
    queueTell(product.id, { held: true });
    const group = async () => (await listAlertGroupStates(product.id)).find((s) => s.groupKey === "g");

    await sweepAlertPoll(new Date("2026-11-03T09:00:00Z"), w);
    await sweepAlertPoll(new Date("2026-11-03T09:05:00Z"), w); // held for the turn end
    await sweepAlertPoll(new Date("2026-11-03T09:10:00Z"), w); // held still: no second run

    expect(forProduct(woken, product.id)).toEqual([]);
    expect(await group()).toMatchObject({ lastWokenState: null, wokenSessionId: null });

    await turnEnds(product.id, { woke: "after-the-turn" }); // the session has gone, so the run wakes one

    expect(forProduct(woken, product.id)).toEqual([expect.objectContaining({ live: null })]);
    expect(await group()).toMatchObject({ lastWokenState: "bad", wokenSessionId: "after-the-turn" });
  });

  it("tells again at the next tick when the session it told ends without reading the alerts", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken, queueTell, ended } = world(new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad: true }]]]));
    queueTell(product.id, { told: "first" });
    queueTell(product.id, { told: "second" });

    await sweepAlertPoll(new Date("2026-11-03T10:00:00Z"), w);
    await sweepAlertPoll(new Date("2026-11-03T10:05:00Z"), w); // told "first"
    ended.add("first");
    await sweepAlertPoll(new Date("2026-11-03T10:10:00Z"), w);

    expect(forProduct(woken, product.id).map((x) => x.live)).toEqual(["first", "second"]);
    expect(forProduct(woken, product.id)[1].task).toContain("- g: bad, again:");
    expect((await listAlertGroupStates(product.id)).find((s) => s.groupKey === "g")).toMatchObject({ lastWokenState: "bad", wokenSessionId: "second" });
  });

  it("does not poll a disabled source", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform", enabled: false });
    const { w, woken } = world(new Map());

    await sweepAlertPoll(new Date(), w);

    expect(forProduct(woken, product.id)).toEqual([]);
    expect(await listAlertGroupStates(product.id)).toEqual([]);
  });
});

/**
 * The live `collect` (AFK-384): a source's key is its product's own ops
 * manager credential, read from the file, never the server's environment.
 */
describe("collectFromCredentials", () => {
  const empty = { stat: "ok", monitors: [] };
  function fetchSpy() {
    const calls: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls.push(String(init.body));
      return new Response(JSON.stringify(empty), { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it("calls the source with the key its product's ops manager credential holds", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    const source = await upsertAlertSource({ productId: product.id, kind: "uptimerobot", label: "Platform" });
    const dir = mkdtempSync(path.join(tmpdir(), "afk-alert-creds-"));
    const file = writeNewCredential(product.slug, "UPTIMEROBOT_API_KEY", "ur1-secret\n", dir);
    await createCredential({ productId: product.id }, "UPTIMEROBOT_API_KEY", ["ops_manager"], file);
    const { calls, fetchImpl } = fetchSpy();

    expect(await collectFromCredentials(source, fetchImpl)).toEqual([]);
    expect(calls[0]).toContain("api_key=ur1-secret&");
  });

  it("reads a source tied to a place as that place's watch, a paused check bad, and one with no place as before (AFK-9062)", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    const placed = await upsertAlertSource({ productId: product.id, kind: "uptimerobot", label: "Hub checks", filter: "afk hub", place: "hub" });
    const unplaced = await upsertAlertSource({ productId: product.id, kind: "uptimerobot", label: "Other", filter: "afk hub" });
    const dir = mkdtempSync(path.join(tmpdir(), "afk-alert-creds-"));
    await createCredential({ productId: product.id }, "UPTIMEROBOT_API_KEY", ["alert_poll"], writeNewCredential(product.slug, "UPTIMEROBOT_API_KEY", "ur1-poll", dir));
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ stat: "ok", monitors: [{ id: 7, friendly_name: "afk hub", url: "https://hub", status: 0 }] }), { status: 200 })) as unknown as typeof fetch;
    expect((await collectFromCredentials(placed, fetchImpl))?.map((r) => [r.groupKey, r.bad, r.label])).toEqual([
      ["7", true, "afk hub: paused, not checked"],
      ["__no_checks__", false, "Hub checks: checks the place"],
    ]);
    expect(await collectFromCredentials(unplaced, fetchImpl)).toEqual([]);
  });

  it("holds a cell's agent restarts group bad from its stored state while a start sits in its window, after a pod replaced mid-loop (AFK-12621)", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    const source = await upsertAlertSource({ productId: product.id, kind: "agent_restarts", label: "Cells' agents' restarts" });
    const cell = await addCell(`cell-${Math.random().toString(36).slice(2)}`, `restarts-${Math.random().toString(36).slice(2, 8)}`);
    const groupKey = agentRestartsGroupKey(cell.id);
    const now = Date.now();
    // A fresh pod, started two minutes ago: no restart of its own.
    agentPodReported(cell.id, { pod: "afk-cell-agent-8d1e-q4", startedAt: new Date(now - 2 * 60_000).toISOString(), restarts: 0, lastEnd: null, limitBytes: null }, now);
    const read = async () => (await collectFromCredentials(source))?.find((r) => r.groupKey === groupKey)?.bad;
    try {
      expect(await read()).toBe(false);
      await recordAlertReading(source.id, { groupKey, label: "looping", bad: true });
      expect(await read()).toBe(true);
    } finally {
      forgetAgentPods(cell.id);
    }
  });

  it("reads a key ticked for afk's alert poll alone, ahead of the ops manager's, and hands it to no session (AFK-1934)", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    const source = await upsertAlertSource({ productId: product.id, kind: "uptimerobot", label: "Platform" });
    const dir = mkdtempSync(path.join(tmpdir(), "afk-alert-creds-"));
    await createCredential({ productId: product.id }, "UPTIMEROBOT_API_KEY", ["ops_manager"], writeNewCredential(product.slug, "UPTIMEROBOT_API_KEY", "ur1-ops", dir));
    await createCredential({ productId: product.id }, "UPTIMEROBOT_API_KEY", ["alert_poll"], writeNewCredential(product.slug, "UPTIMEROBOT_API_KEY", "ur1-poll", dir));
    const { calls, fetchImpl } = fetchSpy();
    expect(await collectFromCredentials(source, fetchImpl)).toEqual([]);
    expect(calls[0]).toContain("api_key=ur1-poll&");
    for (const job of SESSION_CREDENTIAL_JOBS) {
      expect((await credentialsForProductJob(product.id, job)).some((c) => c.jobs.includes("alert_poll"))).toBe(false);
    }
  });

  it("skips a source whose key reaches only another job, and ignores the server's environment", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    const source = await upsertAlertSource({ productId: product.id, kind: "uptimerobot", label: "Platform" });
    const dir = mkdtempSync(path.join(tmpdir(), "afk-alert-creds-"));
    await createCredential(
      { productId: product.id },
      "UPTIMEROBOT_API_KEY",
      ["do"],
      writeNewCredential(product.slug, "UPTIMEROBOT_API_KEY", "ur1-do", dir),
    );
    process.env.UPTIMEROBOT_API_KEY = "ur1-ambient";
    try {
      const { calls, fetchImpl } = fetchSpy();
      expect(await collectFromCredentials(source, fetchImpl)).toBeNull();
      expect(calls).toEqual([]);
    } finally {
      delete process.env.UPTIMEROBOT_API_KEY;
    }
  });

  it("throws, so the source reads as unreachable, when its credential's file is gone", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    const source = await upsertAlertSource({ productId: product.id, kind: "healthchecks", label: "Platform" });
    await createCredential({ productId: product.id }, "HEALTHCHECKS_API_KEY", ["ops_manager"], "/no/such/file");
    const { fetchImpl } = fetchSpy();
    await expect(async () => await collectFromCredentials(source, fetchImpl)).rejects.toThrow("HEALTHCHECKS_API_KEY credential could not be read");
  });
});

describe("Colima's VM disk as an alert source (AFK-900)", () => {
  it("reads nothing, since Colima's VM is gone (AFK-2282)", async () => {
    const source = { id: 1, productId: "p", kind: "vm_disk", label: "Colima's VM disk", baseUrl: null, filter: null, enabled: true, place: null, createdAt: "", updatedAt: "" } as const;
    expect(await collectFromCredentials(source)).toBeNull();
  });
});

describe("sweepAlertPoll while OpenBao is out (AFK-768)", () => {
  const OUT = "OpenBao at http://127.0.0.1:8200 is unreachable. It unseals itself as it starts; if it stays sealed, see \"OpenBao\" in afk's documents.";

  it("reads nothing and wakes no one while the watch reads OpenBao out, leaving the groups as they were", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const ok = world(new Map([[source.id, async () => [{ groupKey: "g", label: "g", bad: false }]]]));
    await sweepAlertPoll(new Date(), ok.w);
    const before = await listAlertGroupStates(product.id);

    let collected = 0;
    const out = world(new Map([[source.id, async () => (collected++, [{ groupKey: "g", label: "g", bad: true }])]]));
    out.w.openBaoOut = () => true;
    await sweepAlertPoll(new Date(), out.w);
    await sweepAlertPoll(new Date(Date.now() + 11 * 60_000), out.w);

    expect(collected).toBe(0);
    expect(out.woken).toEqual([]);
    expect(await listAlertGroupStates(product.id)).toEqual(before);
  });

  it("does not blame a source whose key could not be read because OpenBao is out, before the watch has seen it", async () => {
    const product = await createProduct(`Alert ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const { w, woken } = world(
      new Map([
        [
          source.id,
          async () => {
            throw new Error(OUT);
          },
        ],
      ]),
    );

    await sweepAlertPoll(new Date(), w);
    await sweepAlertPoll(new Date(Date.now() + 11 * 60_000), w);

    expect(await listAlertGroupStates(product.id)).toEqual([]);
    expect(forProduct(woken, product.id)).toEqual([]);
  });
});
