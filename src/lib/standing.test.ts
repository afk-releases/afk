import { describe, expect, it } from "vitest";
import type { Standing, TodoVerify } from "./domain/activity";
import type { WaitChain } from "./domain/route-contracts";
import type { TodoJourney } from "./domain/todo-journey";
import type { ListedTodo, Todo } from "./domain/todos";
import { NO_FACTS, notNow, placeRefusal, standingOf, todoPlace, type StandingFacts } from "./standing";
import { inLine, pulledByRows, UPKEEP, waitingTodos } from "./order";
import { projected } from "./order-horizon";
import { readyBlock } from "./ready";
import { activityRowState } from "./plan-read";
import { journeySteps, verifyStep } from "./journey-steps";
import { NO_NEEDS, NO_PLACING } from "./todo-reading";
import { sentBackLine, verifyingLine } from "./verify-words";
import { onTitle, placeUnavailable } from "@/components/PlaceButton";

/*
 * Where an open todo stands (AFK-2011), as one table: a todo and its facts,
 * the standing `standingOf` reads, and what each surface then says of it.
 * A row per defect the standing fixed, then the order of rules, then that
 * every kind agrees with the sweep's own `inLine`.
 */

const T0 = "2026-10-26T10:00:00.000Z";
const at = (hours: number) => new Date(Date.parse(T0) + hours * 3600_000).toISOString();

function todo(over: Partial<Todo> = {}): Todo {
  return {
    id: "t1",
    ref: "AFK-1",
    productId: "p1",
    title: "a todo",
    body: "",
    state: "open",
    outcome: null,
    creator: "human",
    creatorSessionId: null,
    filerPart: null,
    kind: null,
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: T0,
    updatedAt: T0,
    rankedAt: T0,
    closedAt: null,
    onActivityAt: null,
    restAt: null,
    restWhy: null,
    restFor: null,
    waitOn: null,
    waitMetAt: null,
    parkSurfacedAt: null,
    surfacesOn: null,
    awaits: null,
    awaitSetAt: null,
    awaitRecheckOn: null,
    awaitLiftedAt: null,
    awaitLifted: null,
    icedAt: null,
    stoppedAt: null,
    stoppedBy: null,
    upkeepPosition: null,
    incident: null,
    incidentAt: null,
    milestoneAt: null,
    epicId: null,
    acceptance: null,
    hold: null,
    holdAction: null,
    holdCheck: null,
    issue: null,
    askWorking: null,
    askSteps: null,
    askDue: null,
    handedBackAt: null,
    handedBackBy: null,
    sentBackAt: null,
    sentBackStep: null,
    sentBackBy: null,
    sentBackReason: null,
    askRaisedAt: null,
    askTicks: null,
    askTicksRewrite: null,
    clickOp: null,
    readinessCheckedAt: null,
    readinessAskedAt: null,
    readinessWokenAt: null,
    startFailedAt: null,
    startFailedWhy: null,
    startFailures: 0,
    filer: null,
    owner: null,
    accountId: null,
    ...over,
  };
}

const facts = (over: Partial<StandingFacts> = {}): StandingFacts => ({ ...NO_FACTS, ...over });
const onBoard = { onActivityAt: T0 };
const behindAsk: WaitChain = { behind: { act: "ask", ref: "AFK-2", productId: "p1", direct: true }, fixes: [] };
const verifyLive: Pick<TodoVerify, "live"> = { live: true };

/** The journey's steps for a todo with this standing, said as `tone:Label words`. */
function journeySaid(t: Todo, standing: Standing, dos = true): string[] {
  const journey: TodoJourney = {
    dos: dos ? { firstId: "s1", lastId: "s1", count: 1, startedAt: at(-2), lastAt: at(-1) } : null,
    landings: [],
    verify: [],
    projectedStart: null,
    standing,
    releasesHref: "/p/acme/releases",
    roadmapHref: "/p/acme/roadmap",
  };
  return journeySteps(t, { filedBy: null, needs: NO_NEEDS, session: null, placing: NO_PLACING }, journey, null, Date.parse(at(1))).map(
    (s) => `${s.tone}:${s.label}${s.words ? ` ${s.words}` : ""}`,
  );
}

