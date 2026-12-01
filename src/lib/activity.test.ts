import { BY_PLATFORM } from "./domain/todos";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { waitLabel, waitLine } from "./wait-kinds";
import {
  ACTIVITY_COLUMNS,
  DONE_HOLD_MS,
  cardState,
  columnFor,
  dueRestIds,
  enteredAt,
  hasLeftDone,
  liveCardState,
  runningCount,
  quietSince,
  sweepDoneCards,
  unpushedByTodo,
  waitChainsFor,
} from "@/lib/activity";
import { addSlide, createDeck } from "@/lib/store/bound/decks";
import { createProduct, getProduct, getTodo, markWaitMet, setTodoIssue, setProductRole, setTodoHold, setTodoOnActivity, setTodoRest, setTodoWait, takeClosedOffActivity } from "@/lib/store/bound/products";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { activityWord } from "@/lib/domain/activity";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { WaitChain } from "@/lib/domain/route-contracts";
import type { HarnessSession, RestState, SessionRest, StoredTodoMode } from "@/lib/domain/sessions";
import type { ActivityCardState, Todo, TodoHold } from "@/lib/domain/todos";

/** A chain ending at a hold on the todo waited on, as `waitChainsFor` reads one. */
const behind = (act: TodoHold): WaitChain => ({ behind: { act, ref: "AFK-2", productId: "p1", direct: true }, fixes: [] });

/** Every card state, so a new one cannot be added without answering for it. */
const ACTIVITY_CARD_STATES: ActivityCardState[] = [
  "working",
  "needs_you",
  "waiting",
  "stalled",
  "finished",
  "parked",
  "done",
];

/**
 * The board's rules, exercised with no process and no timer.
 *
 * That is the whole point of `activity.ts` being a module of its own: every
 * case — a Do moving its card, a card left parked, a Done card holding
 * unpushed work — is a call with arguments here, where in `session-manager.ts`
 * it would be a scripted CLI and a real clock.
 *
 * Everything above `this todo's own unpushed commits` is pure, and takes no
 * database at all. The last two describes are the exceptions and say why: the
 * unpushed count is an intersection of two readers that are stubbed here, and
 * the sweep writes, so it needs rows to write to.
 */

/* git and gh, stubbed. `unpushedByTodo` is the one place in the module that
   reaches outside the store, and what it does with the two answers — match
   this todo's shas against what each repo is holding — is exactly what has no
   coverage anywhere else, because nothing before it intersected them. */
vi.mock("./repo-index", () => ({
  indexFor: () => stubbedIndex,
}));
vi.mock("./unpushed-shas", () => ({
  unpushedShasByRepo: async () => stubbedHeld,
}));

let stubbedIndex: {
  index: { commits: Map<string, { repo: string; sha: string }[]>; pulls: Map<string, never[]>; gaps: [] };
  scan: "running" | "settled";
} = {
  index: { commits: new Map(), pulls: new Map(), gaps: [] },
  scan: "settled",
};
let stubbedHeld: Record<string, Set<string>> = {};

const T0 = "2026-09-04T10:00:00.000Z";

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
    onActivityAt: T0,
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

function session(mode: StoredTodoMode | null, createdAt: string): HarnessSession {
  return {
    id: `s-${mode}-${createdAt}`,
    altitude: "todo",
    attachId: "t1",
    ref: null,
    title: `${mode} AFK-1`,
    status: "ended",
    cliSessionId: null,
    mode,
    job: "do",
    createdAt,
    owner: null,
  };
}

const at = (hours: number) => new Date(Date.parse(T0) + hours * 3600_000).toISOString();

describe("the columns", () => {
  /* AFK-573: the holds to the left, read first; then the flow. */
  it("are the two holds, then Building, Verifying, Landing, Proving and Done (AFK-1747, AFK-2290)", () => {
    expect(ACTIVITY_COLUMNS).toEqual(["needs_you", "blocked", "building", "verifying", "landing", "proving", "done"]);
  });
});

/**
 * The column rule (AFK-573), row by row in the plan's order: who a card
 * waits on, from what is live on it, what it rests on, and what that points
 * at.
 */
