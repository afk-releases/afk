import { describe, expect, it } from "vitest";
import type { RestVerdict } from "./domain/sessions";
import { restOf } from "./domain/sessions";
import { NO_HOLDS, WAITING_CEILING_MS, step, type HoldState, type RestFacts } from "./rest-holds";
import { STATED_END_GRACE_MS, STATED_END_HORIZON_MS, ceilingDue, ceilingLead, statedEnd, withStatedEnd } from "./stated-end";

/*
 * The end a `waiting` session named, and the ceiling counting past it
 * (AFK-14267), replayed on the ops manager's rest of 13 Dec 2026.
 */

/** When the ops manager's rest came, 13 Dec 2026 06:40:53 UTC, and the final message it judged. */
const RESTED = Date.parse("2026-12-13T06:40:53Z");
const SAID =
  "The wait is running in the background. When it finishes at about 08:01 UTC, I'll re-read the nodes, start the drill, stay with it until the RESULT line, and record the outcome.";
const JUDGED: RestVerdict = { state: "waiting", line: "Background wait until 08:01 UTC node-OS window closes, then restore drill resumes." };
const OPS = { kind: "ops_manager/product", text: SAID };

const at = (iso: string) => Date.parse(iso);

function facts(verdict: RestVerdict): RestFacts {
  return {
    status: "idle",
    rest: { ...verdict, read: false },
    finishing: false,
    endedByHand: false,
    userTurn: false,
    asked: false,
    realTask: true,
    humanWatcher: false,
    viewers: 0,
    parkable: false,
    todoOpen: null,
  };
}

const judged = (verdict: RestVerdict) => ({ type: "rested" as const, how: "judged" as const, verdict, doTodo: false, endsOnFinish: false, facts: facts(verdict) });

describe("statedEnd", () => {
  it.each([
    { name: "13 Dec's message: 08:01 UTC that morning", text: SAID, until: "2026-12-13T08:01:00.000Z" },
    { name: "the latest of several times ahead", text: "The window closes at 08:00 UTC; I resume at 08:01 UTC.", until: "2026-12-13T08:01:00.000Z" },
    { name: "a full stamp", text: "Waiting until 2026-12-13T09:30:00Z for the purge.", until: "2026-12-13T09:30:00.000Z" },
    { name: "a time already past today is no end", text: "The backup ran at 05:47 UTC; waiting on the restore.", until: null },
    { name: "a time past the horizon is no end", text: "Waiting for the 13:00 UTC run.", until: null },
    { name: "no time named", text: "Waiting on the suite.", until: null },
  ])("$name", ({ text, until }) => {
    expect(statedEnd(text, RESTED)).toBe(until);
  });

  it("reads a time across midnight as the next day's", () => {
    expect(statedEnd("Waiting until 00:30 UTC for the window.", at("2026-12-13T23:10:00Z"))).toBe("2026-12-14T00:30:00.000Z");
  });

  it("holds the horizon at six hours to the minute", () => {
    expect(statedEnd("until 12:40 UTC", at("2026-12-13T06:40:00Z"))).toBe("2026-12-13T12:40:00.000Z");
    expect(statedEnd("until 12:41 UTC", at("2026-12-13T06:40:00Z"))).toBeNull();
    expect(STATED_END_HORIZON_MS).toBe(6 * 60 * 60_000);
  });
});

