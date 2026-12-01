import { describe, expect, it, vi } from "vitest";
import { openConnection, openStore, storeOver } from "./index";
import { stampSpendHistory } from "./spend-history";
import { openPgDb } from "./connection";
import { pgliteDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { scanGuard } from "./scan-guard";
import { makeSessions } from "./sessions";
import {
  carriedRepairs,
  carriesCounter,
  makeSpend,
  classifierLabel,
  readClassifierLabel,
  repairCarriedSpend,
  startsNewProcess,
  tokenDelta,
} from "./spend";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";
import { spendTodos } from "./session-todo";
import { dayStart } from "../board-calendar";
import { KiroConverter } from "../kiro-convert";

/**
 * The spend ledger (AFK-315, ADR 0039).
 *
 * The figures in the boundary tests are the real ones off the board's log:
 * one session's results ran 37.83 → 38.75 → 42.16 and then, after a revive,
 * 0.00 → 6.14. Summing the raw field gives $124.88 for $48.30 of work, which
 * is the mistake the whole table exists to avoid.
 */
async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("Widget");
  const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
  return { store, product, todo };
}

/** A `result` payload shaped as the CLI emits one, for the backfill's scan. */
function result(cum: number, modelUsage?: Record<string, unknown>) {
  return {
    // Deliberately *last*, as it is in many stored payloads: the scan cannot
    // rely on key order, which is why it uses json_extract and not a prefix.
    total_cost_usd: cum,
    usage: { input_tokens: 1, output_tokens: 2 },
    modelUsage: modelUsage ?? { "claude-opus-5": { outputTokens: 0, costUSD: cum } },
    type: "result",
  };
}

const init = (pid: string) => ({
  type: "system",
  subtype: "init",
  session_id: "cli-1",
  messaging_socket_path: `/tmp/cc-socks/${pid}.sock`,
});

describe("the delta rule", () => {
  it("takes the difference inside one process and the whole figure at a new one", () => {
    const a = { cumUsd: 42.16, cliProcess: "/tmp/cc-socks/1.sock" };
    expect(startsNewProcess(null, a)).toBe(true);
    expect(startsNewProcess({ cumUsd: 38.75, cliProcess: a.cliProcess }, a)).toBe(false);
    // A revive: the key changed, and the fresh process's figure is the cost.
    expect(
      startsNewProcess({ cumUsd: 42.16, cliProcess: "/tmp/cc-socks/1.sock" }, {
        cumUsd: 6.14,
        cliProcess: "/tmp/cc-socks/2.sock",
      }),
    ).toBe(true);
  });

  it("sees a revive whose first turn cost more than the whole process before it", () => {
    // The 32 rows the fallen-cum rule alone gets wrong: cum rose, but the
    // counter it rose from is a different process's.
    expect(
      startsNewProcess({ cumUsd: 2.0, cliProcess: "/tmp/cc-socks/1.sock" }, {
        cumUsd: 9.5,
        cliProcess: "/tmp/cc-socks/2.sock",
      }),
    ).toBe(true);
  });

  it("falls back to a fallen cum when the key is unknown, or unchanged", () => {
    // No key on either side — one result in the log has no init before it.
    expect(startsNewProcess({ cumUsd: 9.9, cliProcess: null }, { cumUsd: 2.7, cliProcess: null })).toBe(true);
    expect(startsNewProcess({ cumUsd: 2.7, cliProcess: null }, { cumUsd: 9.9, cliProcess: null })).toBe(false);
    // A mid-session `/clear` resets the total inside one process; only the
    // fallen cum sees that, which is why it is kept as a second trigger.
    const pid = "/tmp/cc-socks/1.sock";
    expect(startsNewProcess({ cumUsd: 9.9, cliProcess: pid }, { cumUsd: 0.4, cliProcess: pid })).toBe(true);
  });
});

describe("token deltas", () => {
  it("differences each model and counts one absent before whole", () => {
    expect(
      tokenDelta(
        {
          "claude-opus-5": {
            inputTokens: 14,
            outputTokens: 3487,
            cacheReadInputTokens: 260067,
            cacheCreationInputTokens: 29611,
          },
          "claude-haiku-4-5": { outputTokens: 500 },
        },
        {
          "claude-opus-5": {
            inputTokens: 12,
            outputTokens: 3095,
            cacheReadInputTokens: 214993,
            cacheCreationInputTokens: 27693,
          },
        },
      ),
    ).toEqual({
      inputTokens: 2,
      outputTokens: 392 + 500,
      cacheReadTokens: 45074,
      cacheCreationTokens: 1918,
    });
  });

  it("takes the whole blob at a process start, and floors a count that went back", () => {
    expect(tokenDelta({ m: { outputTokens: 1653 } }, null)).toMatchObject({ outputTokens: 1653 });
    expect(tokenDelta({ m: { outputTokens: 5 } }, { m: { outputTokens: 9 } })).toMatchObject({
      outputTokens: 0,
    });
    expect(tokenDelta(null, null)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
  });
});

describe("charging a turn", () => {
  it("stores the delta, not the cumulative figure, and writes nothing for a still turn", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    const charge = async (seq: number, cum: number, pid = "/tmp/cc-socks/1.sock") =>
      await store.recordTurnSpend({
        accountId: "default",
        sessionId: s.id,
        eventSeq: seq,
        cumUsd: cum,
        cliProcess: pid,
        modelUsage: { m: { outputTokens: cum * 100, costUSD: cum } },
      });
    expect((await charge(1, 37.83))?.costUsd).toBeCloseTo(37.83);
    expect((await charge(2, 38.75))?.costUsd).toBeCloseTo(0.92);
    expect((await charge(3, 42.16))?.costUsd).toBeCloseTo(3.41);
    // A result that moved nothing is not a row.
    expect(await charge(4, 42.16)).toBeNull();
    // The revive: a new process, so its figure is the cost in full.
    expect((await charge(5, 6.14, "/tmp/cc-socks/2.sock"))?.costUsd).toBeCloseTo(6.14);
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBeCloseTo(48.3);
    expect((await store.spendTotal({ sessionId: s.id })).rows).toBe(4);
  });

  it("charges the same stored result only once", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    const turn = { sessionId: s.id, eventSeq: 7, cumUsd: 5, cliProcess: "p", accountId: "default" };
    expect((await store.recordTurnSpend(turn))?.costUsd).toBe(5);
    expect(await store.recordTurnSpend(turn)).toBeNull();
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBe(5);
  });

  it("measures the next turn against the last turn, not against an eval it started", async () => {
    const { store, todo, product } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 1, cumUsd: 10, cliProcess: "p" });
    // AFK-320's row names the session that started the run.
    await store.recordSpend({
      source: "eval",
      costUsd: 23.66,
      sessionId: s.id,
      todoId: todo.id,
      productId: product.id,
      label: "6 cases × 2 arms",
    });
    expect((await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 2, cumUsd: 12, cliProcess: "p" }))
      ?.costUsd).toBe(2);
  });
});

describe("a Kiro session's ledger across a revive (AFK-6741)", () => {
  /** One kiro-cli process's results, as the converter makes them: each turn's credits at $0.04. */
  function kiroProcess(key: string, turns: number[], replayed: number[] = []) {
    const out: Record<string, unknown>[] = [];
    const conv = new KiroConverter({ emit: (m) => out.push(m), processKey: key, creditPrice: 0.04, cwd: "/w", mcpServers: [] });
    conv.sessionId = "sess_00000000-0000-0000-0000-000000000001";
    conv.model = "claude-opus-5.5";
    // What `session/load` replays of the history before the new turn.
    conv.replaying = true;
    for (const c of replayed) conv.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: c }] } } });
    conv.replaying = false;
    for (const c of turns) {
      conv.beginTurn();
      conv.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: c }] } } });
      conv.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", replay: true, promptTurnSummaries: [{ unit: "credit", usage: 50 }] } } });
      conv.endTurn("end_turn");
    }
    return out.filter((m) => m.type === "result").map((m) => ({ cumUsd: m.total_cost_usd as number, modelUsage: m.modelUsage as never, cliProcess: key }));
  }

  it("charges each turn's credits once, and nothing of the history a revive replays", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    const results = [...kiroProcess("kiro:first", [10, 5]), ...kiroProcess("kiro:second", [2], [10, 5])];
    const rows = [];
    for (const [i, r] of results.entries()) rows.push(await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: i + 1, ...r }));
    expect(rows.map((r) => r?.costUsd)).toEqual([expect.closeTo(0.4, 6), expect.closeTo(0.2, 6), expect.closeTo(0.08, 6)]);
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBeCloseTo(0.68);
    expect(startsNewProcess(results[1], results[2])).toBe(true);
  });
});