describe("which column a card sits in", () => {
  const onTodo = { kind: "todo", todoId: "t2", ref: "AFK-2" } as const;
  const rest = (state: RestState): SessionRest => ({ state, line: "a line", read: false });

  it("1. is Done once closed, wherever it was and whatever is live", () => {
    expect(columnFor(todo({ state: "closed", closedAt: at(2) }), null)).toBe("done");
    expect(columnFor(todo({ state: "closed", outcome: "wont_do", closedAt: at(2) }), null)).toBe(
      "done",
    );
    expect(columnFor(todo({ state: "closed", closedAt: at(2) }), { status: "running", asks: 0 })).toBe(
      "done",
    );
  });

  it("2. is Needs you while a live session asks you, or has stalled", () => {
    expect(columnFor(todo(), { status: "awaiting_permission", asks: 0 })).toBe("needs_you");
    expect(columnFor(todo(), { status: "idle", asks: 0 })).toBe("needs_you");
    expect(columnFor(todo(), { status: "idle", rest: rest("needs_you"), asks: 0 })).toBe("needs_you");
    expect(columnFor(todo(), { status: "idle", rest: rest("stalled"), asks: 0 })).toBe("needs_you");
  });

  /* A Chat on the todo storing a card in a turn the user didn't start
     (AFK-593): that turn rests `waiting`, which alone would read Building. */
  it("2. is Needs you while a live session holds a stored card, though its turn rests waiting", () => {
    expect(columnFor(todo(), { status: "idle", rest: rest("waiting"), asks: 1 })).toBe("needs_you");
    expect(cardState(todo(), { status: "idle", rest: rest("waiting"), asks: 1 })).toBe("needs_you");
    expect(cardState(todo(), { status: "idle", rest: rest("waiting"), asks: 0 })).toBe("waiting");
  });

  it("3. is Building while a session is live otherwise", () => {
    expect(columnFor(todo(), { status: "running", asks: 0 })).toBe("building");
    expect(columnFor(todo(), { status: "starting", asks: 0 })).toBe("building");
    expect(columnFor(todo(), { status: "compacting", asks: 0 })).toBe("building");
    expect(columnFor(todo(), { status: "idle", rest: rest("waiting"), asks: 0 })).toBe("building");
    // Live outranks whatever the todo rests on: a revived Do is building.
    expect(columnFor(todo({ waitOn: { kind: "sitting" } }), { status: "running", asks: 0 })).toBe(
      "building",
    );
  });

  it("4. is Needs you with nothing live and nothing to wake it", () => {
    expect(columnFor(todo(), null)).toBe("needs_you");
    // A missed revive: the rest is gone and its why says so, with no purpose.
    expect(columnFor(todo({ restWhy: "missed its revive" }), null)).toBe("needs_you");
  });

  it("4. is Needs you with nothing to wake it, put to its filer or not", () => {
    expect(columnFor(todo({ parkSurfacedAt: at(25) }), null)).toBe("needs_you");
  });

  it("leaves a park put to its filer past a day in the column its own wait gives (AFK-1177)", () => {
    const surfaced = (over: Partial<Todo>) => todo({ ...over, parkSurfacedAt: at(25) });
    // The sitting, its own card, an ask or a trust hold: only you lift them.
    expect(columnFor(surfaced({ waitOn: { kind: "sitting" } }), null)).toBe("needs_you");
    expect(columnFor(surfaced({ waitOn: { kind: "card" } }), null)).toBe("needs_you");
    expect(columnFor(surfaced({ waitOn: onTodo }), null, behind("ask"))).toBe("needs_you");
    expect(columnFor(surfaced({ waitOn: onTodo }), null, behind("trust"))).toBe("needs_you");
    // A plain todo, a peer, a role, the origin: someone else moves it.
    expect(columnFor(surfaced({ waitOn: onTodo }), null)).toBe("blocked");
    expect(columnFor(surfaced({ waitOn: { kind: "session", name: "afk/do/AFK-9" } }), null)).toBe("blocked");
    expect(columnFor(surfaced({ waitOn: { kind: "role", role: "ops manager" } }), null)).toBe("blocked");
    expect(columnFor(surfaced({ waitOn: { kind: "origin", sessionId: "s-1", name: "AFK-571" } }), null)).toBe("blocked");
    // A tier's health: proof the platform brings.
    expect(columnFor(surfaced({ waitOn: { kind: "health", url: "http://x/health", commit: "abc" } }), null)).toBe(
      "proving",
    );
  });

  it("4. leaves a clock rest put to its filer, not yet due, in its rest's column (AFK-1169)", () => {
    expect(columnFor(todo({ restAt: at(48), restFor: "proving", parkSurfacedAt: at(25) }), null)).toBe("proving");
    expect(columnFor(todo({ restAt: at(48), restFor: "blocked", parkSurfacedAt: at(25) }), null)).toBe("blocked");
    // Its hour come, it is 3b's: queued for a slot, in Proving, which it resumes into (AFK-4932).
    expect(columnFor(todo({ restAt: at(24), restFor: "proving", parkSurfacedAt: at(25) }), null, null, false, true)).toBe(
      "proving",
    );
  });

  it("5. is Needs you waiting on its own stored card (AFK-588)", () => {
    expect(columnFor(todo({ waitOn: { kind: "card" } }), null)).toBe("needs_you");
  });

  it("3h. puts a card whose wait is over but a need holds where that need's chain ends (AFK-2787)", () => {
    const delivery = { kind: "delivery" as const, target: "hub", repo: "afk", commit: "abc1234" };
    const held = todo({ waitOn: delivery, waitMetAt: at(1) });
    expect(columnFor(held, null, null, false, false, true)).toBe("blocked");
    // Answers owed don't make it a slot's: the need still holds them.
    expect(columnFor(held, null, null, true, false, true)).toBe("blocked");
    const behind = { act: "ask" as const, ref: "AFK-9", productId: "p", direct: false };
    expect(columnFor(held, null, { behind, fixes: [] }, true, false, true)).toBe("needs_you");
    expect(columnFor(held, { status: "running", asks: 0 }, null, false, false, true)).toBe("building");
  });

  it("3a. is Building with its answers saved and queued for a slot (AFK-626, AFK-4932)", () => {
    const answered = todo({ waitOn: { kind: "card" }, waitMetAt: at(1) });
    expect(columnFor(answered, null, null, true)).toBe("building");
    // Nothing owed — a hand-ended Do stamps nothing, so this is only a met wait.
    expect(columnFor(answered, null, null, false)).toBe("needs_you");
    // A live Do is telling them already.
    expect(columnFor(answered, { status: "running", asks: 0 }, null, true)).toBe("building");
    // Parked with nothing named, then answered, reads the same.
    expect(columnFor(todo({ waitMetAt: at(1) }), null, null, true)).toBe("building");
  });

  it("3a. leaves a card wait not yet met in Needs you, and a met health wait in Proving", () => {
    expect(columnFor(todo({ waitOn: { kind: "card" } }), null, null, true)).toBe("needs_you");
    const health = { kind: "health" as const, url: "http://x/health", commit: "abc" };
    expect(columnFor(todo({ waitOn: health, waitMetAt: at(1) }), null, null, false)).toBe("proving");
  });

  it("5. is Needs you waiting on the sitting", () => {
    expect(columnFor(todo({ waitOn: { kind: "sitting" } }), null)).toBe("needs_you");
  });

  it("5. is Needs you waiting on an ask or a trust hold, and Blocked on a plain todo", () => {
    const waiting = todo({ waitOn: onTodo });
    expect(columnFor(waiting, null, behind("ask"))).toBe("needs_you");
    expect(columnFor(waiting, null, behind("trust"))).toBe("needs_you");
    expect(columnFor(waiting, null, null)).toBe("blocked");
    expect(columnFor(waiting, null)).toBe("blocked");
  });

  it("6. is Proving waiting on a tier's health, or on a clock rest for proving", () => {
    expect(
      columnFor(todo({ waitOn: { kind: "health", url: "http://x/health", commit: "abc" } }), null),
    ).toBe("proving");
    expect(columnFor(todo({ restAt: at(2), restFor: "proving" }), null)).toBe("proving");
  });

  /*
   * AFK-1747: each state of a Do and its Verify, and the column its card is
   * placed in — the test the todo's done-when names.
   */
  it("6. is Verifying waiting on its Verify, queued or running; Building once sent back and revived", () => {
    const verify = { kind: "verify" as const, verificationId: "v-2", repo: "afk", branch: "b", round: 2 };
    // Asked, and waiting for a slot or being read: its Verify holds it.
    expect(columnFor(todo({ waitOn: verify }), null)).toBe("verifying");
    // Sent back, its wait met and the Do queued for a slot: Building, which it resumes into (AFK-4932).
    expect(columnFor(todo({ waitOn: { ...verify, outcome: "sent_back" }, waitMetAt: at(1) }), null, null, false, true)).toBe("building");
    // Revived to fix it: Building.
    expect(columnFor(todo({ waitOn: verify }), { status: "running", asks: 0 })).toBe("building");
    // Disputing a finding: its question with the origin or a role is Blocked, and with a person Waiting on people.
    expect(columnFor(todo({ waitOn: { kind: "origin", sessionId: "s-1", name: "AFK-1676" } }), null)).toBe("blocked");
    expect(columnFor(todo({ waitOn: { kind: "role", role: "UX manager" } }), null)).toBe("blocked");
    expect(columnFor(todo({ waitOn: { kind: "card" } }), null)).toBe("needs_you");
    // Passed and landed, resting to see it prove itself: Proving.
    expect(columnFor(todo({ restAt: at(2), restFor: "proving" }), null)).toBe("proving");
  });

  it("wears the working wash while its Verify's session is live, and counts as running (AFK-1747)", () => {
    const verify = { kind: "verify" as const, verificationId: "v-2", repo: "afk", branch: "b", round: 2 };
    const waiting = todo({ waitOn: verify });
    expect(cardState(waiting, null, { live: true })).toBe("working");
    expect(cardState(waiting, null, { live: false })).toBe("parked");
    expect(cardState(waiting, null)).toBe("parked");
    // Only while its Do waits on it: a live Verify is no wash on a card waiting on something else.
    expect(cardState(todo({ waitOn: { kind: "card" } }), null, { live: true })).toBe("parked");
    // No word: the card says its round there.
    expect(activityWord("working", "verifying", null)).toBeNull();
    expect(activityWord("parked", "verifying", null)).toBeNull();
    expect(runningCount([{ state: cardState(waiting, null, { live: true }), session: null }], new Set())).toBe(1);
  });

  it("7. is Blocked waiting on a peer, a role, or a clock rest for blocked", () => {
    expect(columnFor(todo({ waitOn: { kind: "session", name: "afk/do/AFK-9" } }), null)).toBe(
      "blocked",
    );
    expect(columnFor(todo({ waitOn: { kind: "role", role: "ops manager" } }), null)).toBe(
      "blocked",
    );
    expect(columnFor(todo({ restAt: at(2), restFor: "blocked" }), null)).toBe("blocked");
  });

  it("7. is Blocked waiting on the origin its questions sat with (AFK-589)", () => {
    const waitOn = { kind: "origin" as const, sessionId: "s-1", name: "AFK-571" };
    expect(columnFor(todo({ waitOn }), null)).toBe("blocked");
    // Its answer in and waiting for a slot, it still reads Blocked.
    expect(columnFor(todo({ waitOn, waitMetAt: at(-1) }), null)).toBe("blocked");
    expect(waitLabel(waitOn)).toBe("AFK-571's answer");
  });

  it("8. is Blocked on a clock rest with no purpose, written before AFK-575", () => {
    expect(columnFor(todo({ restAt: at(2) }), null)).toBe("blocked");
  });
});

