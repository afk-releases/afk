import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createProduct } from "./store/bound/products";
import { appendRunnerDelivery, appendSessionEvent, createSession, listSessionEvents, runnerOf, sessionWithRunnerToken, setRunnerSeq, setSessionRunner } from "./store/bound/sessions";
import { serve } from "./docs-mcp";
import { answerRpc, STALE_SCHEMA, toolSet } from "./mcp-rpc";
import { cellStartReading, resetStartWatchForTests, startAsked, startHelloed, watchFirstTurn } from "./cells/start-watch";
import { authorise, hashToken, linkFor, liveLink, prepareRunner, PULL_SILENT_MS, RUNNER_WATCH, RunnerLink, setAdopter, splitOptions, takeOver, wirePodHello, type PodHello } from "./runner-link";
import { notePodPages } from "./screens";
import { offerPodSockets } from "./simulators";
import { handedMcp, PROTOCOL_HEADER, RUNNER_PROTOCOL } from "./runner-protocol";
import { runnerRoute } from "./runner-routes";
import { defTool, type HarnessTool } from "./harness-tool";
import { putBackLostCalls, takeLostCalls } from "./lost-calls";
import { requestNote, withRequestNote } from "./request-note";

/**
 * The server's end of a session's runner (AFK-659). The runner's half of the
 * wire is `runner-channel.ts`, held to this end through the routes in
 * `runner-channel.test.ts` (AFK-1094); this is the half that decides what a
 * session sees: what crosses to the runner, the outbox
 * applied once and in order, a tool call kept under its id, and who may
 * speak for a session.
 */

async function session() {
  const product = await createProduct(`Runner ${Math.random()}`);
  return await createSession("product", product.id, "a runner check");
}

// What `session-wire.ts` sets at boot (AFK-5217): the simulators and the screens themselves.
const realPodHello: PodHello = { offerSockets: offerPodSockets, notePages: notePodPages };
wirePodHello(realPodHello);

function counter(): { tool: HarnessTool; runs: () => number } {
  let n = 0;
  const tool = defTool("bump", "Counts its calls.", {}, async () => `run ${++n}`);
  return { tool, runs: () => n };
}

describe("splitOptions", () => {
  it("keeps the callbacks here and sends the rest as JSON", async () => {
    const { tool } = counter();
    const guard = async () => ({ continue: true });
    const hold = async () => ({ continue: true });
    const split = splitOptions({
      cwd: "/tmp/x",
      canUseTool: async () => ({ behavior: "allow", updatedInput: {} }),
      spawnClaudeCodeProcess: () => {
        throw new Error("never called");
      },
      mcpServers: {
        harness: await serve([tool], "harness"),
        playwright: { type: "stdio", command: "npx", args: ["@playwright/mcp"] },
      },
      hooks: {
        PreToolUse: [
          { matcher: "^Bash$", hooks: [guard] },
          { matcher: "^Bash$", hooks: [hold], timeout: 60 },
        ],
      },
    });

    expect(split.options).toEqual({
      cwd: "/tmp/x",
      mcpServers: { playwright: { type: "stdio", command: "npx", args: ["@playwright/mcp"] } },
    });
    expect(split.hooks).toEqual([
      { event: "PreToolUse", matcher: "^Bash$", keys: ["PreToolUse|^Bash$|0|0"] },
      { event: "PreToolUse", matcher: "^Bash$", timeout: 60, keys: ["PreToolUse|^Bash$|1|0"] },
    ]);
    expect(split.callbacks.hooks.get("PreToolUse|^Bash$|1|0")).toBe(hold);
    expect([...split.callbacks.mcp.keys()]).toEqual(["harness"]);
    expect(split.callbacks.canUseTool).toBeTypeOf("function");
  });
});

describe("a boot for a session that reaches afk's tools as a shell command (AFK-7507)", () => {
  async function boot(unhanded?: string[]) {
    const row = await session();
    const { tool } = counter();
    const { boot } = await prepareRunner(
      { sessionId: row.id, prompt: (async function* () {})(), options: { mcpServers: { harness: await serve([tool], "harness") } }, env: {}, unhanded },
      "http://127.0.0.1:9",
    );
    return boot;
  }

  it("serves harness on the runner's loopback and hands the CLI none of it", async () => {
    const b = await boot(["harness"]);
    expect(b.mcp).toEqual(["harness"]);
    expect(b.unhanded).toEqual(["harness"]);
    expect(handedMcp(b)).toEqual([]);
  });

  it("hands every server where nothing is held back, as a runner from before it reads any boot", async () => {
    const b = await boot();
    expect(b).not.toHaveProperty("unhanded");
    expect(handedMcp(b)).toEqual(["harness"]);
    // A boot names only a server it serves.
    expect((await boot(["docs"])).unhanded).toEqual([]);
  });
});

