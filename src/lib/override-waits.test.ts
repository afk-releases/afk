import { afterEach, describe, expect, it, vi } from "vitest";
import { overrideJudgeMs, overrideReplyMs } from "./override-waits";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("how long a press of Override waits (AFK-4714, AFK-9476)", () => {
  it("answers inside the door's 15 s cut where nothing shortens it: the judge's wait inside the reply's deadline", () => {
    vi.stubEnv("AFK_OVERRIDE_JUDGE_MS", undefined);
    vi.stubEnv("AFK_OVERRIDE_REPLY_MS", undefined);
    expect(overrideJudgeMs()).toBe(3_000);
    expect(overrideReplyMs()).toBe(6_000);
    expect(overrideJudgeMs()).toBeLessThan(overrideReplyMs());
    expect(overrideReplyMs()).toBeLessThan(15_000);
  });

  it("only shortens: a setting past the default, or one that isn't a positive number, reads as the default", () => {
    vi.stubEnv("AFK_OVERRIDE_JUDGE_MS", "200");
    vi.stubEnv("AFK_OVERRIDE_REPLY_MS", "400");
    expect([overrideJudgeMs(), overrideReplyMs()]).toEqual([200, 400]);
    vi.stubEnv("AFK_OVERRIDE_JUDGE_MS", "60000");
    vi.stubEnv("AFK_OVERRIDE_REPLY_MS", "soon");
    expect([overrideJudgeMs(), overrideReplyMs()]).toEqual([3_000, 6_000]);
    vi.stubEnv("AFK_OVERRIDE_JUDGE_MS", "-1");
    vi.stubEnv("AFK_OVERRIDE_REPLY_MS", "0");
    expect([overrideJudgeMs(), overrideReplyMs()]).toEqual([3_000, 6_000]);
  });
});
