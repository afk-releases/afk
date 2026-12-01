import { describe, expect, it } from "vitest";
import { NEAR_TURN_UNTIMED, nearTurn } from "./landing-near-turn";

/*
 * AFK-5118: main moving tries early only the queued landings within about an
 * hour of their turn, estimated from the repo's median run as a card's start
 * is; the rest hear at their turn, or once they come near.
 */
describe("which queued landings main moving tries early", () => {
  const NOW = Date.parse("2026-11-05T00:00:00.000Z");
  const MIN = 60_000;
  const running = (id: string, minutesIn: number) => ({ id, state: "running" as const, startedAt: new Date(NOW - minutesIn * MIN).toISOString() });
  const queued = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `q${i}`, state: "queued" as const, startedAt: null }));

  it("tries those whose start is within an hour at the repo's median run, and none past it", () => {
    // A 15-minute median with 5 minutes left on the running one: starts in 5, 20, 35, 50, 65 min.
    const near = nearTurn([running("r", 10), ...queued(5)], 15 * MIN, NOW);
    expect([...near]).toEqual(["q0", "q1", "q2", "q3"]);
    expect(near.has("r")).toBe(false);
  });

  it("follows the rate: a faster lander tries more of its queue, a slower one fewer", () => {
    expect(nearTurn([running("r", 0), ...queued(12)], 7.5 * MIN, NOW).size).toBe(8);
    expect([...nearTurn([running("r", 0), ...queued(12)], 40 * MIN, NOW)]).toEqual(["q0"]);
    // Nothing running: the head starts now.
    expect([...nearTurn(queued(3), 30 * MIN, NOW)]).toEqual(["q0", "q1", "q2"]);
  });

  it("tries the first few where the repo has no median run yet", () => {
    expect([...nearTurn([running("r", 3), ...queued(9)], null, NOW)]).toEqual(queued(NEAR_TURN_UNTIMED).map((q) => q.id));
  });
});
