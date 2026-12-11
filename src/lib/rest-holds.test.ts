import { describe, expect, it } from "vitest";
import { INBOX_STUCK_COOL_MS, type ParkedWhy } from "./domain/activity";
import { ROLE_WARM_MS, type RestVerdict } from "./domain/sessions";
import {
  ADOPTED_VIEWERS_BACK_MS,
  CLOSE_NUDGE_HOLD_MS,
  FINISH_HOLD_MS,
  NO_HOLDS,
  PARK_AFTER_CLOSE_NUDGE_MS,
  WAITING_CEILING_MS,
  asksFirst,
  endsForRoom,
  step,
  type Hold,
  type HoldEffect,
  type HoldEvent,
  type HoldState,
  type RestFacts,
} from "./rest-holds";

/*
 * The rest holds as tables (AFK-1107): each row is a state, an event and
 * what the step must say, with no session, store, CLI or clock behind it.
 * What the session does with an effect is `session-manager-rest.test.ts`'s, one
 * wiring test per hold.
 */

const NOW = 1_000_000;

const FINISHED: RestVerdict = { state: "finished", line: "landed it" };
const NEEDS_YOU: RestVerdict = { state: "needs_you", line: "which one?" };
const STALLED: RestVerdict = { state: "stalled", line: "stuck" };
const WAITING: RestVerdict = { state: "waiting", line: "watching CI" };
const DEMOTED: RestVerdict = { state: "needs_you", line: "sounds done", said: "finished" };

/** An idle session at a rest, nobody watching, nothing running, nobody in its turn. */
function facts(over: Partial<RestFacts> & { verdict?: RestVerdict | null } = {}): RestFacts {
  const { verdict = NEEDS_YOU, ...rest } = over;
  return {
    status: "idle",
    rest: verdict ? { ...verdict, read: false } : null,
    finishing: false,
    endedByHand: false,
    userTurn: false,
    asked: false,
    realTask: false,
    humanWatcher: false,
    viewers: 0,
    parkable: false,
    todoOpen: null,
    ...rest,
  };
}

function state(over: Partial<HoldState> = {}): HoldState {
  return { ...NO_HOLDS, ...over };
}

const due = (h: Hold, at: number) => ({ type: "arm", hold: h, at });

describe("turnBegan", () => {
  it.each([
    { name: "cancels every armed hold", from: state({ due: { finish: 1, park: 2, ceiling: 3, close_nudge: 4, ask_nudge: 5 }, askNudge: "armed" }), fresh: true, askNudge: null, cancels: 5 },
    { name: "makes the nudge's own turn answering", from: state({ askNudge: "sent" }), fresh: true, askNudge: "answering", cancels: 0 },
    { name: "ends an answered round on the next turn", from: state({ askNudge: "answering" }), fresh: true, askNudge: null, cancels: 0 },
    { name: "keeps the round through a card resolving mid-turn", from: state({ askNudge: "answering" }), fresh: false, askNudge: "answering", cancels: 0 },
    { name: "keeps the ceiling's clock for a carried rest", from: state({ waitingSince: 5, due: { ceiling: 9 } }), fresh: true, askNudge: null, cancels: 1 },
    { name: "keeps the ask nudge answered through the no-wake message's turn", from: state({ askNudge: "answering", noWake: "sent" }), fresh: true, askNudge: "answering", noWake: "answering", cancels: 0 },
    { name: "ends the no-wake round on the turn after", from: state({ askNudge: "answering", noWake: "answering" }), fresh: true, askNudge: null, noWake: null, cancels: 0 },
  ] as const)("$name", ({ from, fresh, askNudge, cancels, ...rest }) => {
    const out = step(from, { type: "turnBegan", fresh }, NOW);
    expect(out.state.due).toEqual({});
    expect(out.state.askNudge).toBe(askNudge);
    expect(out.state.noWake).toBe("noWake" in rest ? rest.noWake : null);
    expect(out.state.waitingSince).toBe(from.waitingSince);
    expect(out.effects.filter((e) => e.type === "cancel")).toHaveLength(cancels);
  });
});

describe("rested: what a verdict arms", () => {
  const rested = (over: Partial<Extract<HoldEvent, { type: "rested" }>> & { facts?: RestFacts }): HoldEvent => ({
    type: "rested",
    how: "judged",
    verdict: over.verdict ?? NEEDS_YOU,
    doTodo: false,
    endsOnFinish: true,
    facts: facts({ verdict: over.verdict ?? NEEDS_YOU }),
    ...over,
  });
  it.each([
    { name: "holds a finished exploration to end", event: rested({ verdict: FINISHED }), arms: { finish: NOW + FINISH_HOLD_MS } },
    { name: "never holds a Do to end (endsOnFinish)", event: rested({ verdict: FINISHED, endsOnFinish: false }), arms: {} },
    { name: "never holds one already on its way out", event: rested({ verdict: FINISHED, facts: facts({ verdict: FINISHED, finishing: true }) }), arms: {} },
    { name: "holds a carried finished as one judged", event: rested({ how: "carried", verdict: FINISHED }), arms: { finish: NOW + FINISH_HOLD_MS } },
    { name: "nudges a Do that said it finished", event: rested({ verdict: DEMOTED, doTodo: true }), arms: { close_nudge: NOW + CLOSE_NUDGE_HOLD_MS } },
    { name: "does not nudge anything but a Do", event: rested({ verdict: DEMOTED }), arms: {} },
    { name: "arms the ceiling on waiting with a real task", event: rested({ verdict: WAITING, facts: facts({ verdict: WAITING, realTask: true }) }), arms: { ceiling: NOW + WAITING_CEILING_MS } },
    { name: "arms no ceiling with no real task", event: rested({ verdict: WAITING }), arms: {} },
    { name: "arms no ceiling on a stored card's waiting", event: rested({ how: "carried", verdict: WAITING, storedCard: true, facts: facts({ verdict: WAITING, realTask: true }) }), arms: {} },
    { name: "arms nothing on needs you", event: rested({}), arms: {} },
  ])("$name", ({ event, arms }) => {
    expect(step(NO_HOLDS, event, NOW).state.due).toEqual(arms);
  });

  it("keeps the first rest's clock across a carried rest that stands on it", () => {
    const from = state({ waitingSince: NOW - 40 * 60_000 });
    const event = rested({ how: "carried", verdict: WAITING, stands: { answered: false }, facts: facts({ verdict: WAITING, realTask: true }) });
    expect(step(from, event, NOW).state.due.ceiling).toBe(NOW + 20 * 60_000);
    expect(step(from, { ...event, stands: undefined } as HoldEvent, NOW).state.due.ceiling).toBe(NOW + WAITING_CEILING_MS);
  });

  it("disarms the ceiling and forgets its clock on any other rest", () => {
    const out = step(state({ waitingSince: 5, due: { ceiling: 9 } }), rested({}), NOW);
    expect(out.state).toEqual(state());
    expect(out.effects).toEqual([{ type: "cancel", hold: "ceiling" }]);
  });

  it.each([
    { name: "a carried rest keeps an answered nudge answered", from: state({ askNudge: null }), answered: true, userTurn: false, askNudge: "answering", ask: undefined },
    { name: "and undoes one the turn's own reading armed", from: state({ askNudge: "armed", due: { ask_nudge: 7 } }), answered: true, userTurn: false, askNudge: "answering", ask: undefined },
    { name: "a conversation the user is in is theirs, not nudged", from: state({ askNudge: "armed", due: { ask_nudge: 7 } }), answered: false, userTurn: true, askNudge: null, ask: undefined },
    { name: "otherwise the armed nudge stands", from: state({ askNudge: "armed", due: { ask_nudge: 7 } }), answered: false, userTurn: false, askNudge: "armed", ask: 7 },
  ] as const)("$name", ({ from, answered, userTurn, askNudge, ask }) => {
    const out = step(from, rested({ how: "carried", stands: { answered }, facts: facts({ userTurn }) }), NOW);
    expect(out.state.askNudge).toBe(askNudge);
    expect(out.state.due.ask_nudge).toBe(ask);
  });

  it("a peer's turn judged anew is a new rest, nudged afresh, and arms no finish", () => {
    const out = step(state({ askNudge: "answering" }), rested({ how: "peer", verdict: FINISHED, facts: facts({ verdict: NEEDS_YOU }) }), NOW);
    expect(out.state.askNudge).toBe("armed");
    expect(out.state.due).toEqual({ ask_nudge: NOW + INBOX_STUCK_COOL_MS });
  });
});

