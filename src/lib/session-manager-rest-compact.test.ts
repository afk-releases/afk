/**
 * A Do compacts before a long rest (AFK-5687): the gate as the turn ends,
 * the compaction's own result, the cap, what a person's message or Start
 * does to it, what waits while it runs, and its record.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { FINISH_HOLD_MS } from "@/lib/rest-holds";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { peerMessages } from "@/lib/peer-messages";
import { createLanding } from "@/lib/store/bound/landings";
import { connection } from "@/lib/store/bound/connection";
import { createProduct, getTodo, setProductRole, setTodoOnActivity, setTodoRest, setTodoWait } from "@/lib/store/bound/products";
import { createSession, listSessionEvents, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { INBOX_STUCK_COOL_MS } from "@/lib/domain/activity";
import { isLiveStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM, type TodoWait } from "@/lib/domain/todos";
import { platformCompact, REST_COMPACT_COMMAND } from "./wakes";
import { joinLine, leaveLine } from "./environments/room-line";
import { REST_COMPACT_BOUNDARY_MS, REST_COMPACT_LANDINGS_AHEAD, REST_COMPACT_ROOM_AHEAD } from "./rest-compaction";
import { classifyRest } from "./rest-verdict";
import { Transcript } from "./transcript";
import { initMessage, resultMessage, ScriptedCli, testSpec, until, payloads } from "./session-manager-testing";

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

const sam = { id: "p-sam", name: "Sam Okafor" };
const COMMAND = platformCompact(REST_COMPACT_COMMAND);

/** An assistant turn reporting `tokens` of context, as the CLI's usage does. */
function said(tokens: number): SDKMessage {
  return {
    type: "assistant",
    session_id: "cli-1",
    parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "Pushed, and resting until the delivery." }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens } },
  } as unknown as SDKMessage;
}

function cliStatus(status: "compacting" | null, compact_result?: "success" | "failed"): SDKMessage {
  return { type: "system", subtype: "status", status, ...(compact_result ? { compact_result } : {}), session_id: "cli-1" } as unknown as SDKMessage;
}

function boundary(pre: number, post?: number): SDKMessage {
  return { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: pre, ...(post ? { post_tokens: post } : {}) }, session_id: "cli-1" } as unknown as SDKMessage;
}