describe("the row cut", () => {
  it("gives one bucket per ledger row, each carrying its own id", async () => {
    const { store, todo, product } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    const a = await store.recordSpend({ source: "eval", costUsd: 5, sessionId: s.id, todoId: todo.id, productId: product.id, label: "run" });
    const b = await store.recordSpend({ source: "eval", costUsd: 7, sessionId: s.id, todoId: todo.id, productId: product.id, label: "run" });
    // The same label twice: by label they are one bucket, by row they are two.
    expect(await store.rollupSpend({ source: "eval", by: ["label"] })).toHaveLength(1);
    const rows = await store.rollupSpend({ source: "eval", by: ["row"] });
    expect(rows.map((r) => [r.rowId, r.costUsd])).toEqual([
      [b!.id, 7],
      [a!.id, 5],
    ]);
  });
});

describe("kind, derived at read time", () => {
  it("splits todos from explorations by altitude, and everything off-session is other", async () => {
    const { store, product, todo } = await board();
    const sessions = {
      todo: await store.createSession("todo", todo.id, "Do"),
      exploration: await store.createSession("product", product.id, "Explore"),
      // A codebase pass sits at product altitude and counts as an
      // exploration: three columns, as drawn.
      pass: await store.createSession("product", product.id, "Arch", "architecture"),
    };
    let seq = 0;
    for (const s of Object.values(sessions)) {
      await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: ++seq, cumUsd: 1, cliProcess: "p" });
    }
    await store.recordSpend({ source: "classifier", costUsd: 0.5, label: "rest-verdict" });
    await store.recordSpend({ source: "eval", costUsd: 3, sessionId: sessions.todo.id, todoId: todo.id });

    const byKind = Object.fromEntries(
      (await store.rollupSpend({ by: ["kind"] })).map((r) => [r.kind, r.costUsd]),
    );
    expect(byKind).toEqual({ todos: 1, explorations: 2, other: 3.5 });
  });

  it("gives a todo its sessions' turns plus the off-session rows that name it", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 1, cumUsd: 4, cliProcess: "p" });
    await store.recordSpend({ source: "eval", costUsd: 23.66, sessionId: s.id, todoId: todo.id });
    expect((await store.spendTotal({ todoId: todo.id })).costUsd).toBeCloseTo(27.66);
    // …and the eval is still *other* on the Spend screen. Two cuts of one row.
    expect(await store.rollupSpend({ todoId: todo.id, by: ["kind"] })).toEqual([
      expect.objectContaining({ kind: "other", costUsd: 23.66 }),
      expect.objectContaining({ kind: "todos", costUsd: 4 }),
    ]);
  });

  it("carries a todo session's spend to the todo's epic and product", async () => {
    const { store, product } = await board();
    const epic = await store.createEpic({ productId: product.id, title: "A group" });
    const member = await store.createTodo(product.id, "Member", BY_HUMAN);
    await store.setTodoEpic(BY_PLATFORM, member.id, epic.id);
    const s = await store.createSession("todo", member.id, "Do");
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 1, cumUsd: 9, cliProcess: "p" });
    expect((await store.spendTotal({ epicId: epic.id })).costUsd).toBe(9);
    expect((await store.spendTotal({ productId: product.id })).costUsd).toBe(9);
  });

});

describe("importing rows at once (AFK-3082)", () => {
  it("writes each row as recordSpend would, shares a row between its todos and leaves out what cost nothing", async () => {
    const { store, product, todo } = await board();
    const second = await store.createTodo(product.id, "Another thing", BY_HUMAN);
    const role = await store.createSession("product", product.id, "Ops manager", "ops_manager");
    const at = "2026-10-20T09:00:00.000Z";
    const written = await store.importSpend([
      { source: "classifier", costUsd: 0.5, productId: product.id, label: "todo kind", accountId: "default", at },
      { source: "session", costUsd: 2, sessionId: role.id, todoId: todo.id, accountId: "default", at },
      { source: "session", costUsd: 4, sessionId: role.id, shares: [todo.id, second.id], accountId: "default", at },
      { source: "session", costUsd: 0, sessionId: role.id, accountId: "default", at },
    ]);
    expect(written).toBe(3);
    expect((await store.spendTotal({ productId: product.id })).costUsd).toBeCloseTo(6.5);
    expect((await store.spendTotal({ todoId: todo.id })).costUsd).toBeCloseTo(2 + 2);
    expect((await store.spendTotal({ todoId: second.id })).costUsd).toBeCloseTo(2);
    expect((await store.listSpend({ productId: product.id })).every((r) => r.at === at && r.accountId === "default")).toBe(true);
  });
});

describe("an account's dollars by span (AFK-11001)", () => {
  it("adds each span's rows on its account as spendTotals does, a shared row once and an unstamped one by its pool", async () => {
    const store = openStore(TEST_DB);
    const a = await store.createAccount(`Ann ${Math.random()}`, `/tokens/a-${Math.random()}.json`);
    const b = await store.createAccount(`Bob ${Math.random()}`, `/tokens/b-${Math.random()}.json`);
    const client = await store.createClient(`Globex ${Math.random()}`);
    await store.setPool({ kind: "client", id: client.id }, [{ accountId: a.id }]);
    const product = await store.createProduct(`till ${Math.random()}`, { clientId: client.id });
    const todos = await Promise.all(["one", "two", "three"].map((t) => store.createTodo(product.id, t, BY_HUMAN)));
    const role = await store.createSession("product", product.id, "Ops manager", "ops_manager");
    const at = (h: number) => `2031-03-0${h}T09:00:00.000Z`;
    await store.importSpend([
      { source: "session", costUsd: 2, sessionId: role.id, todoId: todos[0].id, accountId: a.id, at: at(1) },
      { source: "session", costUsd: 4, sessionId: role.id, shares: todos.map((t) => t.id), accountId: a.id, at: at(2) },
      { source: "session", costUsd: 1.5, sessionId: role.id, accountId: b.id, at: at(1) },
      // No stamp: its product's client's pool's first account, as RESOLVED reads it.
      { source: "classifier", costUsd: 3, productId: product.id, label: "todo kind", at: at(2) },
      { source: "session", costUsd: 8, sessionId: role.id, accountId: a.id, at: at(4) },
    ]);
    const spans = [
      { from: at(1), to: at(4), accountId: a.id },
      { from: at(2), to: at(4), accountId: a.id },
      { from: at(1), to: at(4), accountId: b.id },
      { from: at(4), to: at(5), accountId: a.id },
      { from: at(5), to: at(6), accountId: b.id },
    ];
    const costs = await store.accountSpendCosts(spans);
    expect(costs.map((c) => Math.round(c * 1e9) / 1e9)).toEqual([9, 7, 1.5, 8, 0]);
    const totals = await store.spendTotals(spans);
    costs.forEach((c, i) => expect(c).toBeCloseTo(totals[i].costUsd));
    expect(await store.accountSpendCosts([])).toEqual([]);
  });
});

describe("job, derived at read time (AFK-345)", () => {
  it("carries a standing role session's own mode, and leaves an ordinary session's job null", async () => {
    const { store, product } = await board();
    const pm = await store.createSession("product", product.id, "PM wake", "product_manager");
    const explorer = await store.createSession("product", product.id, "Just looking");
    let seq = 0;
    for (const s of [pm, explorer]) {
      await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: ++seq, cumUsd: 1, cliProcess: "p" });
    }
    const byJob = Object.fromEntries((await store.rollupSpend({ by: ["job"] })).map((r) => [r.job, r.costUsd]));
    expect(byJob).toEqual({ product_manager: 1, null: 1 });
  });

  it("is null on every off-session row — a classifier or an eval names no job", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordSpend({ source: "classifier", costUsd: 0.5, label: "rest-verdict" });
    await store.recordSpend({ source: "eval", costUsd: 3, sessionId: s.id, todoId: todo.id });
    const byJob = Object.fromEntries((await store.rollupSpend({ by: ["job"] })).map((r) => [r.job, r.costUsd]));
    expect(byJob).toEqual({ null: 3.5 });
  });
});

