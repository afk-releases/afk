// AFK-14964. The one ask every artefact press makes while afk checks a
// version for secrets: asked again every few seconds while afk answers
// `checking`, telling the press at each such answer, up to its bound, and
// never again once its dialog has closed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askedWhileChecking } from "./asked-while-checking";
import type { Sent } from "./useWrite";

type Answer = { checking?: boolean; done?: number };
const ok = (data: Answer): Sent<Answer> => ({ ok: true, status: data.checking ? 202 : 201, data });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 23, 9));
});
afterEach(() => vi.useRealTimers());

describe("askedWhileChecking (AFK-14964)", () => {
  it("asks again every 3 s while afk is checking, tells the press at each checking answer, and returns the first other answer whole", async () => {
    const answers: Answer[] = [{ checking: true }, { checking: true }, { done: 7 }];
    const ask = vi.fn(async () => ok(answers.shift()!));
    let told = 0;
    const answer = askedWhileChecking(ask, { until: Date.now() + 60_000, stale: "stale", onChecking: () => told++ });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_001);
    await expect(answer).resolves.toEqual({ done: 7 });
    expect(ask).toHaveBeenCalledTimes(3);
    expect(told).toBe(2);
  });

  it("throws a refusal in afk's words, asking nothing more", async () => {
    const ask = vi.fn(async (): Promise<Sent<Answer>> => ({ ok: false, status: 422, data: {}, line: "gitleaks found a secret." }));
    await expect(askedWhileChecking(ask, { until: Date.now() + 60_000, stale: "stale", onChecking: () => {} })).rejects.toThrow("gitleaks found a secret.");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("throws its stale words once afk is still checking at the bound", async () => {
    const ask = vi.fn(async () => ok({ checking: true }));
    const answer = askedWhileChecking(ask, { until: Date.now() + 9_000, stale: "still checking", onChecking: () => {} });
    const caught = answer.catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await caught).toBe("still checking");
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it("asks nothing more once closed", async () => {
    const ask = vi.fn(async () => ok({ checking: true }));
    let closed = false;
    const answer = askedWhileChecking(ask, { until: Date.now() + 60_000, stale: "stale", onChecking: () => (closed = true), closed: () => closed });
    const caught = answer.catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await caught).toBe("Closed while afk was checking the version for secrets, so nothing more was sent.");
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