describe("settled: what any rest arms", () => {
  it.each([
    { name: "asks first in a turn the user did not start", f: facts(), askNudge: "armed", due: { ask_nudge: NOW + INBOX_STUCK_COOL_MS } },
    { name: "never in a turn the user started", f: facts({ userTurn: true }), askNudge: null, due: {} },
    { name: "never on a session not idle", f: facts({ status: "awaiting_permission" }), askNudge: null, due: {} },
    { name: "never on one on its way out", f: facts({ finishing: true }), askNudge: null, due: {} },
    { name: "parks a Do", f: facts({ parkable: true, todoOpen: true }), askNudge: "armed", due: { ask_nudge: NOW + INBOX_STUCK_COOL_MS, park: NOW + FINISH_HOLD_MS } },
    { name: "parks no Do a Do is asking", f: facts({ parkable: true, todoOpen: true, asked: true }), askNudge: "armed", due: { ask_nudge: NOW + INBOX_STUCK_COOL_MS } },
    { name: "parks no Do with a real task running", f: facts({ parkable: true, todoOpen: true, realTask: true }), askNudge: "armed", due: { ask_nudge: NOW + INBOX_STUCK_COOL_MS } },
    { name: "parks no Do in a turn the user started", f: facts({ parkable: true, todoOpen: true, userTurn: true }), askNudge: null, due: {} },
  ] as const)("$name", ({ f, askNudge, due: d }) => {
    const out = step(NO_HOLDS, { type: "settled", facts: f }, NOW);
    expect(out.state.askNudge).toBe(askNudge);
    expect(out.state.due).toEqual(d);
  });

  it("does not arm an answered nudge again", () => {
    expect(step(state({ askNudge: "answering" }), { type: "settled", facts: facts() }, NOW).state).toEqual(state({ askNudge: "answering" }));
  });

  it("ends a Do whose todo is already closed at once", () => {
    const out = step(state({ askNudge: "answering" }), { type: "settled", facts: facts({ parkable: true, todoOpen: false }) }, NOW);
    expect(out.effects).toEqual([{ type: "end", by: "closed" }]);
    expect(out.state.due).toEqual({});
  });
});

