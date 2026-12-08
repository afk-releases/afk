import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessions, podBootModule, sessionState, admit, reportSessions, sizeFor, GiB, budget } from "./sessions.fixture";
import { NoWaitStood } from "../first-turn";
import type { Placement } from "./sessions";
import * as agentRestarts from "./agent-restarts";
import { BootTrail } from "./boot-trail";
const dispatch = await import("./session-dispatch");

/**
 * Sessions in cells (AFK-639), off-cluster: a start across its cell agent's
 * restart, a pod lost before its runner says hello, a wait for room past the
 * wait for hello, and what a cell's starts tell its start watch. The agent's
 * side is `cell-agent/agent.test.ts`, and the mocks and values these files
 * share are `sessions.fixture.ts`, imported first.
 */

describe("a start across its cell agent's restart (AFK-4382)", () => {
  const boot = (sessionId: string) => ({ sessionId, token: "afkrun.tok" }) as never;
  const link = (hello: boolean) => ({ helloed: hello ? Promise.resolve() : new Promise<void>(() => {}) }) as never;

  it("keeps a ticket single-use: a second trade hands back no boot, and only its own cell's tells the waiting start", async () => {
    const { issueBootTicket, onTicketRetraded, tradeBootTicket } = podBootModule;
    const ticket = issueBootTicket(boot("r-1"), "c1", 60_000);
    const told: string[] = [];
    const stop = onTicketRetraded("r-1", () => told.push("again"));
    expect(await tradeBootTicket(ticket, "afkcell.c1")).toEqual({ boot: boot("r-1") });
    // Its answer lost, the pod asks again: refused, with nothing of the boot.
    const second = await tradeBootTicket(ticket, "afkcell.c1");
    expect(second).toEqual({ refused: "that boot ticket is spent, expired or no session's" });
    expect(JSON.stringify(second)).not.toContain("afkrun");
    expect(told).toEqual(["again"]);
    // Another cell, or no cell, gets the same refusal and tells nothing.
    expect(await tradeBootTicket(ticket, "afkcell.c2")).toEqual({ refused: "that boot ticket is spent, expired or no session's" });
    expect(await tradeBootTicket(ticket, null)).toEqual({ refused: "that boot ticket is spent, expired or no session's" });
    expect(told).toEqual(["again"]);
    stop();
    expect("refused" in (await tradeBootTicket(ticket, "afkcell.c1"))).toBe(true);
    expect(told).toEqual(["again"]);
  });

  it("never takes a held ticket for a spent one: its retries wait, and tell the start nothing (AFK-4498)", async () => {
    const { issueBootTicket, onTicketRetraded, tradeBootTicket } = podBootModule;
    let lift = () => {};
    const ticket = issueBootTicket(boot("r-5"), "c1", 60_000, { until: new Promise<void>((r) => (lift = r)) });
    const told: string[] = [];
    const stop = onTicketRetraded("r-5", () => told.push("again"));
    expect(await tradeBootTicket(ticket, "afkcell.c1", 5)).toEqual({ held: "its cell's gateway doesn't carry its session's route yet" });
    expect(await tradeBootTicket(ticket, "afkcell.c1", 5)).toEqual({ held: "its cell's gateway doesn't carry its session's route yet" });
    expect(told).toEqual([]);
    lift();
    await new Promise((r) => setTimeout(r, 0));
    expect(await tradeBootTicket(ticket, "afkcell.c1", 5)).toEqual({ boot: boot("r-5") });
    // Spent only now, so only now does a second trade tell the start.
    expect("refused" in (await tradeBootTicket(ticket, "afkcell.c1", 5))).toBe(true);
    expect(told).toEqual(["again"]);
    stop();
  });

  it("asks the cell again with a fresh ticket when its runner lost its boot, and goes through once that pod says hello", async () => {
    const { issueBootTicket, tradeBootTicket } = podBootModule;
    let current = link(false);
    let ticket = issueBootTicket(boot("r-2"), "c1", 60_000);
    const lines: string[] = [];
    let timedOut = 0;
    const waiting = sessions.untilHello({
      sessionId: "r-2",
      losses: { n: 0 },
      cellName: "Dev Squad's cell",
      link: () => current,
      waitMs: 60_000,
      timedOut: () => void timedOut++,
      again: async () => {
        lines.push("asked again");
        ticket = issueBootTicket(boot("r-2"), "c1", 60_000);
        current = link(true);
      },
    });
    // The runner traded its ticket, the agent restarted before the answer reached it, and the pod asks again.
    expect("boot" in (await tradeBootTicket(ticket, "afkcell.c1"))).toBe(true);
    const spent = ticket;
    await new Promise((r) => setTimeout(r, 5));
    expect("refused" in (await tradeBootTicket(spent, "afkcell.c1"))).toBe(true);
    const started = Date.now();
    await waiting;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(lines).toEqual(["asked again"]);
    expect(timedOut).toBe(0);
    // The fresh ticket is the new pod's, traded once.
    expect("boot" in (await tradeBootTicket(ticket, "afkcell.c1"))).toBe(true);
  });

  it("fails within a moment, saying the agent restarted, once its boot is lost past the last ask", async () => {
    const { issueBootTicket, tradeBootTicket } = podBootModule;
    let ticket = issueBootTicket(boot("r-3"), "c1", 60_000);
    let asked = 0;
    let timedOut = 0;
    const waiting = sessions.untilHello({
      sessionId: "r-3",
      losses: { n: 0 },
      cellName: "Dev Squad's cell",
      link: () => link(false),
      waitMs: 60_000,
      timedOut: () => void timedOut++,
      again: async () => {
        asked++;
        ticket = issueBootTicket(boot("r-3"), "c1", 60_000);
      },
    });
    const failed = waiting.catch((e: Error) => e);
    for (let i = 0; i <= sessions.ASKED_AGAIN; i++) {
      await tradeBootTicket(ticket, "afkcell.c1");
      await new Promise((r) => setTimeout(r, 5));
      await tradeBootTicket(ticket, "afkcell.c1");
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(String(await failed)).toMatch(/was lost 3 times as the cell's agent restarted/);
    expect(asked).toBe(sessions.ASKED_AGAIN);
    expect(timedOut).toBe(1);
  });

  it("ends the wait at once where its cell says its pod was refused (AFK-4374)", async () => {
    let refuse!: (e: Error) => void;
    const refused = new Promise<never>((_, r) => (refuse = r));
    const waiting = sessions.untilHello({ sessionId: "r-6", losses: { n: 0 }, cellName: "Dev Squad's cell", link: () => link(false), waitMs: 60_000, refused: () => refused, timedOut: () => {}, again: async () => {} });
    refuse(new Error("its pod in Dev Squad's cell was refused: exceeded quota"));
    await expect(waiting).rejects.toThrow(/was refused: exceeded quota/);
  });

  it("asks again where its cell's own webhook refused its pod while the agent restarted, and goes through", async () => {
    const { LostTaskError } = await import("../dial-out/mailbox");
    const webhook = 'Internal error occurred: failed calling webhook "verify.acme.cells.afk.dev-squad.com": failed to call webhook: Post "https://afk-cell-agent.afk-cell-acme.svc:8443/verify?timeout=15s": dial tcp 192.0.2.10:8443: connect: connection refused';
    expect(sessions.agentWebhookDown(webhook)).toBe(true);
    expect(sessions.agentWebhookDown("exceeded quota: afk-cell, requested: limits.memory=6Gi")).toBe(false);
    let refused: Promise<never> = Promise.reject(new LostTaskError(webhook));
    refused.catch(() => {});
    let current = link(false);
    let asked = 0;
    await sessions.untilHello({
      sessionId: "r-7",
      losses: { n: 0 },
      cellName: "Dev Squad's cell",
      link: () => current,
      waitMs: 60_000,
      refused: () => refused,
      timedOut: () => {},
      again: async () => {
        asked++;
        refused = new Promise<never>(() => {});
        current = link(true);
      },
    });
    expect(asked).toBe(1);
  });

  it("reads a refusal by its cell's own webhook as lost to the restart, not a refused pod", async () => {
    const t0 = Date.now();
    const r = sessions.podRefusal("r-8", "c1", "Dev Squad's cell", t0);
    reportSessions("c1", { budget, server: "", sandboxes: [{ session: "r-8", job: "do", mode: "Running", memoryBytes: GiB, refused: 'failed calling webhook "verify.acme.cells.afk.dev-squad.com": connection refused', refusedAt: t0 }] } as never);
    const { isLostTask } = await import("../dial-out/mailbox");
    const e = await r.failed.catch((x: unknown) => x);
    expect(isLostTask(e)).toBe(true);
    expect(r.refused()).toBe(false);
    r.done();
  });

  it("passes over the same webhook refusal reported again after its ask again, and goes through on the next hello (AFK-5206)", async () => {
    const webhook = 'failed calling webhook "verify.acme.cells.afk.dev-squad.com": failed to call webhook: Post "https://afk-cell-agent.afk-cell-acme.svc:8443/verify?timeout=15s": connect: connection refused';
    const report = (refused: string) => reportSessions("c1", { budget, server: "", sandboxes: [{ session: "r-9", job: "do", mode: "Running", memoryBytes: GiB, refused, refusedAt: Date.now() }] } as never);
    const lost = new Map<string, Set<string | null>>();
    let r = sessions.podRefusal("r-9", "c1", "Dev Squad's cell", Date.now(), lost);
    let current = link(false);
    let hello!: () => void;
    let asked = 0;
    let timedOut = 0;
    const waiting = sessions.untilHello({
      sessionId: "r-9",
      losses: { n: 0 },
      cellName: "Dev Squad's cell",
      link: () => current,
      waitMs: 60_000,
      refused: () => r.failed,
      timedOut: () => void timedOut++,
      again: async () => {
        asked++;
        r.done();
        r = sessions.podRefusal("r-9", "c1", "Dev Squad's cell", Date.now(), lost);
        current = { helloed: new Promise<void>((res) => (hello = res)) } as never;
      },
    });
    report(webhook);
    await new Promise((res) => setTimeout(res, 5));
    expect(asked).toBe(1);
    // The same event, its time moved by the controller's retry, inside the fresh wait's skew: passed over.
    report(webhook);
    report(webhook);
    await new Promise((res) => setTimeout(res, 5));
    expect(asked).toBe(1);
    hello();
    await waiting;
    expect([asked, timedOut, r.refused()]).toEqual([1, 0, false]);
    r.done();
  });

  it("still ends a fresh wait at a refusal other than the webhook already read as lost (AFK-5206)", async () => {
    const { isLostTask } = await import("../dial-out/mailbox");
    const lost = new Map([["verify.acme.cells.afk.dev-squad.com", new Set([null])]]);
    const report = (refused: string) => reportSessions("c1", { budget, server: "", sandboxes: [{ session: "r-10", job: "do", mode: "Running", memoryBytes: GiB, refused, refusedAt: Date.now() }] } as never);
    const place = sessions.podRefusal("r-10", "c1", "Dev Squad's cell", Date.now(), lost);
    report('failed calling webhook "verify.acme.cells.afk.dev-squad.com": connection refused');
    report('failed calling webhook "place.acme.cells.afk.dev-squad.com": connection refused');
    expect(isLostTask(await place.failed.catch((x: unknown) => x))).toBe(true);
    const quota = sessions.podRefusal("r-10", "c1", "Dev Squad's cell", Date.now(), lost);
    report("exceeded quota: afk-cell, requested: limits.memory=6Gi");
    await expect(quota.failed).rejects.toThrow(/was refused: exceeded quota/);
    expect(quota.refused()).toBe(true);
  });

  describe("a second restart under one start (AFK-12358)", () => {
    const webhook = 'failed calling webhook "verify.acme.cells.afk.dev-squad.com": failed to call webhook: Post "https://afk-cell-agent.afk-cell-acme.svc:8443/verify?timeout=15s": connect: connection refused';
    const iso = (ms: number) => new Date(ms).toISOString();
    const agent = (name: string, startedAt: number, heardAt: number) =>
      agentRestarts.agentPodReported("c1", { pod: name, startedAt: iso(startedAt), restarts: 0, lastEnd: null, limitBytes: null }, heardAt);
    // A start waiting on its hello, its refusal wait made afresh at each ask again, as dispatchToCell makes it.
    const start = (session: string) => {
      const report = (refusedAt: number) => reportSessions("c1", { budget, server: "", sandboxes: [{ session, job: "do", mode: "Running", memoryBytes: GiB, refused: webhook, refusedAt }] } as never);
      const lost = new Map<string, Set<string | null>>();
      let r = sessions.podRefusal(session, "c1", "Dev Squad's cell", Date.now(), lost);
      let hello!: () => void;
      let current = link(false);
      const seen = { asked: 0, timedOut: 0 };
      const waiting = sessions.untilHello({
        sessionId: session,
        losses: { n: 0 },
        cellName: "Dev Squad's cell",
        link: () => current,
        waitMs: 60_000,
        refused: () => r.failed,
        timedOut: () => void seen.timedOut++,
        again: async () => {
          seen.asked++;
          r.done();
          r = sessions.podRefusal(session, "c1", "Dev Squad's cell", Date.now(), lost);
          current = { helloed: new Promise<void>((res) => (hello = res)) } as never;
        },
      });
      return { report, waiting, seen, hello: () => hello(), done: () => r.done() };
    };
    const settle = () => new Promise((res) => setTimeout(res, 5));
    afterEach(() => agentRestarts.forgetAgentPods("c1"));

    it("asks again for a pod the second outage loses, its refusal reported by the agent after that one, and never for an echo", async () => {
      const t = Date.now();
      agent("afk-cell-agent-a1", t - 600_000, t - 600_000);
      const s = start("r-21");
      // The first outage, as the agent upgrades itself: lost, and asked again.
      s.report(t);
      await settle();
      expect(s.seen.asked).toBe(1);
      // An echo of it, its date moved by the controller's retry before the agent came back: passed over.
      s.report(t + 5);
      await settle();
      expect(s.seen.asked).toBe(1);
      // The agent comes back, then a fence delivery replaces it: the refusal of that second outage reaches the hub
      // only once the third agent has said hello, dated before it, and its echo after that is passed over.
      agent("afk-cell-agent-a2", t + 8, t + 10);
      agent("afk-cell-agent-a3", t + 25, t + 30);
      s.report(t + 20);
      await settle();
      expect(s.seen.asked).toBe(2);
      s.report(t + 22);
      s.report(t + 5);
      await settle();
      expect(s.seen.asked).toBe(2);
      s.hello();
      await s.waiting;
      expect(s.seen).toEqual({ asked: 2, timedOut: 0 });
      s.done();
    });

    it("fails at once, saying how often, where a third outage loses it past its asks again", async () => {
      const t = Date.now();
      agent("afk-cell-agent-a1", t - 600_000, t - 600_000);
      const s = start("r-22");
      const failed = s.waiting.catch((e: Error) => e);
      s.report(t);
      await settle();
      agent("afk-cell-agent-a2", t + 8, t + 10);
      s.report(t + 20);
      await settle();
      agent("afk-cell-agent-a3", t + 25, t + 30);
      s.report(t + 40);
      expect(String(await failed)).toMatch(/its pod in Dev Squad's cell was lost 3 times as the cell's agent restarted/);
      expect(s.seen).toEqual({ asked: sessions.ASKED_AGAIN, timedOut: 1 });
      s.done();
    });

    it("keeps passing over the webhook it lost where the hub heard no agent, as before", async () => {
      const t = Date.now();
      const s = start("r-23");
      s.report(t);
      await settle();
      s.report(t + 20);
      s.report(t + 40);
      await settle();
      expect(s.seen.asked).toBe(1);
      s.hello();
      await s.waiting;
      s.done();
    });

    it("counts a loss read while an ask again waits on its cell against the same bound", async () => {
      const { LostTaskError } = await import("../dial-out/mailbox");
      const failed: string[] = [];
      const losses = { n: sessions.ASKED_AGAIN };
      const asked = sessions.askAgainOnRestart(async () => Promise.reject(new LostTaskError("restarted")), async () => {}, (e) => void failed.push(e.message), { losses, cellName: "Dev Squad's cell" });
      await expect(asked).rejects.toThrow("its pod in Dev Squad's cell was lost 3 times as the cell's agent restarted");
      expect(failed).toEqual(["its pod in Dev Squad's cell was lost 3 times as the cell's agent restarted"]);
      const once = { n: 1 };
      let n = 0;
      expect(await sessions.askAgainOnRestart(async () => (++n === 1 ? Promise.reject(new LostTaskError("restarted")) : "made"), async () => {}, () => {}, { losses: once, cellName: "Dev Squad's cell" })).toBe("made");
      expect(once.n).toBe(2);
    });
  });

  it("reads each webhook its cell's chart serves from its agent as the agent's (AFK-5206)", async () => {
    const { readFileSync } = await import("node:fs");
    const chart = readFileSync(path.join(__dirname, "../../../deploy/cell/chart/templates/admission.yaml"), "utf8");
    // Every webhook the chart declares, under each configuration's `webhooks:`, with its cell's name rendered.
    const blocks = [...chart.matchAll(/^webhooks:\n((?: {2,}.*\n)*)/gm)].map((m) => m[1]);
    const names = blocks.flatMap((b) => [...b.matchAll(/^ {2}- name: (.+)$/gm)].map((m) => m[1].replace(/\{\{[^}]*\}\}/g, "acme")));
    expect(names.sort()).toEqual(["place.acme.cells.afk.dev-squad.com", "verify.acme.cells.afk.dev-squad.com"]);
    for (const name of names) expect(sessions.agentWebhookDown(`Internal error occurred: failed calling webhook "${name}": failed to call webhook: connect: connection refused`)).toBe(true);
  });

  it("still fails a runner that never says hello at its wait", async () => {
    await expect(
      sessions.untilHello({ sessionId: "r-4", losses: { n: 0 }, cellName: "Dev Squad's cell", link: () => link(false), waitMs: 20, timedOut: () => {}, again: async () => {} }),
    ).rejects.toThrow(/did not say hello within/);
  });

  it("asks a session task the restart lost again, and counts only a last failure", async () => {
    const { LostTaskError } = await import("../dial-out/mailbox");
    const failed: string[] = [];
    let lost = 0;
    let n = 0;
    expect(await sessions.askAgainOnRestart(async () => (++n === 1 ? Promise.reject(new LostTaskError("restarted")) : "made"), async () => void lost++, (e) => failed.push(e.message))).toBe("made");
    expect([lost, failed]).toEqual([1, []]);
    // Another failure is the caller's, never asked again.
    await expect(sessions.askAgainOnRestart(async () => Promise.reject(new Error("refused")), async () => void lost++, (e) => failed.push(e.message))).rejects.toThrow("refused");
    expect([lost, failed]).toEqual([1, []]);
    // Lost every time: asked ASKED_AGAIN more times, then the start's.
    await expect(sessions.askAgainOnRestart(async () => Promise.reject(new LostTaskError("restarted")), async () => void lost++, (e) => failed.push(e.message))).rejects.toThrow("restarted");
    expect([lost, failed]).toEqual([1 + sessions.ASKED_AGAIN, ["restarted"]]);
  });
});

describe("a start whose pod ends before its runner says hello (AFK-9367)", () => {
  const { issueBootTicket, tradeBootTicket } = podBootModule;
  const end = (session: string, reason: "preempted" | "deleted" | "evicted" | "node_lost" | "pressure", at: number, key = `${session}-${reason}-${at}`) => ({
    key,
    session,
    reason,
    at: new Date(at).toISOString(),
    limitBytes: null,
    message: null,
  });
  const kubeReport = (session: string) => reportSessions("c1", { budget, server: "", sandboxes: [{ session, job: "do", mode: "Running", memoryBytes: GiB }] });
  const tick = () => new Promise((r) => setTimeout(r, 5));
  // What the session manager hears of each end: never a move while the session boots.
  const heard: { reason: string; moved: boolean }[] = [];
  let getSession: { mockRestore: () => void } | null = null;
  beforeEach(async () => {
    heard.length = 0;
    sessions.onPodEnd(async (e, move) => void heard.push({ reason: e.reason, moved: move !== null }));
    getSession = vi.spyOn(await import("../store/bound/sessions"), "getSession").mockImplementation(async (id: string) => ({ id, altitude: "client", attachId: "client", job: "do" }) as never);
  });
  afterEach(() => getSession?.mockRestore());

  /**
   * A start in untilHello for `session`, its cell having answered its ask at
   * `answeredAt`: each ask again answered at once with a fresh link, whose
   * hello `hello` gives, and what each ask again was for.
   */
  const waitFor = (session: string, answeredAt: number, waitMs = 60_000) => {
    const asks: (string | null)[] = [];
    const kinds: string[] = [];
    const hellos: (() => void)[] = [];
    const fresh = () => ({ helloed: new Promise<void>((r) => hellos.push(r)) }) as never;
    let current = fresh();
    let answered = answeredAt;
    let ticket = issueBootTicket({ sessionId: session, token: "afkrun.tok" } as never, "c1", 60_000);
    const waiting = sessions.untilHello({
      sessionId: session,
      losses: { n: 0 },
      cellName: "Dev Squad's cell",
      link: () => current,
      waitMs,
      podLost: (told) => sessionState.onBootLoss(session, "c1", () => answered, told),
      timedOut: (k) => void kinds.push(k),
      again: async (lost) => {
        asks.push(lost ? lost.reason : null);
        answered = Date.now();
        ticket = issueBootTicket({ sessionId: session, token: "afkrun.tok" } as never, "c1", 60_000);
        current = fresh();
      },
    });
    return { waiting, asks, kinds, hello: (n = hellos.length - 1) => hellos[n](), ticket: () => ticket };
  };

  it("asks its cell again at once where the pod its start asked for is preempted while it boots, after recording its end", async () => {
    const { recordPodEnds } = await import("./session-pods");
    kubeReport("pl-1");
    // Answered at 15:47:08.588, preempted at 15:48:09 in the control plane's whole seconds, as AFK-7170's start was.
    const answeredAt = Date.now() - 61_000;
    const start = waitFor("pl-1", answeredAt);
    // Booting, so not a move: the end goes to the start instead.
    sessions.noteBooting("pl-1", Date.now() + 60_000);
    const started = Date.now();
    await recordPodEnds("c1", [end("pl-1", "preempted", Math.floor((answeredAt + 61_000) / 1000) * 1000)]);
    await tick();
    expect(start.asks).toEqual(["preempted"]);
    expect(heard).toEqual([{ reason: "preempted", moved: false }]);
    // The same end sent again is taken once, and asks nothing more.
    await recordPodEnds("c1", [end("pl-1", "preempted", Math.floor((answeredAt + 61_000) / 1000) * 1000)]);
    await tick();
    expect(start.asks).toEqual(["preempted"]);
    start.hello();
    await start.waiting;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(start.kinds).toEqual([]);
    sessions.booted("pl-1");
  });

  it("meets an end in the second its cell answered in, the control plane's `at` having no milliseconds", () => {
    const answeredAt = Math.floor(Date.now() / 1000) * 1000 + 800;
    const start = waitFor("pl-s", answeredAt);
    expect(sessionState.bootLost("c1", end("pl-s", "preempted", answeredAt - 1_000))).toBe(false);
    expect(sessionState.bootLost("c1", end("pl-s", "preempted", answeredAt - 800))).toBe(true);
    void start.waiting.catch(() => {});
    start.hello();
  });

  it("moves nothing on the earlier pod's end, nor on a deletion, the hub's own pressure, or another cell's word", async () => {
    const { recordPodEnds } = await import("./session-pods");
    kubeReport("pl-2");
    const answeredAt = Date.now() - 1_000;
    const start = waitFor("pl-2", answeredAt);
    sessions.noteBooting("pl-2", Date.now() + 60_000);
    // A revive's earlier pod, preempted before the cell answered, then deleted as the revive suspended it.
    await recordPodEnds("c1", [end("pl-2", "preempted", answeredAt - 5_000), end("pl-2", "deleted", answeredAt + 500)]);
    await tick();
    expect(start.asks).toEqual([]);
    expect(heard.map((h) => [h.reason, h.moved])).toEqual([
      ["preempted", false],
      ["deleted", false],
    ]);
    expect(sessionState.bootLost("c1", end("pl-2", "pressure", answeredAt + 500))).toBe(false);
    expect(sessionState.bootLost("c2", end("pl-2", "evicted", answeredAt + 500))).toBe(false);
    await tick();
    expect(start.asks).toEqual([]);
    expect(sessionState.bootLost("c1", end("pl-2", "evicted", answeredAt + 500))).toBe(true);
    await tick();
    expect(start.asks).toEqual(["evicted"]);
    start.hello();
    await start.waiting;
    sessions.booted("pl-2");
  });

  it("past ASKED_AGAIN, stays on its hello's wait, whose failure says how often its pod went", async () => {
    const start = waitFor("pl-3", Date.now() - 1_000, 150);
    const failed = start.waiting.catch((e: Error) => e);
    for (let i = 0; i <= sessions.ASKED_AGAIN; i++) {
      sessionState.bootLost("c1", end("pl-3", "preempted", Date.now() + 1_000));
      await tick();
    }
    // Asked again twice; the third end is counted, and the wait goes on.
    expect(start.asks).toEqual(["preempted", "preempted"]);
    expect(start.kinds).toEqual([]);
    expect(String(await failed)).toMatch(/its runner in Dev Squad's cell did not say hello within .* min; its pod went 3 times before the hello, the last preempted for higher-priority work$/);
    expect(start.kinds).toEqual(["hello"]);
    // Ended, it hears nothing more.
    expect(sessionState.bootLost("c1", end("pl-3", "preempted", Date.now() + 1_000))).toBe(false);
  });

  it("counts its pod's ends apart from a pod the agent's restart lost", async () => {
    const start = waitFor("pl-4", Date.now() - 1_000);
    // The runner traded its ticket, the agent restarted, and the pod traded it again.
    await tradeBootTicket(start.ticket(), "afkcell.c1");
    await tick();
    await tradeBootTicket(start.ticket(), "afkcell.c1");
    await tick();
    for (let i = 0; i < sessions.ASKED_AGAIN; i++) {
      sessionState.bootLost("c1", end("pl-4", "preempted", Date.now() + 1_000));
      await tick();
    }
    expect(start.asks).toEqual([null, "preempted", "preempted"]);
    start.hello();
    await start.waiting;
    expect(start.kinds).toEqual([]);
  });

  it("hears no end once its runner has said hello", async () => {
    const start = waitFor("pl-5", Date.now() - 1_000);
    start.hello();
    await start.waiting;
    expect(sessionState.bootLost("c1", end("pl-5", "preempted", Date.now() + 1_000))).toBe(false);
    expect(start.asks).toEqual([]);
  });

  it("takes no hello from the lost pod's runner once it asked again, only the new pod's", async () => {
    const start = waitFor("pl-6", Date.now() - 1_000);
    let done = false;
    void start.waiting.then(() => (done = true));
    sessionState.bootLost("c1", end("pl-6", "node_lost", Date.now() + 1_000));
    await tick();
    expect(start.asks).toEqual(["node_lost"]);
    start.hello(0);
    await tick();
    expect(done).toBe(false);
    start.hello(1);
    await start.waiting;
  });

  it("is heard through a second copy of the module, its listeners kept on globalThis (rule 2.15)", async () => {
    vi.resetModules();
    const other = await import("./session-state");
    expect(other).not.toBe(sessionState);
    const told: string[] = [];
    const stop = sessionState.onBootLoss("pl-7", "c1", () => Date.now() - 1_000, (e) => told.push(e.reason));
    expect(other.bootLost("c1", end("pl-7", "preempted", Date.now() + 1_000))).toBe(true);
    // A later listener for the session isn't stopped by the earlier one's stop.
    const later = other.onBootLoss("pl-7", "c1", () => Date.now() - 1_000, (e) => told.push(`later ${e.reason}`));
    stop();
    expect(sessionState.bootLost("c1", end("pl-7", "evicted", Date.now() + 1_000))).toBe(true);
    later();
    expect(other.bootLost("c1", end("pl-7", "evicted", Date.now() + 1_000))).toBe(false);
    expect(told).toEqual(["preempted", "later evicted"]);
  });
});

describe("a start whose pod waits for room past its hello's wait (AFK-5797)", () => {
  const boot = (sessionId: string) => ({ sessionId, token: "afkrun.tok" }) as never;
  const link = (hello: Promise<void>) => ({ helloed: hello }) as never;
  const report = (cellId: string, session: string, waiting?: "node" | "room") =>
    reportSessions(cellId, { budget, server: "", sandboxes: [{ session, job: "do", mode: "Running", memoryBytes: GiB, node: null, ...(waiting ? { waiting } : {}) }] });
  // On fake timers (AFK-7989): a real loop stalled past the hello's 40 ms before the first 10 ms report, so no room was counted and the wait ran out.
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** A start in c1 whose hello waits 40 ms, its ticket good for 40 ms, its cell reporting every 10 ms while `wait` says what its pod waits for. */
  const start = (session: string, roomCapMs = 60_000) => {
    const { issueBootTicket } = podBootModule;
    const ticket = issueBootTicket(boot(session), "c1", 40);
    const room = new sessions.RoomClock();
    const said: string[] = [];
    sessions.onPodWaits(session, "c1", sessions.podWaits(session, ticket, room, (w) => said.push(w)));
    let hello!: () => void;
    const helloed = new Promise<void>((r) => (hello = r));
    const kinds: string[] = [];
    let wait: "node" | "room" | undefined = "room";
    const poll = setInterval(() => report("c1", session, wait), 10);
    let failed: Error | null = null;
    const waiting = sessions
      .untilHello({ sessionId: session, losses: { n: 0 }, cellName: "Dev Squad's cell", link: () => link(helloed), waitMs: 40, room: () => room.held(), standing: () => room.standing(), roomCapMs, timedOut: (k) => void kinds.push(k), again: async () => {} })
      .then(
        () => "hello",
        (e: Error) => ((failed = e), e.message),
      )
      .finally(() => clearInterval(poll));
    return { ticket, said, kinds, waiting, hello, failed: () => failed, set: (w: "node" | "room" | undefined) => (wait = w) };
  };

  it("1. keeps waiting while its cell reports its pod waiting for room, and its ticket still trades once the pod is placed", async () => {
    const { tradeBootTicket } = podBootModule;
    const s = start("rm-1");
    let settled = false;
    void s.waiting.then(() => (settled = true));
    await sleep(150);
    expect(settled).toBe(false);
    expect(s.said).toContain("room");
    // Placed: its runner trades the ticket, well past the 40 ms it was issued for, and says hello.
    s.set(undefined);
    expect(await tradeBootTicket(s.ticket, "afkcell.c1")).toEqual({ boot: boot("rm-1") });
    s.hello();
    expect(await s.waiting).toBe("hello");
    expect(s.kinds).toEqual([]);
  });

  it("2. still fails a pod placed, or waiting for a node, whose runner never says hello", async () => {
    const placed = start("rm-2");
    placed.set(undefined);
    const node = start("rm-3");
    node.set("node");
    const t0 = Date.now();
    const took = Promise.all([placed.waiting, node.waiting].map((w) => w.then((m) => ({ m, ms: Date.now() - t0 }))));
    await sleep(150);
    const [p, n] = await took;
    expect(p.m).toMatch(/did not say hello within/);
    expect(n.m).toMatch(/did not say hello within/);
    expect(Math.max(p.ms, n.ms)).toBeLessThan(150);
    expect([...placed.kinds, ...node.kinds]).toEqual(["hello", "hello"]);
  });

  it("2. a room wait ends at its bound, failing as admission does", async () => {
    const s = start("rm-4", 60);
    await sleep(200);
    expect(await s.waiting).toMatch(/no room came free in Dev Squad's cell/);
    expect(s.kinds).toEqual(["admission"]);
  });

  it("counts room only to its cell's latest report: a cell that stops reporting holds it no longer", async () => {
    const { issueBootTicket } = podBootModule;
    const room = new sessions.RoomClock();
    sessions.onPodWaits("rm-5", "c1", sessions.podWaits("rm-5", issueBootTicket(boot("rm-5"), "c1", 40), room, () => {}));
    report("c1", "rm-5", "room");
    const waiting = sessions.untilHello({ sessionId: "rm-5", losses: { n: 0 }, cellName: "Dev Squad's cell", link: () => link(new Promise(() => {})), waitMs: 40, room: () => room.held(), standing: () => room.standing(), roomCapMs: 60_000, timedOut: () => {}, again: async () => {} });
    const failed = waiting.then(() => new Error("it said hello"), (e: Error) => e);
    await sleep(50);
    const e = await failed;
    expect(e.message).toBe(`its runner in Dev Squad's cell did not say hello within ${40 / 60_000} min`);
    // Its last report still showed a room wait (AFK-9300): the words keep the cell's waiting line after them.
    expect(e).not.toBeInstanceOf(NoWaitStood);
  });

  describe("words a silent runner's failure by the wait its cell last reported (AFK-9300)", () => {
    it("says how long it waited for room, and then the silence, where the room wait ended before the hello's", async () => {
      const s = start("rm-9");
      await sleep(30);
      s.set(undefined);
      await sleep(150);
      expect(await s.waiting).toBe(`it waited 1 minute for room in Dev Squad's cell, then its runner in Dev Squad's cell did not say hello within ${40 / 60_000} min`);
      expect(s.failed()).toBeInstanceOf(NoWaitStood);
      expect(s.kinds).toEqual(["hello"]);
    });

    it("keeps today's words, for the cell's waiting line to follow, where a node wait stands after counted room", async () => {
      const s = start("rm-10");
      await sleep(30);
      s.set("node");
      await sleep(150);
      expect(await s.waiting).toBe(`its runner in Dev Squad's cell did not say hello within ${40 / 60_000} min`);
      expect(s.failed()).not.toBeInstanceOf(NoWaitStood);
    });

    it("says only the silence, with no waiting line to follow, where no room was counted and no wait stands", async () => {
      const s = start("rm-11");
      s.set(undefined);
      await sleep(150);
      expect(await s.waiting).toBe(`its runner in Dev Squad's cell did not say hello within ${40 / 60_000} min`);
      expect(s.failed()).toBeInstanceOf(NoWaitStood);
    });
  });

  it("keeps a ticket only for its own pod's room reports in its own cell, and never past its cap from issue", async () => {
    const { issueBootTicket, keepBootTicket, tradeBootTicket } = podBootModule;
    const room = new sessions.RoomClock();
    const ticket = issueBootTicket(boot("rm-6"), "c1", 30);
    sessions.onPodWaits("rm-6", "c1", sessions.podWaits("rm-6", ticket, room, () => {}));
    // Another cell's report of it, and its own cell's of another pod, keep nothing.
    report("c2", "rm-6", "room");
    report("c1", "rm-other", "room");
    await sleep(50);
    expect("refused" in (await tradeBootTicket(ticket, "afkcell.c1"))).toBe(true);
    expect(room.held()).toBe(0);
    // Kept past its life, but not past its cap.
    const capped = issueBootTicket(boot("rm-7"), "c1", 20);
    keepBootTicket(capped, 10_000, 40);
    const kept = issueBootTicket(boot("rm-8"), "c1", 20);
    keepBootTicket(kept, 10_000, 10_000);
    await sleep(60);
    expect("refused" in (await tradeBootTicket(capped, "afkcell.c1"))).toBe(true);
    expect(await tradeBootTicket(kept, "afkcell.c1")).toEqual({ boot: boot("rm-8") });
    // Spent, it is kept no more.
    keepBootTicket(kept, 10_000, 10_000);
    expect("refused" in (await tradeBootTicket(kept, "afkcell.c1"))).toBe(true);
  });
});

describe("says how far a silent runner's last ask got, where no wait stood (AFK-13385)", () => {
  const boot = (sessionId: string) => ({ sessionId, token: "afkrun.tok" }) as never;
  const silence = `its runner in Dev Squad's cell did not say hello within ${40 / 60_000} min`;
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const report = (session: string, node: string | null) =>
    reportSessions("c1", { budget, server: "", sandboxes: [{ session, job: "do", mode: "Running", memoryBytes: GiB, node }] });
  const unlisted = () => reportSessions("c1", { budget, server: "", sandboxes: [] });
  /** A start in c1 whose hello waits 40 ms, its ticket's trades and its cell's reports heard by its trail through dispatchToCell's own wiring; `route` holds its boot back until it settles. */
  const start = (session: string, route?: Promise<unknown>) => {
    const { issueBootTicket } = podBootModule;
    const { trailedHold, trailedWaits } = dispatch;
    const trail = new BootTrail();
    const ticket = issueBootTicket(boot(session), "c1", 60_000, trailedHold(trail, route ?? null, () => {}));
    const room = new sessions.RoomClock();
    sessions.onPodWaits(session, "c1", trailedWaits(trail, sessions.podWaits(session, ticket, room, () => {})));
    const waiting = sessions
      .untilHello({ sessionId: session, losses: { n: 0 }, cellName: "Dev Squad's cell", link: () => ({ helloed: new Promise(() => {}) }) as never, waitMs: 40, room: () => room.held(), standing: () => room.standing(), stage: () => trail.words("Dev Squad's cell"), timedOut: () => {}, again: async () => {} })
      .then(
        () => new Error("it said hello"),
        (e: Error) => e,
      );
    return { ticket, waiting };
  };

  it("says no report listed its Sandbox, where none did", async () => {
    const s = start("bt-1");
    unlisted();
    await sleep(50);
    const e = await s.waiting;
    expect(e).toBeInstanceOf(NoWaitStood);
    expect(e.message).toBe(`${silence}; no report from Dev Squad's cell listed its Sandbox`);
  });

  it("names its pod's node, where its runner never asked for its boot", async () => {
    const s = start("bt-2");
    report("bt-2", "workshop-0");
    await sleep(50);
    expect((await s.waiting).message).toBe(`${silence}; its pod was on node workshop-0, and its runner never asked for its boot`);
  });

  it("says its Sandbox left the reports, where a later report no longer listed it", async () => {
    const s = start("bt-3");
    report("bt-3", "workshop-0");
    unlisted();
    await sleep(50);
    expect((await s.waiting).message).toBe(`${silence}; its Sandbox had left the reports from Dev Squad's cell, and its runner never asked for its boot`);
  });

  it("says its runner took its boot and said nothing after, once the hub handed it over", async () => {
    const s = start("bt-4");
    report("bt-4", "workshop-0");
    expect("boot" in (await podBootModule.tradeBootTicket(s.ticket, "afkcell.c1"))).toBe(true);
    await sleep(50);
    expect((await s.waiting).message).toBe(`${silence}; its runner took its boot 0 s after its pod was asked for and said nothing after`);
  });

  it("says its gateway never carried its route, where the route held its boot back", async () => {
    const s = start("bt-5", new Promise(() => {}));
    report("bt-5", "workshop-0");
    const traded = podBootModule.tradeBootTicket(s.ticket, "afkcell.c1", 5);
    await sleep(10);
    expect("held" in (await traded)).toBe(true);
    await sleep(40);
    expect((await s.waiting).message).toBe(`${silence}; its runner asked for its boot 0 s after its pod was asked for, but the gateway in Dev Squad's cell never carried its route`);
  });

  it("says its runner never took its boot, where the route was carried after a held try", async () => {
    let carry!: () => void;
    const s = start("bt-6", new Promise<void>((r) => (carry = r)));
    const traded = podBootModule.tradeBootTicket(s.ticket, "afkcell.c1", 5);
    await sleep(10);
    expect("held" in (await traded)).toBe(true);
    carry();
    await sleep(40);
    expect((await s.waiting).message).toBe(`${silence}; its runner asked for its boot 0 s after its pod was asked for and never took it`);
  });

  it("says its trade was refused, in the hub's words, where it reached the hub as another cell's", async () => {
    const s = start("bt-7");
    expect(await podBootModule.tradeBootTicket(s.ticket, "afkcell.c2")).toEqual({ refused: "that ticket is for a session in another cell" });
    await sleep(50);
    expect((await s.waiting).message).toBe(`${silence}; its runner asked for its boot 0 s after its pod was asked for and was refused (that ticket is for a session in another cell)`);
  });

  it("says its trade was refused where its ticket had expired, though the hub no longer holds it", async () => {
    const { issueBootTicket, tradeBootTicket } = podBootModule;
    const trail = new BootTrail();
    const ticket = issueBootTicket(boot("bt-8"), "c1", 10, dispatch.trailedHold(trail, null, () => {}));
    await sleep(20);
    expect(await tradeBootTicket(ticket, "afkcell.c1")).toEqual({ refused: "that boot ticket is spent, expired or no session's" });
    expect(trail.words("Dev Squad's cell")).toBe("its runner asked for its boot 0 s after its pod was asked for and was refused (that boot ticket is spent, expired or no session's)");
  });

  it("keeps a wait's words as they were, the stage left to no-wait failures", async () => {
    const s = start("bt-9");
    reportSessions("c1", { budget, server: "", sandboxes: [{ session: "bt-9", job: "do", mode: "Running", memoryBytes: GiB, node: null, waiting: "node" }] });
    await sleep(50);
    const e = await s.waiting;
    expect(e).not.toBeInstanceOf(NoWaitStood);
    expect(e.message).toBe(silence);
  });
});

describe("what a cell's starts tell its start watch (AFK-4410)", () => {
  it("passes a report's room waits on, so a pod waiting for room isn't overdue", async () => {
    const watch = await import("./start-watch");
    const t0 = Date.now();
    watch.resetStartWatchForTests(t0);
    watch.startAsked("w1", "watched", "r1", t0);
    reportSessions("w1", { budget, server: "", sandboxes: [{ session: "r1", job: "do", mode: "Running", memoryBytes: GiB, waiting: "room" }] });
    // Its room wait runs on from the report, so 15 minutes on it is not overdue.
    watch.watchCellStarts([{ id: "w1", name: "watched", pause: null }], Date.now() + 15 * 60_000);
    expect(watch.cellStartAlerts(Date.now() + 15 * 60_000)).toEqual([]);
  });

  it("passes a pod no node there could take on as no room wait, so its start goes overdue (AFK-7447)", async () => {
    const watch = await import("./start-watch");
    const t0 = Date.now();
    watch.resetStartWatchForTests(t0);
    watch.startAsked("w3", "watched", "r2", t0);
    reportSessions("w3", { budget, server: "", sandboxes: [{ session: "r2", job: "do", mode: "Running", memoryBytes: GiB, waiting: "room", nowhere: true }] });
    watch.watchCellStarts([{ id: "w3", name: "watched", pause: null }], t0 + 15 * 60_000);
    expect(watch.cellStartAlerts(t0 + 15 * 60_000).map((a) => a.title)).toEqual(["watched isn't starting sessions"]);
  });

  it("throws admission's own timeout, which the watch counts as a failed start", async () => {
    reportSessions("w2", { budget, server: "", sandboxes: [{ session: "x", job: "do", mode: "Running", memoryBytes: 9 * GiB }] });
    const p: Placement = { sessionId: "d9", cellId: "w2", cellName: "watched", clientId: "client", clientSlug: "client", productId: "p", productSlug: "afk", job: "do", size: sizeFor("do", "afk"), warm: null };
    await expect(admit(p, undefined, 50)).rejects.toBeInstanceOf(sessions.AdmitTimedOut);
  });
});

describe("a Do's pod with services (AFK-13336)", () => {
  it("carves its services' CPU from its session's request as their memory is, so the pod asks its size whole", async () => {
    const { sessionShare } = await import("./session-dispatch");
    const { SIDECAR_MILLIS } = await import("./toolchains");
    const size = { cpuRequestMillis: 2000, cpuLimitMillis: 2000, memoryBytes: 4 * GiB, memoryLimitBytes: 12 * GiB };
    const services = [{ memoryBytes: GiB }, { memoryBytes: GiB }] as never[];
    const share = sessionShare(size, { services, sessionBytes: 2 * GiB });
    expect(share).toEqual({ cpuRequestMillis: 2000 - 2 * SIDECAR_MILLIS, cpuLimitMillis: 2000, memoryBytes: 2 * GiB, memoryLimitBytes: 10 * GiB });
    expect(share.cpuRequestMillis + services.length * SIDECAR_MILLIS).toBe(size.cpuRequestMillis);
    // None, and the size stands; never under one sidecar's.
    expect(sessionShare(size, { services: [], sessionBytes: 4 * GiB })).toEqual(size);
    expect(sessionShare({ ...size, cpuRequestMillis: 100 }, { services, sessionBytes: 2 * GiB }).cpuRequestMillis).toBe(SIDECAR_MILLIS);
  });
});