const since = () => T0;

describe("where an open todo stands: the defects AFK-2011 fixed", () => {
  it("1. an answered parked Do resumes by itself, queued in Building, on every surface", () => {
    const answered = todo({ ...onBoard, waitOn: { kind: "card" }, waitMetAt: at(-1) });
    const st = standingOf(answered, facts({ owesAnswers: true }));
    expect(st).toEqual({ kind: "activity", column: "building", card: "parked", resumes: true, yours: false });
    // The Roadmap said Needs you, the journey waiting on your answer.
    expect(activityRowState(answered, true, st as Extract<Standing, { kind: "activity" }>, null, since)).toMatchObject({ kind: "activity", word: "queued" });
    expect(journeySaid(answered, st)[2]).toBe("info:Do Answers saved · waiting for a slot");
  });

  it("1. a rest already due is queued in Building, never resting until a past time", () => {
    const due = todo({ ...onBoard, restAt: at(-1), restFor: "blocked" });
    const st = standingOf(due, facts({ due: true }));
    expect(st).toMatchObject({ kind: "activity", column: "building", resumes: true });
    expect(activityRowState(due, true, st as Extract<Standing, { kind: "activity" }>, null, since)).toMatchObject({ kind: "activity", word: "queued" });
    expect(journeySaid(due, st)[2]).toBe("info:Do waiting for a slot");
  });

  it("1. a wait on a todo whose chain ends at an ask is yours, on every surface", () => {
    const waits = todo({ ...onBoard, waitOn: { kind: "todo", todoId: "t2", ref: "AFK-2" } });
    const st = standingOf(waits, facts({ chain: behindAsk }));
    expect(st).toMatchObject({ kind: "activity", column: "needs_you", yours: true, resumes: false });
    expect(activityRowState(waits, true, st as Extract<Standing, { kind: "activity" }>, null, since)).toMatchObject({ kind: "you" });
    expect(journeySaid(waits, st)[2]).toMatch(/^you:Do waiting on /);
    expect(todoPlace(waits, facts({ chain: behindAsk }))).toMatchObject({ on: "activity", column: "needs_you" });
  });

  it("2. a stopped todo in a placed row promises no start, as inLine keeps it from the sweep", () => {
    const stopped = todo({ stoppedAt: at(-1), stoppedBy: { id: "p-ada", name: "Ada Okafor" } });
    const st = standingOf(stopped, facts({ queued: true }));
    expect(st).toEqual({ kind: "waiting", on: "stopped" });
    expect(inLine(stopped)).toBe(false);
    // The hover card said "In your order — a Do starts it when its turn and a slot come".
    expect(todoPlace(stopped, facts({ queued: true }))).toEqual({ on: "waiting", why: "stopped", by: "Ada Okafor" });
    // The journey said "Roadmap · <row>" in the in-progress blue.
    expect(journeySaid(stopped, st, false)[1]).toBe("you:Stopped by Ada");
  });

  it("3. the hover card reads a due rest, and an epic's member rows its Verify, as Activity does", () => {
    const due = todo({ ...onBoard, restAt: at(-1), restFor: "blocked" });
    expect(todoPlace(due, facts({ due: true }))).toEqual({ on: "activity", column: "building", word: "queued" });
    const verifying = todo({ ...onBoard, waitOn: { kind: "verify", verificationId: "v1", round: 2 } as Todo["waitOn"] });
    expect(standingOf(verifying, facts({ verify: verifyLive }))).toMatchObject({ column: "verifying", card: "working" });
  });

  it("4. Place's title says who stopped it and that a person lifts the stop or starts it (AFK-5674)", () => {
    const row = { key: "upkeep", name: "Upkeep", state: "upkeep" as const, place: null };
    expect(onTitle({ row, stopped: true }, { stoppedBy: { id: "p1", name: "Laurence Hartgill" } })).toBe(
      "In upkeep's order — press to take it out. Stopped by Laurence: nothing starts it until a person lifts the stop or starts it.",
    );
    expect(onTitle({ row, stopped: true }, { stoppedBy: null })).toContain(" Stopped: nothing starts it until a person lifts the stop or starts it.");
    expect(onTitle({ row, stopped: false }, { stoppedBy: null })).toBe("In upkeep's order — press to take it out.");
  });

  it("5. the journey's Verify words are every surface's", () => {
    const queued = { round: 2, state: "queued" as const, sessionId: null, findings: 0, at: T0 };
    const sent = { round: 2, state: "sent_back" as const, sessionId: "v1", findings: 2, at: T0 };
    const verify = (state: TodoVerify["state"], findings = 0): TodoVerify => ({ round: 2, state, sessionId: "v1", live: false, startedAt: null, endedAt: null, findings, sessions: 1, startFailedAt: null, startFailures: 0 });
    const waiting = { waitOn: { kind: "verify", verificationId: "v1", round: 2 } as Todo["waitOn"] };
    expect(verifyStep([queued])!.words).toBe(verifyingLine(waiting, verify("queued")));
    expect(verifyStep([sent])!.words).toBe(sentBackLine({ state: "open", waitOn: null }, verify("sent_back", 2)));
  });

  it("6. a need a person stopped waits on a person's Start, so it reads stopped and stalls what needs it (AFK-1988's row)", () => {
    const need = todo({ id: "n", stoppedAt: at(-1) });
    expect(standingOf(need, facts({ queued: true }))).toEqual({ kind: "waiting", on: "stopped" });
    expect(readyBlock(need, new Set())).toBe("stopped");
  });
});