/* AFK-775: AFK-643 and AFK-754 waited on todos that had closed, queued at
   afk's own cap, and the board said Needs you. Due is the sweep's own
   `listDueRests`, read from rows, so these go through the store. */
describe("which column a parked Do whose wait is over sits in (AFK-775)", () => {
  async function parked() {
    const product = await createProduct(`Due ${Math.random()}`);
    const [todo, target] = await Promise.all([
      createTodo(product.id, "parked", BY_HUMAN),
      createTodo(product.id, "waited on", BY_HUMAN),
    ]);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    return { todo, target, onTarget: { kind: "todo" as const, todoId: target.id, ref: target.ref } };
  }
  async function column(id: string) {
    const due = await dueRestIds();
    const todo = (await getTodo(id))!;
    return { due: due.has(id), column: columnFor(todo, null, (await waitChainsFor([todo])).get(id) ?? null, false, due.has(id)) };
  }

  it("is queued in Proving once its proving rest has passed, and resting there before", async () => {
    const { todo } = await parked();
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() + 3_600_000).toISOString(), why: "soak", for: "proving" });
    expect(await column(todo.id)).toEqual({ due: false, column: "proving" });
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() - 60_000).toISOString(), why: "soak", for: "proving" });
    expect(await column(todo.id)).toEqual({ due: true, column: "proving" });
    // A rest for the outside world resumes into Building, never Blocked once it is over (AFK-4932).
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() - 60_000).toISOString(), why: "dns", for: "blocked" });
    expect(await column(todo.id)).toEqual({ due: true, column: "building" });
  });

  it("is queued once its wait is stamped met, a health wait in Proving", async () => {
    const { todo } = await parked();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "health", url: "http://x/health", commit: "abc" }, why: "deploy" });
    expect(await column(todo.id)).toEqual({ due: false, column: "proving" });
    await markWaitMet(todo.id);
    expect(await column(todo.id)).toEqual({ due: true, column: "proving" });
  });

  it("is queued in Building once the ask it waits on has closed, done or won't do", async () => {
    for (const outcome of ["done", "wont_do"] as const) {
      const { todo, target, onTarget } = await parked();
      await setTodoHold(target.id, "ask", null, null);
      await setTodoWait(BY_PLATFORM, todo.id, { on: onTarget, why: "the user's ask" });
      expect(await column(todo.id)).toEqual({ due: false, column: "needs_you" });
      await setTodoState(BY_PLATFORM, target.id, "closed", outcome);
      expect(await column(todo.id)).toEqual({ due: true, column: "building" });
    }
  });

  it("sits in Blocked, not Needs you, behind a linked todo, which waits on another team (AFK-2655)", async () => {
    const { todo, target, onTarget } = await parked();
    await setTodoHold(target.id, "issue", null, null);
    await setTodoWait(BY_PLATFORM, todo.id, { on: onTarget, why: "the Payments team's issue" });
    expect((await waitChainsFor([(await getTodo(todo.id))!])).get(todo.id)?.behind ?? null).toBeNull();
    expect(await column(todo.id)).toEqual({ due: false, column: "blocked" });
    // Once filed, its line names the issue and where it is (AFK-2656).
    await setTodoIssue(BY_PLATFORM, target.id, { key: "PAY-1482", url: "stub://jira/PAY-1482", connectionId: "c", tool: "jira", place: "example.atlassian.net/PAY", restricted: false, forRef: todo.ref });
    const parkedNow = (await getTodo(todo.id))!;
    const chain = (await waitChainsFor([parkedNow])).get(todo.id)!;
    expect(chain.behind).toBeNull();
    expect(chain.upstream).toMatchObject({ ref: target.ref, key: "PAY-1482", where: `${(await getProduct(target.productId))!.name}'s Jira` });
    expect(waitLine(parkedNow.waitOn!, chain)).toBe(`${target.ref} closing · behind ${target.ref}, PAY-1482 in ${chain.upstream!.where}`);
    expect(await column(todo.id)).toEqual({ due: false, column: "blocked" });
  });

  it("is queued in Building, not Needs you, once due even after being put to its filer", async () => {
    const { todo, target, onTarget } = await parked();
    await setTodoWait(BY_PLATFORM, todo.id, { on: onTarget, why: "next" });
    await setTodoState(BY_PLATFORM, target.id, "closed", "done");
    const surfaced = { ...(await getTodo(todo.id))!, parkSurfacedAt: at(25) };
    expect(columnFor(surfaced, null, null, false, true)).toBe("building");
    expect(columnFor(surfaced, null, null, false, false)).toBe("blocked");
  });
});