describe("a Verify's job, by what it reviewed (AFK-1894)", () => {
  it("names a Do's Verify verify and puts it on its todo, and a plan's and a release's apart, on no todo", async () => {
    const { store, product, todo } = await board();
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const ofDo = await store.createSession("product", product.id, "Verify", "verify");
    const v = await store.createVerification({
      productId: product.id, todoId: todo.id, doSessionId: doSession.id, repoName: "w", branch: "b",
      headSha: "a".repeat(40), patchId: "p", messagesId: "m".repeat(64), round: 1, proof: "", disputes: [], rulings: [],
    });
    await store.startVerification(v.id, ofDo.id);
    const explorer = await store.createSession("product", product.id, "Exploring");
    const ofPlan = await store.createSession("product", product.id, "Verify plan", "verify");
    const pv = await store.createPlanVerification({
      productId: product.id, explorationSessionId: explorer.id, docId: "d", designId: null,
      contentKey: "k", round: 1, context: "", rulings: [],
    });
    await store.setPlanVerificationSession(pv.id, ofPlan.id);
    const ofRange = await store.createSession("product", product.id, "Verify range", "verify");
    const rr = await store.createRangeReview({
      productId: product.id, chain: "hub", target: "hub", ranges: [{ repo: "w", from: "a", to: "b", commits: 1 }], askedBy: null,
    });
    await store.startRangeReviewRow(rr.id, ofRange.id);
    let seq = 0;
    for (const [s, usd] of [[ofDo, 1], [ofPlan, 2], [ofRange, 4]] as const) {
      await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: ++seq, cumUsd: usd, cliProcess: `p${seq}` });
    }
    const byJob = Object.fromEntries((await store.rollupSpend({ by: ["job", "kind"] })).map((r) => [r.job, [r.kind, r.costUsd]]));
    expect(byJob).toEqual({ verify: ["todos", 1], verify_plan: ["explorations", 2], verify_range: ["explorations", 4] });
  });
});

describe("charging a classifier call", () => {
  it("takes the whole figure and the whole blob, one process reporting once", async () => {
    const { store, product } = await board();
    const row = (await store.recordClassifierSpend({
      accountId: "default",
      classifier: "todo-kind",
      model: "sonnet",
      productId: product.id,
      cumUsd: 0.0143,
      modelUsage: {
        "claude-sonnet-4-6": {
          inputTokens: 12,
          outputTokens: 80,
          cacheReadInputTokens: 9_000,
          cacheCreationInputTokens: 4_100,
          costUSD: 0.0143,
        },
      },
    }))!;
    // No delta to take: nothing came before it in this process and nothing
    // will come after, so `cumUsd` is the cost and the blob is the count.
    expect(row.costUsd).toBeCloseTo(0.0143);
    expect(row.outputTokens).toBe(80);
    expect(row.cacheReadTokens).toBe(9_000);
    expect(row.cacheCreationTokens).toBe(4_100);
    expect(row.label).toBe("todo-kind · sonnet");
    expect(row.productId).toBe(product.id);
  });

  it("charges the platform and never the todo, even on the todo's own product", async () => {
    const { store, product, todo } = await board();
    const doing = await store.createSession("todo", todo.id, "Do");
    await store.recordTurnSpend({ accountId: "default", sessionId: doing.id, eventSeq: 1, cumUsd: 4, cliProcess: "p" });
    await store.recordClassifierSpend({
      accountId: "default",
      classifier: "rest-verdict",
      model: "haiku",
      productId: product.id,
      cumUsd: 0.004,
    });
    // The product's week carries it…
    expect((await store.spendTotal({ productId: product.id })).costUsd).toBeCloseTo(4.004);
    // …and the todo that was resting does not.
    expect((await store.spendTotal({ todoId: todo.id })).costUsd).toBe(4);
    expect(await store.rollupSpend({ by: ["kind"] })).toEqual([
      expect.objectContaining({ kind: "todos", costUsd: 4 }),
      expect.objectContaining({ kind: "other", costUsd: 0.004 }),
    ]);
  });

  it("writes nothing for a call the CLI reported as free", async () => {
    const { store, product } = await board();
    // The SDK says a crash or startup-error result may carry zeroed values.
    expect(
      await store.recordClassifierSpend({
        accountId: "default",
        classifier: "todo-kind",
        model: "sonnet",
        productId: product.id,
        cumUsd: 0,
      }),
    ).toBeNull();
    expect((await store.spendTotal()).rows).toBe(0);
  });

  it("leaves the next turn of a session measured against its own last turn", async () => {
    const { store, product, todo } = await board();
    const doing = await store.createSession("todo", todo.id, "Do");
    await store.recordTurnSpend({ accountId: "default", sessionId: doing.id, eventSeq: 1, cumUsd: 4, cliProcess: "p" });
    await store.recordClassifierSpend({
      accountId: "default",
      classifier: "rest-verdict",
      model: "haiku",
      productId: product.id,
      cumUsd: 0.004,
    });
    await store.recordTurnSpend({ accountId: "default", sessionId: doing.id, eventSeq: 2, cumUsd: 7, cliProcess: "p" });
    // 3, not 6.996: `lastTurn` filters `source = 'session'`, and a classifier
    // row carries no session to be mistaken for one in the first place.
    expect((await store.spendTotal({ sessionId: doing.id })).costUsd).toBe(7);
  });

  it("aggregates the Other tab per classifier and per model", async () => {
    const { store, product } = await board();
    const other = await store.createProduct("Gadget");
    for (const [n, p] of [
      [3, product.id],
      [2, other.id],
    ] as const) {
      for (let i = 0; i < n; i++) {
        await store.recordClassifierSpend({
          accountId: "default",
          classifier: "rest-verdict",
          model: "haiku",
          productId: p,
          cumUsd: 0.01,
        });
      }
    }
    await store.recordClassifierSpend({
      accountId: "default",
      classifier: "todo-kind",
      model: "sonnet",
      productId: product.id,
      cumUsd: 0.02,
    });
    expect(await store.rollupSpend({ source: "classifier", by: ["label"] })).toEqual([
      expect.objectContaining({ label: "rest-verdict · haiku", costUsd: 0.05, rows: 5 }),
      expect.objectContaining({ label: "todo-kind · sonnet", costUsd: 0.02, rows: 1 }),
    ]);
    // …and one product's share of it, which is what the Spend screen cuts by.
    expect((await store.rollupSpend({ source: "classifier", productId: product.id })).at(0)?.costUsd)
      .toBeCloseTo(0.05);
  });

  it("hands the label's two halves back rather than making anyone split it", () => {
    expect(readClassifierLabel(classifierLabel("todo-kind", "sonnet"))).toEqual({
      classifier: "todo-kind",
      model: "sonnet",
    });
    // A wire id has dots and dashes in it and still comes back whole.
    expect(readClassifierLabel(classifierLabel("rest-verdict", "claude-haiku-4-5-20251001")))
      .toEqual({ classifier: "rest-verdict", model: "claude-haiku-4-5-20251001" });
    // Nothing to split, so nothing claimed. It answers for a `classifier`
    // row and makes no attempt to tell an eval's label from one of its own,
    // which is why the doc says to ask it about the right rows.
    expect(readClassifierLabel("todo-kind")).toBeNull();
    expect(readClassifierLabel(null)).toBeNull();
  });
});

