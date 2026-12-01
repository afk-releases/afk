/**
 * A session's pod posting a low reading of its account's windows (AFK-6151).
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 *
 * The pod's own code holds the runner's token, so it can post any
 * `rate_limit_event` it likes through the outbox. The cell gateway reads the
 * same windows off the model's own response headers, outside the pod; while
 * it has, a pod's reading of either is dropped, so the pool's pick, the meter
 * guard and the week's stop read the gateway's figures.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import { BY_HUMAN } from "@/lib/domain/todos";
import { limitReadingsOf, readGatewayRequest } from "@/lib/gateway/log";
import { pickFrom } from "@/lib/account-pick";
import { guardReadings } from "@/lib/meter-guard";
import { readPools } from "@/lib/pool-read";
import { latestReading, recordGatewayLimitReadings } from "@/lib/store/bound/limit-readings";
import { createProduct } from "@/lib/store/bound/products";
import { createSession, getSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { initMessage, resultMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";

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

/** One metered model request as a cell's agent ships its line, with the week its headers gave. */
function gatewayLine(account: string, session: string, utilization: number, resetsAt: number, fiveHours?: { utilization: number; resetsAt: number }) {
  return readGatewayRequest("cell1", "afk-gateway-x", {
    ref: randomBytes(16).toString("hex"),
    at: new Date(Date.now() - 30_000).toISOString(),
    layer: "model-in",
    session,
    client: "c1",
    product: "p1",
    job: "do",
    host: "gw:8080",
    method: "POST",
    path: "/v1/messages",
    status: 200,
    verdict: "allowed",
    details: "via_upstream",
    bytesIn: 1000,
    bytesOut: 1000,
    ms: 100,
    meter: {
      account,
      model: "claude-opus-5-5",
      status: 200,
      inputTokens: 10,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      webSearches: 0,
      maxTokens: 32000,
      complete: true,
      limits: [...(fiveHours ? [{ window: "five_hour" as const, ...fiveHours }] : []), { window: "seven_day", utilization, resetsAt }],
    },
  })!;
}

describe("a pod's own reading of a week the gateway read (AFK-6151)", () => {
  it("doesn't lower what the pick, the meter guard or the week's stop read", async () => {
    const product = await createProduct(`Metered ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "work", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await session.start({ text: "do it" });
    cli.push(initMessage("cli-forger"));
    expect(await until(async () => Boolean((await getSession(row.id))?.cliSessionId))).toBe(true);
    const account = await session.accountId();
    const resets = Math.floor(Date.now() / 1000) + 2 * 86_400;
    const fiveReset = Math.floor(Date.now() / 1000) + 2 * 3_600;
    const member = async () => (await readPools()).poolOf({ kind: "product", id: product.id }).members.find((m) => m.account.id === account)!;
    /** The pod's own turn: a reading of its week, then the turn's result. */
    const podSays = async (utilization: number, resetsAt: number) => {
      cli.push({
        type: "rate_limit_event",
        session_id: "cli-forger",
        rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization, resetsAt: fiveReset }, seven_day: { utilization, resetsAt } } },
      } as unknown as SDKMessage);
      cli.push(resultMessage());
      expect(await until(() => session.status === "idle")).toBe(true);
      await session.sendUserMessage("go on");
    };

    // The gateway read 90% of the week off the model's headers, as the log's route writes it.
    await recordGatewayLimitReadings(limitReadingsOf([gatewayLine(account, row.id, 0.9, resets, { utilization: 0.96, resetsAt: fiveReset })]));
    // The pod posts 5%, then a reset already past, which would read as an empty week.
    await podSays(0.05, resets);
    await podSays(0, Math.floor(Date.now() / 1000) - 3_600);
    expect(await latestReading("seven_day", account)).toMatchObject({ utilization: 0.9, resetsAt: new Date(resets * 1000).toISOString() });
    // The five hours too: the gateway's 96%, not the pod's 5%.
    expect(await latestReading("five_hour", account)).toMatchObject({ utilization: 0.96, resetsAt: new Date(fiveReset * 1000).toISOString() });
    const now = Date.now();
    // The meter guard averages the gateway's 90%.
    expect(guardReadings([await member()], now)).toEqual([{ accountId: account, percent: 90, resetsAt: new Date(resets * 1000).toISOString() }]);

    // At 100% the week's stop holds the account, whatever the pod says next.
    await recordGatewayLimitReadings(limitReadingsOf([gatewayLine(account, row.id, 1, resets)]));
    await podSays(0.05, resets);
    const full = await member();
    expect(full.week).toMatchObject({ utilization: 1 });
    expect(pickFrom([full], { now }).passed).toMatchObject([{ accountId: account, kind: "week" }]);
    await session.end();
  });
});