describe("what a card says about itself", () => {
  it("reads working while a session is on it, whatever the mode", () => {
    expect(cardState(todo(), { status: "running", asks: 0 })).toBe("working");
    expect(cardState(todo(), { status: "starting", asks: 0 })).toBe("working");
    expect(cardState(todo(), { status: "retrying", asks: 0 })).toBe("working");
  });

  it("reads needs you for the two statuses that mean the ball is in your court", () => {
    expect(cardState(todo(), { status: "idle", asks: 0 })).toBe("needs_you");
    expect(cardState(todo(), { status: "awaiting_permission", asks: 0 })).toBe("needs_you");
  });

  /* Pressing Done does not end the session working the todo, so a card sent
     to Done mid-sitting keeps its wash and its activity line. The struck title
     and the fade come from the todo being closed — a different channel. */
  it("keeps a live card's wash after it has been closed", () => {
    expect(cardState(todo({ state: "closed", closedAt: at(1) }), { status: "running", asks: 0 })).toBe(
      "working",
    );
    expect(cardState(todo({ state: "closed", closedAt: at(1) }), null)).toBe("done");
  });

  /* Nothing waits for a slot any more (AFK-154), so an open card with nothing
     running has one reading, whatever left it there. */
  it("reads parked for an open card with nothing running", () => {
    expect(cardState(todo(), null)).toBe("parked");
  });
});

