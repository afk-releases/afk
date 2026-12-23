/**
 * A Do parked on its todo's wait across a restart (AFK-4483).
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 *
 * `wait_for` ends a Do through `finish`, which marks only the server that
 * served the call. A server that adopted the Do's runner during that turn
 * held no such mark, so the Do stayed live on its wait, and the wait, once
 * met, never reached it: the sweep revives only a Do that has ended.
 */
import { BY_PLATFORM } from "./domain/todos";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { sessionManager } from "@/lib/session-manager";
import { NOTHING_OWED, sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { BY_HUMAN } from "@/lib/domain/todos";
import { createProduct, getTodo, markAnswersDue, markWaitMet, setTodoOnActivity, setTodoWait } from "@/lib/store/bound/products";
import { answerDeferredQuestion, deferQuestion, untoldDeferredAnswersFor } from "@/lib/store/bound/deferred-questions";
import { createSession, getSession, listSessionEvents, setSessionCliId, setSessionStatus } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { initMessage, resultMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";
import { ADOPT_GRACE_MS, spareForAdoption } from "./adoption-grace";
import { routeHeard } from "@/lib/adoption-grace";
import { FORGET_ENDED_MS } from "./live-sessions";
import { reachRun } from "./reach-run";
import { POST as postStart } from "@/app/api/todos/[id]/sessions/route";
import { answerDelivery, keptForScreens } from "@/lib/answer-delivery";
import { closeScreen, notePodPages } from "@/lib/screens";
import { ADOPT_SCREEN_KEEP_MS, rearmScreenKeep } from "@/lib/session-runner";
import { endIdleForRoom, resetRoomEnds } from "@/lib/cells/room-ends";
import type { CellView } from "@/lib/cells/session-state";
import { ADOPTED_VIEWERS_BACK_MS } from "@/lib/rest-holds";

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

const VERIFY_WAIT = { kind: "verify" as const, verificationId: "v-4483", repo: "afk", branch: "fix", round: 3 };
/** The wait as its verdict meets it, which writes the outcome with the stamp: one stamped without is answers owed (AFK-12863). */
const VERIFY_MET = { ...VERIFY_WAIT, outcome: "passed" as const, said: "Your Verify passed round 3." };
const MET_LINE = "What you parked";

describe("a Do parked on its wait across a restart", () => {
  const realFactory = sessionManager.liveSession;
  let n = 0;
  /** Every CLI a session came up on here: an adoption's, then any revive's. */
  let clis: ScriptedCli[];

  beforeEach(() => {
    clis = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      clis.push(cli);
      return new LiveSession(id, async () => testSpec(), {
        query: (params) => {
          const q = cli.fn(params);
          // A revive's CLI says hello; an adopted one is already running.
          if (clis.length > 1) cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  /** A Do on Activity whose runner is running, its todo holding `wait` if given, as `wait_for` writes it. */
  async function aDo(wait: boolean, met = false) {
    const product = await createProduct(`A parked product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Land the change", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await setSessionStatus(row.id, "running");
    if (wait) await setTodoWait(BY_PLATFORM, todo.id, { on: met ? VERIFY_MET : VERIFY_WAIT, why: "Round 3 Verify pending" });
    if (met) await markWaitMet(todo.id);
    return { todo, row };
  }

  /** The restart: a server with none of the last one's memory adopts the runner, mid-turn or idle. */
  async function adopted(id: string, busy: boolean) {
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(target, key) {
        if (key in target) return target[key as string];
        if (key === "bind" || key === "close") return () => {};
        if (key === "forward") {
          return (prompt: unknown) => {
            q = clis[0].fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>;
          };
        }
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    expect(await sessionStarts.adopt(id, link as never, busy)).toBe(true);
    const session = liveSessions.get(id)!;
    expect(await until(() => session.status === (busy ? "running" : "idle") || session.status === "ended")).toBe(true);
    return { session, cli: clis[0] };
  }

  const told = (cli: ScriptedCli) => cli.prompts.filter((p) => p.includes(MET_LINE));

  // Criterion 1: fails on main, where the adopted turn's end leaves the Do idle for good.
  it("ends a Do adopted between its wait_for and its turn's end, once that turn is over", async () => {
    const { row } = await aDo(true);
    const { session, cli } = await adopted(row.id, true);
    // Mid-turn it is left to finish.
    await new Promise((r) => setTimeout(r, 50));
    expect(cli.promptStreamEnded).toBe(false);

    cli.push(resultMessage());
    // Its input closes, which is the CLI's cue to exit; its runner goes, and its cell suspends the Sandbox.
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    cli.close();
    expect(await until(() => session.status === "ended")).toBe(true);
  });

  // Criterion 3, on every adoption: an idle Do already in that state is ended, and a met wait then revived once.
  it("ends an idle Do adopted on an unmet wait, and leaves its wait for the sweep", async () => {
    const { todo, row } = await aDo(true);
    const { session, cli } = await adopted(row.id, false);
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    cli.close();
    expect(await until(() => session.status === "ended")).toBe(true);
    expect((await getTodo(todo.id))?.waitOn).toEqual(VERIFY_WAIT);
  });

  it("ends an idle Do adopted on a met wait, and the sweep's revive tells it once", async () => {
    const { todo, row } = await aDo(true, true);
    const { session, cli } = await adopted(row.id, false);
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    // On its way out it is told nothing, and its wait stands for the revive.
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(told(cli)).toEqual([]);
    expect((await getTodo(todo.id))?.waitMetAt).not.toBeNull();
    cli.close();
    expect(await until(() => session.status === "ended")).toBe(true);

    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(await until(() => clis.length === 2 && told(clis[1]).length === 1)).toBe(true);
    // Nothing is left to revive it again.
    expect(await sessionRevives.reviveRest(todo.id)).toBe("it is no longer resting");
    expect((await getTodo(todo.id))?.waitOn).toBeNull();
  });

  it("leaves an idle Do adopted with no wait live", async () => {
    const { row } = await aDo(false);
    const { session, cli } = await adopted(row.id, false);
    await new Promise((r) => setTimeout(r, 50));
    expect(cli.promptStreamEnded).toBe(false);
    expect(session.status).toBe("idle");
  });

  /* AFK-11533: an adoption stamps when it took the session over, so an end
     for room passes it over until its viewers' pages can have reconnected. */
  it("stamps an adopted session's adoption, which holds an end for room off until the viewers' window has passed", async () => {
    const before = Date.now();
    const { row } = await aDo(false);
    const { session } = await adopted(row.id, false);
    expect(session.adoptedAt).toBeGreaterThanOrEqual(before);
    const ended: string[] = [];
    const sandbox = (id: string, job: string, waiting?: "room") => ({ session: id, job, mode: "Running" as const, memoryBytes: 1, node: waiting ? null : "n1", waiting });
    const view = {
      reports: new Map([["cell-1", { budget: { memoryBytes: 10, reserveBytes: 1 }, server: "s", sandboxes: [sandbox(row.id, "tech_lead"), sandbox("do-1", "do", "room")], at: 0 }]]),
      starting: new Map(), queued: new Map(), claiming: new Map(),
    } as unknown as CellView;
    let now = session.adoptedAt! + ADOPTED_VIEWERS_BACK_MS - 1;
    const world = {
      view,
      live: (id: string) => (id === row.id ? { status: "idle" as const, statusSince: session.statusSince, adoptedAt: session.adoptedAt, endForRoom: async () => (ended.push(id), true) } : undefined),
      refOf: async () => null,
      checksPool: async () => false,
      now: () => now,
    };
    resetRoomEnds();
    expect(await endIdleForRoom("cell-1", world)).toBeNull();
    now += 1;
    expect(await endIdleForRoom("cell-1", world)).toBe(row.id);
    expect(ended).toEqual([row.id]);
  });

  /* AFK-10488: a Do kept running for its browser on its stored Question
     loses its keep's check with the last server, so the adoption arms it
     again where Screens still offers the browser, a few hellos on. */
  async function aKeptDo(pages: boolean) {
    const { todo, row } = await aDo(false);
    await deferQuestion({ productId: todo.productId, todoId: todo.id, sessionId: row.id, question: "Signed in?", options: [{ label: "Yes" }, { label: "No" }] });
    // What the runner's first hello to the new server notes.
    notePodPages(row.id, pages ? [{ id: "p1", type: "page", url: "https://example.test/sign-in", title: "Sign in" }] : []);
    return { todo, row };
  }

  /** The adoption's delayed read of the browser, run at once rather than ADOPT_SCREEN_KEEP_MS on: every other timer is left as it is. */
  async function adoptedNow(id: string) {
    const realTimeout = globalThis.setTimeout;
    const delayed: number[] = [];
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== ADOPT_SCREEN_KEEP_MS) return realTimeout(fn, ms, ...rest);
      delayed.push(ms);
      return realTimeout(fn, 0);
    }) as typeof setTimeout);
    try {
      return { ...(await adopted(id, false)), delayed };
    } finally {
      timers.mockRestore();
    }
  }

  it("arms an adopted Do's keep for its browser again, and the keep then parks it once the page goes", async () => {
    const { todo, row } = await aKeptDo(true);
    try {
      const { session, cli, delayed } = await adoptedNow(row.id);
      expect(delayed).toEqual([ADOPT_SCREEN_KEEP_MS]);
      expect(await until(() => keptForScreens(row.id))).toBe(true);
      expect(session.status).toBe("idle");

      notePodPages(row.id, []);
      expect(await answerDelivery.checkScreenKeep(row.id)).toBe("parked");
      expect((await getTodo(todo.id))?.waitOn).toEqual({ kind: "card" });
      expect(await until(() => cli.promptStreamEnded)).toBe(true);
    } finally {
      closeScreen(row.id);
    }
  });

  it("arms no keep for an adopted Do whose browser shows no page", async () => {
    const { todo, row } = await aKeptDo(false);
    try {
      const { session, delayed } = await adoptedNow(row.id);
      // The adoption asks; the read it asks with finds no page, and arms nothing.
      expect(delayed).toEqual([ADOPT_SCREEN_KEEP_MS]);
      await rearmScreenKeep(row.id, todo.id);
      expect(keptForScreens(row.id)).toBe(false);
      expect(session.status).toBe("idle");
      expect((await getTodo(todo.id))?.waitOn).toBeNull();
    } finally {
      closeScreen(row.id);
    }
  });

  // Criterion 2, with AFK-4478's term: told exactly once, and the told turn does not end it.
  it("tells a live Do its met wait as a turn, once, with a revive's line, and keeps it live", async () => {
    const { todo, row } = await aDo(false);
    const { session, cli } = await adopted(row.id, false);
    await setTodoWait(BY_PLATFORM, todo.id, { on: VERIFY_MET, why: "Round 3 Verify pending" });
    await markWaitMet(todo.id);

    // The sweep on two servers, or the sweep and a revive, at once.
    expect(await Promise.all([sessionRevives.reviveRest(todo.id), sessionRevives.reviveRest(todo.id)])).toEqual([null, null]);
    expect(await until(() => told(cli).length === 1)).toBe(true);
    expect(told(cli)[0]).toContain("Round 3 Verify pending");
    expect(clis).toHaveLength(1);
    const revived = (await listSessionEvents(row.id)).filter((e) => e.type === "rest_revived");
    expect(revived.map((e) => e.payload)).toEqual([expect.objectContaining({ todo: todo.ref, wait: VERIFY_MET })]);
    expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, waitMetAt: null });

    // Its told turn ends with nothing standing, so it carries on live.
    cli.push(initMessage(`cli-${row.id}`));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(cli.promptStreamEnded).toBe(false);
    expect(told(cli)).toHaveLength(1);
  });

  /*
   * AFK-5186: a Do adopted at boot that has since ended, while another
   * runner the same boot spared never says hello. The ended Do stays in the
   * live map, so `adoptedOrLapsed` returned at once and `reach` called itself
   * again with no wait between, until the grace ran out: past the door's cut
   * for a Start, and, where the target is handed in, with no store read to
   * yield on, holding the server's event loop. The grace here runs out about
   * 1.5 s after the press, so main's spin fails on the count rather than
   * hanging the test.
   */
  describe("adopted at boot, then ended, inside the grace (AFK-5186)", () => {
    afterEach(() => {
      spareForAdoption([]);
      vi.restoreAllMocks();
    });

    async function adoptedThenEnded() {
      const { todo, row } = await aDo(true);
      // Spared with a runner that died in the restart, the grace nearly out.
      spareForAdoption([row.id, "a-runner-that-died-in-the-restart"], Date.now() - ADOPT_GRACE_MS + 1_500);
      routeHeard(Date.now() - ADOPT_GRACE_MS + 1_500);
      const { session, cli } = await adopted(row.id, false);
      expect(await until(() => cli.promptStreamEnded)).toBe(true);
      cli.close();
      expect(await until(() => session.status === "ended")).toBe(true);
      return { todo, row };
    }

    it("answers a Start inside the door's cut and revives the Do, reaching it at most twice", async () => {
      const { todo, row } = await adoptedThenEnded();
      const passes = vi.spyOn(reachRun, "reach");
      const began = Date.now();
      const res = await postStart(
        new Request(`http://x/api/todos/${todo.ref}/sessions`, { method: "POST", body: "{}" }),
        { params: Promise.resolve({ id: todo.ref }) },
      );
      expect(Date.now() - began).toBeLessThan(1_000);
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ id: row.id });
      expect(await until(() => clis.length === 2)).toBe(true);
      expect(passes.mock.calls.length).toBeGreaterThan(0);
      expect(passes.mock.calls.length).toBeLessThanOrEqual(2);
    });

    it("never spins a reach that hands its target in", async () => {
      const { row } = await adoptedThenEnded();
      const target = (await getSession(row.id))!;
      const passes = vi.spyOn(reachRun, "reach");
      const began = Date.now();
      await reachRun.reach({ session: target }, async () => [], { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "resumable" });
      expect(Date.now() - began).toBeLessThan(1_000);
      expect(passes.mock.calls.length).toBeLessThanOrEqual(2);
    });

    // The gate reads a session in the live map as adopted or started here,
    // which holds only while the map keeps an adopted one that ended for
    // the whole of the grace.
    it("keeps an ended session in the live map longer than the adoption grace", () => {
      expect(FORGET_ENDED_MS).toBeGreaterThan(ADOPT_GRACE_MS);
    });
  });

  /**
   * AFK-9548: a bare due stamp is answers owed, so the sweep's tell of a
   * live Do carries what it is owed, as a revive does, and a stamp with
   * nothing left under it is cleared with nothing said and nothing revived.
   */
  const ownAnswer = async (todo: { id: string; productId: string }, sessionId: string) => {
    const q = await deferQuestion({ productId: todo.productId, todoId: todo.id, sessionId, question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] });
    await answerDeferredQuestion(q.id, ["Yes"], null);
  };
  const heard = (cli: ScriptedCli) => cli.prompts.filter((p) => p.includes("Ship it?"));

  it("tells a live Do idle on a bare stamp what it is owed, once, and no rest line", async () => {
    const { todo, row } = await aDo(false);
    const { cli } = await adopted(row.id, false);
    await ownAnswer(todo, row.id);
    await markAnswersDue(todo.id);

    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(await until(() => heard(cli).length === 1)).toBe(true);
    expect(cli.prompts.some((p) => p.includes("The hour you rested"))).toBe(false);
    expect(clis).toHaveLength(1);
    expect(await untoldDeferredAnswersFor(todo.id)).toEqual([]);
    expect((await getTodo(todo.id))?.waitMetAt).toBeNull();
  });

  it("tells a live Do a met outcome wait first, then what it is owed", async () => {
    const { todo, row } = await aDo(false);
    const { cli } = await adopted(row.id, false);
    await ownAnswer(todo, row.id);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { ...VERIFY_WAIT, outcome: "passed", said: "Round 3 passed." }, why: "Round 3 Verify pending" });
    await markWaitMet(todo.id);

    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(await until(() => heard(cli).length === 1 && told(cli).length === 1)).toBe(true);
    expect(cli.prompts.indexOf(told(cli)[0])).toBeLessThan(cli.prompts.indexOf(heard(cli)[0]));
    expect(clis).toHaveLength(1);
  });

  it("clears a parked Do's bare stamp that owes nothing, reviving nothing and saying nothing", async () => {
    const { todo, row } = await aDo(false);
    await setSessionStatus(row.id, "ended");
    await markAnswersDue(todo.id);

    expect(await sessionRevives.reviveRest(todo.id)).toEqual(NOTHING_OWED);
    expect(clis).toEqual([]);
    expect((await listSessionEvents(row.id)).filter((e) => e.type === "rest_revived")).toEqual([]);
    expect((await getTodo(todo.id))?.waitMetAt).toBeNull();
  });

  it("keeps a parked Do's bare stamp that something is owed under, and revives it with that", async () => {
    const { todo, row } = await aDo(false);
    await setSessionStatus(row.id, "ended");
    await ownAnswer(todo, row.id);
    await markAnswersDue(todo.id);

    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(await until(() => clis.length === 1 && heard(clis[0]).length === 1)).toBe(true);
    expect(clis[0].prompts.some((p) => p.includes("The hour you rested"))).toBe(false);
  });
});