describe("fired: each hold asks again before it acts", () => {
  const fired = (hold: Hold, f: RestFacts, from: HoldState = state({ due: { [hold]: NOW } })) =>
    step(from, { type: "fired", hold, facts: f }, NOW);

  it.each([
    { name: "ends a finished session", f: facts({ verdict: FINISHED }), effects: [{ type: "end", by: "finished" }] },
    { name: "spares one a Do is still asking", f: facts({ verdict: FINISHED, asked: true }), effects: [] },
    { name: "spares one no longer idle", f: facts({ verdict: FINISHED, status: "running" }), effects: [] },
    { name: "spares one no longer finished", f: facts({ verdict: NEEDS_YOU }), effects: [] },
  ])("finish: $name", ({ f, effects }) => {
    const out = fired("finish", f);
    expect(out.effects).toEqual(effects);
    expect(out.state.due).toEqual({});
  });

  it.each([
    { name: "nudges a Do whose todo is open", f: facts({ verdict: DEMOTED, todoOpen: true }), send: true },
    { name: "not once its todo has closed", f: facts({ verdict: DEMOTED, todoOpen: false }), send: false },
    { name: "not while a human-watcher task runs", f: facts({ verdict: DEMOTED, todoOpen: true, humanWatcher: true }), send: false },
    { name: "not once it no longer said finished", f: facts({ verdict: NEEDS_YOU, todoOpen: true }), send: false },
    { name: "not while it is not idle", f: facts({ verdict: DEMOTED, todoOpen: true, status: "running" }), send: false },
  ])("close_nudge: $name", ({ f, send }) => {
    expect(fired("close_nudge", f).effects).toEqual(send ? [{ type: "send", hold: "close_nudge" }] : []);
  });

  const armedAsk = state({ askNudge: "armed", due: { ask_nudge: NOW } });
  it.each([
    { name: "asks a session that reads as asking you", f: facts(), from: armedAsk, askNudge: "sent", send: true },
    { name: "never asks one with no verdict at all (AFK-9961)", f: facts({ verdict: null }), from: armedAsk, askNudge: null, send: false },
    { name: "waits, still armed, while it is on screen", f: facts({ viewers: 1 }), from: armedAsk, askNudge: "armed", send: false },
    { name: "drops it once the rest reads otherwise", f: facts({ verdict: WAITING }), from: armedAsk, askNudge: null, send: false },
    { name: "drops it on a stall, which has Revive", f: facts({ verdict: STALLED }), from: armedAsk, askNudge: null, send: false },
    // Off the Inbox still, while the close nudge is due (AFK-13478).
    { name: "drops it where the close nudge is armed", f: facts(), from: state({ askNudge: "armed", due: { ask_nudge: NOW, close_nudge: NOW + 1 } }), askNudge: null, send: false, asks: true },
    { name: "drops it once the user's turn", f: facts({ userTurn: true }), from: armedAsk, askNudge: null, send: false },
    { name: "drops it on one ended by hand", f: facts({ endedByHand: true }), from: armedAsk, askNudge: null, send: false },
    { name: "does nothing where it is no longer armed", f: facts(), from: state({ askNudge: "answering", due: { ask_nudge: NOW } }), askNudge: "answering", send: false },
  ] as const)("ask_nudge: $name", ({ f, from, askNudge, send, ...rest }) => {
    const out = fired("ask_nudge", f, from);
    expect(out.state.askNudge).toBe(askNudge);
    expect(out.effects).toEqual(send ? [{ type: "send", hold: "ask_nudge" }] : []);
    expect(asksFirst(out.state)).toBe("asks" in rest ? rest.asks : askNudge === "armed" || askNudge === "sent");
  });

  const parked = (why: ParkedWhy) => [{ type: "end", by: "parked", why }];
  it.each([
    { name: "parks a stalled Do", f: facts({ verdict: STALLED, parkable: true, todoOpen: true }), askNudge: null, effects: parked("stalled") },
    { name: "parks a Do still asking after the nudge's answer", f: facts({ parkable: true, todoOpen: true }), askNudge: "answering", effects: parked("asking") },
    { name: "parks one with no verdict after it", f: facts({ verdict: null, parkable: true, todoOpen: true }), askNudge: "answering", effects: parked("asking") },
    { name: "not a Do asking before afk has asked it", f: facts({ parkable: true, todoOpen: true }), askNudge: "armed", effects: [] },
    { name: "not a waiting Do", f: facts({ verdict: WAITING, parkable: true, todoOpen: true }), askNudge: "answering", effects: [] },
    { name: "not one whose todo closed meanwhile", f: facts({ verdict: STALLED, parkable: true, todoOpen: false }), askNudge: null, effects: [] },
    { name: "not one whose task started", f: facts({ verdict: STALLED, parkable: true, todoOpen: true, realTask: true }), askNudge: null, effects: [] },
    { name: "not a session that is not a Do", f: facts({ verdict: STALLED, todoOpen: true }), askNudge: null, effects: [] },
    { name: "parks one asking whose todo holds a wait or rest, untold", f: facts({ parkable: true, todoOpen: true, todoWakes: true }), askNudge: "answering", effects: parked("asking") },
    { name: "parks a stall whose todo holds nothing, untold", f: facts({ verdict: STALLED, parkable: true, todoOpen: true, todoWakes: false }), askNudge: null, effects: parked("stalled") },
  ] as const)("park: $name", ({ f, askNudge, effects }) => {
    expect(fired("park", f, state({ askNudge, due: { park: NOW } })).effects).toEqual(effects);
  });

  // AFK-3840: told once that nothing will wake it, then parked as before.
  const nothingWakes = facts({ parkable: true, todoOpen: true, todoWakes: false });
  it.each([
    { name: "tells a Do still asking whose todo holds nothing", f: nothingWakes, noWake: null, effects: [{ type: "send", hold: "no_wake" }], after: "sent" },
    { name: "parks it at the rest after its answer", f: nothingWakes, noWake: "answering", effects: parked("asking"), after: "answering" },
    { name: "not one with a real task running", f: facts({ parkable: true, todoOpen: true, todoWakes: false, realTask: true }), noWake: null, effects: [], after: null },
    { name: "not one whose todo was not read", f: facts({ parkable: true, todoOpen: true }), noWake: null, effects: parked("asking"), after: null },
  ] as const)("park, no-wake: $name", ({ f, noWake, effects, after }) => {
    const out = fired("park", f, state({ askNudge: "answering", noWake, due: { park: NOW } }));
    expect(out.effects).toEqual(effects);
    expect(out.state.noWake).toBe(after);
  });

  it("park: waits behind an armed close nudge, then parks once it has gone", () => {
    const f = facts({ verdict: DEMOTED, parkable: true, todoOpen: true, todoWakes: true });
    const out = fired("park", f, state({ askNudge: "answering", due: { park: NOW, close_nudge: NOW + 5_000 } }));
    expect(out.effects).toEqual([due("park", NOW + 5_000 + PARK_AFTER_CLOSE_NUDGE_MS)]);
    expect(out.state.due).toEqual({ close_nudge: NOW + 5_000, park: NOW + 5_000 + PARK_AFTER_CLOSE_NUDGE_MS });
    const later = step(out.state, { type: "fired", hold: "close_nudge", facts: { ...f, humanWatcher: true } }, NOW + 5_000);
    expect(later.effects).toEqual([]);
    expect(step(later.state, { type: "fired", hold: "park", facts: f }, NOW + 65_000).effects).toEqual(parked("asking"));
  });

  it.each([
    { name: "lifts a waiting rest, saying how long it waited", f: facts({ verdict: WAITING }), effects: [{ type: "lift", waitedMs: WAITING_CEILING_MS }] },
    { name: "not one that is no longer waiting", f: facts(), effects: [] },
    { name: "not one on its way out", f: facts({ verdict: WAITING, finishing: true }), effects: [] },
    { name: "not one ended by hand", f: facts({ verdict: WAITING, endedByHand: true }), effects: [] },
    // AFK-13477: a Do the ceiling would park hears first, with no lift.
    {
      name: "tells a Do on a real task once, neither lifting nor parking it",
      f: facts({ verdict: WAITING, realTask: true, parkable: true, todoOpen: true }),
      effects: [{ type: "send", hold: "ceiling_told" }],
    },
    { name: "lifts but parks no Do in a turn the user started", f: facts({ verdict: WAITING, realTask: true, parkable: true, todoOpen: true, userTurn: true }), effects: [{ type: "lift", waitedMs: WAITING_CEILING_MS }] },
    { name: "lifts but parks no Do a Do is asking", f: facts({ verdict: WAITING, realTask: true, parkable: true, todoOpen: true, asked: true }), effects: [{ type: "lift", waitedMs: WAITING_CEILING_MS }] },
    { name: "lifts but parks no Do whose todo closed", f: facts({ verdict: WAITING, realTask: true, parkable: true, todoOpen: false }), effects: [{ type: "lift", waitedMs: WAITING_CEILING_MS }] },
    { name: "lifts but parks nothing that is not a Do", f: facts({ verdict: WAITING, realTask: true, todoOpen: true }), effects: [{ type: "lift", waitedMs: WAITING_CEILING_MS }] },
    { name: "parks no Do on a card", f: facts({ verdict: WAITING, realTask: true, parkable: true, todoOpen: true, status: "awaiting_permission" }), effects: [] },
  ] as { name: string; f: RestFacts; effects: HoldEffect[] }[])("ceiling: $name", ({ f, effects }) => {
    const out = fired("ceiling", f, state({ waitingSince: NOW - WAITING_CEILING_MS, due: { ceiling: NOW } }));
    expect(out.effects).toEqual(effects);
  });

  /*
   * AFK-13477: the hour ceiling tells a Do it would park once, and parks it
   * at the next firing. AFK-2973's park, a Do lifted giving its slot back
   * with its hung task, now comes an hour after the telling.
   */
  describe("told first (AFK-13477)", () => {
    const onTask = facts({ verdict: WAITING, realTask: true, parkable: true, todoOpen: true });
    const told = () => fired("ceiling", onTask, state({ waitingSince: NOW - WAITING_CEILING_MS, due: { ceiling: NOW } }));

    it("marks the Do told and starts its clock again from the telling", () => {
      const out = told();
      expect(out.state.ceilingTold).toBe(true);
      expect(out.state.waitingSince).toBe(NOW);
    });

    it("parks it as it lifts it at the next firing", () => {
      const from = state({ ceilingTold: true, waitingSince: NOW - WAITING_CEILING_MS, due: { ceiling: NOW } });
      expect(fired("ceiling", onTask, from).effects).toEqual([{ type: "lift", waitedMs: WAITING_CEILING_MS }, ...parked("waiting")]);
    });

    it("keeps the mark through a peer's message and the rest it carries, which keeps the telling's clock", () => {
      const began = step(told().state, { type: "turnBegan", fresh: true }, NOW + 60_000);
      expect(began.state.ceilingTold).toBe(true);
      const carried: HoldEvent = { type: "rested", how: "carried", stands: { answered: false }, verdict: WAITING, doTodo: true, endsOnFinish: false, facts: onTask };
      const rested = step(began.state, carried, NOW + 61_000);
      expect(rested.state.ceilingTold).toBe(true);
      expect(rested.state.due.ceiling).toBe(NOW + WAITING_CEILING_MS);
      expect(step(rested.state, { type: "fired", hold: "ceiling", facts: onTask }, NOW + WAITING_CEILING_MS).effects).toEqual([
        { type: "lift", waitedMs: WAITING_CEILING_MS },
        ...parked("waiting"),
      ]);
    });

    it("forgets the mark once a rest waits on no real task, so its task ending normally parks nothing", () => {
      const ended = step(told().state, { type: "rested", how: "judged", verdict: NEEDS_YOU, doTodo: true, endsOnFinish: false, facts: facts({ parkable: true, todoOpen: true }) }, NOW + 60_000);
      expect(ended.state.ceilingTold).toBe(false);
      expect(ended.state.due.ceiling).toBeUndefined();
      expect(ended.effects).not.toContainEqual(parked("waiting")[0]);
    });

    it("tells a Do again on a later wait, once the told one ended", () => {
      const ended = step(told().state, { type: "rested", how: "judged", verdict: NEEDS_YOU, doTodo: true, endsOnFinish: false, facts: facts({ parkable: true, todoOpen: true }) }, NOW + 60_000);
      const waits = step(ended.state, { type: "rested", how: "judged", verdict: WAITING, doTodo: true, endsOnFinish: false, facts: onTask }, NOW + 120_000);
      expect(step(waits.state, { type: "fired", hold: "ceiling", facts: onTask }, NOW + 120_000 + WAITING_CEILING_MS).effects).toEqual([{ type: "send", hold: "ceiling_told" }]);
    });
  });
});