describe("rollups", () => {
  it("cuts by day and kind at once, days in order and local", async () => {
    const { store, product, todo } = await board();
    const doing = await store.createSession("todo", todo.id, "Do");
    const exploring = await store.createSession("product", product.id, "Explore");
    await store.recordSpend({ source: "session", costUsd: 3, sessionId: doing.id, at: "2026-09-17T09:00:00.000Z" });
    await store.recordSpend({ source: "session", costUsd: 5, sessionId: doing.id, at: "2026-09-18T09:00:00.000Z" });
    await store.recordSpend({ source: "session", costUsd: 7, sessionId: exploring.id, at: "2026-09-18T10:00:00.000Z" });
    expect(await store.rollupSpend({ by: ["day", "kind"] })).toEqual([
      expect.objectContaining({ day: "2026-09-17", kind: "todos", costUsd: 3 }),
      expect.objectContaining({ day: "2026-09-18", kind: "explorations", costUsd: 7 }),
      expect.objectContaining({ day: "2026-09-18", kind: "todos", costUsd: 5 }),
    ]);
  });

  it("takes a half-open range, so two windows never share a row", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    const at = async (iso: string, cost: number) =>
      await store.recordSpend({ source: "session", costUsd: cost, sessionId: s.id, at: iso });
    await at("2026-09-14T20:59:59.999Z", 1);
    await at("2026-09-14T21:00:00.000Z", 2);
    await at("2026-09-21T20:59:59.999Z", 4);
    await at("2026-09-21T21:00:00.000Z", 8);
    const window = { from: "2026-09-14T21:00:00.000Z", to: "2026-09-21T21:00:00.000Z" };
    expect((await store.spendTotal(window)).costUsd).toBe(6);
  });

  it("answers a total of nothing with a zero, not with an empty list", async () => {
    const { store, todo } = await board();
    expect(await store.spendTotal({ todoId: todo.id })).toMatchObject({
      costUsd: 0,
      rows: 0,
      sessions: 0,
    });
    expect(await store.rollupSpend({ by: ["kind"] })).toEqual([]);
  });

  it("counts distinct sessions, and sums tokens beside the dollars", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordTurnSpend({
      accountId: "default",
      sessionId: s.id,
      eventSeq: 1,
      cumUsd: 1,
      cliProcess: "p",
      modelUsage: { m: { outputTokens: 100, cacheReadInputTokens: 900 } },
    });
    await store.recordTurnSpend({
      accountId: "default",
      sessionId: s.id,
      eventSeq: 2,
      cumUsd: 3,
      cliProcess: "p",
      modelUsage: { m: { outputTokens: 250, cacheReadInputTokens: 2000 } },
    });
    expect(await store.spendTotal({ sessionId: s.id })).toMatchObject({
      costUsd: 3,
      rows: 2,
      sessions: 1,
      outputTokens: 250,
      cacheReadTokens: 2000,
    });
  });

  it("lists the rows themselves, dearest first, for the Other tab", async () => {
    const { store } = await board();
    await store.recordSpend({ source: "eval", costUsd: 23.66, label: "AFK-302, 6 × 2" });
    await store.recordSpend({ source: "eval", costUsd: 2.4, label: "pilot" });
    await store.recordSpend({ source: "classifier", costUsd: 9, label: "rest-verdict" });
    expect((await store.listSpend({ source: "eval" })).map((r) => r.label)).toEqual([
      "AFK-302, 6 × 2",
      "pilot",
    ]);
  });
});

describe("the backfill", () => {
  /** Put a session and a stream of its SDK events into a store. */
  async function logged(store: ReturnType<typeof openStore>, sessionId: string, events: unknown[]) {
    for (const e of events) await store.appendSessionEvent(sessionId, "sdk", e);
  }

  it("re-derives the ledger from the log, by the same rule as the live write", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await logged(store, s.id, [
      init("100"),
      result(37.83),
      init("100"),
      result(38.75),
      init("100"),
      result(42.16),
      // A revive: a new process, and its first result starts again at zero.
      init("200"),
      result(0),
      init("200"),
      result(6.14),
    ]);
    expect(await store.backfillSpendFromLog()).toBe(4);
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBeCloseTo(48.3);
  });

  /* AFK-840: a recovered turn is priced as the live write prices it, by its
     session's account: on Bedrock a regional 4.5-or-later profile at 1.10×. */
  it("prices a recovered Bedrock turn at its regional premium", async () => {
    const store = openStore(TEST_DB);
    const account = await store.createAccount(`Bedrock ${Math.random()}`, `/tokens/b-${Math.random()}.json`, { provider: "bedrock" });
    const client = await store.createClient(`Northwind ${Math.random()}`);
    await store.setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await store.createProduct(`shop ${Math.random()}`, { clientId: client.id });
    const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
    const s = await store.createSession("todo", todo.id, "Do");
    await logged(store, s.id, [
      init("100"),
      result(3, {
        "eu.anthropic.claude-opus-5-5": { costUSD: 2 },
        "global.anthropic.claude-fable-5-1": { costUSD: 1, costBasis: "unknown" },
      }),
    ]);
    expect(await store.backfillSpendFromLog()).toBeGreaterThanOrEqual(1);
    const total = await store.spendTotal({ sessionId: s.id });
    expect(total.costUsd).toBeCloseTo(3.2, 10);
    expect(total.guessedUsd).toBeCloseTo(1, 10);
  });

  it("is idempotent — a second run, and a run beside the live write, add nothing", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    const first = await store.appendSessionEvent(s.id, "sdk", init("100"));
    const second = await store.appendSessionEvent(s.id, "sdk", result(5));
    // The live write got there first, charging the result by its own seq.
    await store.recordTurnSpend({
      accountId: "default",
      sessionId: s.id,
      eventSeq: second.seq,
      cumUsd: 5,
      cliProcess: "/tmp/cc-socks/100.sock",
    });
    expect(first.seq).toBeLessThan(second.seq);
    expect(await store.backfillSpendFromLog()).toBe(0);
    expect(await store.backfillSpendFromLog()).toBe(0);
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBe(5);
  });

  it("recovers a turn the live write lost, and leaves the rest alone", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await logged(store, s.id, [init("100"), result(5), init("100"), result(11), init("100"), result(12)]);
    // afk died between the second result and its ledger row.
    const seqs = (await store
      .listSessionEvents(s.id))
      .filter((e) => (e.payload as { type?: string }).type === "result")
      .map((e) => e.seq);
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: seqs[0], cumUsd: 5, cliProcess: "/tmp/cc-socks/100.sock" });
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: seqs[2], cumUsd: 12, cliProcess: "/tmp/cc-socks/100.sock" });
    // The live write, with the middle row missing, charged the third turn $7.
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBe(12);
    // The backfill fills the gap from the log. The over-charged row stands —
    // `event_seq` will not let it be rewritten — but nothing is lost.
    expect(await store.backfillSpendFromLog()).toBe(1);
    expect((await store.spendTotal({ sessionId: s.id })).rows).toBe(3);
  });

  it("does not let a crash result's zeroed figure become the next turn's baseline", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    // The SDK documents that a crash or startup-error result may carry zeros.
    await logged(store, s.id, [init("100"), result(10), init("100"), result(0), init("100"), result(13)]);
    await store.backfillSpendFromLog();
    // $10 then $3 — not $10 then $13.
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBe(13);
    expect((await store.spendTotal({ sessionId: s.id })).rows).toBe(2);
  });

  it("finds a result whose payload does not lead with its type", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    // `type` last, as it is in real stored payloads — a prefix match on the
    // JSON would find nothing at all here.
    await logged(store, s.id, [init("100"), { total_cost_usd: 1.25, type: "result" }]);
    await store.backfillSpendFromLog();
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBe(1.25);
  });
});

describe("one session's backfill, as a server adopts its runner (AFK-726)", () => {
  async function logged(store: ReturnType<typeof openStore>, sessionId: string, events: unknown[]) {
    for (const e of events) await store.appendSessionEvent(sessionId, "sdk", e);
  }

  it("charges a stored result with no row exactly once, however often it runs", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await logged(store, s.id, [init("100"), result(5)]);
    expect(await store.backfillSessionSpend(s.id)).toBe(1);
    expect(await store.backfillSessionSpend(s.id)).toBe(0);
    const total = await store.spendTotal({ sessionId: s.id });
    expect(total.rows).toBe(1);
    expect(total.costUsd).toBe(5);
  });

  it("picks up after the ledger's last turn, measured against it, and leaves other sessions alone", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    const other = await store.createSession("todo", todo.id, "Do");
    await logged(store, other.id, [init("300"), result(9)]);
    await logged(store, s.id, [init("100"), result(5)]);
    const [charged] = (await store.listSessionEvents(s.id))
      .filter((e) => (e.payload as { type?: string }).type === "result")
      .map((e) => e.seq);
    await store.recordTurnSpend({
      accountId: "default",
      sessionId: s.id,
      eventSeq: charged,
      cumUsd: 5,
      cliProcess: "/tmp/cc-socks/100.sock",
    });
    // Two turns while no server listened: the first in the same process, with
    // no init of its own after the charged row, then a revive.
    await logged(store, s.id, [result(8), init("200"), result(2)]);
    expect(await store.backfillSessionSpend(s.id)).toBe(2);
    const rows = await store.listSpend({ sessionId: s.id });
    expect(rows.map((r) => r.costUsd).sort((a, b) => a - b)).toEqual([2, 3, 5]);
    expect((await store.spendTotal({ sessionId: other.id })).rows).toBe(0);
    // The whole-log form agrees with what the session's own form wrote.
    expect(await store.backfillSpendFromLog()).toBe(1);
    expect((await store.spendTotal({ sessionId: s.id })).rows).toBe(3);
  });
});

