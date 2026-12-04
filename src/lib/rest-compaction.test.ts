import { describe, expect, it } from "vitest";
import { REST_COMPACT_AHEAD_MS, REST_COMPACT_CONTEXT, REST_COMPACT_LANDING_WAIT_MS, REST_COMPACT_LANDINGS_AHEAD, REST_COMPACT_ROOM_AHEAD, restCompacts, type RestCause, type RestTodo } from "./rest-compaction";

/** The gate on compacting before a rest (AFK-5687), as the plan lists the rests that do and don't. */
describe("restCompacts", () => {
  const now = Date.parse("2026-11-08T12:00:00Z");
  const big = 250_000;
  const open: RestTodo = { state: "open", restAt: null, waitOn: null, waitMetAt: null };
  const todo = (t: Partial<RestTodo>): RestCause => ({ kind: "todo", todo: { ...open, ...t } });
  const at = (ms: number) => new Date(now + ms).toISOString();
  const min = 60_000;
  /** A wait on its own landing `ahead` back, on a repo whose queue moves one on in `pace` and whose landings run `run` (AFK-13097). */
  const landing = (ahead: number | null, pace: number | null = null, run: number | null = null) =>
    todo({ waitOn: { kind: "landing" }, landingsAhead: ahead, landingPaceMs: pace, landingRunMs: run });
  const copy = (state: string) => todo({ waitOn: { kind: "copy", state } });

  it.each<[string, RestCause]>([
    ["a rest_until two hours ahead", todo({ restAt: at(2 * 3_600_000) })],
    ["a rest_until exactly 45 minutes ahead", todo({ restAt: at(REST_COMPACT_AHEAD_MS) })],
    ["a wait_for on a todo", todo({ waitOn: { kind: "todo" } })],
    ["a wait_for on a delivery", todo({ waitOn: { kind: "delivery" } })],
    ["a wait_for on an answer", todo({ waitOn: { kind: "card" } })],
    ["a park on needs", todo({ waitOn: { kind: "needs" } })],
    ["a wait on its own landing queued behind 12", todo({ waitOn: { kind: "landing" }, landingsAhead: REST_COMPACT_LANDINGS_AHEAD })],
    ["a wait on its own landing queued behind 20", todo({ waitOn: { kind: "landing" }, landingsAhead: 20 })],
    ["a wait on its own landing whose wait reads exactly the hour", landing(1, REST_COMPACT_LANDING_WAIT_MS - 34 * min, 34 * min)],
    ["a wait on its own landing 2 behind on a repo of 34-minute landings", landing(2, 33 * min, 34 * min)],
    ["a wait on its own landing whose pace alone reaches the hour, its run unread", landing(3, 20 * min, null)],
    ["a wait on its own landing behind 12 on afk's own queue", landing(REST_COMPACT_LANDINGS_AHEAD, 4 * min, 8 * min)],
    ["a wait on its own copy while it is queued, first", todo({ waitOn: { kind: "copy", state: "queued", place: 0 } as RestTodo["waitOn"] })],
    ["a wait on its own copy while it is queued, third", todo({ waitOn: { kind: "copy", state: "queued", place: 2 } as RestTodo["waitOn"] })],
    ["a wait for room behind 6 in its cell's line", todo({ waitOn: { kind: "room" }, roomAhead: REST_COMPACT_ROOM_AHEAD })],
    ["a wait for room behind 15 in its cell's line", todo({ waitOn: { kind: "room" }, roomAhead: 15 })],
    ["a held change whose widening waits on the user's amendment", todo({ waitOn: { kind: "guardrail", amendment: { ref: "AFK-1", title: "t" } } })],
    ["a held change waiting on the standard's first draft", todo({ waitOn: { kind: "guardrail", draft: { ref: "AFK-2", title: "t" } } })],
    ["a held change nothing judges, its Security lead off", todo({ waitOn: { kind: "guardrail" }, unjudged: true })],
    ["a park on its stored cards", { kind: "sitting" }],
    ["a park on cards held for a role", { kind: "held" }],
    ["afk's park stalled", { kind: "park", why: "stalled" }],
    ["afk's park still asking", { kind: "park", why: "asking" }],
  ])("compacts a Do at 200k or more before %s", (_, cause) => {
    expect(restCompacts("do", big, cause, now)).toBe(true);
    expect(restCompacts("do", REST_COMPACT_CONTEXT, cause, now)).toBe(true);
  });

  it.each<[string, RestCause]>([
    ["a wait on its own landing", todo({ waitOn: { kind: "landing" } })],
    ["a wait on its own landing running", todo({ waitOn: { kind: "landing" }, landingsAhead: null })],
    ["a wait on its own landing queued behind 11", todo({ waitOn: { kind: "landing" }, landingsAhead: REST_COMPACT_LANDINGS_AHEAD - 1 })],
    ["a wait on its own landing whose wait reads a millisecond under the hour", landing(1, REST_COMPACT_LANDING_WAIT_MS - 34 * min - 1, 34 * min)],
    ["a wait on its own landing next in line on a repo of 34-minute landings", landing(0, 33 * min, 34 * min)],
    ["a wait on its own landing behind 11 on afk's own queue", landing(REST_COMPACT_LANDINGS_AHEAD - 1, 4 * min, 8 * min)],
    ["a wait on its own landing running, however slow its repo", landing(null, 60 * min, 60 * min)],
    ["a wait on its own landing whose repo's pace nothing reads, however long its run", landing(5, null, 60 * min)],
    ["a wait on its own copy while it is made", copy("making")],
    ["a wait on its own copy while it is installed", copy("installing")],
    ["a wait for room first in its cell's line", todo({ waitOn: { kind: "room" }, roomAhead: 0 })],
    ["a wait for room behind 5 in its cell's line", todo({ waitOn: { kind: "room" }, roomAhead: REST_COMPACT_ROOM_AHEAD - 1 })],
    ["a wait for room whose line nothing reads", todo({ waitOn: { kind: "room" } })],
    ["a held change the Security lead judges", todo({ waitOn: { kind: "guardrail" }, unjudged: false })],
    ["a wait on its own Verify", todo({ waitOn: { kind: "verify" } })],
    ["a rest_until 44 minutes ahead", todo({ restAt: at(44 * 60_000) })],
    ["a rest_until already past", todo({ restAt: at(-60_000) })],
    ["a wait already met", todo({ waitOn: { kind: "todo" }, waitMetAt: at(-1_000) })],
    ["afk's park after an hour on a background task", { kind: "park", why: "waiting" }],
    ["the gateway-refused park", { kind: "park", why: "refused" }],
    ["the usage window, a pause, an owner change or an End", { kind: "other" }],
    ["a close", todo({ state: "closed", waitOn: { kind: "todo" } })],
    ["its own end_session, with no rest or wait", todo({})],
  ])("doesn't compact before %s", (_, cause) => {
    expect(restCompacts("do", big, cause, now)).toBe(false);
  });

  it("doesn't compact a Do under 200k, nor any job but do", () => {
    const rest = todo({ restAt: at(2 * 3_600_000) });
    expect(restCompacts("do", REST_COMPACT_CONTEXT - 1, rest, now)).toBe(false);
    for (const job of ["exploration", "verify", "product_manager", "ops_manager", "tech_lead", null]) {
      expect(restCompacts(job, big, rest, now)).toBe(false);
      expect(restCompacts(job, big, { kind: "sitting" }, now)).toBe(false);
    }
  });
});
