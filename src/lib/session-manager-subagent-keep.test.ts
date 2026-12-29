/**
 * A role kept up while a subagent it launched runs (AFK-15176).
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import { FINISH_HOLD_MS, WAITING_CEILING_MS } from "@/lib/rest-holds";
import { reachRun } from "@/lib/reach-run";
import type { RestState } from "@/lib/domain/sessions";
import { SCHEDULED_PASS_TASK } from "@/lib/guardrails/scheduled-pass";
import { createProduct, recordUxPass } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { classifyRest, SETTLE_MS as REST_SETTLE_MS } from "./rest-verdict";
import { SubagentKeep } from "./subagent-keep";
import { initMessage, resultMessage, ScriptedCli, testSpec, until, payloads } from "./session-manager-testing";
import "./session-wire";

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

const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;

const SUBAGENT = { task_id: "a1", task_type: "local_agent", description: "Read the landing's diff" };
const WORKFLOW = { task_id: "w1", task_type: "local_workflow", description: "Review the plan" };
const BASH = { task_id: "b1", task_type: "local_bash", description: "npx vitest run src/lib" };
const MONITOR = { task_id: "m1", task_type: "monitor_ws", description: "Watch the hub's log", ambient: false };

function said(text: string): SDKMessage {
  return { type: "assistant", session_id: "cli-1", message: { role: "assistant", content: [{ type: "text", text }] } } as unknown as SDKMessage;
}

function tasksMessage(tasks: Record<string, unknown>[]): SDKMessage {
  return { type: "system", subtype: "background_tasks_changed", session_id: "cli-1", tasks } as unknown as SDKMessage;
}

/** A subagent's report, as the CLI gives it: its task gone, the notification, then the turn it starts. */
function reports(cli: ScriptedCli, text: string): void {
  cli.push(tasksMessage([]));
  cli.push({ type: "system", subtype: "task_notification", task_id: SUBAGENT.task_id, status: "completed", summary: "done", session_id: "cli-1" } as unknown as SDKMessage);
  cli.push(initMessage("cli-1"));
  cli.push(said(text));
  cli.push(resultMessage());
}

/** A role's session on a product of its own, its first turn ended with `tasks` live and resting on `verdict`. */
async function roleTurnEnded(opts: { job?: Parameters<typeof createSession>[3]; first?: string; tasks: Record<string, unknown>[]; verdict: RestState; routed?: boolean }) {
  const product = await createProduct(`Kept role ${Math.random().toString(36).slice(2)}`);
  const row = await createSession("product", product.id, "Role", opts.job ?? "tech_lead");
  const cli = new ScriptedCli();
  const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
  live.set(row.id, session);
  vi.mocked(classifyRest).mockResolvedValue({ state: opts.verdict, line: "Read the landing" });
  await session.start({ text: opts.first ?? "go" });
  cli.push(initMessage("cli-1"));
  expect(await until(() => session.status === "running")).toBe(true);
  if (opts.routed) session.wokenByRoute = true;
  vi.useFakeTimers();
  cli.push(tasksMessage(opts.tasks));
  cli.push(said("Two readers are out; I'll answer once they report."));
  cli.push(resultMessage());
  await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
  expect(session.status).toBe("idle");
  return { product, id: row.id, cli, session };
}