describe("a revive that carries the dead process's counter (AFK-396)", () => {
  // A client Do's real figures: an Opus block carried byte-identical through a
  // revive that ran only Fable, while the Fable block grew.
  const opus = {
    inputTokens: 1200,
    outputTokens: 57928,
    cacheReadInputTokens: 4_100_000,
    cacheCreationInputTokens: 210_000,
    costUSD: 5.6731566,
  };
  const fable = (cacheRead: number, cost: number) => ({
    inputTokens: 900,
    outputTokens: 40_000,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: 300_000,
    costUSD: cost,
  });
  const dead = {
    cumUsd: 31.67,
    cliProcess: "/tmp/cc-socks/66855.sock",
    modelUsage: { opus, fable: fable(29_700_000, 26) },
  };

  it("continues the counter when a model block is carried byte-identical", () => {
    const revived = {
      cumUsd: 46.9,
      cliProcess: "/tmp/cc-socks/47881.sock",
      modelUsage: { opus: { ...opus }, fable: fable(32_000_000, 41.23) },
    };
    expect(carriesCounter(dead.modelUsage, revived.modelUsage)).toBe(true);
    expect(startsNewProcess(dead, revived)).toBe(false);
  });

  it("continues it when every figure of every earlier model is still there, grown", () => {
    const revived = {
      cumUsd: 33,
      cliProcess: "/tmp/cc-socks/47881.sock",
      modelUsage: {
        opus: { ...opus, outputTokens: 60_000, costUSD: 5.9 },
        fable: fable(29_800_000, 27.1),
      },
    };
    expect(startsNewProcess(dead, revived)).toBe(false);
  });

  it("stays a fresh start when the figure fell, whatever the blob says", () => {
    expect(
      startsNewProcess(dead, {
        cumUsd: 5.67,
        cliProcess: "/tmp/cc-socks/47881.sock",
        modelUsage: { opus },
      }),
    ).toBe(true);
  });

  it("stays fresh when the cum rose without the signature — a model gone, or a figure below", () => {
    const next = "/tmp/cc-socks/47881.sock";
    // The 41 ambiguous revives: a first turn dearer than the dead process's run.
    expect(startsNewProcess(dead, { cumUsd: 40, cliProcess: next, modelUsage: { fable: fable(1e9, 40) } })).toBe(true);
    expect(
      startsNewProcess(dead, {
        cumUsd: 40,
        cliProcess: next,
        modelUsage: { opus: { ...opus, cacheReadInputTokens: 10 }, fable: fable(1e9, 34.3) },
      }),
    ).toBe(true);
    // No blob on either side is no evidence, and changes nothing.
    expect(startsNewProcess({ cumUsd: 2, cliProcess: "a" }, { cumUsd: 9, cliProcess: "b" })).toBe(true);
  });

  it("charges the live write the delta and the token delta, not the history", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 1, ...dead });
    const row = await store.recordTurnSpend({
      accountId: "default",
      sessionId: s.id,
      eventSeq: 2,
      cumUsd: 46.9,
      cliProcess: "/tmp/cc-socks/47881.sock",
      modelUsage: { opus, fable: fable(32_000_000, 41.23) },
    });
    expect(row?.costUsd).toBeCloseTo(15.23);
    expect(row?.cacheReadTokens).toBe(2_300_000);
    expect(row?.outputTokens).toBe(0);
  });

  it("is the backfill's rule too", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    for (const e of [
      init("66855"),
      result(31.67, dead.modelUsage),
      init("47881"),
      result(46.9, { opus, fable: fable(32_000_000, 41.23) }),
    ])
      await store.appendSessionEvent(s.id, "sdk", e);
    expect(await store.backfillSpendFromLog()).toBe(2);
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBeCloseTo(46.9);
  });
});

describe("the repair of rows booked before the carry rule (AFK-396)", () => {
  /** The spend ledger's own modules on one connection, to book rows the old way. */
  async function onDisk() {
    const raw = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
    const sessions = makeSessions(raw, makeIdentity(raw));
    const spend = makeSpend(raw);
    const store = { createSession: sessions.createSession, spendTotal: spend.spendTotal };
    await raw.prepare("INSERT INTO products (id, name, slug) VALUES ('w', 'Widget', 'widget')").run();
    await raw.prepare("INSERT INTO todos (id, ref, product_id, title) VALUES ('t', 'TODO-1', 'w', 'A thing')").run();
    const todo = { id: "t" };
    const book = raw.prepare(`
      INSERT INTO spend (at, source, session_id, cost_usd, cum_usd, cli_process,
                         input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                         cum_model_usage, event_seq)
      VALUES (@at, 'session', @session, @cost, @cum, @proc, 0, @out, 0, 0, @blob, @seq)
    `);
    /** A row as the old rule booked it: `out` charged, `cumOut` in the blob. */
    const old = (
      session: string,
      seq: number,
      cost: number,
      cum: number,
      proc: string,
      out: number,
      cumOut = out,
    ) =>
      book.run({
        at: "2026-09-23T12:00:00.000Z",
        session,
        cost,
        cum,
        proc,
        out,
        blob: JSON.stringify({ m: { outputTokens: cumOut, costUSD: cum } }),
        seq,
      });
    return { store, raw, todo, old, done: () => {} };
  }

  it("re-charges a carried row from the row before it, and leaves fresh rows alone", async () => {
    const { store, raw, todo, old, done } = await onDisk();
    const s = await store.createSession("todo", todo.id, "Do");
    await old(s.id, 1, 10, 10, "p1", 100); // first process: fresh
    await old(s.id, 2, 2, 12, "p1", 20, 120); // same process: delta
    await old(s.id, 3, 5, 5, "p2", 50); // revive that fell: fresh
    // Under the old rule a changed key was always fresh, so this was booked whole.
    await old(s.id, 4, 9, 9, "p3", 90); // revive that carried p2's counter
    expect((await carriedRepairs(raw)).map((r) => [r.eventSeq, r.wasUsd, r.costUsd, r.outputTokens])).toEqual([
      [4, 9, 4, 40],
    ]);
    await repairCarriedSpend(raw);
    expect((await store.spendTotal({ sessionId: s.id })).costUsd).toBeCloseTo(21);
    expect((await store.spendTotal({ sessionId: s.id })).outputTokens).toBe(210);
    // Idempotent: nothing left to change, and a second run changes nothing.
    expect(await carriedRepairs(raw)).toEqual([]);
    expect(await repairCarriedSpend(raw)).toEqual([]);
    done();
  });

  it("removes a carried row that moved nothing, which the live write never stores", async () => {
    const { store, raw, todo, old, done } = await onDisk();
    const s = await store.createSession("todo", todo.id, "Do");
    await old(s.id, 1, 10, 10, "p1", 100);
    await old(s.id, 2, 10, 10, "p2", 100); // a revive carried the counter and spent nothing
    await old(s.id, 3, 13, 13, "p3", 130); // …and the next carried it again
    const repairs = await repairCarriedSpend(raw);
    expect(repairs.map((r) => [r.eventSeq, r.costUsd])).toEqual([
      [2, 0],
      [3, 3],
    ]);
    expect(await store.spendTotal({ sessionId: s.id })).toMatchObject({ costUsd: 13, rows: 2 });
    done();
  });
});