describe("a Do compacts before a long rest (AFK-5687)", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    spawned = [];
    vi.mocked(classifyRest).mockClear();
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  /** A live Do on a todo on Activity, its turn running. */
  async function aDo(opts: { capMs?: number; parkOnSitting?: boolean } = {}) {
    const product = await createProduct(`A compacting product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "The work", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => ({ ...testSpec(), name: `afk/do/${todo.ref}`, ...(opts.parkOnSitting ? { parkOnSitting: async () => true } : {}) }), {
      query: cli.fn,
      finishGraceMs: 60_000,
      ...(opts.capMs ? { restCompactCapMs: opts.capMs } : {}),
    });
    live.set(row.id, session);
    await session.start({ text: "go" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    return { todo, id: row.id, cli, session };
  }

  /** The Do reports `tokens` of context, writes its rest, and its turn ends finishing. */
  async function rests(d: Awaited<ReturnType<typeof aDo>>, tokens: number, write: (todoId: string) => Promise<unknown>, finishes = true) {
    d.cli.push(said(tokens));
    expect(await until(async () => (await listSessionEvents(d.id)).some((e) => e.type === "sdk" && (e.payload as { type?: string }).type === "assistant"))).toBe(true);
    await write(d.todo.id);
    if (finishes) d.session.endAfterTurn();
    d.cli.push(resultMessage());
  }

  const twoHours = (todoId: string) => setTodoRest(BY_PLATFORM, todoId, { at: new Date(Date.now() + 2 * 3_600_000).toISOString(), why: "the delivery", for: "blocked" });
  const waitOn = (on: TodoWait) => (todoId: string) => setTodoWait(BY_PLATFORM, todoId, { on, why: "waiting" });
  /** A wait on its own landing, queued behind `ahead` of its repo's others (AFK-7344). */
  const onLanding = (ahead: number) => async (todoId: string) => {
    const { productId, ref } = (await getTodo(todoId))!;
    const land = (branch: string) => createLanding({ productId, repoName: "afk", sessionId: null, ref, branch, headSha: "0123456" });
    for (let i = 0; i < ahead; i++) await land(`other-${i}`);
    const own = await land("b");
    await setTodoWait(BY_PLATFORM, todoId, { on: { kind: "landing", landingId: own.id, repo: "afk", branch: "b" }, why: "waiting" });
  };
  /**
   * A wait on its own landing `ahead` back on a repo whose queue moved one
   * on every 34 minutes this week, as a repo of slow landings one at a time
   * does (AFK-13097): three landings ended there, each queued before the one
   * ahead of it ended.
   */
  const onSlowLanding = (ahead: number) => async (todoId: string) => {
    const { productId, ref } = (await getTodo(todoId))!;
    const hour = 3_600_000;
    for (let i = 0; i < 3; i++) {
      const l = await createLanding({ productId, repoName: "afk", sessionId: null, ref, branch: `ended-${i}`, headSha: "0123456" });
      const ended = new Date(Date.now() - 5 * hour + i * 34 * 60_000).toISOString();
      await connection.db.prepare("UPDATE landings SET state = 'landed', created_at = ?::timestamptz, ended_at = ?::timestamptz WHERE id = ?").run(new Date(Date.now() - 6 * hour).toISOString(), ended, l.id);
    }
    await onLanding(ahead)(todoId);
  };
  /** A wait for room, behind `ahead` others in its cell's line (AFK-10635). */
  const onRoom = (ahead: number) => async (todoId: string) => {
    const cellId = `cell-${todoId}`;
    const holder = `session:own-${todoId}`;
    const now = Date.now();
    for (let i = 0; i < ahead; i++) joinLine(cellId, `session:other-${todoId}-${i}`, 1, now - 1_000);
    joinLine(cellId, holder, 1, now);
    leaveLine(cellId, holder, false, now);
    await setTodoWait(BY_PLATFORM, todoId, { on: { kind: "room", cellId, holder, since: new Date(now).toISOString(), need: 1 }, why: "waiting" });
  };
  /** A wait on a held change, its product's Security lead on or off (AFK-7344). */
  const onHeld = (judged: boolean, wait: Partial<Extract<TodoWait, { kind: "guardrail" }>> = {}) => async (todoId: string) => {
    await setProductRole((await getTodo(todoId))!.productId, "security_lead", judged);
    await setTodoWait(BY_PLATFORM, todoId, { on: { kind: "guardrail", holdId: "h", ...wait }, why: "waiting" });
  };

  /** It was sent the compaction, with its input still open. */
  async function compacting(d: Awaited<ReturnType<typeof aDo>>) {
    expect(await until(() => d.cli.prompts.includes(COMMAND))).toBe(true);
    expect(d.cli.promptStreamEnded).toBe(false);
    expect(await payloads(d.id, "rest_compaction")).toEqual([{ contextTokens: 250_000 }]);
    d.cli.push(cliStatus("compacting"));
    expect(await until(() => d.session.status === "compacting")).toBe(true);
  }

  /** What the transcript row reads now. */
  async function row(id: string): Promise<{ text: string; by?: unknown }[]> {
    const t = new Transcript();
    for (const e of await listSessionEvents(id)) t.apply(e);
    return t.items.filter((i) => i.kind === "info" && /compact/.test(i.text)).map((i) => ({ text: (i as { text: string }).text, ...((i as { by?: unknown }).by ? { by: (i as { by?: unknown }).by } : {}) }));
  }

  it("compacts before a rest_until two hours ahead, closes its input once it has, and judges no second rest", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    expect(await row(d.id)).toEqual([{ text: "compacting before it rests" }]);
    // The real CLI's order (AFK-7343): its result, then the boundary with the tokens.
    d.cli.push(cliStatus(null, "success"));
    await new Promise((r) => setTimeout(r, 60));
    expect(d.cli.promptStreamEnded).toBe(false);
    expect(await payloads(d.id, "rest_compacted")).toEqual([]);
    d.cli.push(boundary(412_000, 68_000));
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    // The compaction's own init and result: no second verdict.
    d.cli.push(initMessage("cli-1"));
    d.cli.push(resultMessage());
    await new Promise((r) => setTimeout(r, 60));
    expect(classifyRest).toHaveBeenCalledTimes(1);
    const [record] = await payloads(d.id, "rest_compacted");
    expect(record).toMatchObject({ how: "compacted", preTokens: 412_000, postTokens: 68_000 });
    expect(typeof record.ms).toBe("number");
    expect(await row(d.id)).toEqual([{ text: "compacted before it rests · 412k tokens to 68k" }]);
    d.cli.close();
    expect(await until(() => d.session.status === "ended")).toBe(true);
    // The rest stands: the sweep revives it at the hour.
    expect((await getTodo(d.todo.id))!.restAt).not.toBeNull();
  });

  it("compacts a Kiro Do before a rest, its context read from Kiro's share of the window (AFK-10254)", async () => {
    const d = await aDo();
    // Kiro's turns carry no usage: its context is the afk_context the converter writes.
    d.cli.push({ type: "system", subtype: "afk_context", percent: 25, context_window: 1_000_000, session_id: "cli-1" } as unknown as SDKMessage);
    d.cli.push({ type: "assistant", session_id: "cli-1", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "Resting." }] } } as unknown as SDKMessage);
    expect(await until(async () => (await listSessionEvents(d.id)).some((e) => e.type === "sdk" && (e.payload as { type?: string }).type === "assistant"))).toBe(true);
    await twoHours(d.todo.id);
    d.session.endAfterTurn();
    d.cli.push(resultMessage());
    await compacting(d);
  });

  it.each<[string, TodoWait]>([
    ["a todo", { kind: "todo", ref: "AFK-1" } as unknown as TodoWait],
    ["a delivery", { kind: "delivery", target: "hub", repo: "afk", commit: "0123456789abcdef" } as TodoWait],
    ["its needs", { kind: "needs" } as TodoWait],
    ["its own sandbox copy while it is queued (AFK-13097)", { kind: "copy", group: "afk-copy", name: "copy", state: "queued", place: 1 } as TodoWait],
  ])("compacts before a wait_for on %s", async (_, on) => {
    const d = await aDo();
    await rests(d, 250_000, waitOn(on));
    await compacting(d);
  });

  it.each<[string, (todoId: string) => Promise<unknown>]>([
    [`its own landing queued behind ${REST_COMPACT_LANDINGS_AHEAD}`, onLanding(REST_COMPACT_LANDINGS_AHEAD)],
    ["its own landing queued behind 2 on a repo of 34-minute landings (AFK-13097)", onSlowLanding(2)],
    [`room behind ${REST_COMPACT_ROOM_AHEAD} in its cell's line`, onRoom(REST_COMPACT_ROOM_AHEAD)],
    ["a held change whose widening waits on the user's amendment", onHeld(true, { amendment: { ref: "AFK-1", title: "Widen" } })],
    ["a held change nothing judges, its Security lead off", onHeld(false)],
  ])("compacts before a wait on %s (AFK-7344, AFK-10635)", async (_, write) => {
    const d = await aDo();
    await rests(d, 250_000, write);
    await compacting(d);
  });

  it.each<[string, (todoId: string) => Promise<unknown>]>([
    ["its own landing, nothing ahead", onLanding(0)],
    [`its own landing queued behind ${REST_COMPACT_LANDINGS_AHEAD - 1}`, onLanding(REST_COMPACT_LANDINGS_AHEAD - 1)],
    ["its own landing queued behind 1 on a repo of 34-minute landings", onSlowLanding(1)],
    ["room, first in its cell's line", onRoom(0)],
    [`room behind ${REST_COMPACT_ROOM_AHEAD - 1} in its cell's line`, onRoom(REST_COMPACT_ROOM_AHEAD - 1)],
    ["a held change the Security lead judges", onHeld(true)],
    ["its own sandbox copy while it is made", waitOn({ kind: "copy", group: "afk-copy", name: "copy", state: "making" } as TodoWait)],
    ["its own Verify", waitOn({ kind: "verify", verificationId: "v", repo: "afk", branch: "b", round: 1 } as TodoWait)],
    ["a rest_until 30 minutes ahead", (todoId) => setTodoRest(BY_PLATFORM, todoId, { at: new Date(Date.now() + 30 * 60_000).toISOString(), why: "soon", for: "blocked" })],
    ["nothing, its own end_session", async () => {}],
  ])("doesn't compact before %s, and closes its input as today", async (_, write) => {
    const d = await aDo();
    await rests(d, 250_000, write);
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    expect(d.cli.prompts).not.toContain(COMMAND);
    expect(await payloads(d.id, "rest_compaction")).toEqual([]);
  });

  it("doesn't compact a Do under 200k", async () => {
    const d = await aDo();
    await rests(d, 150_000, twoHours);
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    expect(d.cli.prompts).not.toContain(COMMAND);
  });

  it("says it couldn't where the compaction failed, and the rest goes on with the whole conversation", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    d.cli.push(cliStatus(null, "failed"));
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    expect(await payloads(d.id, "rest_compacted")).toEqual([expect.objectContaining({ how: "failed", preTokens: null, postTokens: null })]);
    expect(await row(d.id)).toEqual([{ text: "couldn't compact before it rests · it wakes with the whole conversation" }]);
    expect((await getTodo(d.todo.id))!.restAt).not.toBeNull();
  });

  it("interrupts a compaction past the cap, and ends the process as today", async () => {
    const d = await aDo({ capMs: 100 });
    await rests(d, 250_000, twoHours);
    await compacting(d);
    expect(await until(() => d.cli.promptStreamEnded, 2_000)).toBe(true);
    expect(d.cli.interrupts).toBe(1);
    expect(await payloads(d.id, "rest_compacted")).toEqual([expect.objectContaining({ how: "cut" })]);
    expect(await row(d.id)).toEqual([{ text: "couldn't compact before it rests · it wakes with the whole conversation" }]);
  });

  it("shows no figures where the CLI gave no tokens after", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    d.cli.push(cliStatus(null, "success"));
    d.cli.push(boundary(412_000));
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    expect(await row(d.id)).toEqual([{ text: "compacted before it rests" }]);
  });

  it("takes the figures from a boundary that came before the result (AFK-7343)", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    d.cli.push(boundary(412_000, 68_000));
    d.cli.push(cliStatus(null, "success"));
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
    expect(await row(d.id)).toEqual([{ text: "compacted before it rests · 412k tokens to 68k" }]);
  });

  it("ends without figures where no boundary follows the result in time (AFK-7343)", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    d.cli.push(cliStatus(null, "success"));
    await new Promise((r) => setTimeout(r, REST_COMPACT_BOUNDARY_MS / 2));
    expect(d.cli.promptStreamEnded).toBe(false);
    expect(await until(() => d.cli.promptStreamEnded, REST_COMPACT_BOUNDARY_MS)).toBe(true);
    expect(await payloads(d.id, "rest_compacted")).toEqual([expect.objectContaining({ how: "compacted", preTokens: null, postTokens: null })]);
    expect(await row(d.id)).toEqual([{ text: "compacted before it rests" }]);
  });

  it("records a compaction as done where its process went between the result and the boundary (AFK-7343)", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    d.cli.push(cliStatus(null, "success"));
    await new Promise((r) => setTimeout(r, 60));
    d.cli.close();
    expect(await until(async () => (await payloads(d.id, "rest_compacted")).length === 1)).toBe(true);
    expect((await payloads(d.id, "rest_compacted"))[0]).toMatchObject({ how: "compacted", preTokens: null });
  });

  it("stops for a person's message, clears the rest and is no longer finishing, and hears them in the same process", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    const heard = await sessionRevives.resume(d.id, { text: "Hold on, one more thing.", speaker: sam });
    expect(heard).toBe(d.session);
    expect(d.cli.interrupts).toBe(1);
    expect((await getTodo(d.todo.id))!.restAt).toBeNull();
    expect(await payloads(d.id, "rest_compacted")).toEqual([expect.objectContaining({ how: "stopped", by: sam })]);
    expect(await row(d.id)).toEqual([{ text: "compaction stopped by", by: sam }]);
    // The interrupted compaction ends; nothing closes the input, and their words reached it.
    d.cli.push(cliStatus(null, "failed"));
    d.cli.push(initMessage("cli-1"));
    d.cli.push(resultMessage());
    await new Promise((r) => setTimeout(r, 60));
    expect(d.cli.promptStreamEnded).toBe(false);
    expect(d.cli.prompts.at(-1)).toContain("Hold on, one more thing.");
    expect(spawned).toHaveLength(0);
    // Their words open the turn after the compaction's own, which is theirs, not one it woke to.
    d.cli.push(initMessage("cli-1"));
    expect(await until(() => d.session.status === "running")).toBe(true);
    expect((d.session as unknown as { woken: unknown }).woken ?? null).toBeNull();
  });

  it("stops for a Start, clears the rest, and is told in the same process", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    expect(await sessionStarts.startTodoSession(d.todo.id, undefined, "do", undefined, { by: sam })).toBe(d.session);
    expect(d.cli.interrupts).toBe(1);
    expect((await getTodo(d.todo.id))!.restAt).toBeNull();
    expect(await payloads(d.id, "rest_compacted")).toEqual([expect.objectContaining({ how: "stopped", by: sam })]);
    d.cli.push(cliStatus(null, "failed"));
    d.cli.push(initMessage("cli-1"));
    d.cli.push(resultMessage());
    expect(await until(() => d.cli.prompts.some((p) => p.includes("pressed Revive")))).toBe(true);
    expect(d.cli.promptStreamEnded).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  it("is stopped by a person's End, which ends it as today and names them", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    await d.session.endByHand({ by: sam });
    expect(await payloads(d.id, "rest_compacted")).toEqual([expect.objectContaining({ how: "stopped", by: sam })]);
    expect((await payloads(d.id, "session_ended")).at(-1)).toMatchObject({ by: "you" });
  });

  it("holds a peer's message while it compacts, and saves it for its revive once its process ends", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    const parked = vi.spyOn(peerMessages, "deliverToParked").mockResolvedValue({ holding: [] });
    try {
      await d.session.receivePeerMessage("afk/do/AFK-9", "Landing now.");
      expect(d.cli.prompts.some((p) => p.includes("Landing now."))).toBe(false);
      expect(d.session.holdsWordsForTurnEnd()).toBe(true);
      d.cli.push(cliStatus(null, "success"));
      d.cli.push(boundary(412_000, 68_000));
      expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
      d.cli.close();
      expect(await until(() => parked.mock.calls.length === 1)).toBe(true);
      expect(parked.mock.calls[0]).toEqual(["afk/do/AFK-9", `afk/do/${d.todo.ref}`, "Landing now."]);
    } finally {
      parked.mockRestore();
    }
  });

  it("holds an answer or a met wait for its end, as for any finishing Do", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    const ran: string[] = [];
    // Answers and the platform's word go through the door, which reads this.
    expect(d.session.holdsWordsForTurnEnd()).toBe(true);
    d.session.whenTurnEnds("sitting-answers", async () => void ran.push("answer"));
    d.session.whenTurnEnds("met-wait", async () => void ran.push("met"));
    d.cli.push(cliStatus(null, "success"));
    d.cli.push(boundary(412_000, 68_000));
    d.cli.push(initMessage("cli-1"));
    d.cli.push(resultMessage());
    await new Promise((r) => setTimeout(r, 60));
    expect(ran).toEqual([]);
    d.cli.close();
    expect(await until(() => ran.length === 2)).toBe(true);
    expect(isLiveStatus(d.session.status)).toBe(false);
  });

  it("records a compaction its process took with it as failed, leaving the conversation whole", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    d.cli.close();
    expect(await until(() => d.session.status === "ended")).toBe(true);
    expect(await until(async () => (await payloads(d.id, "rest_compacted")).length === 1)).toBe(true);
    expect((await payloads(d.id, "rest_compacted"))[0]).toMatchObject({ how: "failed" });
  });
  it("compacts before a park on its stored cards", async () => {
    const d = await aDo({ parkOnSitting: true });
    await rests(d, 250_000, async () => {}, false);
    await compacting(d);
    d.cli.push(cliStatus(null, "success"));
    d.cli.push(boundary(412_000, 68_000));
    expect(await until(() => d.cli.promptStreamEnded)).toBe(true);
  });

  /* afk's park stalled or still asking runs while the Do is idle: the
     compaction comes first, and the park's end only once it has ended, so
     no session reads as compacting after it ended. */
  it.each(["stalled", "asking"] as const)("compacts before afk's park %s, and parks once it has", async (state) => {
    vi.mocked(classifyRest).mockResolvedValue({ state: state === "asking" ? "needs_you" : "stalled", line: "stopped" } as never);
    const d = await aDo();
    d.cli.push(said(250_000));
    expect(await until(async () => (await listSessionEvents(d.id)).some((e) => e.type === "sdk" && (e.payload as { type?: string }).type === "assistant"))).toBe(true);
    vi.useFakeTimers();
    try {
      d.cli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS + 1_000);
      // Still asking is nudged first, and parked at a later rest (AFK-803, AFK-3840).
      for (let i = 0; i < 4 && !d.cli.prompts.includes(COMMAND); i++) {
        d.cli.push(initMessage("cli-1"));
        d.cli.push(said(250_000));
        d.cli.push(resultMessage());
        await vi.advanceTimersByTimeAsync(100);
        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS + FINISH_HOLD_MS + 1_000);
      }
      expect(d.cli.prompts).toContain(COMMAND);
      expect(await payloads(d.id, "session_ended")).toEqual([]);
      expect(d.cli.promptStreamEnded).toBe(false);
      d.cli.push(cliStatus("compacting"));
      d.cli.push(cliStatus(null, "success"));
      d.cli.push(boundary(412_000, 68_000));
      await vi.advanceTimersByTimeAsync(50);
      expect(d.cli.promptStreamEnded).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    const types = (await listSessionEvents(d.id)).map((e) => e.type);
    expect(types.indexOf("rest_compacted")).toBeLessThan(types.indexOf("session_ended"));
    expect((await payloads(d.id, "session_ended"))[0]).toMatchObject({ by: "afk", parked: state });
  });

  /* AFK-4478's ask: a server restart adopts the runner mid-compaction. The
     adopting server knows nothing of it, so it finishes the turn it found,
     and that turn's end ends it on the rest its todo still holds (AFK-4483). */
  it("is ended at the compaction's end by a server that adopted it mid-compaction", async () => {
    const d = await aDo();
    await rests(d, 250_000, twoHours);
    await compacting(d);
    d.session.turnEnds.atRest.dispose();
    // The last server is gone: this one knows nothing of the compaction.
    live.delete(d.id);
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(target, key) {
        if (key in target) return target[key as string];
        if (key === "bind" || key === "close") return () => {};
        if (key === "forward") return (prompt: unknown) => void (q = spawned[0].fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>);
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    expect(await sessionStarts.adopt(d.id, link as never, true)).toBe(true);
    const next = spawned[0];
    const adopted = liveSessions.get(d.id)!;
    expect(await until(() => adopted.status === "running")).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(next.promptStreamEnded).toBe(false);
    next.push(cliStatus(null, "success"));
    next.push(initMessage("cli-1"));
    next.push(resultMessage());
    expect(await until(() => next.promptStreamEnded)).toBe(true);
    // It compacted once: the summary is not compacted again.
    expect(next.prompts).not.toContain(COMMAND);
    expect((await getTodo(d.todo.id))!.restAt).not.toBeNull();
  });
});