describe("viewerLeft and released", () => {
  it.each([
    { name: "counts an armed nudge's cool-down from the last viewer leaving", askNudge: "armed", viewers: 0, ask: NOW + INBOX_STUCK_COOL_MS },
    { name: "not while another still watches", askNudge: "armed", viewers: 1, ask: undefined },
    { name: "not a nudge already sent", askNudge: "sent", viewers: 0, ask: undefined },
  ] as const)("$name", ({ askNudge, viewers, ask }) => {
    expect(step(state({ askNudge }), { type: "viewerLeft", facts: facts({ viewers }) }, NOW).state.due.ask_nudge).toBe(ask);
  });

  it.each([
    { name: "holds a finished session afresh once the last Do asking lets go", from: state(), f: facts({ verdict: FINISHED }), finish: NOW + FINISH_HOLD_MS },
    { name: "leaves one already held to its own timer", from: state({ due: { finish: 5 } }), f: facts({ verdict: FINISHED }), finish: 5 },
    { name: "leaves one resting waiting up", from: state(), f: facts({ verdict: WAITING }), finish: undefined },
    { name: "leaves one another Do still asks", from: state(), f: facts({ verdict: FINISHED, asked: true }), finish: undefined },
  ])("$name", ({ from, f, finish }) => {
    expect(step(from, { type: "released", endsOnFinish: true, facts: f }, NOW).state.due.finish).toBe(finish);
  });
});