/* AFK-1945: a manager's turn is spent on the todo it served. */
describe("a turn's subject", () => {
  type Store = ReturnType<typeof openStore>;
  /** A role, an exploration or a Do on `product`, and two todos to serve. */
  async function served() {
    const { store, product, todo } = await board();
    const second = await store.createTodo(product.id, "Another thing", BY_HUMAN);
    const role = await store.createSession("product", product.id, "Ops manager", "ops_manager");
    return { store, product, todo, second, role };
  }
  /** Log `events` on the session, then its turn's `result`, and charge it live. */
  async function turn(store: Store, sessionId: string, events: [string, unknown][], cum: number, origin?: unknown) {
    for (const [type, payload] of events) await store.appendSessionEvent(sessionId, type, payload);
    const r = await store.appendSessionEvent(sessionId, "sdk", { ...result(cum), ...(origin ? { origin } : {}) });
    return await store.recordTurnSpend({ accountId: "default", sessionId, eventSeq: r.seq, cumUsd: cum, cliProcess: "p", origin });
  }
  const routed = (ref: string): [string, unknown] => ["questions_routed", { todo: ref, questions: ["Which?"] }];
  const usdOf = async (store: Store, todoId: string) => (await store.spendTotal({ todoId })).costUsd;

  it("writes a role's turn woken by a routed batch, a Do's message or a readiness list against what it served", async () => {
    const { store, todo, second, role } = await served();
    // A routed batch: the turn is the todo's, kind todos.
    expect((await turn(store, role.id, [routed(todo.ref)], 4))?.todoId).toBe(todo.id);
    // A Do's message, named by the result's origin.
    expect((await turn(store, role.id, [], 6, { kind: "peer", from: "uds:x", name: `p/do/${second.ref}` }))?.todoId).toBe(second.id);
    // A readiness list of two: equal shares, the row on neither alone.
    const shared = await turn(store, role.id, [["readiness_asked", { todos: [todo.ref, second.ref] }]], 10);
    expect(shared?.todoId).toBeNull();
    expect(await usdOf(store, todo.id)).toBeCloseTo(4 + 2);
    expect(await usdOf(store, second.id)).toBeCloseTo(2 + 2);
    // The shares add back to the row: the session's whole cost, by todo.
    const byTodo = await store.rollupSpend({ sessionId: role.id, by: ["todo"] });
    expect(byTodo.reduce((n, b) => n + b.costUsd, 0)).toBeCloseTo(10);
    expect((await store.spendTotal({ sessionId: role.id })).rows).toBe(3);
    expect(await store.rollupSpend({ sessionId: role.id, by: ["kind"] })).toEqual([expect.objectContaining({ kind: "todos" })]);
  });

  it("shares a turn two routed batches reached, where noteStarter keeps only one", async () => {
    const { store, todo, second, role } = await served();
    await turn(store, role.id, [routed(todo.ref), routed(second.ref)], 8);
    expect(await usdOf(store, todo.id)).toBeCloseTo(4);
    expect(await usdOf(store, second.id)).toBeCloseTo(4);
  });

  it("reads only what came since the turn charged before it", async () => {
    const { store, todo, role } = await served();
    await turn(store, role.id, [routed(todo.ref)], 3);
    // The next turn woke for nothing a todo names.
    expect((await turn(store, role.id, [], 5))?.todoId).toBeNull();
    expect(await usdOf(store, todo.id)).toBeCloseTo(3);
  });

  it("writes a turn a person typed into against none, and a wake's own prompt as the platform's", async () => {
    const { store, todo, role } = await served();
    expect((await turn(store, role.id, [routed(todo.ref), ["user_input", { text: "Stop" }]], 3))?.todoId).toBeNull();
    const wake: [string, unknown] = ["user_input", { text: "Check readiness", wake: true }];
    expect((await turn(store, role.id, [["readiness_asked", { todos: [todo.ref] }], wake], 5))?.todoId).toBe(todo.id);
  });

  it("never stamps a Do, a ref naming a session, or another client's todo", async () => {
    const { store, product, todo, second, role } = await served();
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    const msg = { kind: "peer", name: `p/do/${second.ref}` };
    expect((await turn(store, doSession.id, [], 2, msg))?.todoId).toBeNull();
    expect(await usdOf(store, todo.id)).toBeCloseTo(2);
    expect(await usdOf(store, second.id)).toBe(0);
    const exploration = await store.createSession("product", product.id, "Explore");
    expect((await turn(store, role.id, [["peer_message_revived", { session: exploration.id, todo: undefined }]], 1))?.todoId).toBeNull();
    const elsewhere = await store.createClient(`Elsewhere ${Math.random()}`);
    const theirs = await store.createTodo((await store.createProduct(`theirs ${Math.random()}`, { clientId: elsewhere.id })).id, "Theirs", BY_HUMAN);
    expect((await turn(store, role.id, [routed(theirs.ref)], 2))?.todoId).toBeNull();
  });

  it("lands a routed turn the adoption backfill charges on its todo", async () => {
    const { store, todo, second, role } = await served();
    await store.appendSessionEvent(role.id, "sdk", init("100"));
    await store.appendSessionEvent(role.id, "questions_routed", { todo: todo.ref, questions: ["Which?"] });
    await store.appendSessionEvent(role.id, "sdk", result(3));
    await store.appendSessionEvent(role.id, "readiness_asked", { todos: [todo.ref, second.ref] });
    await store.appendSessionEvent(role.id, "sdk", result(7));
    expect(await store.backfillSessionSpend(role.id, "default")).toBe(2);
    expect(await usdOf(store, todo.id)).toBeCloseTo(3 + 2);
    expect(await usdOf(store, second.id)).toBeCloseTo(2);
  });

  it("reads one figure for a todo in pace, the projection, Spend and an epic's", async () => {
    const { store, product, todo, role } = await served();
    const epic = await store.createEpic({ productId: product.id, title: "An epic" });
    await store.setTodoEpic(BY_PLATFORM, todo.id, epic.id);
    const doSession = await store.createSession("todo", todo.id, "Do", "do");
    await store.recordSpend({ source: "session", costUsd: 5, sessionId: doSession.id });
    expect((await turn(store, role.id, [routed(todo.ref)], 3))?.todoId).toBe(todo.id);
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    const later = new Date(Date.now() + 60_000).toISOString();
    const week = new Date(Date.now() - 86_400_000).toISOString();

    expect(await usdOf(store, todo.id)).toBeCloseTo(8);
    expect((await store.spendTotal({ epicId: epic.id })).costUsd).toBeCloseTo(8);
    const byTodo = await store.rollupSpend({ productId: product.id, by: ["todo"] });
    expect(byTodo.find((b) => b.todoId === todo.id)?.costUsd).toBeCloseTo(8);
    const [pace] = await store.paceSpend([product.id], week, week, week);
    expect(pace.weekUsd).toBeCloseTo(8);
    const record = (await store.projectionRecords([product.id], later)).get(product.id)!;
    const done = record.done.find((d) => d.ref === todo.ref)!;
    const answers = record.filerAnswers.find((f) => f.ref === todo.ref)!;
    expect(done.doUsd + answers.usd).toBeCloseTo(8);
  });

  it("stamps a seeded history through the same function, once", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`History ${Math.random()}`);
    const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
    const second = await store.createTodo(product.id, "Another thing", BY_HUMAN);
    const role = await store.createSession("product", product.id, "Tech lead", "tech_lead");
    await turn(store, role.id, [routed(todo.ref)], 3);
    await turn(store, role.id, [routed(todo.ref), routed(second.ref)], 7);
    await turn(store, role.id, [["user_input", { text: "Typed" }]], 8);
    // As a store charged them before its writers stamped.
    const ids = `(SELECT id FROM spend WHERE session_id = '${role.id}')`;
    await conn.db.prepare(`DELETE FROM spend_shares WHERE spend_id IN ${ids}`).run();
    await conn.db.prepare(`UPDATE spend SET todo_id = NULL WHERE id IN ${ids}`).run();
    expect(await usdOf(store, todo.id)).toBe(0);

    expect(await stampSpendHistory(await conn.db.driver)).toBeGreaterThanOrEqual(2);
    expect(await usdOf(store, todo.id)).toBeCloseTo(3 + 2);
    expect(await usdOf(store, second.id)).toBeCloseTo(2);
    // The typed turn stays on no todo, and a second run changes nothing.
    expect((await store.rollupSpend({ sessionId: role.id, by: ["todo"] })).find((b) => b.todoId === null)?.costUsd).toBeCloseTo(1);
    await stampSpendHistory(await conn.db.driver);
    expect(await usdOf(store, todo.id)).toBeCloseTo(5);
  });
});