describe("RunnerLink's outbox", () => {
  it("applies each entry once, in order, and acknowledges only what the session has taken", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("t"));
    const link = new RunnerLink(row.id, "t", 0);
    const it = link[Symbol.asyncIterator]();

    const acked = link.deliver([
      { seq: 1, message: { type: "a" } },
      { seq: 2, message: { type: "b" } },
    ]);
    let settled = false;
    void acked.then(() => (settled = true));

    expect((await it.next()).value).toEqual({ type: "a" });
    expect((await it.next()).value).toEqual({ type: "b" });
    await Promise.resolve();
    expect(settled).toBe(false);

    // The same batch again, after a gap, and the next entry: only the new one is taken.
    const again = link.deliver([
      { seq: 2, message: { type: "b" } },
      { seq: 3, message: { type: "c" } },
    ]);
    expect((await it.next()).value).toEqual({ type: "c" });
    expect(await acked).toBe(2);

    const ended = link.deliver([{ seq: 4, end: {} }]);
    expect((await it.next()).done).toBe(true);
    // Each batch is acknowledged once all of it is taken: the second through
    // its own last entry at least, the end through itself.
    expect(await again).toBeGreaterThanOrEqual(3);
    expect(await ended).toBe(4);
    expect(await runnerOf(row.id)).toBeNull();
  });

  it("throws the runner's error where its stream ended on one, with what it reaped", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("t"));
    const link = new RunnerLink(row.id, "t", 0);
    const it = link[Symbol.asyncIterator]();
    void link.deliver([{ seq: 1, end: { error: "the CLI died", reaped: ["sleep (pid 1)"] } }]);
    await expect(it.next()).rejects.toThrow("the CLI died");
    expect(link.reaped).toEqual(["sleep (pid 1)"]);
    expect(link.died).toBe(false);
  });

  it("takes a runner stopped by a signal, or a pod its cell says went, as lost (AFK-2624)", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("t"));
    const stopped = new RunnerLink(row.id, "t", 0);
    const it = stopped[Symbol.asyncIterator]();
    void stopped.deliver([{ seq: 1, end: { error: "its runner was stopped by a signal", stopped: "SIGTERM" } }]);
    await expect(it.next()).rejects.toThrow("its runner was stopped by a signal");
    expect(stopped.died).toBe(true);

    await setSessionRunner(row.id, hashToken("u"));
    const moved = new RunnerLink(row.id, "u", 0);
    const it2 = moved[Symbol.asyncIterator]();
    moved.lose("its pod went: evicted for memory");
    moved.lose("said twice");
    await expect(it2.next()).rejects.toThrow("its pod went: evicted for memory");
    expect(moved.died).toBe(true);
  });
});

/**
 * AFK-726. A delivery is stored as it arrives, its events and `runner_seq`
 * in one statement, so the ack is the store: a server that dies after it
 * has acked what it stored, and its resend is taken once.
 */
describe("RunnerLink's deliveries", () => {
  it("are not taken twice by a server that died between storing them and answering", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("t"));
    const first = new RunnerLink(row.id, "t", 0);
    const it1 = first[Symbol.asyncIterator]();
    void first.deliver([
      { seq: 1, message: { type: "a" } },
      { seq: 2, message: { type: "b" } },
    ]);
    expect((await it1.next()).value).toEqual({ type: "a" });
    // Stored, and the server goes before its answer reaches the runner.
    await first.retire();
    await setSessionRunner(row.id, hashToken("t"));
    await setRunnerSeq(row.id, 2);

    // The next server's link starts from where the store says, and even one
    // that started behind it would be told by the store what was applied.
    const behind = new RunnerLink(row.id, "t", 0);
    const it2 = behind[Symbol.asyncIterator]();
    const acked = behind.deliver([
      { seq: 1, message: { type: "a" } },
      { seq: 2, message: { type: "b" } },
      { seq: 3, message: { type: "c" } },
    ]);
    expect((await it2.next()).value).toEqual({ type: "c" });
    void it2.next();
    expect(await acked).toBe(3);
    const sdk = (await listSessionEvents(row.id)).filter((e) => e.type === "sdk");
    expect(sdk.map((e) => e.payload)).toEqual([{ type: "a" }, { type: "b" }, { type: "c" }]);
    expect((await runnerOf(row.id))!.seq).toBe(3);
    await behind.retire();
  });

  it("hand each message over with the event it was stored as", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("t"));
    const link = new RunnerLink(row.id, "t", 0);
    const it = link[Symbol.asyncIterator]();
    void link.deliver([{ seq: 1, message: { type: "a" } }]);
    expect((await it.next()).value).toEqual({ type: "a" });
    const [event] = await listSessionEvents(row.id);
    expect(link.takenEvent).toEqual({ ...event, createdAt: link.takenEvent!.createdAt });
    await link.retire();
  });

  it("store the next turn only once the session has taken the last one's result", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("t"));
    const link = new RunnerLink(row.id, "t", 0);
    const it = link[Symbol.asyncIterator]();
    const acked = link.deliver([
      { seq: 1, message: { type: "assistant" } },
      { seq: 2, message: { type: "result" } },
      { seq: 3, message: { type: "system" } },
    ]);
    expect((await it.next()).value).toEqual({ type: "assistant" });
    expect((await it.next()).value).toEqual({ type: "result" });
    // The turn's end, as the session writes it, before the next turn is stored.
    await appendSessionEvent(row.id, "status", { status: "idle" });
    expect((await listSessionEvents(row.id)).map((e) => e.type)).toEqual(["sdk", "sdk", "status"]);
    expect((await it.next()).value).toEqual({ type: "system" });
    void it.next();
    expect(await acked).toBe(3);
    expect((await listSessionEvents(row.id)).map((e) => e.type)).toEqual(["sdk", "sdk", "status", "sdk"]);
    await link.retire();
  });
});