describe("adoption (AFK-862, AFK-998, AFK-1088, AFK-1136)", () => {
  const nudge = (over: Partial<Extract<HoldEvent, { type: "adoptedNudge" }>> = {}): HoldEvent => ({
    type: "adoptedNudge",
    busy: false,
    turnsSinceNudge: null,
    carriedSinceAnswer: false,
    restedAt: NOW - 30_000,
    doTodo: false,
    facts: facts(),
    ...over,
  });
  it.each([
    { name: "the nudge's own turn, adopted midway, is answering", event: nudge({ busy: true, turnsSinceNudge: 1 }), askNudge: "answering", effects: [] },
    { name: "a rest after only carried rests since is still answering", event: nudge({ turnsSinceNudge: 3, carriedSinceAnswer: true }), askNudge: "answering", effects: [] },
    { name: "one asking is armed for a whole cool-down after adoption, spaced", event: nudge(), askNudge: "armed", effects: [{ ...due("ask_nudge", NOW + ADOPTED_VIEWERS_BACK_MS), spaced: true }] },
    { name: "one that rested just now waits out its own cool-down", event: nudge({ restedAt: NOW }), askNudge: "armed", effects: [{ ...due("ask_nudge", NOW + INBOX_STUCK_COOL_MS), spaced: true }] },
    { name: "not one adopted mid-turn", event: nudge({ busy: true }), askNudge: null, effects: [] },
    { name: "not a stall", event: nudge({ facts: facts({ verdict: STALLED }) }), askNudge: null, effects: [] },
    { name: "not a turn the user started", event: nudge({ facts: facts({ userTurn: true }) }), askNudge: null, effects: [] },
    { name: "not a Do whose close nudge was the better question", event: nudge({ doTodo: true, facts: facts({ verdict: DEMOTED }) }), askNudge: null, effects: [] },
    { name: "one told nothing will wake it, its answer under way, stays told", event: nudge({ busy: true, turnsSinceNudge: 2, turnsSinceNoWake: 1 }), askNudge: "answering", noWake: "answering", effects: [] },
    { name: "and one told before its answer began", event: nudge({ turnsSinceNudge: 1, turnsSinceNoWake: 0 }), askNudge: "answering", noWake: "sent", effects: [] },
    { name: "one past its no-wake round is nudged afresh, as live", event: nudge({ turnsSinceNudge: 3, turnsSinceNoWake: 2 }), askNudge: "armed", effects: [{ ...due("ask_nudge", NOW + ADOPTED_VIEWERS_BACK_MS), spaced: true }] },
  ] as const)("$name", ({ event, askNudge, effects, ...rest }) => {
    const out = step(NO_HOLDS, event, NOW);
    expect(out.state.askNudge).toBe(askNudge);
    expect(out.state.noWake).toBe("noWake" in rest ? rest.noWake : null);
    expect(out.effects).toEqual(effects);
  });

  /*
   * AFK-13477: a Do the ceiling told before a restart is parked at the next
   * firing after it, never told again, and one never told is told.
   */
  it.each([
    { name: "a Do the ceiling told is parked at its next firing, not told again", ceilingTold: true, effects: [{ type: "lift", waitedMs: 2 * WAITING_CEILING_MS }, { type: "end", by: "parked", why: "waiting" }] },
    { name: "a Do it never told is told", ceilingTold: false, effects: [{ type: "send", hold: "ceiling_told" }] },
  ] as const)("$name", ({ ceilingTold, effects }) => {
    const onTask = facts({ verdict: WAITING, realTask: true, parkable: true, todoOpen: true });
    const read = step(NO_HOLDS, nudge({ ceilingTold, facts: onTask }), NOW);
    expect(read.state.ceilingTold).toBe(ceilingTold);
    const armed = step(read.state, adopted({ restedAt: NOW - 2 * WAITING_CEILING_MS, facts: onTask }), NOW);
    expect(armed.state.due.ceiling).toBe(NOW);
    expect(step(armed.state, { type: "fired", hold: "ceiling", facts: onTask }, NOW).effects).toEqual(effects);
  });

  const adopted = (over: Partial<Extract<HoldEvent, { type: "adopted" }>> = {}): HoldEvent => ({
    type: "adopted",
    restedAt: NOW - 4 * 60_000,
    asked: false,
    storedCard: false,
    endsOnFinish: true,
    facts: facts(),
    ...over,
  });
  it.each([
    { name: "a finished session is held for what is left of the hold", event: adopted({ facts: facts({ verdict: FINISHED }) }), due: { finish: NOW + 6 * 60_000 } },
    { name: "one past the hold fires at once", event: adopted({ restedAt: NOW - FINISH_HOLD_MS - 1, facts: facts({ verdict: FINISHED }) }), due: { finish: NOW } },
    { name: "not where Dos had routed questions to it", event: adopted({ asked: true, facts: facts({ verdict: FINISHED }) }), due: {} },
    { name: "a Do is parked for what is left", event: adopted({ facts: facts({ verdict: STALLED, parkable: true, todoOpen: true }) }), due: { park: NOW + 6 * 60_000 } },
    { name: "the ceiling counts from when it came to rest", event: adopted({ restedAt: NOW - 40 * 60_000, facts: facts({ verdict: WAITING, realTask: true }) }), due: { ceiling: NOW + 20 * 60_000 } },
    { name: "the ceiling fires at once past the hour", event: adopted({ restedAt: NOW - 2 * WAITING_CEILING_MS, facts: facts({ verdict: WAITING, realTask: true }) }), due: { ceiling: NOW } },
    { name: "no ceiling on a waiting with no real task", event: adopted({ facts: facts({ verdict: WAITING }) }), due: {} },
    { name: "no ceiling on a stored card's waiting", event: adopted({ storedCard: true, facts: facts({ verdict: WAITING, realTask: true }) }), due: {} },
  ])("$name", ({ event, due: d }) => {
    expect(step(NO_HOLDS, event, NOW).state.due).toEqual(d);
  });

  it("ends an adopted Do whose todo has closed", () => {
    expect(step(NO_HOLDS, adopted({ facts: facts({ verdict: STALLED, parkable: true, todoOpen: false }) }), NOW).effects).toEqual([{ type: "end", by: "closed" }]);
  });
});

/*
 * AFK-9961: a session's answer to the ask nudge stands for the rests after
 * it, until one still asks once judged or a person's turn rests, so the
 * status turns a tell starts after it read as the answer said.
 */