describe("the seam's cost (AFK-2940)", () => {
  interface PlanNode {
    "Relation Name"?: string;
    "Actual Loops"?: number;
    Plans?: PlanNode[];
  }
  /** How many times the plan reached `table`: each scan of it, once per loop. */
  const reaches = (node: PlanNode, table: string): number =>
    (node["Relation Name"] === table ? (node["Actual Loops"] ?? 0) : 0) +
    (node.Plans ?? []).reduce((n, p) => n + reaches(p, table), 0);

  it("reaches spend_shares once a row, as the pace's week of rows reads it", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`Seam ${Math.random()}`);
    const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
    const second = await store.createTodo(product.id, "Another thing", BY_HUMAN);
    const role = await store.createSession("product", product.id, "Ops manager", "ops_manager");
    const driver = await conn.db.driver;
    // A week as the board has it: mostly classifier calls on no session, and a turn shared by two todos.
    await driver.query(
      `INSERT INTO spend (at, source, product_id, cost_usd) SELECT now(), 'classifier', $1, 0.01 FROM generate_series(1, 300)`,
      [product.id],
    );
    const [{ id }] = (await driver.query(
      `INSERT INTO spend (at, source, session_id, product_id, cost_usd) VALUES (now(), 'session', $1, $2, 2) RETURNING id`,
      [role.id, product.id],
    )).rows as { id: string }[];
    await driver.query(`INSERT INTO spend_shares (spend_id, todo_id, share) VALUES ($1, $2, 0.5), ($1, $3, 0.5)`, [id, todo.id, second.id]);
    await driver.query("ANALYZE spend_shares", []);

    const read = `FROM spend sp LEFT JOIN sessions ss ON ss.id = sp.session_id
      CROSS JOIN LATERAL ${spendTodos("sp", "ss")} x WHERE sp.product_id = '${product.id}'`;
    const [{ n, usd }] = (await driver.query(`SELECT count(DISTINCT sp.id)::int AS n, sum(sp.cost_usd * x.share) AS usd ${read}`, [])).rows as {
      n: number;
      usd: number;
    }[];
    expect(n).toBe(301);
    expect(usd).toBeCloseTo(5);
    const [row] = (await driver.query(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT count(*) ${read}`, [])).rows;
    const plan = row["QUERY PLAN"];
    const root = (Array.isArray(plan) ? plan[0] : JSON.parse(String(plan))[0]).Plan as PlanNode;
    // Its own shares, probed by key, and the unshared rows' question asked once, not again for every row.
    expect(reaches(root, "spend_shares")).toBeLessThanOrEqual(n + 1);
  });
});

interface PlanNode {
  "Relation Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: PlanNode[];
}
/** The rows the plan read of `table`: those each scan kept and those its filter removed, once per loop. */
const rowsOf = (node: PlanNode, table: string): number =>
  (node["Relation Name"] === table
    ? ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Index Recheck"] ?? 0)) *
      (node["Actual Loops"] ?? 1)
    : 0) + (node.Plans ?? []).reduce((n, p) => n + rowsOf(p, table), 0);

/** The rows of `spend` the one statement `call` makes reads, as its own plan says. */
async function spendRowsRead(conn: ReturnType<typeof openConnection>, call: () => Promise<unknown>): Promise<number> {
  const driver = await conn.db.driver;
  const seen: { text: string; params: unknown[] }[] = [];
  const query = driver.query.bind(driver);
  const spy = vi.spyOn(driver, "query").mockImplementation(async (text, params) => {
    if (/\bFROM spend sp\b/.test(text)) seen.push({ text, params });
    return await query(text, params);
  });
  try {
    await call();
  } finally {
    spy.mockRestore();
  }
  expect(seen).toHaveLength(1);
  // At a test's size the planner may scan the whole table whatever the filter, where the board takes an index.
  const plan = await driver.begin(async (tx) => {
    await tx.query("SET LOCAL enable_seqscan = off", []);
    return (await tx.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${seen[0].text}`, seen[0].params)).rows[0]["QUERY PLAN"];
  });
  return rowsOf((Array.isArray(plan) ? plan[0] : JSON.parse(String(plan))[0]).Plan as PlanNode, "spend");
}

describe("a list of sessions' spend (AFK-2961)", () => {
  /**
   * A product whose role lists the same three sessions, two turns each, and
   * `history` turns besides: on its other sessions, a Do's on its todo, and a
   * classifier's on the product.
   */
  async function product(conn: ReturnType<typeof openConnection>, history: number) {
    const store = storeOver(conn);
    const p = await store.createProduct(`Listed ${Math.random()}`);
    const todo = await store.createTodo(p.id, "A thing", BY_HUMAN);
    const listed = [];
    for (let i = 0; i < 3; i++) listed.push((await store.createSession("product", p.id, `Wake ${i}`, "tech_lead")).id);
    const older = (await store.createSession("product", p.id, "Older wake", "tech_lead")).id;
    const doer = (await store.createSession("todo", todo.id, "Do", "do")).id;
    const driver = await conn.db.driver;
    await driver.query(
      `INSERT INTO spend (at, source, session_id, cost_usd) SELECT now(), 'session', s, 1 FROM json_array_elements_text($1::json) s, generate_series(1, 2)`,
      [JSON.stringify(listed)],
    );
    await driver.query(
      `INSERT INTO spend (at, source, session_id, cost_usd)
         SELECT now() - interval '1 day' * g, 'session', CASE WHEN g % 2 = 0 THEN $1 ELSE $2 END, 1 FROM generate_series(1, $3::int) g`,
      [older, doer, history],
    );
    await driver.query(
      `INSERT INTO spend (at, source, product_id, cost_usd) SELECT now(), 'classifier', $1, 0.01 FROM generate_series(1, $2::int)`,
      [p.id, history],
    );
    return { store, p, listed };
  }

  it("reads the rows of the sessions it lists, whatever the product's history", async () => {
    const conn = openConnection(TEST_DB);
    const small = await product(conn, 20);
    const large = await product(conn, 200);
    const priced = (b: typeof small) => () =>
      b.store.rollupSpend({ productId: b.p.id, sessionIds: b.listed, by: ["session"], source: "session" });

    for (const b of [small, large])
      expect((await priced(b)()).map((r) => [r.sessionId, r.costUsd, r.rows]).sort()).toEqual(b.listed.map((s) => [s, 2, 2]).sort());
    const read = await spendRowsRead(conn, priced(small));
    expect(read).toBe(6);
    expect(await spendRowsRead(conn, priced(large))).toBe(read);
    // Without the list, the product's whole history is read: what the role's tab read before.
    const whole = (b: typeof small) => () => b.store.rollupSpend({ productId: b.p.id, by: ["session"], source: "session" });
    expect(await spendRowsRead(conn, whole(large))).toBeGreaterThan(await spendRowsRead(conn, whole(small)));
  });

  it("keeps a listed session's row spent on another product's todo out, as the product's set did", async () => {
    const conn = openConnection(TEST_DB);
    const { store, p, listed } = await product(conn, 2);
    const elsewhere = await store.createProduct(`Elsewhere ${Math.random()}`);
    const theirs = await store.createTodo(elsewhere.id, "Their thing", BY_HUMAN);
    await store.recordSpend({ source: "session", costUsd: 40, sessionId: listed[0], todoId: theirs.id });
    const query = { productId: p.id, by: ["session"] as const, source: "session" as const };

    const listedOnly = await store.rollupSpend({ ...query, by: [...query.by], sessionIds: listed });
    expect(listedOnly.find((r) => r.sessionId === listed[0])?.costUsd).toBe(2);
    const whole = await store.rollupSpend({ ...query, by: [...query.by] });
    expect(listedOnly).toEqual(whole.filter((r) => listed.includes(r.sessionId as string)));
  });

  it("reads no row for an empty list", async () => {
    const conn = openConnection(TEST_DB);
    const { store, p } = await product(conn, 5);
    expect(await store.rollupSpend({ productId: p.id, sessionIds: [], by: ["session"] })).toEqual([]);
    expect(await spendRowsRead(conn, () => store.rollupSpend({ productId: p.id, sessionIds: [], by: ["session"] }))).toBe(0);
  });
});