/**
 * The one word at the card's band's end (AFK-563) — what the board, a ref's
 * hover card and an epic's member rows all say.
 */
describe("the word a card says", () => {
  it("says none where the ground speaks", () => {
    expect(activityWord("working", "building", "running")).toBeNull();
    expect(activityWord("needs_you", "needs_you", "idle")).toBeNull();
    expect(activityWord("done", "done", null)).toBeNull();
  });

  it("reads the three rest states out", () => {
    for (const state of ["waiting", "stalled", "finished"] as const) {
      expect(activityWord(state, "building", "idle")).toBe(state);
    }
  });

  it("says compacting of a working session that is compacting", () => {
    expect(activityWord("working", "building", "compacting")).toBe("compacting");
  });

  it("says resting of a parked card in Blocked or Proving, and parked in Needs you", () => {
    // Blocked and Proving rest on something that will wake them.
    expect(activityWord("parked", "blocked", null)).toBe("resting");
    expect(activityWord("parked", "proving", null)).toBe("resting");
    // Needs you won't move without you (AFK-573), whatever it waits on.
    expect(activityWord("parked", "needs_you", null)).toBe("parked");
  });
});

/**
 * The rest verdict, as a card reads it (AFK-266).
 *
 * `idle` used to be the whole of "needs you" and painted four unrelated
 * situations the same peach. Three of them have a card of their own now; the
 * fourth is `needs_you`, which is also what no verdict at all reads as — so
 * every way of failing here lands on yesterday's card.
 */