describe("where an open todo stands: the order of rules", () => {
  const off = (over: Partial<Todo>) => standingOf(todo(over), facts({ queued: true, needs: 1 }));

  it("is closed once closed, even on Activity", () => {
    expect(standingOf(todo({ ...onBoard, state: "closed", closedAt: T0 }), facts())).toEqual({ kind: "closed" });
    expect(todoPlace(todo({ state: "closed", closedAt: T0 }), facts())).toBeNull();
  });

  it("is on Activity whatever else it is, or with a session live on it", () => {
    expect(standingOf(todo({ ...onBoard, icedAt: T0, stoppedAt: T0 }), facts())).toMatchObject({ kind: "activity", column: "needs_you" });
    expect(standingOf(todo(), facts({ live: { status: "running", asks: 0 } }))).toMatchObject({ kind: "activity", column: "building", card: "working" });
  });

  it("puts a person's not-now first: stopped, then iced, then a day", () => {
    expect(off({ stoppedAt: T0, icedAt: T0, surfacesOn: "2099-01-01", hold: "ask" })).toEqual({ kind: "waiting", on: "stopped" });
    expect(off({ icedAt: T0, surfacesOn: "2099-01-01", hold: "ask" })).toEqual({ kind: "waiting", on: "iced" });
    expect(off({ surfacesOn: "2099-01-01", hold: "ask" })).toEqual({ kind: "waiting", on: "scheduled" });
    expect(todoPlace(todo({ surfacesOn: "2099-01-01", hold: "ask" }), facts())).toEqual({ on: "scheduled", day: "2099-01-01" });
  });

  it("then a hold, a sent-back ask saying so", () => {
    expect(off({ hold: "trust", awaits: { kind: "written", condition: "x" } as Todo["awaits"] })).toEqual({ kind: "held", hold: "trust" });
    expect(off({ hold: "ask", sentBackAt: T0 })).toEqual({ kind: "held", hold: "ask", sentBack: true });
    expect(todoPlace(todo({ hold: "ask", sentBackAt: T0 }), facts())).toEqual({ on: "ask", sentBack: true });
  });

  it("then a condition, then its needs, then its readiness check", () => {
    expect(off({ awaits: { kind: "written", condition: "x" } as Todo["awaits"] })).toEqual({ kind: "waiting", on: "awaiting" });
    expect(off({})).toEqual({ kind: "waiting", on: "needs" });
    expect(standingOf(todo(), facts({ queued: true, unchecked: true }))).toEqual({ kind: "checking" });
    expect(todoPlace(todo(), facts({ queued: true, unchecked: true }))).toEqual({ on: "waiting", why: "checking" });
  });

  it("is queued in its product's order, or else not placed", () => {
    expect(standingOf(todo(), facts({ queued: true }))).toEqual({ kind: "queued" });
    expect(todoPlace(todo(), facts({ queued: true }))).toEqual({ on: "ready" });
    expect(standingOf(todo(), facts())).toEqual({ kind: "not_placed" });
    expect(todoPlace(todo(), facts())).toEqual({ on: "backlog" });
  });

  it("refuses a press of Place on the todo itself by the same order", () => {
    expect(placeRefusal(todo({ icedAt: T0, hold: "ask" }))).toBe("iced");
    expect(placeRefusal(todo({ hold: "trust" }))).toBe("trust");
    expect(placeRefusal(todo({ stoppedAt: T0 }))).toBeNull();
    expect(placeUnavailable(todo({ surfacesOn: "2099-01-01", hold: "ask" }))).toMatch(/^Scheduled for /);
  });
});