describe("a product's spend over a window (AFK-3224)", () => {
  const DAY = 86_400_000;

  /**
   * A product with the same day's spend as any other made here, and
   * `history` days of turns before it, on its role's session and a Do's on
   * its todo.
   */
  async function product(conn: ReturnType<typeof openConnection>, history: number) {
    const store = storeOver(conn);
    const p = await store.createProduct(`Windowed ${Math.random()}`);
    const todo = await store.createTodo(p.id, "A thing", BY_HUMAN);
    const role = (await store.createSession("product", p.id, "Wake", "tech_lead")).id;
    const doer = (await store.createSession("todo", todo.id, "Do", "do")).id;
    const driver = await conn.db.driver;
    await driver.query(
      `INSERT INTO spend (at, source, session_id, cost_usd) SELECT now(), 'session', s, 1 FROM json_array_elements_text($1::json) s, generate_series(1, 2)`,
      [JSON.stringify([role, doer])],
    );
    await driver.query(
      `INSERT INTO spend (at, source, session_id, cost_usd)
         SELECT now() - interval '1 day' * g, 'session', CASE WHEN g % 2 = 0 THEN $1 ELSE $2 END, 1 FROM generate_series(1, $3::int) g`,
      [role, doer, history],
    );
    return { store, p };
  }

  it("reads the same rows over a day for a product with ten times the history", async () => {
    const conn = openConnection(TEST_DB);
    const small = await product(conn, 20);
    const large = await product(conn, 200);
    const today = (b: typeof small) => () =>
      b.store.rollupSpend({ productId: b.p.id, from: dayStart(new Date()).toISOString(), by: ["job"], source: "session" });

    for (const b of [small, large])
      expect((await today(b)()).map((r) => [r.job ?? "none", r.costUsd, r.rows]).sort()).toEqual([["none", 2, 2], ["tech_lead", 2, 2]]);
    const read = await spendRowsRead(conn, today(small));
    expect(await spendRowsRead(conn, today(large))).toBe(read);
    // With no window, the product's set is read, and grows with its history.
    const whole = (b: typeof small) => () => b.store.rollupSpend({ productId: b.p.id, by: ["job"], source: "session" });
    expect(await spendRowsRead(conn, whole(large))).toBeGreaterThan(await spendRowsRead(conn, whole(small)));
  });

  it("answers over a day, a week and all time as the ledger resolves it, on every path to a product", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const driver = await conn.db.driver;
    const p = await store.createProduct(`Paths ${Math.random()}`);
    const q = await store.createProduct(`Elsewhere ${Math.random()}`);
    const todo = await store.createTodo(p.id, "A thing", BY_HUMAN);
    const second = await store.createTodo(p.id, "Another thing", BY_HUMAN);
    const theirs = await store.createTodo(q.id, "Their thing", BY_HUMAN);
    const role = await store.createSession("product", p.id, "Wake", "tech_lead");
    const theirRole = await store.createSession("product", q.id, "Their wake", "tech_lead");
    const doer = await store.createSession("todo", todo.id, "Do", "do");
    const verify = await store.createSession("product", p.id, "Verify", "verify");
    const v = await store.createVerification({
      productId: p.id, todoId: todo.id, doSessionId: doer.id, repoName: "w", branch: "b",
      headSha: "a".repeat(40), patchId: "p", messagesId: "m".repeat(64), round: 1, proof: "", disputes: [], rulings: [],
    });
    await store.startVerification(v.id, verify.id);
    const shared = async (at: string, sessionId: string, onto: string[], usd: number) => {
      const row = await store.recordSpend({ source: "session", sessionId, costUsd: usd, at });
      for (const todoId of onto)
        await driver.query("INSERT INTO spend_shares (spend_id, todo_id, share) VALUES ($1, $2, $3)", [row!.id, todoId, 1 / onto.length]);
      return row!;
    };

    const now = Date.now();
    const kept = new Map<number, number>();
    const dropped: number[] = [];
    // Today, three days back and twenty: in a day, a week and all time; in a week and all time; in all time only.
    for (const [ago, inWindows] of [[0, 3], [3 * DAY, 2], [20 * DAY, 1]] as const) {
      const at = new Date(now - ago).toISOString();
      const keep = [
        await store.recordSpend({ source: "classifier", productId: p.id, costUsd: 1, at }),
        await store.recordSpend({ source: "eval", todoId: todo.id, costUsd: 2, at }),
        await shared(at, theirRole.id, [todo.id], 4),
        // One line a todo, in the order of the todos' ids, wherever the plan found them.
        await shared(at, theirRole.id, [todo.id, second.id], 512),
        await store.recordSpend({ source: "session", sessionId: doer.id, costUsd: 8, at }),
        await store.recordSpend({ source: "session", sessionId: role.id, costUsd: 16, at }),
        await store.recordSpend({ source: "session", sessionId: verify.id, costUsd: 32, at }),
      ];
      for (const r of keep) kept.set(r!.id, inWindows);
      dropped.push(
        (await store.recordSpend({ source: "session", sessionId: role.id, productId: q.id, costUsd: 64, at }))!.id,
        (await shared(at, role.id, [theirs.id], 128)).id,
        (await store.recordSpend({ source: "session", sessionId: doer.id, todoId: theirs.id, costUsd: 256, at }))!.id,
      );
    }

    const cuts = ["day", "kind", "source", "label", "product", "todo", "epic", "session", "row", "job"] as const;
    for (const [from, windows] of [
      [dayStart(new Date(now)).toISOString(), 3],
      [new Date(now - 7 * DAY).toISOString(), 2],
      [undefined, 1],
    ] as const) {
      const window = from ? { from } : {};
      const lines = await store.spendLines({ productId: p.id, ...window });
      expect(lines).toEqual((await store.spendLines(window)).filter((l) => l.productId === p.id));
      expect([...new Set(lines.map((l) => l.rowId))].sort()).toEqual([...kept].filter(([, w]) => w >= windows).map(([id]) => id).sort());
      expect(lines.some((l) => dropped.includes(l.rowId))).toBe(false);
      expect(await store.rollupSpend({ productId: p.id, ...window, by: [...cuts] })).toEqual(
        (await store.rollupSpend({ ...window, by: [...cuts] })).filter((r) => r.productId === p.id),
      );
      expect(lines.reduce((n, l) => n + l.costUsd, 0)).toBe((await store.spendTotal({ productId: p.id, ...window })).costUsd);
    }
  });
});

/* AFK-3558: an account's first row, where the Spend screen's stepper starts. */
describe("firstSpendAt at an account", () => {
  it("is the account's first stamped row, or an unstamped row before it that its product's pool resolves to the account", async () => {
    const store = openStore(TEST_DB);
    const n = Math.random().toString(36).slice(2);
    const mine = await store.createAccount(`Mine ${n}`, `/tokens/mine-${n}`);
    const theirs = await store.createAccount(`Theirs ${n}`, `/tokens/theirs-${n}`);
    const client = await store.createClient(`Pooled ${n}`);
    await store.setPool({ kind: "client", id: client.id }, [{ accountId: mine.id }]);
    const product = await store.createProduct(`pooled ${n}`, { clientId: client.id });
    expect(await store.firstSpendAt({ accountId: mine.id })).toBeNull();
    // Another account's rows first, which the walk passes over.
    await store.recordSpend({ source: "eval", accountId: theirs.id, costUsd: 1, at: "2025-01-01T12:00:00.000Z" });
    await store.recordSpend({ source: "eval", accountId: mine.id, costUsd: 1, at: "2025-01-05T12:00:00.000Z" });
    await store.recordSpend({ source: "eval", accountId: mine.id, costUsd: 1, at: "2025-01-06T12:00:00.000Z" });
    expect(await store.firstSpendAt({ accountId: mine.id })).toBe("2025-01-05T12:00:00.000Z");
    expect(await store.firstSpendAt({ accountId: theirs.id })).toBe("2025-01-01T12:00:00.000Z");
    // An unstamped row on the product, before the first stamped one: its client's pool makes it this account's.
    await store.recordSpend({ source: "eval", productId: product.id, costUsd: 1, at: "2025-01-03T12:00:00.000Z" });
    expect(await store.firstSpendAt({ accountId: mine.id })).toBe("2025-01-03T12:00:00.000Z");
    expect(await store.firstSpendAt({ accountId: theirs.id })).toBe("2025-01-01T12:00:00.000Z");
    // The general read, narrowed by a source every row has, agrees.
    expect(await store.firstSpendAt({ accountId: mine.id, source: "eval" })).toBe("2025-01-03T12:00:00.000Z");
  });
});
