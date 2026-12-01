import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_POLL_TIMEOUT_MS, answerBy, dropKeptOrders, forgetPollAnswers, HELLO_ANSWER_MS, AGENT_HELLO_TIMEOUT_MS, holdFor, PART_BOUND_MS, POLL_ANSWER_MS, type AnswerParts, type Judged, type PollAnswer } from "./poll-answer";
import { log } from "../log";
import type { CellCommand, CellOrders, GatewayOrders, SandboxVerdict } from "./types";

/**
 * A cell's poll answered by its deadline (AFK-5322): the parts an answer may
 * go without are left out where they are late, a gateway build kept for the
 * next answer, verdicts' acts made only where carried, and the hold leaving
 * room for what each part last took. The parts here settle on the test's
 * stepped clock; `poll-answer`'s store-backed case is in coordinator.test.ts.
 */

const CELL = "cell-a";
const commands = (n: number): CellCommand[] => Array.from({ length: n }, (_, i) => ({ taskId: `t${i}`, action: "env-status", args: {} }) as CellCommand);
const base = (n = 0) => async (): Promise<CellOrders> => ({ clients: [], released: [], releasedAt: {}, chart: null, commands: commands(n) });
const after = <T>(ms: number, value: () => T) => () => new Promise<T>((resolve) => setTimeout(() => resolve(value()), ms));
const verdicts = (n: number): SandboxVerdict[] => Array.from({ length: n }, (_, i) => ({ session: `s${i}`, mode: "Suspended" }));
/** Gateway orders numbered by build, each build taking the next of `ms`, the last for every build after. */
function builds(...ms: number[]) {
  let n = 0;
  return () => {
    const build = ++n;
    return after(ms[Math.min(build, ms.length) - 1], () => ({ clients: [], build }) as unknown as GatewayOrders)();
  };
}
/** Verdicts whose acts write `acted`, as `judgeSandboxes`' carry does. */
function judging(ms: number, n: number, acted: string[]): () => Promise<Judged> {
  return after(ms, () => ({ orders: { sandboxes: verdicts(n) }, carry: async () => void acted.push(`${n} verdicts' acts`) }));
}

/** The answer, and when it came, `began` the poll's arrival. */
async function answered(parts: AnswerParts, began = Date.now(), within = POLL_ANSWER_MS): Promise<PollAnswer & { ms: number }> {
  let out: PollAnswer | undefined;
  void answerBy(CELL, parts, began + within).then((a) => (out = a));
  for (let ms = 0; ms <= 200_000; ms += 100) {
    await vi.advanceTimersByTimeAsync(0);
    if (out) return { ...out, ms: Date.now() - began };
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("no answer in 200 s");
}

let warned: string[];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-26T21:16:00Z"));
  warned = [];
  vi.spyOn(log, "warn").mockImplementation((_, m) => void warned.push(String(m)));
});

