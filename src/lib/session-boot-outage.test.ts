/**
 * A leader that takes over while nothing can reach it (AFK-5764): on 8 Nov
 * 2026 a node-image upgrade evicted afk's leader, the standby took over with
 * the route to it down, lost the five live sessions to an adoption grace no
 * runner could answer, and revived them into an OpenBao that had moved too.
 * Their runners were still running, and the next leader adopted all five,
 * but a Verify round on one of them had already lapsed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { sessionManager } from "@/lib/session-manager";
import { OPENBAO_HELD_LINE, RUNNER_REVIVE, sessionRevives } from "@/lib/session-revives";
import { createProduct } from "@/lib/store/bound/products";
import { createSession, getSession, listSessionEvents, sessionsDiedUnrevived, setSessionCliId, setSessionStatus } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN } from "@/lib/domain/todos";
import { setOpenBaoFetchForTests } from "./openbao";
import { readOpenBao, resetOpenBaoWatchForTests } from "./openbao-watch";
import { ADOPT_DEAF_MS, ADOPT_GRACE_MS, adoptionDeadline, adoptionSettled, adoptionUnheard, awaitingAdoption, routeHeard, spareForAdoption } from "./adoption-grace";
import { reviveDiedBeforeRestart, settleSpared } from "./session-boot-sweep";
import { createVerification, getVerification, startVerification } from "./store/bound/verifications";
import { recordVerify } from "./verify";
import { roundLost } from "./round-lost";
import { ROUND_GRACE } from "./verify-rounds";
import { initMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";
import { log } from "./log";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));

describe("the adoption grace while no runner can reach the new leader", () => {
  afterEach(() => spareForAdoption([]));

  it("runs on past its 30 s while no spared runner has said hello, up to ten minutes", () => {
    const t0 = Date.parse("2026-11-08T04:03:46Z");
    spareForAdoption(["a", "b"], t0);
    // 04:04:22 on 8 Nov: nothing had said hello, and the grace ran out.
    const at = t0 + ADOPT_GRACE_MS + 6_000;
    expect(adoptionSettled([], at)).toBe(false);
    expect(awaitingAdoption("a", at)).toBe(true);
    expect(adoptionDeadline()).toBe(t0 + ADOPT_DEAF_MS);
    expect(awaitingAdoption("a", t0 + ADOPT_DEAF_MS + 1)).toBe(false);
    expect(adoptionSettled([], t0 + ADOPT_DEAF_MS + 1)).toBe(true);
  });

  it("gives the rest 30 s from the first hello, and settles once every spared runner is back", () => {
    const t0 = Date.parse("2026-11-08T04:07:21Z");
    spareForAdoption(["a", "b"], t0);
    const heard = t0 + 45_000;
    routeHeard(heard);
    routeHeard(heard + 10_000);
    expect(adoptionDeadline()).toBe(heard + ADOPT_GRACE_MS);
    expect(adoptionSettled(["a"], heard + ADOPT_GRACE_MS - 1)).toBe(false);
    expect(awaitingAdoption("b", heard + ADOPT_GRACE_MS + 1)).toBe(false);
    expect(adoptionSettled(["a"], heard + ADOPT_GRACE_MS + 1)).toBe(true);
    // A hello at once gives the others the grace the boot gave, from then.
    spareForAdoption(["a", "b"], t0);
    routeHeard(t0 + 2_000);
    expect(adoptionDeadline()).toBe(t0 + 2_000 + ADOPT_GRACE_MS);
    expect(adoptionSettled(["a", "b"], t0 + 3_000)).toBe(true);
  });

  it("is one state for every bundle: a cell agent's poll through a route's copy reaches the boot sweep's", async () => {
    const t0 = Date.parse("2026-11-08T04:07:21Z");
    spareForAdoption(["a"], t0);
    vi.resetModules();
    const route = await import("./adoption-grace");
    expect(route.adoptionUnheard()).toBe(true);
    route.routeHeard(t0 + 5_000);
    expect(adoptionUnheard()).toBe(false);
    expect(adoptionDeadline()).toBe(t0 + 5_000 + ADOPT_GRACE_MS);
  });
});

describe("a boot while the route to it, then OpenBao, is down", () => {
  let n = 0;
  let out: boolean;
  let clis: ScriptedCli[];
  const realFactory = sessionManager.liveSession;
  const timing = { ...RUNNER_REVIVE };
  const OUTAGE = "OpenBao at https://openbao.openbao.svc:8200 is unreachable. Its unsealer unseals it within ten seconds of it starting.";

  beforeEach(() => {
    resetOpenBaoWatchForTests();
    Object.assign(RUNNER_REVIVE, { firstMs: 20, retryMs: 40 });
    clis = [];
    out = true;
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      clis.push(cli);
      return new LiveSession(
        id,
        async () => {
          if (out) throw new Error(OUTAGE);
          return testSpec();
        },
        {
          query: (params) => {
            const q = cli.fn(params);
            cli.push(initMessage(`cli-${id}`));
            return q;
          },
        },
      );
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
    Object.assign(RUNNER_REVIVE, timing);
    resetOpenBaoWatchForTests();
    spareForAdoption([]);
  });

  async function openBaoBack(): Promise<void> {
    out = false;
    setOpenBaoFetchForTests(async () => new Response(JSON.stringify({ initialized: true, sealed: false })));
    try {
      await readOpenBao(new Date(), { addr: "http://bao.test", scope: "board", key: "/nowhere" });
    } finally {
      setOpenBaoFetchForTests(null);
    }
  }

  /** A Verify mid-round whose runner the last server held: its row says it runs, and nothing here has it. */
  async function aVerifyMidRound() {
    const product = await createProduct(`A drained node ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Build it", BY_HUMAN);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    const v = await createVerification({
      productId: todo.productId, todoId: todo.id, doSessionId: doRow.id, repoName: "app", branch: "a",
      headSha: "0".repeat(40), patchId: "p", messagesId: "m", round: 1, proof: "ran it", disputes: [], rulings: [],
    });
    const row = await createSession("product", todo.productId, "Verify", "verify");
    await setSessionCliId(row.id, `cli-${row.id}`);
    expect(await startVerification(v.id, row.id)).toBe(true);
    await setSessionStatus(row.id, "running");
    return { row, round: async () => (await getVerification(v.id))! };
  }

  it("leaves a spared row as it is while no runner has said hello, and revives it once the route is up and its own runner is not", async () => {
    const { row } = await aVerifyMidRound();
    out = false;
    spareForAdoption([row.id], Date.now() - ADOPT_GRACE_MS - 1_000);
    await settleSpared();
    expect((await listSessionEvents(row.id)).some((e) => e.type === "runner_lost")).toBe(false);
    expect((await getSession(row.id))!.status).toBe("running");
    expect(liveSessions.get(row.id)).toBeUndefined();

    // Another runner's hello: the route is up, and this one's grace runs from it.
    routeHeard(Date.now() - ADOPT_GRACE_MS - 1);
    await settleSpared();
    expect((await listSessionEvents(row.id)).some((e) => e.type === "runner_lost")).toBe(true);
    expect(await until(() => liveSessions.get(row.id)?.status === "running" || liveSessions.get(row.id)?.status === "idle")).toBe(true);
  });

  it("holds a boot's revive OpenBao turned away, keeps its Verify round through a leader change, and revives it once OpenBao is back", async () => {
    const { row, round } = await aVerifyMidRound();
    const since = new Date(Date.now() - 1_000).toISOString();
    expect(await sessionRevives.reviveLost(row.id, "mid_turn")).toBe(true);
    // The start fails on OpenBao, as each of 8 Nov's five did at 04:04:26.
    expect(await until(async () => (await listSessionEvents(row.id)).some((e) => e.type === "error" && (e.payload as { lost?: string }).lost === "mid_turn"))).toBe(true);
    const errors = (await listSessionEvents(row.id)).filter((e) => e.type === "error");
    expect(errors.at(-1)!.payload).toEqual({ message: OPENBAO_HELD_LINE, lost: "mid_turn", held: "openbao" });
    expect((await getSession(row.id))!.status).toBe("error");
    expect(sessionRevives.reviving(row.id)).toBe(true);
    expect(await roundLost(await round(), ROUND_GRACE.change)).toBe(false);

    // The leader goes, and its memory with it: the next one reads the hold from the store.
    expect((await sessionsDiedUnrevived(since)).map((r) => r.id)).toContain(row.id);
    const g = globalThis as unknown as { __afkRevivesInFlight: Map<string, number> };
    g.__afkRevivesInFlight.delete(row.id);
    resetOpenBaoWatchForTests();
    expect(await roundLost(await round(), ROUND_GRACE.change)).toBe(true);
    expect(await reviveDiedBeforeRestart([])).toBeGreaterThanOrEqual(1);
    expect(await roundLost(await round(), ROUND_GRACE.change)).toBe(false);

    await openBaoBack();
    expect(await until(() => clis.some((c) => c.prompts.some((p) => p.includes("afk's server restarted before it could bring you back"))), 5000)).toBe(true);
    expect(await until(() => liveSessions.get(row.id)?.status === "running" || liveSessions.get(row.id)?.status === "idle")).toBe(true);
    const r = await recordVerify(row.id, { verdict: "pass", findings: [] });
    expect(typeof r === "string" ? r : r.verification.state).toBe("passed");
  });

  it("leaves a revive's start that failed for another reason as it always did", async () => {
    const { row, round } = await aVerifyMidRound();
    sessionManager.liveSession = (id) => new LiveSession(id, async () => { throw new Error("the account's key is gone"); }, { query: new ScriptedCli().fn });
    expect(await sessionRevives.reviveLost(row.id, "mid_turn")).toBe(true);
    expect(await until(async () => (await getSession(row.id))!.status === "error")).toBe(true);
    expect(await until(() => !sessionRevives.reviving(row.id))).toBe(true);
    expect((await listSessionEvents(row.id)).some((e) => (e.payload as { lost?: string } | null)?.lost)).toBe(false);
    expect(await roundLost(await round(), ROUND_GRACE.change)).toBe(true);
  });
});

describe("what an outage's errors leave", () => {
  afterEach(() => {
    spareForAdoption([]);
    vi.restoreAllMocks();
  });

  it("logs a spared runners' settle that threw, naming it, and lets nothing reject", async () => {
    const error = vi.spyOn(log, "error").mockImplementation(() => {});
    spareForAdoption(["a"], Date.now());
    vi.spyOn(liveSessions, "listLive").mockImplementation(() => { throw new Error("afk-pg is switching primary"); });
    await expect(settleSpared()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith("session-boot-sweep", expect.stringContaining("runners this boot spared"), expect.any(Error));
  });

  it("logs a hold for OpenBao that could not be written, naming the session, and lets nothing reject", async () => {
    const error = vi.spyOn(log, "error").mockImplementation(() => {});
    const face = { id: "s-held", startOutcome: Promise.reject(new Error("the store is out")) };
    const hold = (sessionRevives as unknown as { holdIfOpenBaoOut(s: unknown, k: string): Promise<void> }).holdIfOpenBaoOut.bind(sessionRevives);
    await expect(hold(face, "mid_turn")).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith("session-manager", expect.stringContaining("session s-held"), expect.any(Error));
  });
});