/**
 * AFK-817. During the store's outage at 09:44 on 12 Oct a delivery failed to
 * store, and the link had already counted it in hand: the runner's resend was
 * skipped as a duplicate and waited for an ack that never came, so nothing
 * that session's runner sent was stored again until afk restarted.
 */
describe("RunnerLink through a store outage", () => {
  it("takes a delivery sent again after its store failed, and everything after it", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("t"));
    const link = new RunnerLink(row.id, "t", 0);
    const it = link[Symbol.asyncIterator]();
    void link.deliver([{ seq: 1, message: { type: "a" } }]);
    expect((await it.next()).value).toEqual({ type: "a" });

    let down = true;
    const store = async (d: { seq: number; message: unknown }[], hash: string) => {
      if (down) throw new Error("Connection terminated unexpectedly");
      return await appendRunnerDelivery(row.id, hash, d);
    };
    link.onDeliver = store as never;
    await expect(link.deliver([{ seq: 2, message: { type: "b" } }])).rejects.toThrow("Connection terminated");

    // The store is back, and the runner sends what it still holds, one
    // batch at a time: the resend has to be answered before anything after it.
    down = false;
    const resent = link.deliver([{ seq: 2, message: { type: "b" } }]);
    expect((await it.next()).value).toEqual({ type: "b" });
    const after = link.deliver([{ seq: 3, message: { type: "c" } }]);
    expect((await it.next()).value).toEqual({ type: "c" });
    expect(await resent).toBeGreaterThanOrEqual(2);
    void it.next();
    expect(await after).toBe(3);
    const sdk = (await listSessionEvents(row.id)).filter((e) => e.type === "sdk");
    expect(sdk.map((e) => e.payload)).toEqual([{ type: "a" }, { type: "b" }, { type: "c" }]);
    await link.retire();
  });
});

/**
 * AFK-711. A board put back to an older copy holds a lower `runner_seq` than
 * its runners were acked to, and they have dropped what lies between. The
 * link moves past what can never come, and says so, rather than wait for it.
 */
describe("RunnerLink adopted behind its runner", () => {
  async function adoptedAt(seq: number) {
    const row = await session();
    await setSessionRunner(row.id, hashToken("tok"));
    await setRunnerSeq(row.id, seq);
    setAdopter(async () => true);
    const hello = { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 7, busy: false };
    const link = (await linkFor(row.id, "tok", hello))!;
    return { row, link, it: link[Symbol.asyncIterator]() };
  }

  it("takes the runner's next entries and records the ones it no longer holds", async () => {
    // The board says 2; the runner was acked to 5 and holds only 6 on.
    const { row, link, it } = await adoptedAt(2);
    const acked = link.deliver([
      { seq: 6, message: { type: "f" } },
      { seq: 7, message: { type: "g" } },
    ]);
    expect((await it.next()).value).toEqual({ type: "f" });
    expect((await it.next()).value).toEqual({ type: "g" });
    void it.next();
    expect(await acked).toBe(7);
    expect((await runnerOf(row.id))!.seq).toBe(7);
    const gaps = (await listSessionEvents(row.id)).filter((e) => e.type === "runner_gap");
    expect(gaps.map((e) => e.payload)).toEqual([{ from: 3, to: 5 }]);
    await link.retire();
  });

  it("takes a resend from where the board stands, skipping nothing", async () => {
    // A restart mid-batch: the runner still holds 3 on, and resends from there.
    const { row, link, it } = await adoptedAt(4);
    const acked = link.deliver([
      { seq: 3, message: { type: "c" } },
      { seq: 4, message: { type: "d" } },
      { seq: 5, message: { type: "e" } },
    ]);
    expect((await it.next()).value).toEqual({ type: "e" });
    void it.next();
    expect(await acked).toBe(5);
    expect((await listSessionEvents(row.id)).filter((e) => e.type === "runner_gap")).toEqual([]);
    await link.retire();
  });
});