afterEach(async () => {
  await vi.runAllTimersAsync();
  forgetPollAnswers(CELL);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a poll's answer by its deadline (AFK-5322)", () => {
  it("falls inside each of its agent's timeouts by a margin", () => {
    expect([POLL_ANSWER_MS, HELLO_ANSWER_MS]).toEqual([30_000, 20_000]);
    expect(POLL_ANSWER_MS).toBeLessThan(AGENT_POLL_TIMEOUT_MS);
    expect(HELLO_ANSWER_MS).toBeLessThan(AGENT_HELLO_TIMEOUT_MS);
  });

  it("carries every part that settles in time, with when its gateway build began", async () => {
    const at = Date.now();
    const acted: string[] = [];
    const a = await answered({ base: base(2), gateway: builds(1_000), sessions: judging(2_000, 3, acted) });
    expect(a).toMatchObject({ left: [], gatewayAt: at, orders: { gateway: { build: 1 }, sandboxes: verdicts(3), commands: commands(2) } });
    expect(a.ms).toBeLessThanOrEqual(2_100);
    expect({ acted, warned }).toEqual({ acted: ["3 verdicts' acts"], warned: [] });
  });

  it("goes inside the agent's timeout with all 17 commands, at 113 sessions live, where its gateway orders and verdicts take 39.1 and 56.2 s", async () => {
    const acted: string[] = [];
    const a = await answered({ base: base(17), gateway: builds(39_100), sessions: judging(56_200, 113, acted) });
    expect(a).toMatchObject({ ms: POLL_ANSWER_MS, gatewayAt: null, left: ["its gateway orders", "its session verdicts"], orders: { commands: commands(17) } });
    // Neither late part rides the answer.
    expect(Object.keys(a.orders).sort()).toEqual(["chart", "clients", "commands", "released", "releasedAt"]);
    expect(warned).toEqual([
      "cell-a: its answer went without its gateway orders, still running after 30.0 s",
      "cell-a: its answer went without its session verdicts, still running after 30.0 s",
    ]);
    // The verdicts settle, unsent: none of their acts is made.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(acted).toEqual([]);
  });

  it("carries a late gateway build into the next answer, stamped with its own start, and builds afresh once it is carried", async () => {
    const at = Date.now();
    const gateway = builds(35_000, 1_000);
    expect((await answered({ base: base(), gateway })).left).toEqual(["its gateway orders"]);
    const next = await answered({ base: base(), gateway });
    expect(next.orders.gateway).toMatchObject({ build: 1 });
    expect(next.gatewayAt).toBe(at);
    expect(next.ms).toBeLessThanOrEqual(5_100);
    const third = await answered({ base: base(), gateway });
    expect(third.orders.gateway).toMatchObject({ build: 2 });
  });

  it("carries a poll's late build into a hello's answer, which begins none of its own", async () => {
    const gateway = builds(35_000);
    await answered({ base: base(), gateway });
    const hello = await answered({ base: base(), gateway }, Date.now(), HELLO_ANSWER_MS);
    expect(hello.orders.gateway).toMatchObject({ build: 1 });
  });

  it("joins no build begun before the kill switch's last act, whether read from the store or as it wakes the cells", async () => {
    const gateway = builds(35_000);
    await answered({ base: base(), gateway });
    const acted = Date.now();
    await vi.advanceTimersByTimeAsync(10_000);
    const read = await answered({ base: base(), gateway: builds(1_000), actedAt: async () => acted });
    expect(read.orders.gateway).toMatchObject({ build: 1 });
    expect(read.gatewayAt).toBeGreaterThan(acted);
    await answered({ base: base(), gateway: builds(35_000) });
    dropKeptOrders();
    const woken = await answered({ base: base(), gateway: builds(1_000), actedAt: async () => null });
    expect(woken.orders.gateway).toMatchObject({ build: 1 });
    expect(woken.ms).toBeLessThanOrEqual(1_100);
  });

  it("judges no verdicts while a judging runs, and judges again once it settles", async () => {
    const acted: string[] = [];
    expect((await answered({ base: base(), sessions: judging(45_000, 1, acted) })).left).toEqual(["its session verdicts"]);
    // 30 s on, the first judging still runs: this answer judges nothing and waits for nothing.
    const skipped = await answered({ base: base(), sessions: judging(1_000, 2, acted) });
    expect(skipped.left).toEqual(["its session verdicts"]);
    expect(skipped.ms).toBeLessThanOrEqual(100);
    expect(warned.at(-1)).toBe("cell-a: its answer went without its session verdicts, skipped behind a run in flight for 30.0 s");
    await vi.advanceTimersByTimeAsync(15_000);
    const judged = await answered({ base: base(), sessions: judging(1_000, 2, acted) });
    expect(judged.orders.sandboxes).toEqual(verdicts(2));
    expect(acted).toEqual(["2 verdicts' acts"]);
  });

  it("lets go of a run that never settles once it passes its bound", async () => {
    const never = () => new Promise<never>(() => {});
    expect((await answered({ base: base(), gateway: never, sessions: never })).left).toEqual(["its gateway orders", "its session verdicts"]);
    await vi.advanceTimersByTimeAsync(PART_BOUND_MS);
    const acted: string[] = [];
    const a = await answered({ base: base(), gateway: builds(1_000), sessions: judging(1_000, 1, acted) });
    expect(a.left).toEqual([]);
    expect(a.orders).toMatchObject({ gateway: { build: 1 }, sandboxes: verdicts(1) });
  });

  it("leaves out a part whose run fails, saying so, and the next answer runs it again", async () => {
    const failing = () => Promise.reject(new Error("the store went away"));
    const a = await answered({ base: base(), gateway: failing, sessions: failing });
    expect([a.orders.gateway, a.orders.sandboxes]).toEqual([undefined, undefined]);
    expect(warned.sort()).toEqual(["cell-a: no gateway orders this poll: the store went away", "cell-a: no session verdicts this poll: the store went away"]);
    const again = await answered({ base: base(), gateway: builds(1_000) });
    expect(again.orders.gateway).toMatchObject({ build: 1 });
  });

  it("sends no verdicts whose acts failed", async () => {
    const sessions = after(1_000, () => ({ orders: { sandboxes: verdicts(1) }, carry: () => Promise.reject(new Error("no revocation written")) }));
    const a = await answered({ base: base(), sessions });
    expect(a.orders.sandboxes).toBeUndefined();
    expect(warned).toEqual(["cell-a: its session verdicts went unsent, their acts failed: no revocation written"]);
  });

  it("holds a poll as long as leaves room before its deadline for the slowest part as each last took to settle", async () => {
    expect(holdFor(CELL, 25_000, Date.now())).toBe(25_000);
    const acted: string[] = [];
    await answered({ base: base(), sessions: judging(12_000, 0, acted) });
    const began = Date.now();
    expect(holdFor(CELL, 25_000, began, began + 2_000)).toBe(POLL_ANSWER_MS - 2_000 - 12_000);
    // A late part counts its own time to settle, not the cut answer's.
    await answered({ base: base(), gateway: builds(56_200) });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(holdFor(CELL, 25_000, Date.now())).toBe(0);
    expect(holdFor("another cell", 25_000, Date.now())).toBe(25_000);
  });
});