describe("withStatedEnd", () => {
  it("gives a role's waiting verdict the end its message named", () => {
    expect(withStatedEnd(JUDGED, OPS, RESTED)).toEqual({ ...JUDGED, until: "2026-12-13T08:01:00.000Z" });
  });

  it.each([
    { name: "a Do's, which has rest_until", verdict: JUDGED, kind: "do/todo" },
    { name: "a verdict that isn't waiting", verdict: { state: "needs_you", line: "which one?" } as RestVerdict, kind: "ops_manager/product" },
  ])("leaves $name alone", ({ verdict, kind }) => {
    expect(withStatedEnd(verdict, { kind, text: SAID }, RESTED)).toBe(verdict);
  });

  it("leaves no verdict none", () => {
    expect(withStatedEnd(null, OPS, RESTED)).toBeNull();
  });

  it("is read back off the rest event, so an adoption keeps it", () => {
    const until = "2026-12-13T08:01:00.000Z";
    expect(restOf({ ...JUDGED, until, ms: 900 }, false)).toEqual({ ...JUDGED, until, read: false });
    expect(restOf({ ...JUDGED, ms: 900 }, false)).toEqual({ ...JUDGED, read: false });
  });
});

describe("the ceiling on 13 Dec's rest", () => {
  const verdict = withStatedEnd(JUDGED, OPS, RESTED);
  const armed = step(NO_HOLDS, judged(verdict), RESTED);

  it("fires ten minutes past 08:01, not at the hour", () => {
    expect(armed.state.due.ceiling).toBe(at("2026-12-13T08:11:00Z"));
    expect(armed.state.due.ceiling).toBeGreaterThan(RESTED + WAITING_CEILING_MS);
    expect(STATED_END_GRACE_MS).toBe(10 * 60_000);
  });

  it("lifts a task still hung past it, saying the time it named", () => {
    const out = step(armed.state, { type: "fired", hold: "ceiling", facts: facts(verdict) }, at("2026-12-13T08:11:00Z"));
    expect(out.effects).toEqual([{ type: "lift", waitedMs: at("2026-12-13T08:11:00Z") - RESTED, until: "2026-12-13T08:01:00.000Z" }]);
    expect(out.state.waitingUntil).toBeNull();
    expect(ceilingLead("2026-12-13T08:01:00.000Z", "Still waiting after an hour")).toBe("Still waiting past 08:01 UTC");
    expect(ceilingLead(undefined, "Still waiting after an hour")).toBe("Still waiting after an hour");
  });

  it("still rings a hung task that named no time at the hour", () => {
    const hung = withStatedEnd({ state: "waiting", line: "watching the drill" }, { ...OPS, text: "Waiting on the drill." }, RESTED);
    const out = step(NO_HOLDS, judged(hung), RESTED);
    expect(out.state.due.ceiling).toBe(RESTED + WAITING_CEILING_MS);
    const lifted = step(out.state, { type: "fired", hold: "ceiling", facts: facts(hung) }, RESTED + WAITING_CEILING_MS);
    expect(lifted.effects).toEqual([{ type: "lift", waitedMs: WAITING_CEILING_MS }]);
  });

  it("keeps the hour where the named end comes before it", () => {
    expect(ceilingDue(RESTED, "2026-12-13T07:00:00.000Z", WAITING_CEILING_MS)).toBe(RESTED + WAITING_CEILING_MS);
  });

  it("never moves later for a carried rest standing on it", () => {
    const later: RestVerdict = { ...JUDGED, until: "2026-12-13T11:00:00.000Z" };
    const kept = (v: RestVerdict) =>
      step(armed.state, { type: "rested", how: "carried", verdict: v, stands: { answered: false }, doTodo: false, endsOnFinish: false, facts: facts(v) }, at("2026-12-13T07:30:00Z"));
    expect(kept(later).state.due.ceiling).toBe(at("2026-12-13T08:11:00Z"));
    expect(kept(JUDGED).state.due.ceiling).toBe(RESTED + WAITING_CEILING_MS);
  });

  it("counts from the end an adopted rest named", () => {
    const from: HoldState = { ...NO_HOLDS };
    const out = step(from, { type: "adopted", restedAt: RESTED, asked: false, storedCard: false, endsOnFinish: false, facts: facts(verdict) }, at("2026-12-13T07:00:00Z"));
    expect(out.state.due.ceiling).toBe(at("2026-12-13T08:11:00Z"));
  });
});