describe("what a card says a rest verdict means", () => {
  const rest = (state: RestState, read = false): SessionRest => ({
    state,
    line: "a line",
    read,
  });

  it("gives waiting, stalled and an unread finish cards of their own", () => {
    expect(cardState(todo(), { status: "idle", rest: rest("waiting"), asks: 0 })).toBe("waiting");
    expect(cardState(todo(), { status: "idle", rest: rest("stalled"), asks: 0 })).toBe("stalled");
    expect(cardState(todo(), { status: "idle", rest: rest("finished"), asks: 0 })).toBe("finished");
    expect(cardState(todo(), { status: "idle", rest: rest("needs_you"), asks: 0 })).toBe("needs_you");
  });

  /* Read, and it has nothing left to say: nothing will move it without you,
     which is what `parked` means, and a closed one reads `done` as any closed
     card does. The session underneath is still live, which is why the card
     keeps its `session` and Start still refuses. */
  it("drops a finish that has been read back to parked, or done", () => {
    expect(cardState(todo(), { status: "idle", rest: rest("finished", true), asks: 0 })).toBe("parked");
    expect(
      cardState(todo({ state: "closed", closedAt: at(1) }), {
        status: "idle",
        rest: rest("finished", true),
        asks: 0,
      }),
    ).toBe("done");
  });

  /* Being read changes nothing anywhere else: a question you read and walked
     away from is still a question. */
  it("ignores being read for every other state", () => {
    expect(cardState(todo(), { status: "idle", rest: rest("waiting", true), asks: 0 })).toBe("waiting");
    expect(cardState(todo(), { status: "idle", rest: rest("stalled", true), asks: 0 })).toBe("stalled");
    expect(cardState(todo(), { status: "idle", rest: rest("needs_you", true), asks: 0 })).toBe("needs_you");
  });

  it("reads needs you for an idle turn nothing has classified", () => {
    expect(cardState(todo(), { status: "idle", rest: null, asks: 0 })).toBe("needs_you");
    expect(cardState(todo(), { status: "idle", asks: 0 })).toBe("needs_you");
  });

  /* Every other status is exact from the stream, so a verdict left standing
     into the next turn — or beside a frozen tool call — must not colour one. */
  it("reads a verdict only at idle", () => {
    expect(cardState(todo(), { status: "running", rest: rest("finished"), asks: 0 })).toBe("working");
    expect(cardState(todo(), { status: "retrying", rest: rest("waiting"), asks: 0 })).toBe("working");
    expect(cardState(todo(), { status: "awaiting_permission", rest: rest("finished"), asks: 0 })).toBe(
      "needs_you",
    );
  });

  /* The board's header counts cards with something on them, and takes it from
     the card's own state so the number and the column cannot disagree. */
  it("counts every card but the two that draw as having nothing on them", () => {
    expect(ACTIVITY_CARD_STATES.filter(liveCardState)).toEqual([
      "working",
      "needs_you",
      "waiting",
      "stalled",
      "finished",
    ]);
  });

  /* AFK-673: an origin the route woke on a todo closed minutes ago still has
     its Done card, drawn `waiting`, but it is not its todo at work — and the
     Ready pill, which leaves it out of the Do slots, must read the same. */
  it("leaves out a card whose session is only answering another todo's questions", () => {
    const cards = [
      { state: "working" as const, session: { id: "asker" } },
      { state: "waiting" as const, session: { id: "origin" } },
      { state: "parked" as const, session: null },
    ];
    expect(runningCount(cards, new Set())).toBe(2);
    expect(runningCount(cards, new Set(["origin"]))).toBe(1);
  });
});