describe("an answered nudge stands (AFK-9961)", () => {
  const rested = (verdict: RestVerdict, how: "judged" | "carried" | "peer" = "judged", f = facts({ verdict })): HoldEvent => ({
    type: "rested",
    how,
    verdict,
    doTodo: false,
    endsOnFinish: true,
    facts: f,
  });

  it("marks the answer at its own rest where that rest doesn't ask, and keeps it past the turns after", () => {
    let s = step(state({ askNudge: "sent" }), { type: "turnBegan", fresh: true }, NOW).state;
    expect(s.askNudge).toBe("answering");
    expect(s.answered).toBe(false);
    s = step(s, rested({ ...WAITING, said: "needs_you" }), NOW).state;
    expect(s.answered).toBe(true);
    s = step(s, { type: "turnBegan", fresh: true }, NOW).state;
    expect(s.askNudge).toBe(null);
    expect(s.answered).toBe(true);
  });

  it("never marks an answer that still asks, so the rest after it is listed", () => {
    let s = step(state({ askNudge: "sent" }), { type: "turnBegan", fresh: true }, NOW).state;
    s = step(s, rested(NEEDS_YOU), NOW).state;
    expect(s.answered).toBe(false);
    expect(s.askNudge).toBe("answering");
  });

  it.each([
    { name: "a judged rest that still asks ends it", event: rested(NEEDS_YOU), answered: false },
    { name: "a peer's turn judged to ask anew ends it", event: rested(NEEDS_YOU, "peer"), answered: false },
    { name: "a person's turn ends it", event: rested(WAITING, "judged", facts({ verdict: WAITING, userTurn: true })), answered: false },
    { name: "a rest the answer stood on keeps it", event: rested({ ...WAITING, said: "needs_you" }), answered: true },
    { name: "a carried rest keeps it", event: rested(NEEDS_YOU, "carried"), answered: true },
    { name: "a finished rest keeps it", event: rested(FINISHED), answered: true },
  ])("$name", ({ event, answered }) => {
    expect(step(state({ answered: true }), event, NOW).state.answered).toBe(answered);
  });

  it("is read back at an adoption from an answer's rest that asks nothing, and not midway through it", () => {
    const adopted = (busy: boolean, verdict: RestVerdict) =>
      step(NO_HOLDS, { type: "adoptedNudge", busy, turnsSinceNudge: 1, carriedSinceAnswer: false, restedAt: null, doTodo: false, facts: facts({ verdict }) }, NOW).state.answered;
    expect(adopted(false, WAITING)).toBe(true);
    expect(adopted(false, NEEDS_YOU)).toBe(false);
    expect(adopted(true, WAITING)).toBe(false);
  });
});

describe("one nudge per rest, end to end", () => {
  it("arms, sends, answers, and never arms again until a judged rest", () => {
    let s = NO_HOLDS;
    const go = (e: HoldEvent) => (s = step(s, e, NOW).state);
    go({ type: "settled", facts: facts() });
    go({ type: "fired", hold: "ask_nudge", facts: facts() });
    expect(s.askNudge).toBe("sent");
    go({ type: "turnBegan", fresh: true });
    expect(s.askNudge).toBe("answering");
    go({ type: "settled", facts: facts() });
    expect(s.due).toEqual({});
    go({ type: "turnBegan", fresh: true });
    go({ type: "rested", how: "carried", verdict: NEEDS_YOU, stands: { answered: true }, doTodo: false, endsOnFinish: true, facts: facts() });
    go({ type: "settled", facts: facts() });
    expect(s.askNudge).toBe("answering");
    expect(s.due).toEqual({});
  });

  it("keeps a Do that said it finished off the Inbox until its close nudge has asked it (AFK-13478)", () => {
    let s = NO_HOLDS;
    let effects: HoldEffect[] = [];
    const f = facts({ verdict: DEMOTED, todoOpen: true });
    const go = (e: HoldEvent, at = NOW) => ({ state: s, effects } = step(s, e, at));
    go({ type: "settled", facts: f });
    go({ type: "rested", how: "judged", verdict: DEMOTED, doTodo: true, endsOnFinish: false, facts: f });
    expect(asksFirst(s)).toBe(true);
    // The ask nudge stands aside at the cool-down, and the close nudge still holds it.
    go({ type: "fired", hold: "ask_nudge", facts: f }, NOW + INBOX_STUCK_COOL_MS);
    expect(s.askNudge).toBe(null);
    expect(asksFirst(s)).toBe(true);
    go({ type: "fired", hold: "close_nudge", facts: f }, NOW + CLOSE_NUDGE_HOLD_MS);
    expect(effects).toEqual([{ type: "send", hold: "close_nudge" }]);
    expect(asksFirst(s)).toBe(false);
  });

  it("lets go of a Do whose close nudge found its todo closed, sending nothing (AFK-13478)", () => {
    const f = facts({ verdict: DEMOTED, todoOpen: false });
    const out = step(state({ due: { close_nudge: NOW } }), { type: "fired", hold: "close_nudge", facts: f }, NOW);
    expect(out.effects).toEqual([]);
    expect(asksFirst(out.state)).toBe(false);
  });

  it("tells a Do nothing will wake it once, and parks it at the rest after its answer (AFK-3840)", () => {
    let s = NO_HOLDS;
    let effects: HoldEffect[] = [];
    const f = facts({ parkable: true, todoOpen: true, todoWakes: false });
    const go = (e: HoldEvent) => ({ state: s, effects } = step(s, e, NOW));
    go({ type: "settled", facts: f });
    go({ type: "fired", hold: "ask_nudge", facts: f });
    go({ type: "turnBegan", fresh: true });
    go({ type: "settled", facts: f });
    go({ type: "fired", hold: "park", facts: f });
    expect(effects).toEqual([{ type: "send", hold: "no_wake" }]);
    go({ type: "turnBegan", fresh: true });
    go({ type: "settled", facts: f });
    expect(s.due).toEqual({ park: NOW + FINISH_HOLD_MS });
    go({ type: "fired", hold: "park", facts: f });
    expect(effects).toEqual([{ type: "end", by: "parked", why: "asking" }]);
  });
});

/*
 * AFK-8246: a role session idle on a rest nothing of its own ends — `waiting`
 * with no real task, its own stored questions or none, or `stalled` — is
 * ended `ROLE_WARM_MS` after that rest. AFK-8272 widened `idles` to an
 * exploration at product altitude, which `session-manager-rest.test.ts`
 * reads off the row. A Do and anything not read so keep what they had.
 */
