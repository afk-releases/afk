import { describe, expect, it } from "vitest";
import { format } from "date-fns/format";
import { cardNextTry, crossedEngine, endedForGood, handleEngine, lostConversation, retryComingFrom } from "./start-failure";

describe("a resume handle's engine (AFK-11535)", () => {
  const kiro = "sess_62a48245-8bc2-4211-b22a-823929cd12eb";
  const claude = "62a48245-8bc2-4211-b22a-823929cd12eb";

  it("reads Kiro's sess_ handle and Claude Code's bare uuid, and nothing else", () => {
    expect(handleEngine(kiro)).toBe("kiro");
    expect(handleEngine(claude)).toBe("claude");
    expect(handleEngine("cli-pinned")).toBeNull();
  });

  it("names the handle's engine only where the picked account runs the other", () => {
    expect(crossedEngine(kiro, "claude")).toBe("kiro");
    expect(crossedEngine(claude, "kiro")).toBe("claude");
    expect(crossedEngine(kiro, "kiro")).toBeNull();
    expect(crossedEngine(claude, "claude")).toBeNull();
    expect(crossedEngine("cli-pinned", "kiro")).toBeNull();
    expect(crossedEngine(undefined, "claude")).toBeNull();
  });
});

describe("lostConversation (AFK-2212)", () => {
  it("reads the handle from the error result and from the error the SDK throws", () => {
    expect(lostConversation("No conversation found with session ID: cli-stale")).toBe("cli-stale");
    expect(
      lostConversation("Claude Code returned an error result: No conversation found with session ID: 62a48245-8bc2-4211-b22a-823929cd12eb"),
    ).toBe("62a48245-8bc2-4211-b22a-823929cd12eb");
  });

  it("is null for any other failure", () => {
    expect(lostConversation("its CLI exited before its first turn")).toBeNull();
    expect(lostConversation("Personal's Claude token could not be read from /x (EACCES).")).toBeNull();
  });
});

describe("cardNextTry (AFK-4262, AFK-4313)", () => {
  const at = new Date(2026, 10, 1, 18, 31, 54).getTime();
  const failed = (why: string, failures = 1) => ({
    id: "t1",
    state: "open" as const,
    onActivityAt: new Date(at - 60_000).toISOString(),
    stoppedAt: null,
    waitOn: null,
    restAt: null,
    restWhy: null,
    startFailedAt: new Date(at).toISOString(),
    startFailedWhy: why,
    startFailures: failures,
  });
  const fresh = { cliSessionId: null };
  const resumable = { cliSessionId: "cli-1" };

  it("names the time of the next try, on the backoff, and any moment once it has run", () => {
    const todo = failed("didn't start · its runner died");
    expect(retryComingFrom(todo, fresh, undefined)).toBe(true);
    expect(cardNextTry(todo, true, at)).toBe(`next try at ${format(at + 60_000, "HH:mm")}`);
    expect(cardNextTry(failed("didn't start · its runner died", 2), true, at)).toBe(`next try at ${format(at + 120_000, "HH:mm")}`);
    expect(cardNextTry(todo, true, at + 60_000)).toBe("next try any moment");
  });

  it("names none on a parked Do with a resume handle and no wait, which no pass retries", () => {
    const todo = failed("didn't start · its runner died");
    const coming = retryComingFrom(todo, resumable, undefined);
    expect(coming).toBe(false);
    expect(cardNextTry(todo, coming, at)).toBeNull();
  });

  it("names none where a person ended the Do, stopped the todo, or it waits or rests", () => {
    const todo = failed("didn't start · its runner died");
    expect(retryComingFrom(todo, fresh, "you")).toBe(false);
    expect(retryComingFrom({ ...todo, stoppedAt: new Date(at).toISOString() }, fresh, undefined)).toBe(false);
    expect(retryComingFrom({ ...todo, restWhy: "a quiet hour" }, fresh, undefined)).toBe(false);
    expect(retryComingFrom(todo, null, undefined)).toBe(false);
    expect(cardNextTry({ startFailedAt: null, startFailures: 0 }, true, at)).toBeNull();
  });
});

describe("endedForGood (AFK-1040)", () => {
  it("is a person's End or a role's replace, never an end afk wrote", () => {
    expect(endedForGood("you")).toBe(true);
    expect(endedForGood("replaced")).toBe(true);
    // A role afk ended idle (AFK-8246) still hears an answer and a reply.
    expect(endedForGood("afk")).toBe(false);
    expect(endedForGood("finished")).toBe(false);
    expect(endedForGood(null)).toBe(false);
  });
});