describe("when a Done card leaves", () => {
  const now = Date.parse(T0) + DONE_HOLD_MS * 2;

  it("holds an open todo forever — it is not in Done", () => {
    expect(hasLeftDone(null, 0, now)).toBe(false);
  });

  it("leaves at six hours when nothing is unpushed", () => {
    expect(hasLeftDone(T0, 0, Date.parse(T0) + DONE_HOLD_MS - 1)).toBe(false);
    expect(hasLeftDone(T0, 0, Date.parse(T0) + DONE_HOLD_MS)).toBe(true);
    expect(DONE_HOLD_MS).toBe(6 * 3600_000);
  });

  it("holds indefinitely while the work is unpushed — the nag is the point", () => {
    expect(hasLeftDone(T0, 1, now)).toBe(false);
  });

  /* Unknown is not clean: while the product's reference index is scanning,
     this todo's commits cannot be attributed, so the card holds rather than
     being released on an incomplete answer. */
  it("holds a card whose commits cannot be attributed yet", () => {
    expect(hasLeftDone(T0, null, now)).toBe(false);
  });
});

describe("the sort keys", () => {
  /* AFK-573: when its current hold or placement began. */
  it("enters Building when it went on the board, not when its Do started", () => {
    const sessions = [session("do", at(1))];
    expect(enteredAt(todo(), sessions, true, {})).toBe(T0);
  });

  it("enters Done on closing", () => {
    expect(enteredAt(todo({ state: "closed", closedAt: at(9) }), [], false, {})).toBe(at(9));
  });

  it("enters a hold when its sessions went quiet", () => {
    const sessions = [session("do", at(1))];
    expect(enteredAt(todo({ restAt: at(9) }), sessions, false, { [sessions[0].id]: at(3) })).toBe(
      at(3),
    );
    // Nothing written: when it was put on Activity.
    expect(enteredAt(todo(), [], false, {})).toBe(T0);
  });

  it("keeps when it went quiet once its park is put to its filer, which moves no card (AFK-1177)", () => {
    const sessions = [session("do", at(1))];
    expect(
      enteredAt(todo({ waitOn: { kind: "sitting" }, parkSurfacedAt: at(30) }), sessions, false, {
        [sessions[0].id]: at(3),
      }),
    ).toBe(at(3));
  });

  it("measures quiet from the newest event on any of the todo's sessions", () => {
    const sessions = [session("do", at(1)), session("chat", at(2))];
    const events = { [sessions[0].id]: at(4), [sessions[1].id]: at(3) };
    expect(quietSince(todo(), sessions, events)).toBe(at(4));
    // Nothing has written an event: when a human put it on Activity.
    expect(quietSince(todo(), sessions, {})).toBe(T0);
  });
});

/**
 * What a Done card is holding — the intersection nothing did before.
 *
 * The product's reference index knows which commits name a ref; each holding
 * repo knows which of its commits are ahead of its upstream. Neither alone can
 * say whether *this todo's* work is pushed, because the repo's own count
 * answers for every todo at once.
 */
describe("this todo's own unpushed commits", () => {
  const product = { id: "p1", name: "Widget" } as unknown as Parameters<typeof unpushedByTodo>[0];

  beforeEach(() => {
    stubbedIndex = {
      index: { commits: new Map(), pulls: new Map(), gaps: [] },
      scan: "settled",
    };
    stubbedHeld = {};
  });

  it("counts only the commits that name this ref and are still unpushed", async () => {
    stubbedIndex.index.commits.set("AFK-1", [
      { repo: "ui", sha: "aaa" },
      { repo: "ui", sha: "bbb" },
      { repo: "api", sha: "ccc" },
    ]);
    stubbedIndex.index.commits.set("AFK-2", [{ repo: "ui", sha: "ddd" }]);
    // `ddd` belongs to another todo and `bbb` is already pushed, so the repo's
    // own two-ahead count is not this card's answer.
    stubbedHeld = { ui: new Set(["aaa", "ddd"]), api: new Set(["ccc"]) };

    const held = await unpushedByTodo(product, ["AFK-1", "AFK-2"]);
    expect(held["AFK-1"]).toEqual({ count: 2, repos: ["ui", "api"] });
    expect(held["AFK-2"]).toEqual({ count: 1, repos: ["ui"] });
  });

  /* A repo whose upstream does not resolve holds nothing, because there is
     nothing the platform could push there — so its commits contribute zero
     rather than "unknown", and a todo whose only commits live in a remoteless
     repo leaves on the six hours alone (ADR 0004). */
  it("contributes zero for a repo that is holding nothing", async () => {
    stubbedIndex.index.commits.set("AFK-1", [{ repo: "local", sha: "aaa" }]);
    stubbedHeld = { local: new Set() };
    expect((await unpushedByTodo(product, ["AFK-1"]))["AFK-1"]).toEqual({ count: 0, repos: [] });
  });

  /* Unknown is not clean: while the index is scanning, this todo's commits
     cannot be attributed, and `hasLeftDone` reads the null as "has not left". */
  it("says nothing at all while the index is still scanning", async () => {
    stubbedIndex.scan = "running";
    expect((await unpushedByTodo(product, ["AFK-1"]))["AFK-1"]).toBeNull();
  });
});