describe("idle: a role's or an exploration's session idle on a rest nothing of its own ends", () => {
  const ROLE_WAITING = facts({ verdict: WAITING, idles: true });
  const rested = (verdict: RestVerdict, over: Partial<RestFacts> = {}, how: "judged" | "carried" | "peer" = "judged", storedCard = false): HoldEvent => ({
    type: "rested",
    how,
    verdict,
    doTodo: false,
    endsOnFinish: false,
    ...(storedCard ? { storedCard } : {}),
    facts: facts({ verdict, idles: true, ...over }),
  });
  const ARMED = state({ due: { idle: NOW + ROLE_WARM_MS } });

  it.each([
    { name: "a judged waiting rest with no real task", event: rested(WAITING) },
    { name: "a waiting rest carried by a peer's message", event: rested(WAITING, {}, "carried") },
    { name: "a peer's turn judged waiting", event: rested(WAITING, {}, "peer") },
    { name: "a waiting rest on a stored question of its own", event: rested({ state: "waiting", line: "Asked Laurence in the Inbox" }, {}, "carried", true) },
    { name: "a stalled rest", event: rested(STALLED) },
    { name: "a stalled rest with a task live", event: rested(STALLED, { realTask: true }) },
  ])("arms an hour on $name", ({ event }) => {
    expect(step(NO_HOLDS, event, NOW).state.due.idle).toBe(NOW + ROLE_WARM_MS);
  });

  it.each([
    { name: "a real task live", event: rested(WAITING, { realTask: true }), due: { ceiling: NOW + WAITING_CEILING_MS } },
    { name: "needs you", event: rested(NEEDS_YOU), due: {} },
    { name: "finished", event: rested(FINISHED), due: {} },
    { name: "a session on its way out", event: rested(WAITING, { finishing: true }), due: {} },
    { name: "a session not read as a role or an exploration", event: rested(WAITING, { idles: undefined }), due: {} },
    { name: "a Do", event: rested(WAITING, { idles: false, parkable: true }), due: {} },
  ])("arms nothing on $name", ({ event, due }) => {
    expect(step(NO_HOLDS, event, NOW).state.due).toEqual(due);
  });

  it("counts from each rest, so a peer's message gives it a whole hour again", () => {
    const from = state({ due: { idle: NOW - 1 } });
    expect(step(from, rested(WAITING, {}, "carried"), NOW).state.due.idle).toBe(NOW + ROLE_WARM_MS);
  });

  it("is cancelled by any turn beginning", () => {
    const out = step(ARMED, { type: "turnBegan", fresh: true }, NOW);
    expect(out.state.due).toEqual({});
    expect(out.effects).toEqual([{ type: "cancel", hold: "idle" }]);
  });

  const fired = (over: Partial<RestFacts>, verdict: RestVerdict = WAITING) =>
    step(ARMED, { type: "fired", hold: "idle", facts: facts({ verdict, idles: true, idleHeld: false, ...over }) }, NOW + ROLE_WARM_MS);

  it.each([
    { name: "waiting with no task", verdict: WAITING },
    { name: "stalled", verdict: STALLED },
  ])("ends one still idle and $name once the hour is up", ({ verdict }) => {
    const out = fired({}, verdict);
    expect(out.effects).toEqual([{ type: "end", by: "idle" }]);
    expect(out.state.due).toEqual({});
  });

  it.each([
    { name: "a turn running", over: { status: "running" } },
    { name: "a session finishing", over: { finishing: true } },
    { name: "a session ended by hand", over: { endedByHand: true } },
    { name: "a real task live on a waiting rest", over: { realTask: true } },
    { name: "a rest that has moved to needs you", over: { rest: { ...NEEDS_YOU, read: false } } },
  ] as const)("leaves $name, for its next rest to arm", ({ over }) => {
    const out = fired(over as Partial<RestFacts>);
    expect(out.effects).toEqual([]);
    expect(out.state.due).toEqual({});
  });

  it.each([
    { name: "a Do still putting questions to it", over: { asked: true } },
    { name: "a viewer on it", over: { viewers: 1 } },
    { name: "a taken finding, a usage window or the sitting it presents", over: { idleHeld: true } },
    { name: "a read of what holds it that failed", over: { idleHeld: true } },
    { name: "nothing read of what holds it", over: { idleHeld: undefined } },
  ])("spares one held by $name, and asks again an hour on", ({ over }) => {
    const out = fired(over);
    expect(out.effects).toEqual([due("idle", NOW + 2 * ROLE_WARM_MS)]);
    expect(out.state.due).toEqual({ idle: NOW + 2 * ROLE_WARM_MS });
  });

  it("arms an adopted session from the rest it came to before the restart, past the hour once viewers could be back", () => {
    const adopted = (restedAt: number) =>
      step(NO_HOLDS, { type: "adopted", restedAt, asked: false, storedCard: false, endsOnFinish: false, facts: ROLE_WAITING }, NOW);
    expect(adopted(NOW - 40 * 60_000).state.due).toEqual({ idle: NOW + 20 * 60_000 });
    expect(adopted(NOW - 9 * ROLE_WARM_MS).state.due).toEqual({ idle: NOW + ADOPTED_VIEWERS_BACK_MS });
    expect(step(NO_HOLDS, { type: "adopted", restedAt: NOW - 9 * ROLE_WARM_MS, asked: false, storedCard: true, endsOnFinish: false, facts: ROLE_WAITING }, NOW).state.due).toEqual({ idle: NOW + ADOPTED_VIEWERS_BACK_MS });
  });

  // AFK-8272: a fresh server reads no viewer until pages reconnect, and an
  // exploration is often open on someone's screen.
  it("spares an adopted session past the hour whose viewer is back inside the adoption's window", () => {
    const back = NOW + ADOPTED_VIEWERS_BACK_MS;
    const adopted = step(NO_HOLDS, { type: "adopted", restedAt: NOW - 9 * ROLE_WARM_MS, asked: false, storedCard: false, endsOnFinish: false, facts: ROLE_WAITING }, NOW);
    expect(adopted.effects).not.toContainEqual({ type: "end", by: "idle" });
    const out = step(adopted.state, { type: "fired", hold: "idle", facts: facts({ verdict: WAITING, idles: true, idleHeld: false, viewers: 1 }) }, back);
    expect(out.effects).toEqual([due("idle", back + ROLE_WARM_MS)]);
    const gone = step(out.state, { type: "fired", hold: "idle", facts: facts({ verdict: WAITING, idles: true, idleHeld: false }) }, back + ROLE_WARM_MS);
    expect(gone.effects).toEqual([{ type: "end", by: "idle" }]);
  });

  it("leaves a Do with the park, and arms no idle hold on it", () => {
    const doStalled = facts({ verdict: STALLED, parkable: true, todoOpen: true, idles: false });
    const out = step(NO_HOLDS, { type: "settled", facts: doStalled }, NOW);
    expect(out.state.due.park).toBe(NOW + FINISH_HOLD_MS);
    expect(out.state.due.idle).toBeUndefined();
    expect(step(NO_HOLDS, rested(STALLED, { idles: false, parkable: true }), NOW).state.due).toEqual({});
  });
});