describe("RunnerLink's calls", () => {
  it("runs a tool call once, and answers its retry from what it kept", async () => {
    const row = await session();
    const { tool, runs } = counter();
    const link = new RunnerLink(row.id, "t", 0);
    link.bind(splitOptions({ mcpServers: { harness: await serve([tool], "harness") } }).callbacks);
    const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "bump", arguments: {} } };

    const first = await link.mcp("harness", call, "call-1");
    const retry = await link.mcp("harness", call, "call-1");
    const fresh = await link.mcp("harness", call, "call-2");

    expect(retry).toEqual(first);
    expect(runs()).toBe(2);
    expect(fresh).toMatchObject({ result: { content: [{ type: "text", text: "run 2" }] } });
  });

  it("runs a call once when it is sent again while the first is still running (AFK-654)", async () => {
    const row = await session();
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = defTool("slow", "Waits, then counts.", {}, async () => {
      await gate;
      return `run ${++n}`;
    });
    const link = new RunnerLink(row.id, "t", 0);
    link.bind(splitOptions({ mcpServers: { harness: await serve([slow], "harness") } }).callbacks);
    const call = { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "slow", arguments: {} } };

    const first = link.mcp("harness", call, "call-slow");
    const resend = link.mcp("harness", call, "call-slow");
    await new Promise((r) => setTimeout(r, 10));
    release();
    expect(await resend).toEqual(await first);
    expect(n).toBe(1);
  });

  it("lets a hook this server no longer has go, and answers one it has", async () => {
    const row = await session();
    const link = new RunnerLink(row.id, "t", 0);
    const deny = async () => ({ continue: true, hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const } });
    link.bind(splitOptions({ hooks: { PreToolUse: [{ matcher: "^Edit$", hooks: [deny] }] } }).callbacks);

    expect(await link.call({ id: "1", kind: "hook", key: "PreToolUse|^Gone$|0|0", input: {} })).toEqual({ continue: true });
    expect(await link.call({ id: "2", kind: "hook", key: "PreToolUse|^Edit$|0|0", input: {} })).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });
});

/**
 * AFK-14080: a tool call is held from its start until a request for it
 * returns its answer to a runner still asking, so what a lost life never had
 * answered is what its revive takes, once.
 */
describe("what a lost runner's calls came to (AFK-14080)", () => {
  async function slowLink() {
    const row = await session();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = defTool("slow", "Waits, then answers.", {}, async () => {
      await gate;
      return "done";
    });
    const link = new RunnerLink(row.id, "t", 0);
    link.bind(splitOptions({ mcpServers: { harness: await serve([slow], "harness") } }).callbacks);
    const call = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "slow", arguments: {} } };
    const ask = (signal: AbortSignal) => link.mcp("harness", call, "call-1", { asking: signal });
    return { id: row.id, link, release, ask };
  }
  const nothing = () => {};
  const finished = (id: string) => takeLostCalls(id, nothing).finished.map((c) => c.name);

  it("holds nothing of a call whose answer reached a runner still asking", async () => {
    const { id, link, release, ask } = await slowLink();
    const answered = ask(new AbortController().signal);
    release();
    await answered;
    link.lose("gone");
    expect(takeLostCalls(id, nothing)).toEqual({ finished: [], running: [], askAgain: [] });
  });

  it("holds nothing of a call a door cut and the runner sent again", async () => {
    const { id, link, release, ask } = await slowLink();
    const cut = new AbortController();
    const first = ask(cut.signal);
    cut.abort();
    const resend = ask(new AbortController().signal);
    release();
    await Promise.all([first, resend]);
    link.lose("gone");
    expect(takeLostCalls(id, nothing)).toEqual({ finished: [], running: [], askAgain: [] });
  });

  it("gives a revive the answer of a call its gone life never had, once, and nothing while the life is live", async () => {
    const { id, link, release, ask } = await slowLink();
    const lost = new AbortController();
    const answered = ask(lost.signal);
    lost.abort();
    release();
    await answered;
    expect(finished(id)).toEqual([]);
    link.lose("gone");
    const taken = takeLostCalls(id, nothing);
    expect(taken).toMatchObject({ finished: [{ name: "mcp__harness__slow", parked: false, answer: { result: { content: [{ text: "done" }] } } }], running: [] });
    expect(finished(id)).toEqual([]);
    putBackLostCalls(id, taken.finished);
    expect(finished(id)).toEqual(["mcp__harness__slow"]);
  });

  it("tells a call still running at the revive once it finishes, and holds nothing after", async () => {
    const { id, link, release, ask } = await slowLink();
    const lost = new AbortController();
    const answered = ask(lost.signal);
    lost.abort();
    await new Promise((r) => setTimeout(r, 10));
    link.lose("gone");
    const told: unknown[] = [];
    expect(takeLostCalls(id, (c) => told.push(c))).toEqual({ finished: [], running: ["mcp__harness__slow"], askAgain: [] });
    release();
    await answered;
    expect(told).toMatchObject([{ name: "mcp__harness__slow", parked: false }]);
    expect(takeLostCalls(id, nothing)).toEqual({ finished: [], running: [], askAgain: [] });
  });

  // AFK-14816: a lost ask_questions is taken to be made again, with the questions its call asked.
  it("gives a revive a lost ask_questions to make again, with its questions, and never tells it", async () => {
    const row = await session();
    const never = defTool("ask_questions", "Never answers.", { questions: z.array(z.unknown()) }, async () => await new Promise<string>(() => {}));
    const link = new RunnerLink(row.id, "t", 0);
    link.bind(splitOptions({ mcpServers: { harness: await serve([never], "harness") } }).callbacks);
    const call = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ask_questions", arguments: { questions: [{ question: "Columns?" }] } } };
    void link.mcp("harness", call, "call-1", { asking: new AbortController().signal });
    await new Promise((r) => setTimeout(r, 10));
    link.lose("gone");
    const told: unknown[] = [];
    expect(takeLostCalls(row.id, (c) => told.push(c))).toEqual({ finished: [], running: [], askAgain: [{ name: "mcp__harness__ask_questions", asked: ["Columns?"] }] });
    expect(takeLostCalls(row.id, nothing).askAgain).toEqual([]);
    expect(told).toEqual([]);
  });

  it("tells a late answer outside the request that asked for it", async () => {
    const { id, link, release, ask } = await slowLink();
    const lost = new AbortController();
    const answered = withRequestNote({ id: "the-lost-request", statements: 0, bytes: null }, () => ask(lost.signal));
    lost.abort();
    await new Promise((r) => setTimeout(r, 10));
    link.lose("gone");
    const notes: unknown[] = [];
    takeLostCalls(id, () => notes.push(requestNote()));
    release();
    await answered;
    expect(notes).toEqual([undefined]);
  });

  it("forgets what a life the hub closed had out", async () => {
    const { id, link, release, ask } = await slowLink();
    const lost = new AbortController();
    const answered = ask(lost.signal);
    lost.abort();
    release();
    await answered;
    link.close(0);
    await link.over;
    expect(takeLostCalls(id, nothing)).toEqual({ finished: [], running: [], askAgain: [] });
  });
});