/**
 * The sweep — afk's first thing whose truth changes on a clock alone.
 *
 * It writes, so this is the one part of the module that needs rows. The clock
 * is still a parameter: `now` is what both callers of the predicate pass, and
 * what lets six hours be tested in a millisecond.
 */
describe("the sweep", () => {
  beforeEach(() => {
    stubbedIndex = {
      index: { commits: new Map(), pulls: new Map(), gaps: [] },
      scan: "settled",
    };
    stubbedHeld = {};
  });

  async function doneCard() {
    const product = await createProduct(`Swept ${Math.random().toString(36).slice(2)}`);
    const card = await createTodo(product.id, "It landed", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, card.id, true);
    await setTodoState(BY_PLATFORM, card.id, "closed");
    return card;
  }

  it("leaves a clean card alone until its six hours are up", async () => {
    const card = await doneCard();
    expect(await sweepDoneCards(Date.now())).not.toContain(card.ref);
    expect((await getTodo(card.id))!.onActivityAt).not.toBeNull();
  });

  it("clears the mark once they are", async () => {
    const card = await doneCard();
    expect(await sweepDoneCards(Date.now() + DONE_HOLD_MS + 1)).toContain(card.ref);
    expect((await getTodo(card.id))!.onActivityAt).toBeNull();
  });

  /* AFK-654. The sweep judges a card, then scans git for seconds: a todo
     reopened and started again meanwhile is not the card it judged. */
  it("takes off only the closed card it judged", async () => {
    const card = await doneCard();
    const judged = (await getTodo(card.id))!;
    await setTodoState(BY_PLATFORM, card.id, "open");
    await setTodoOnActivity(BY_PLATFORM, card.id, true);
    expect(await takeClosedOffActivity(BY_PLATFORM, card.id, judged.closedAt)).toBeNull();
    expect((await getTodo(card.id))!.onActivityAt).not.toBeNull();
    await setTodoState(BY_PLATFORM, card.id, "closed");
    const closed = (await getTodo(card.id))!;
    expect((await takeClosedOffActivity(BY_PLATFORM, card.id, closed.closedAt))!.onActivityAt).toBeNull();
  });

  /* The nag is the point: a card with work still sitting in a checkout holds
     however long it has been closed. */
  it("holds a card whose work is unpushed, however long it has been", async () => {
    const card = await doneCard();
    stubbedIndex.index.commits.set(card.ref, [{ repo: "ui", sha: "aaa" }]);
    stubbedHeld = { ui: new Set(["aaa"]) };
    expect(await sweepDoneCards(Date.now() + DONE_HOLD_MS * 30)).not.toContain(card.ref);
    expect((await getTodo(card.id))!.onActivityAt).not.toBeNull();
  });

  /* The sweep is global — it reads every marked todo in the store, whatever
     product it belongs to — so these assert on the card in hand rather than on
     the whole return. */
  it("never touches an open card, whatever the clock says", async () => {
    const product = await createProduct(`Open ${Math.random().toString(36).slice(2)}`);
    const card = await createTodo(product.id, "Still going", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, card.id, true);
    expect(await sweepDoneCards(Date.now() + DONE_HOLD_MS * 30)).not.toContain(card.ref);
    expect((await getTodo(card.id))!.onActivityAt).not.toBeNull();
  });

  /*
   * AFK-1955: the demo cadence that held a product's Done cards to its decks
   * (AFK-340, AFK-382) is retired, so a product with the product manager on
   * and decks behind it lets its cards go by the six-hour rule, as every
   * product does.
   */
  it("clears a former cadence product's Done card on the six-hour clock, decks or none", async () => {
    const product = await createProduct(`Cadence ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const deck = await createDeck(product.id);
    await addSlide(deck.id, { kind: "note", title: "x", line: "y" });
    const card = await createTodo(product.id, "It landed", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, card.id, true);
    await setTodoState(BY_PLATFORM, card.id, "closed");

    expect(await sweepDoneCards(Date.now() + DONE_HOLD_MS / 2)).not.toContain(card.ref);
    expect(await sweepDoneCards(Date.now() + DONE_HOLD_MS + 60_000)).toContain(card.ref);
    expect((await getTodo(card.id))!.onActivityAt).toBeNull();
  });
});