describe("idle: an exploration's rest that asks a person (AFK-13839)", () => {
  const rested = (verdict: RestVerdict, over: Partial<RestFacts> = {}, how: "judged" | "carried" | "peer" = "judged"): HoldEvent => ({
    type: "rested",
    how,
    verdict,
    doTodo: false,
    endsOnFinish: false,
    facts: facts({ verdict, idles: true, ...over }),
  });
  const ARMED = state({ due: { idle: NOW + ROLE_WARM_MS } });
  const fired = (over: Partial<RestFacts>, verdict: RestVerdict = WAITING) =>
    step(ARMED, { type: "fired", hold: "idle", facts: facts({ verdict, idles: true, idleHeld: false, ...over }) }, NOW + ROLE_WARM_MS);
  /*
   * AFK-13839: an exploration's rest that asks a person ends the same way,
   * an hour after it, with the same spares; a role's is left alone.
   */
  const ASKING = facts({ verdict: NEEDS_YOU, idles: true, explores: true });

  it.each([
    { name: "a judged rest", how: "judged" as const },
    { name: "a carried rest", how: "carried" as const },
    { name: "a peer's turn judged to ask", how: "peer" as const },
  ])("arms an hour on an exploration's $name that asks a person", ({ how }) => {
    expect(step(NO_HOLDS, rested(NEEDS_YOU, { explores: true }, how), NOW).state.due.idle).toBe(NOW + ROLE_WARM_MS);
  });

  it.each([
    { name: "a role's rest that asks a person", over: { explores: false } },
    { name: "a rest whose session was not read as an exploration", over: { explores: undefined } },
    { name: "a client's exploration, which the idle hold doesn't cover", over: { idles: false, explores: false } },
  ])("arms nothing on $name", ({ over }) => {
    expect(step(NO_HOLDS, rested(NEEDS_YOU, over), NOW).state.due).toEqual({});
  });

  it("ends an exploration still asking once the hour is up, marked asking", () => {
    const out = fired({ explores: true }, NEEDS_YOU);
    expect(out.effects).toEqual([{ type: "end", by: "idle", asking: true }]);
    expect(out.state.due).toEqual({});
  });

  it("ends an exploration whose waiting rest has moved to asking, marked asking", () => {
    expect(fired({ explores: true, rest: { ...NEEDS_YOU, read: false } }).effects).toEqual([{ type: "end", by: "idle", asking: true }]);
  });

  it("ends an exploration that has moved from asking to waiting on nothing unmarked", () => {
    expect(fired({ explores: true }, WAITING).effects).toEqual([{ type: "end", by: "idle" }]);
  });

  it.each([
    { name: "a Do still putting questions to it", over: { asked: true } },
    { name: "a viewer on it", over: { viewers: 1 } },
    { name: "a taken finding, a usage window or the sitting it presents", over: { idleHeld: true } },
    { name: "nothing read of what holds it", over: { idleHeld: undefined } },
  ])("spares an exploration asking held by $name, and asks again an hour on", ({ over }) => {
    const out = fired({ explores: true, ...over }, NEEDS_YOU);
    expect(out.effects).toEqual([due("idle", NOW + 2 * ROLE_WARM_MS)]);
  });

  it.each([
    { name: "a turn running", over: { status: "running" } },
    { name: "a session finishing", over: { finishing: true } },
    { name: "a session ended by hand", over: { endedByHand: true } },
  ] as const)("leaves an exploration asking with $name", ({ over }) => {
    expect(fired({ explores: true, ...(over as Partial<RestFacts>) }, NEEDS_YOU).effects).toEqual([]);
  });

  it("arms an exploration adopted asking from the rest it came to before the restart", () => {
    const adopted = (restedAt: number) =>
      step(NO_HOLDS, { type: "adopted", restedAt, asked: false, storedCard: false, endsOnFinish: false, facts: ASKING }, NOW);
    expect(adopted(NOW - 40 * 60_000).state.due).toEqual({ idle: NOW + 20 * 60_000 });
    expect(adopted(NOW - 9 * ROLE_WARM_MS).state.due).toEqual({ idle: NOW + ADOPTED_VIEWERS_BACK_MS });
    expect(step(NO_HOLDS, { type: "adopted", restedAt: NOW - 9 * ROLE_WARM_MS, asked: false, storedCard: false, endsOnFinish: false, facts: { ...ASKING, explores: false } }, NOW).state.due).toEqual({});
  });
});

describe("endsForRoom: a role idle where a Do or a Verify waits for room (AFK-11533)", () => {
  const idle = (over: Partial<RestFacts> = {}, verdict: RestVerdict = WAITING) => facts({ verdict, idles: true, idleHeld: false, ...over });

  it.each([
    { name: "waiting on no task", verdict: WAITING },
    { name: "stalled", verdict: STALLED },
    { name: "finished", verdict: FINISHED },
  ])("ends a role's or an exploration's session $name", ({ verdict }) => {
    expect(endsForRoom(idle({}, verdict))).toBe(true);
  });

  it.each([
    { name: "a viewer on it", over: { viewers: 1 } },
    { name: "a real task live", over: { realTask: true } },
    { name: "a Do still putting questions to it", over: { asked: true } },
    { name: "a finding it holds, a usage window or the sitting it presents", over: { idleHeld: true } },
    { name: "nothing read of what holds it", over: { idleHeld: undefined } },
    { name: "a turn running", over: { status: "running" } },
    { name: "a session finishing", over: { finishing: true } },
    { name: "a session ended by hand", over: { endedByHand: true } },
    { name: "a Do", over: { idles: false, parkable: true } },
    { name: "a session not read as a role or an exploration", over: { idles: undefined } },
  ] as const)("spares $name", ({ over }) => {
    expect(endsForRoom(idle(over as Partial<RestFacts>))).toBe(false);
  });

  it.each([
    { name: "a role's rest that needs you", verdict: NEEDS_YOU },
    { name: "a session with no verdict", verdict: null },
  ])("spares $name", ({ verdict }) => {
    expect(endsForRoom(facts({ verdict, idles: true, idleHeld: false }))).toBe(false);
    expect(endsForRoom(facts({ verdict, idles: true, explores: false, idleHeld: false }))).toBe(false);
  });

  // AFK-13839: the idle hold now ends an exploration asking a person in time, so room comes sooner.
  it("ends an exploration's session asking a person, with the idle hold's spares", () => {
    const asking = (over: Partial<RestFacts> = {}) => idle({ explores: true, ...over }, NEEDS_YOU);
    expect(endsForRoom(asking())).toBe(true);
    for (const over of [{ viewers: 1 }, { asked: true }, { idleHeld: true }, { idleHeld: undefined }, { status: "running" as const }, { endedByHand: true }]) {
      expect(endsForRoom(asking(over))).toBe(false);
    }
    expect(endsForRoom(facts({ verdict: null, idles: true, explores: true, idleHeld: false }))).toBe(false);
  });
});