describe("where an open todo stands agrees with the sweep's inLine", () => {
  const shapes: Partial<Todo>[] = [
    {},
    onBoard,
    { stoppedAt: T0 },
    { icedAt: T0 },
    { surfacesOn: "2099-01-01" },
    { hold: "ask" },
    { hold: "trust" },
    { awaits: { kind: "written", condition: "x" } as Todo["awaits"] },
    { state: "closed", closedAt: T0 },
  ];
  const factSets: StandingFacts[] = [facts(), facts({ queued: true }), facts({ queued: true, unchecked: true }), facts({ needs: 2, queued: true })];

  it("is in line exactly where nothing about the todo itself holds it", () => {
    for (const shape of shapes) {
      for (const f of factSets) {
        const t: ListedTodo = todo(shape);
        const st = standingOf(t, f);
        const held = st.kind === "closed" || st.kind === "activity" || st.kind === "held" || (st.kind === "waiting" && st.on !== "needs");
        expect([JSON.stringify(shape), inLine(t)]).toEqual([JSON.stringify(shape), !held]);
      }
    }
  });
});

/** The modules that walk the order read the same rules (Verify F1 of AFK-2011). */
describe("what reads the standing beside the surfaces", () => {
  it("starts no pull or stuck chain from a person's not-now, and from everything else", () => {
    expect(notNow(todo({ stoppedAt: T0 }))).toBe(true);
    expect(notNow(todo({ icedAt: T0 }))).toBe(true);
    expect(notNow(todo({ surfacesOn: "2099-01-01" }))).toBe(true);
    expect(notNow(todo({ hold: "ask" }))).toBe(false);
    expect(notNow(todo({ awaits: { kind: "written", condition: "x" } as Todo["awaits"] }))).toBe(false);
    const need = todo({ id: "n", ref: "AFK-9" });
    const pulls = (row: Todo) => pulledByRows([{ key: "epic:e", todos: [row] }], new Map([[row.id, [need]]]), new Map([[need.id, UPKEEP]]), new Map([[need.id, need]]));
    expect(pulls(todo()).get("epic:e")?.map((t) => t.ref)).toEqual(["AFK-9"]);
    expect(pulls(todo({ stoppedAt: T0 })).size).toBe(0);
  });

  it("projects an open-ended wait as its standing reads one, the day set aside", () => {
    const waiting = (over: Partial<Todo>) => projected(todo(over), new Map()).waiting;
    expect(waiting({ stoppedAt: T0 })).toBe(true);
    expect(waiting({ icedAt: T0 })).toBe(true);
    expect(waiting({ awaits: { kind: "written", condition: "x" } as Todo["awaits"] })).toBe(true);
    // A day is its own bar, and a todo with a day and a condition waits on both.
    expect(waiting({ surfacesOn: "2099-01-01" })).toBe(false);
    expect(waiting({ surfacesOn: "2099-01-01", awaits: { kind: "written", condition: "x" } as Todo["awaits"] })).toBe(true);
    expect(waiting({})).toBe(false);
  });

  it("keeps a todo whose stopped need is in the order in line, so it stalls rather than waits (AFK-2587's ruling)", () => {
    const top = todo();
    const stopped = todo({ id: "n", ref: "AFK-9", stoppedAt: T0 });
    expect(waitingTodos([top, stopped], new Map([[top.id, [stopped]]]), new Set([top.id, stopped.id])).has(top.id)).toBe(false);
    expect(readyBlock(stopped, new Set())).toBe("stopped");
  });
});