describe("a role kept up while its subagent runs", () => {
  beforeEach(() => vi.mocked(classifyRest).mockClear());
  afterEach(() => {
    vi.useRealTimers();
    live.clear();
  });

  describe("the route that woke it letting go", () => {
    it("is put off, and the subagent's report starts its next turn, at whose end it goes", async () => {
      const { id, cli, session } = await roleTurnEnded({ tasks: [SUBAGENT], verdict: "waiting", routed: true });
      reachRun.endIfReleased(session);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(cli.promptStreamEnded).toBe(false);
      expect(await payloads(id, "subagents_kept")).toEqual([{ end: "route", subagents: 1 }]);

      reports(cli, "The readers found nothing; answered.");
      await vi.advanceTimersByTimeAsync(0);
      expect(cli.prompts.length).toBe(1);
      await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
      expect(session.status).toBe("idle");
      reachRun.endIfReleased(session);
      await vi.advanceTimersByTimeAsync(0);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "subagents_cut")).toEqual([]);
    });

    it("is put off for a workflow too", async () => {
      const { id, cli, session } = await roleTurnEnded({ tasks: [WORKFLOW], verdict: "waiting", routed: true });
      reachRun.endIfReleased(session);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cli.promptStreamEnded).toBe(false);
      expect(await payloads(id, "subagents_kept")).toEqual([{ end: "route", subagents: 1 }]);
    });

    it("goes ahead once the ceiling passes with the subagent still out", async () => {
      const { id, cli, session } = await roleTurnEnded({ tasks: [SUBAGENT], verdict: "waiting", routed: true });
      reachRun.endIfReleased(session);
      await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS - 60_000);
      expect(cli.promptStreamEnded).toBe(false);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "subagents_cut")).toEqual([expect.objectContaining({ end: "route", subagents: 1 })]);
    });

    it("ends nothing at the ceiling while a turn runs", async () => {
      const { cli, session } = await roleTurnEnded({ tasks: [SUBAGENT], verdict: "waiting", routed: true });
      reachRun.endIfReleased(session);
      await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS / 2);
      cli.push(initMessage("cli-1"));
      await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS);
      expect(session.status).toBe("running");
      expect(cli.promptStreamEnded).toBe(false);
    });

    it.each([
      { name: "a background Bash", tasks: [BASH] },
      { name: "a Monitor", tasks: [MONITOR] },
      { name: "no task", tasks: [] },
      { name: "an ambient subagent", tasks: [{ ...SUBAGENT, ambient: true }] },
    ])("ends one with $name alone, as before", async ({ tasks }) => {
      const { id, cli, session } = await roleTurnEnded({ tasks, verdict: "waiting", routed: true });
      reachRun.endIfReleased(session);
      await vi.advanceTimersByTimeAsync(0);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "subagents_kept")).toEqual([]);
    });
  });

  describe("the finish hold", () => {
    it("is put off on a role resting finished with a subagent out, and goes ahead at the ceiling", async () => {
      const { id, cli } = await roleTurnEnded({ tasks: [SUBAGENT], verdict: "finished" });
      await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS + 1_000);
      expect(cli.promptStreamEnded).toBe(false);
      expect(await payloads(id, "subagents_kept")).toEqual([{ end: "finish", subagents: 1 }]);
      expect(await payloads(id, "session_ended")).toEqual([]);

      await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "session_ended")).toEqual([{ by: "finished" }]);
      expect(await payloads(id, "subagents_cut")).toEqual([expect.objectContaining({ end: "finish", subagents: 1 })]);
    });

    it("ends the turn the report starts a hold after its own finished rest", async () => {
      const { id, cli } = await roleTurnEnded({ tasks: [SUBAGENT], verdict: "finished" });
      await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS + 1_000);
      reports(cli, "Both reports in; the sweep is filed.");
      await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
      await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS + 1_000);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "session_ended")).toEqual([{ by: "finished" }]);
      expect(await payloads(id, "subagents_cut")).toEqual([]);
    });

    it("ends a role with a background Bash alone, as before", async () => {
      const { id, cli } = await roleTurnEnded({ tasks: [BASH], verdict: "finished" });
      await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS + 1_000);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "subagents_kept")).toEqual([]);
    });
  });

  describe("a scheduled pass's end on its stamp", () => {
    async function stamped(tasks: Record<string, unknown>[]) {
      const product = await createProduct(`Stamped pass ${Math.random().toString(36).slice(2)}`);
      const row = await createSession("product", product.id, "UX pass", "ux_manager");
      const cli = new ScriptedCli();
      const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
      live.set(row.id, session);
      vi.mocked(classifyRest).mockResolvedValue({ state: "waiting", line: "Readers out" });
      await session.start({ text: SCHEDULED_PASS_TASK.ux });
      cli.push(initMessage("cli-1"));
      expect(await until(() => session.status === "running")).toBe(true);
      await recordUxPass(product.id);
      vi.useFakeTimers();
      cli.push(tasksMessage(tasks));
      cli.push(said("Stamped; the readers are still out."));
      cli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
      return { id: row.id, cli };
    }

    it("is put off with a subagent out, and taken at the ceiling", async () => {
      const { id, cli } = await stamped([SUBAGENT]);
      expect(cli.promptStreamEnded).toBe(false);
      expect(await payloads(id, "subagents_kept")).toEqual([{ end: "stamp", subagents: 1 }]);
      await vi.advanceTimersByTimeAsync(WAITING_CEILING_MS + 1_000);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "session_ended")).toEqual([{ by: "finished", stamped: true }]);
    });

    it("ends with a background Bash alone, as before", async () => {
      const { id, cli } = await stamped([BASH]);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "session_ended")).toEqual([{ by: "finished", stamped: true }]);
    });
  });

  it("keeps no Do's end: only a role's own", async () => {
    const { id, cli, session } = await roleTurnEnded({ job: "do", tasks: [SUBAGENT], verdict: "waiting", routed: true });
    reachRun.endIfReleased(session);
    await vi.advanceTimersByTimeAsync(0);
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "subagents_kept")).toEqual([]);
  });
});

describe("the keep's ceiling", () => {
  afterEach(() => vi.useRealTimers());

  /** A role's session as the keep reads it, its events kept in `recorded`. */
  function fakeRole(tasks: Record<string, unknown>[]) {
    const recorded: [string, unknown][] = [];
    const session = {
      id: "s1",
      liveTasks: tasks.map((t) => ({ taskType: String(t.task_type), description: String(t.description) })),
      status: "idle" as const,
      finishing: false,
      endedByHand: false,
      turnsBegun: 1,
      identity: async () => ({ job: "tech_lead" }) as never,
      record: async (type: string, payload: unknown) => (recorded.push([type, payload]), {}) as never,
    };
    return { session, recorded, keep: new SubagentKeep(session) };
  }

  it("counts a fresh hour once a turn has ended with no subagent live", async () => {
    vi.useFakeTimers();
    const { session, recorded, keep } = fakeRole([SUBAGENT]);
    const off = { end: "route" as const, holds: () => true, run: () => {} };
    expect(await keep.putsOff(off)).toBe(true);
    session.liveTasks = [];
    keep.turnEnded();
    vi.advanceTimersByTime(WAITING_CEILING_MS * 2);
    session.liveTasks = [{ taskType: "local_agent", description: "Another reader" }];
    session.turnsBegun = 2;
    expect(await keep.putsOff(off)).toBe(true);
    expect(recorded.map(([type]) => type)).toEqual(["subagents_kept", "subagents_kept"]);
  });

  it("goes ahead at once once the hour has passed across the turns a subagent stayed live", async () => {
    vi.useFakeTimers();
    const { session, recorded, keep } = fakeRole([SUBAGENT]);
    const off = { end: "route" as const, holds: () => true, run: () => {} };
    expect(await keep.putsOff(off)).toBe(true);
    keep.turnBegan();
    session.turnsBegun = 2;
    keep.turnEnded();
    vi.advanceTimersByTime(WAITING_CEILING_MS);
    expect(await keep.putsOff(off)).toBe(false);
    expect(recorded.map(([type]) => type)).toEqual(["subagents_kept", "subagents_cut"]);
  });
});