describe("who speaks for a session", () => {
  function request(token: string) {
    return new Request("http://x", { headers: { authorization: `Bearer ${token}` } });
  }

  it("answers only the token minted for the session's current runner", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("current"));
    expect(await authorise(request("current"), row.id)).toBe("current");
    expect(await authorise(request("earlier"), row.id)).toBeNull();
    await setSessionRunner(row.id, null);
    expect(await authorise(request("current"), row.id)).toBeNull();
  });

  it("adopts a runner nobody here knows, once", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("tok"));
    const adopted: string[] = [];
    setAdopter(async (id) => {
      adopted.push(id);
      return true;
    });
    const hello = { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: true };
    const link = await linkFor(row.id, "tok", hello);
    expect(await linkFor(row.id, "tok", hello)).toBe(link);
    expect(adopted).toEqual([row.id]);
    expect(await runnerOf(row.id)).toMatchObject({ pid: process.pid, port: 1 });
    await link!.retire();
  });

  it("adopts once when two hellos overlap (AFK-654)", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("tok"));
    const adopted: string[] = [];
    setAdopter(async (id) => {
      adopted.push(id);
      await new Promise((r) => setTimeout(r, 10));
      return true;
    });
    const hello = { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: true };
    const [a, b] = await Promise.all([linkFor(row.id, "tok", hello), linkFor(row.id, "tok", hello)]);
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(adopted).toEqual([row.id]);
    await a!.retire();
  });

  it("sends away a runner whose session cannot be adopted", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("tok"));
    setAdopter(async () => false);
    expect(await linkFor(row.id, "tok")).toBeNull();
    expect(await runnerOf(row.id)).toBeNull();
  });

});

/**
 * AFK-819. A start over a link that had not retired stored the new runner's
 * hash and then retired the old link, which cleared it: the runner's own
 * routes still answered from the live link, but afk's remote and every
 * other reader of the store refused its token.
 */