/*
 * AFK-4932's table: with nothing live, a card whose wait is over and
 * nothing holds it, or whose answers are saved, sits in the column of the
 * step its Do resumes into, says `queued`, and is never Blocked.
 */
describe("where a queued card sits: the column its Do resumes into (AFK-4932)", () => {
  const verify = { kind: "verify" as const, verificationId: "v1", repo: "afk", branch: "b", round: 1 };
  const landing = { kind: "landing" as const, landingId: "l1", repo: "afk", branch: "b" };
  const delivery = { kind: "delivery" as const, target: "hub", repo: "afk", commit: "abc1234" };
  const met = (waitOn: Todo["waitOn"]) => todo({ ...onBoard, waitOn, waitMetAt: at(-1) });
  const rested = (restFor: Todo["restFor"]) => todo({ ...onBoard, restAt: at(-1), restFor });
  const rows: [string, Todo, "building" | "verifying" | "landing" | "proving"][] = [
    ["a Verify passed", met({ ...verify, outcome: "passed" }), "landing"],
    ["a Verify sent it back", met({ ...verify, outcome: "sent_back" }), "building"],
    ["a Verify lapsed", met({ ...verify, outcome: "lapsed" }), "verifying"],
    ["a Verify with no outcome", met(verify), "verifying"],
    ...(["landed", "nothing"] as const).map((outcome) => [`a landing ${outcome}`, met({ ...landing, outcome, landed: "abc1234" }), "proving"] as [string, Todo, "proving"]),
    // A wait met at integration's restart before AFK-10549, as `landedOutcome` reads it.
    ...(["restarted", "restart_held", "restart_failed"] as never[]).map(
      (outcome) => [`a landing ${outcome}`, met({ ...landing, outcome, landed: "abc1234" }), "proving"] as [string, Todo, "proving"],
    ),
    ["a landing held", met({ ...landing, outcome: "held" }), "landing"],
    ...(["conflict", "failed", "declined", "gone", "opened", "interrupted"] as const).map(
      (outcome) => [`a landing ${outcome}`, met({ ...landing, outcome }), "building"] as [string, Todo, "building"],
    ),
    ["a landing with no outcome", met(landing), "building"],
    ["a tier's health", met({ kind: "health", url: "http://x/health", commit: "abc" }), "proving"],
    ["a delivery of its own commit", met({ ...delivery, own: true }), "proving"],
    ["a delivery of another todo's commit", met(delivery), "building"],
    ["a proving rest whose hour has passed", rested("proving"), "proving"],
    ["a blocked rest whose hour has passed", rested("blocked"), "building"],
    ["a rest with no purpose whose hour has passed", rested(null), "building"],
    ["a todo wait met", met({ kind: "todo", todoId: "t2", ref: "AFK-2" }), "building"],
    ["its needs met", met({ kind: "needs" }), "building"],
    ["a peer's message", met({ kind: "session", name: "afk/do/AFK-9" }), "building"],
    ["a role's answer", met({ kind: "role", role: "ops manager" }), "building"],
    ["an origin's answer", met({ kind: "origin", sessionId: "s1", name: "AFK-9" }), "building"],
    ["a guardrail verdict", met({ kind: "guardrail", holdId: "h1" }), "building"],
    ["an install", met({ kind: "install", commit: "abc1234" }), "building"],
    ["Colima's restart", met({ kind: "colima_restart", after: at(-2) }), "building"],
    ["a check", met({ kind: "check", check: { kind: "credential", scope: "product", name: "X" } }), "building"],
    ["a written condition", met({ kind: "written", condition: "DNS settles" }), "building"],
    ["a health wait the park sweep found impossible", met({ kind: "health", url: "http://x/health", commit: "abc", impossible: "gone" }), "building"],
    ["an own delivery the park sweep found impossible", met({ ...delivery, own: true, impossible: "gone" }), "building"],
  ];

  for (const [what, t, column] of rows) {
    it(`${what}: ${column}, queued`, () => {
      const st = standingOf(t, facts({ due: true }));
      expect(st).toMatchObject({ kind: "activity", column, resumes: true, yours: false });
      expect(todoPlace(t, facts({ due: true }))).toEqual({ on: "activity", column, word: "queued" });
      expect(activityRowState(t, true, st as Extract<Standing, { kind: "activity" }>, null, since)).toMatchObject({ kind: "activity", word: "queued" });
    });
  }

  it("answers saved: Building, queued, whatever it waited on", () => {
    for (const waitOn of [{ kind: "card" as const }, { kind: "sitting" as const }, null]) {
      const t = met(waitOn);
      expect(standingOf(t, facts({ owesAnswers: true }))).toMatchObject({ column: "building", resumes: true });
      expect(todoPlace(t, facts({ owesAnswers: true }))).toMatchObject({ word: "queued" });
    }
  });

  it("3h is unchanged: a met wait an open need holds is Blocked, or Waiting on people behind a person's act", () => {
    const t = met({ ...verify, outcome: "passed" });
    expect(standingOf(t, facts({ held: true }))).toMatchObject({ column: "blocked", resumes: false });
    expect(standingOf(t, facts({ held: true, owesAnswers: true }))).toMatchObject({ column: "blocked", resumes: false });
    expect(standingOf(t, facts({ held: true, chain: behindAsk }))).toMatchObject({ column: "needs_you", resumes: false });
    expect(todoPlace(t, facts({ held: true }))).toEqual({ on: "activity", column: "blocked", word: "resting" });
  });

  it("no card that resumes by itself sits in Blocked", () => {
    for (const [, t] of rows) {
      const st = standingOf(t, facts({ due: true })) as Extract<Standing, { kind: "activity" }>;
      expect(st.resumes && st.column === "blocked").toBe(false);
    }
  });

  it("before its wait is over, a card rests where it did: a blocked rest and an unmet todo wait in Blocked", () => {
    expect(standingOf(todo({ ...onBoard, restAt: at(2), restFor: "blocked" }), facts())).toMatchObject({ column: "blocked", resumes: false });
    expect(standingOf(todo({ ...onBoard, waitOn: { kind: "todo", todoId: "t2", ref: "AFK-2" } }), facts())).toMatchObject({ column: "blocked", resumes: false });
    expect(todoPlace(todo({ ...onBoard, restAt: at(2), restFor: "blocked" }), facts())).toMatchObject({ word: "resting" });
  });
});
