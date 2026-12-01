import { describe, expect, it } from "vitest";
import { REST_COMPACT_AHEAD_MS, REST_COMPACT_CONTEXT, REST_COMPACT_LANDINGS_AHEAD, REST_COMPACT_ROOM_AHEAD, restCompacts, type RestCause, type RestTodo } from "./rest-compaction";

/** The gate on compacting before a rest (AFK-5687), as the plan lists the rests that do and don't. */
describe("restCompacts", () => {
  const now = Date.parse("2026-11-08T12:00:00Z");
  const big = 250_000;
  const open: RestTodo = { state: "open", restAt: null, waitOn: null, waitMetAt: null };
  const todo = (t: Partial<RestTodo>): RestCause => ({ kind: "todo", todo: { ...open, ...t } });
  const at = (ms: number) => new Date(now + ms).toISOString();

  it.each<[string, RestCause]>([
    ["a rest_until two hours ahead", todo({ restAt: at(2 * 3_600_000) })],
    ["a rest_until exactly 45 minutes ahead", todo({ restAt: at(REST_COMPACT_AHEAD_MS) })],
    ["a wait_for on a todo", todo({ waitOn: { kind: "todo" } })],
    ["a wait_for on a delivery", todo({ waitOn: { kind: "delivery" } })],
    ["a wait_for on an answer", todo({ waitOn: { kind: "card" } })],
    ["a park on needs", todo({ waitOn: { kind: "needs" } })],
    ["a wait on its own landing queued behind 12", todo({ waitOn: { kind: "landing" }, landingsAhead: REST_COMPACT_LANDINGS_AHEAD })],
    ["a wait on its own landing queued behind 20", todo({ waitOn: { kind: "landing" }, landingsAhead: 20 })],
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