describe("a runner taking a session over", () => {
  function request(token: string) {
    return new Request("http://x", { headers: { authorization: `Bearer ${token}` } });
  }
  /** A live link for the session, as a server holds one, whose runner is nowhere this test could signal. */
  async function liveRunner(sessionId: string, token: string) {
    await setSessionRunner(sessionId, hashToken(token));
    setAdopter(async () => true);
    const hello = { protocol: RUNNER_PROTOCOL, pid: 2 ** 22 + 1, cliPid: null, port: 1, seq: 0, busy: false };
    return (await linkFor(sessionId, token, hello))!;
  }

  it("keeps the new runner's hash when it replaces a link that has not retired", async () => {
    const row = await session();
    const old = await liveRunner(row.id, "old");
    const fresh = await takeOver(row.id, "new");
    expect(liveLink(row.id)).toBe(fresh);
    expect((await runnerOf(row.id))?.tokenHash).toBe(hashToken("new"));
    expect(await sessionWithRunnerToken(hashToken("new"))).toBe(row.id);
    // The old link's stream ending late changes nothing.
    await old.retire();
    expect((await runnerOf(row.id))?.tokenHash).toBe(hashToken("new"));
    expect(await authorise(request("old"), row.id)).toBeNull();
    await fresh.retire();
    expect(await runnerOf(row.id)).toBeNull();
  });

  it("ended by hand and started again at once, accepts the new runner's push and its last memory sync", async () => {
    const row = await session();
    const old = await liveRunner(row.id, "old");
    // Ended by hand: the runner is asked to close, and its stream is never read again.
    old.close(20);
    const fresh = await takeOver(row.id, "new");
    // afk's remote takes a push by the stored hash.
    expect(await sessionWithRunnerToken(hashToken("new"))).toBe(row.id);
    // The closed link's grace runs out, retiring it a second time: still a no-op.
    await new Promise((r) => setTimeout(r, 50));
    expect(await sessionWithRunnerToken(hashToken("new"))).toBe(row.id);
    // The memory sync, from the runner itself, while its link is live.
    expect(await authorise(request("new"), row.id)).toBe("new");
    await fresh.retire();
  });

  it("retires a closed link whose stream never ends", async () => {
    const row = await session();
    const old = await liveRunner(row.id, "old");
    old.close(20);
    expect(liveLink(row.id)).toBe(old);
    await new Promise((r) => setTimeout(r, 50));
    expect(liveLink(row.id)).toBeUndefined();
    expect(await runnerOf(row.id)).toBeNull();
  });

  it("adopts the runner holding the stored token past a stale link", async () => {
    const row = await session();
    const stale = await liveRunner(row.id, "old");
    await setSessionRunner(row.id, hashToken("new"));
    const hello = { protocol: RUNNER_PROTOCOL, pid: 2 ** 22 + 1, cliPid: null, port: 1, seq: 0, busy: false };
    const adopted = await linkFor(row.id, "new", hello);
    expect(adopted).not.toBeNull();
    expect(adopted).not.toBe(stale);
    expect((await runnerOf(row.id))?.tokenHash).toBe(hashToken("new"));
    await adopted!.retire();
  });
});

/**
 * AFK-658. A restarted server adopts a runner only from its hello, the one
 * request that says whether a turn is under way. Adopted from the outbox or a
 * call, a Do mid-Bash-call came back idle.
 */
describe("adopting from the hello", () => {
  function routed(token: string) {
    return new Request("http://x", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL) },
    });
  }

  it("asks a runner nobody here knows to say hello first, and adopts it from the hello as busy", async () => {
    const row = await session();
    await setSessionRunner(row.id, hashToken("tok"));
    const adopted: boolean[] = [];
    setAdopter(async (_id, _link, busy) => {
      adopted.push(busy);
      return true;
    });
    const ok = async () => new Response("{}");
    const early = await runnerRoute(routed("tok"), row.id, ok);
    expect(early.status).toBe(409);
    expect(adopted).toEqual([]);

    const hello = { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: true };
    expect((await runnerRoute(routed("tok"), row.id, ok, hello)).status).toBe(200);
    expect(adopted).toEqual([true]);
    // Once adopted, the outbox and calls go straight through.
    expect((await runnerRoute(routed("tok"), row.id, ok)).status).toBe(200);
    await (await linkFor(row.id, "tok"))!.retire();
  });
});

describe("a session's tool lists, by version (AFK-783)", () => {
  const land = (shape: Parameters<typeof defTool>[2]) => defTool("land", "Lands a branch.", shape, async () => "landed");

  it("names each server's version once bound, and none before", async () => {
    const row = await session();
    const link = new RunnerLink(row.id, "t", 0);
    expect(link.toolVersions()).toBeUndefined();
    link.bind(splitOptions({ mcpServers: { harness: await serve([land({ repo: z.string() })], "harness") } }).callbacks);
    expect(link.toolVersions()).toEqual({ harness: expect.stringMatching(/^[0-9a-f]{16}$/) });
  });

  it("moves the version when a tool's input changes, and only then", () => {
    const before = toolSet("harness", [land({ repo: z.string() })]);
    const same = toolSet("harness", [land({ repo: z.string() })]);
    const after = toolSet("harness", [land({ repo: z.string(), what: z.string().optional() })]);
    expect(same.version).toBe(before.version);
    expect(after.version).not.toBe(before.version);
  });

  it("refuses a call in the wrong shape with the tool's input schema as served now", async () => {
    const set = toolSet("harness", [land({ repo: z.string(), paths: z.array(z.string()) })]);
    const answer = (await answerRpc(set, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "land", arguments: { repo: "afk", paths: '["a.ts"]' } },
    })) as { error: { code: number; message: string } };
    expect(answer.error.code).toBe(-32602);
    expect(answer.error.message).toContain(STALE_SCHEMA);
    expect(answer.error.message.endsWith(JSON.stringify(set.listed[0].inputSchema))).toBe(true);
  });

  it("declares listChanged, without which Claude Code ignores tools/list_changed", async () => {
    const answer = await answerRpc(toolSet("harness", []), {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(answer).toMatchObject({ result: { capabilities: { tools: { listChanged: true } } } });
  });
});

describe("a runner in a pod (AFK-639)", () => {
  const pod = { protocol: RUNNER_PROTOCOL, pid: 7, cliPid: 8, port: 41000, seq: 0, busy: false, pull: true };

  it("is never dialled: what the server asks waits in its inbox, and its answer comes on the next poll", async () => {
    const row = await session();
    const link = await takeOver(row.id, "t");
    await link.heard(pod);
    expect(link.pull).toBe(true);
    // Stored as port 0, which is what says "pulling" to a server that adopts it.
    expect((await runnerOf(row.id))?.port).toBe(0);
    const model = link.setModel("opus");
    const [item] = await link.poll(0, [], 1_000);
    expect(item).toMatchObject({ route: "/control", body: { method: "setModel", args: ["opus"] } });
    let settled = false;
    void model.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    expect(await link.poll(item.seq, [{ id: item.id, reply: {} }], 0)).toEqual([]);
    await model;
    await link.retire();
  });

  it("is still handed what a new server asks after that server restarted, though it polls with the last number the old one gave (AFK-638)", async () => {
    const row = await session();
    // The new server's clock reads what the old one's did at its link's
    // making: a clock that stood still or stepped back (AFK-6639).
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const before = await takeOver(row.id, "t");
      await before.heard(pod);
      const first = before.setModel("opus");
      const [old] = await before.poll(0, [], 1_000);
      await before.poll(old.seq, [{ id: old.id, reply: {} }], 0);
      await first;
      // The hub restarts: a new link, the runner's poll still saying how far it got with the last.
      const after = new RunnerLink(row.id, "t", 0);
      await after.heard(pod);
      const second = after.setModel("sonnet");
      const [item] = await after.poll(old.seq, [], 1_000);
      expect(item).toMatchObject({ route: "/control", body: { method: "setModel", args: ["sonnet"] } });
      expect(item.seq).toBeGreaterThan(old.seq);
      await after.poll(item.seq, [{ id: item.id, reply: {} }], 0);
      await second;
      await before.retire();
      await after.retire();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("renumbers nothing it has handed when the runner polls with a number it gave, so nothing is handed twice (AFK-6639)", async () => {
    const row = await session();
    const link = await takeOver(row.id, "t");
    await link.heard(pod);
    const first = link.setModel("opus");
    const second = link.setModel("sonnet");
    const handed = await link.poll(0, [], 1_000);
    expect(handed).toHaveLength(2);
    const seqs = handed.map((i) => i.seq);
    // Its answer to the first lost on the way: it polls again with the first's number.
    await link.poll(seqs[0], [{ id: handed[0].id, reply: {} }], 0);
    await first;
    const again = await link.poll(seqs[0], [], 0);
    expect(again).toEqual([handed[1]]);
    expect(again[0].seq).toBe(seqs[1]);
    await link.poll(seqs[1], [{ id: handed[1].id, reply: {} }], 0);
    await second;
    expect(await link.poll(seqs[1], [], 0)).toEqual([]);
    await link.retire();
  });

  it("asks the wire to offer its leases' sockets once, and to note its pages at every hello that lists them (AFK-5217)", async () => {
    const offered: string[] = [];
    const noted: [string, unknown][] = [];
    wirePodHello({ offerSockets: async (id) => void offered.push(id), notePages: (id, pages) => void noted.push([id, pages]) });
    try {
      const row = await session();
      const link = await takeOver(row.id, "t");
      await link.heard({ ...pod, pages: [] });
      await link.heard({ ...pod, pages: null });
      await link.heard(pod);
      await new Promise((r) => setTimeout(r, 10));
      expect(offered).toEqual([row.id]);
      expect(noted).toEqual([[row.id, []], [row.id, null]]);
      await link.retire();
    } finally {
      wirePodHello(realPodHello);
    }
  });

  it("is told the simulator sockets to offer only while it holds a lease, and its answer says they are open (AFK-965)", async () => {
    const row = await session();
    const link = await takeOver(row.id, "t");
    await link.heard(pod);
    // No lease: nothing for it to open.
    await new Promise((r) => setTimeout(r, 50));
    expect(await link.poll(0, [], 0)).toEqual([]);
    const offered = link.offerSockets(["/tmp/idb/afk-s1.sock", "/tmp/idb/afkl-l1.sock"]);
    const [item] = await link.poll(0, [], 1_000);
    expect(item).toMatchObject({ route: "/sockets", body: { sockets: ["/tmp/idb/afk-s1.sock", "/tmp/idb/afkl-l1.sock"] } });
    let open = false;
    void offered.then(() => (open = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(open).toBe(false);
    await link.poll(item.seq, [{ id: item.id, reply: {} }], 0);
    await offered;
    await link.retire();
  });

  it("hands an item again where the answer to a poll was lost, until the runner says it has it", async () => {
    const row = await session();
    const link = await takeOver(row.id, "t");
    await link.heard(pod);
    void link.forward(
      (async function* () {
        yield { type: "user", message: { role: "user", content: "hi" }, parent_tool_use_id: null, session_id: "" } as never;
      })(),
    );
    const first = await link.poll(0, [], 1_000);
    expect(first).toHaveLength(1);
    // That answer never reached the runner: it polls again from where it was.
    expect(await link.poll(0, [], 0)).toEqual(first);
    expect(await link.poll(first[0].seq, [{ id: first[0].id, reply: {} }], 0)).toEqual([]);
    await link.retire();
  });

  it("holds a poll while nothing waits, and lets it go when something does", async () => {
    const row = await session();
    const link = await takeOver(row.id, "t");
    await link.heard(pod);
    const held = link.poll(0, [], 5_000);
    void link.interrupt().catch(() => {});
    const items = await held;
    expect(items.map((i) => i.route)).toEqual(["/control"]);
    await link.retire();
  });

  it("refuses what it was asked once the runner has gone", async () => {
    const row = await session();
    const link = await takeOver(row.id, "t");
    await link.heard(pod);
    const asked = link.supportedModels();
    await link.retire();
    await expect(asked).rejects.toThrow(/its runner has gone/);
  });

  it("is handed a session's file on its inbox, and its answer names the path (AFK-3581)", async () => {
    const row = await session();
    const link = await takeOver(row.id, "t");
    await link.heard(pod);
    const put = link.putFile("kubeconfig", "apiVersion: v1\n");
    const [item] = await link.poll(0, [], 1_000);
    expect(item).toMatchObject({ route: "/file", body: { name: "kubeconfig", content: "apiVersion: v1\n" } });
    await link.poll(item.seq, [{ id: item.id, reply: { path: "/afk-secrets/files/kubeconfig" } }], 0);
    expect(await put).toEqual({ path: "/afk-secrets/files/kubeconfig" });
    await link.retire();
    // Gone, it is handed nothing more.
    expect(await link.putFile("kubeconfig", null)).toEqual({ error: "its runner is not a pod's" });
  });

  it("is a session's alone: another session's token is refused at its inbox (AFK-3581)", async () => {
    const mine = await session();
    const theirs = await session();
    await setSessionRunner(mine.id, hashToken("mine"));
    await setSessionRunner(theirs.id, hashToken("theirs"));
    const link = await takeOver(theirs.id, "theirs");
    await link.heard(pod);
    const request = new Request("http://x", {
      method: "POST",
      headers: { authorization: "Bearer mine", [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL) },
    });
    let handled = false;
    const answer = await runnerRoute(request, theirs.id, async () => {
      handled = true;
      return new Response("{}");
    });
    expect(answer.status).toBe(401);
    expect(handled).toBe(false);
    await link.retire();
  });
});

/**
 * AFK-4627. A pod's runner that said hello and then went before its first
 * turn fails its cell's start, by whichever way it went; one the hub asked
 * to close does not.
 */
describe("a pod's runner gone between its hello and its first turn", () => {
  const pod = { protocol: RUNNER_PROTOCOL, pid: 7, cliPid: 8, port: 41000, seq: 0, busy: false, pull: true };

  /** A helloed pod runner, its start watched in cell-x, and the session reading its stream. */
  async function started() {
    const row = await session();
    const link = await takeOver(row.id, `t-${row.id}`);
    await link.heard(pod);
    resetStartWatchForTests();
    startAsked("cell-x", "acme", row.id);
    startHelloed(row.id);
    const watched = watchFirstTurn("cell-x", "acme", row.id, link);
    const read = link[Symbol.asyncIterator]().next().then(
      () => null,
      (e: Error) => e.message,
    );
    return { link, watched, read };
  }

  it("fails its cell's start when its runner goes unheard for 90 s", async () => {
    const was = RUNNER_WATCH.ms;
    RUNNER_WATCH.ms = 10;
    const { link, watched, read } = await started();
    RUNNER_WATCH.ms = was;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + PULL_SILENT_MS + 1_000);
    try {
      expect(await read).toBe("its runner died");
      expect(await link.over).toEqual({ closed: false });
      await watched;
      expect(cellStartReading("cell-x", now + PULL_SILENT_MS + 1_000).failures).toBe(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("fails its cell's start when its cell says its pod went", async () => {
    const { link, watched, read } = await started();
    link.lose("its pod went: OOM-killed at its 4.5 GiB limit");
    expect(await read).toBe("its pod went: OOM-killed at its 4.5 GiB limit");
    await watched;
    expect(cellStartReading("cell-x").failures).toBe(1);
  });

  it("fails its cell's start when its CLI exits and the runner ends its stream", async () => {
    const { link, watched, read } = await started();
    void link.deliver([{ seq: 1, end: { error: "Claude Code process exited with code 1" } }]);
    expect(await read).toBe("Claude Code process exited with code 1");
    await watched;
    expect(cellStartReading("cell-x").failures).toBe(1);
  });

  it("counts nothing where the hub asked it to close, as a person's End does", async () => {
    const { link, watched } = await started();
    link.close(20);
    expect(await link.over).toEqual({ closed: true });
    await watched;
    expect(cellStartReading("cell-x").failures).toBe(0);
  });
});
