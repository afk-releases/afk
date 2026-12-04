import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";
import { FILING_FLOOR_CLOSER, HELD_FINDING_CLOSERS } from "../filing-floor";
import { UPKEEP_EXPIRY_CLOSER } from "../upkeep-weigh";

/**
 * The review of finished work (AFK-289, re-keyed on the session by AFK-305
 * and AFK-1319): which sessions fall due, and what came of each wake.
 *
 * The unit is everything one exploration filed, whatever epics it sits in —
 * so every todo here is filed by a session, and which session filed it is
 * the whole of what these cases turn on.
 */
async function board() {
  const store = openStore(TEST_DB);
  const client = await store.createClient("Acme");
  await store.updateClient(client.id, { todoPrefix: "AC" });
  const home = await store.createProduct("Widget", { clientId: client.id });
  const explorer = async (title = "An exploration") => await store.createSession("product", home.id, title);
  const filedBy = (sessionId: string) => async (title: string) =>
    await store.createTodo(home.id, title, { creator: "agent", sessionId });
  return { store, home, explorer, filedBy };
}

/**
 * Let the clock past the millisecond these timestamps are written at, for the
 * window a wake opens: a member and a document are placed against it by
 * their timestamps, and a test writes all of them inside one tick of
 * `strftime('%f')` — where the sweep, on a five-minute interval, never does.
 *
 * It waits on the wall clock itself rather than a 2ms timer, since the clock
 * is what the store stamps with and the lander's VM steps it backwards
 * (systemd-timesyncd, 39 times on 12 and 13 Oct, AFK-913); a timer runs on
 * the monotonic clock and would come back before the stamps had moved on.
 */
const laterMs = async () => {
  const past = Date.now() + 2;
  while (Date.now() < past) await new Promise((r) => setTimeout(r, 1));
};

/**
 * Pin a session's review stamp to its newest close, `byMs` either side of
 * it.
 * The due rule compares the two, and both are the store's clock at the
 * moment each was written, so a test that let the clock order them failed
 * landings whenever the lander's VM stepped its clock back between the two
 * writes (AFK-913). Pinned, the cases say what they mean: a stamp before the
 * newest close is due, and one at it or after is not — a tie is ADR 0036's
 * missed review, not a loop.
 */
async function reviewedAt(
  store: Awaited<ReturnType<typeof board>>["store"],
  sessionId: string,
  members: string[],
  byMs: number,
) {
  await store.markWorkReviewed(sessionId);
  const closes = await Promise.all(members.map(async (m) => Date.parse((await store.getTodo(m))!.closedAt!)));
  await store.restoreWorkReviewed(sessionId, new Date(Math.max(...closes) + byMs).toISOString());
}

const due = (rows: { sessionRef: string | null }[]) => rows.map((g) => g.sessionRef);

describe("which finished work is due for review", () => {
  it("offers a session once, and re-arms it when a late todo closes", async () => {
    const { store, explorer, filedBy } = await board();
    const origin = await explorer();
    const todo = filedBy(origin.id);
    const [a, b] = [await todo("a"), await todo("b")];
    // A session with an open todo is not finished, whatever else has closed.
    await store.setTodoState(BY_PLATFORM, a.id, "closed");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);

    await store.setTodoState(BY_PLATFORM, b.id, "closed", "wont_do");
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
    // Reading twice does not consume it; stamping does.
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
    await reviewedAt(store, origin.id, [a.id, b.id], 0);
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);

    // A todo filed after the verdict re-arms it once, when it closes.
    const late = await todo("late");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
    await store.setTodoState(BY_PLATFORM, late.id, "closed");
    await reviewedAt(store, origin.id, [a.id, b.id, late.id], -1);
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
    await reviewedAt(store, origin.id, [a.id, b.id, late.id], 0);
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
  });

  /* AFK-1319: the epic plays no part in when. One exploration whose todos
     span two epics and none is one review, due only when the last of them
     closes — AFK-305 woke it three times, once per group. */
  it("offers a session whose todos span two epics and none once, when the last closes", async () => {
    const { store, home, explorer, filedBy } = await board();
    const origin = await explorer();
    const todo = filedBy(origin.id);
    const first = await store.createEpic({ productId: home.id, title: "first", creatorSessionId: origin.id });
    const second = await store.createEpic({ productId: home.id, title: "second" });
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    await store.setTodoEpic(BY_PLATFORM, a.ref, first.ref);
    await store.setTodoEpic(BY_PLATFORM, b.ref, second.ref);
    await store.setTodoState(BY_PLATFORM, a.id, "closed");
    await store.setTodoState(BY_PLATFORM, b.id, "closed");
    // Each epic's part is closed, and still nothing is due.
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
    await store.setTodoState(BY_PLATFORM, c.id, "closed");
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
  });

  /* The floor (AFK-1314's Derived): a lone todo with no plan is not a plan
     drawn across work, and one worked from a plan is. */
  it("offers a single todo only where the session has a plan", async () => {
    const { store, explorer, filedBy } = await board();
    const origin = await explorer();
    const one = await filedBy(origin.id)("one");
    await store.setTodoState(BY_PLATFORM, one.id, "closed");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);

    // A draft is not a plan.
    await store.createDoc({ sessionId: origin.id }, "Thinking", "not yet");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
    await store.createDoc({ sessionId: origin.id, plan: true }, "The plan", "one todo");
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
  });

  it("offers two todos with no plan, whatever epics they sit in", async () => {
    const { store, home, explorer, filedBy } = await board();
    const origin = await explorer();
    const todo = filedBy(origin.id);
    const epic = await store.createEpic({ productId: home.id, title: "group", creatorSessionId: origin.id });
    const one = await todo("one");
    await store.setTodoEpic(BY_PLATFORM, one.ref, epic.ref);
    await store.setTodoState(BY_PLATFORM, one.id, "closed");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);

    const two = await todo("two");
    await store.setTodoState(BY_PLATFORM, two.id, "closed");
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
  });

  /* AFK-305's line, kept: AFK-272 held four todos AFK-259 filed and two
     AFK-293 filed, and each session is asked about its own. */
  it("offers each session that filed into one epic on its own closes", async () => {
    const { store, home, explorer, filedBy } = await board();
    const mine = await explorer("Drew four");
    const theirs = await explorer("Drew two");
    const epic = await store.createEpic({ productId: home.id, title: "shared", creatorSessionId: mine.id });
    const [a1, a2] = [await filedBy(mine.id)("mine 1"), await filedBy(mine.id)("mine 2")];
    const [b1, b2] = [await filedBy(theirs.id)("theirs 1"), await filedBy(theirs.id)("theirs 2")];
    for (const t of [a1, a2, b1, b2]) await store.setTodoEpic(BY_PLATFORM, t.ref, epic.ref);

    for (const t of [a1, a2]) await store.setTodoState(BY_PLATFORM, t.id, "closed");
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([mine.ref]);
    await reviewedAt(store, mine.id, [a1.id, a2.id], 0);

    for (const t of [b1, b2]) await store.setTodoState(BY_PLATFORM, t.id, "closed");
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([theirs.ref]);
  });

  /* A finder holds no plan, which is the line AFK-290 draws — and here it
     falls out of the altitude, since a Do and a Chat sit on a todo. */
  it("wakes nothing for the todos a Do or a Chat filed", async () => {
    const { store, home, explorer, filedBy } = await board();
    const origin = await explorer();
    const todo = filedBy(origin.id);
    const [member, other] = [await todo("member"), await todo("other")];
    const doRow = await store.createSession("todo", member.id, "Do", "do");
    const found = await store.createTodo(home.id, "a defect", { creator: "agent", sessionId: doRow.id });
    const more = await store.createTodo(home.id, "another", { creator: "agent", sessionId: doRow.id });
    for (const t of [member, other, found, more]) await store.setTodoState(BY_PLATFORM, t.id, "closed");
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
  });

  /* An epic nobody filed into draws nothing — one exploration created four
     epics by grouping todos other sessions had filed, and filed none. */
  it("never offers a session that only created an epic", async () => {
    const { store, home, explorer } = await board();
    const origin = await explorer();
    await store.createEpic({ productId: home.id, title: "empty", creatorSessionId: origin.id });
    await store.createDoc({ sessionId: origin.id, plan: true }, "The plan", "nothing filed");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
  });

  it("stops offering a session whose todo was reopened, and offers it again on the next close", async () => {
    const { store, explorer, filedBy } = await board();
    const origin = await explorer();
    const todo = filedBy(origin.id);
    const [one, two] = [await todo("one"), await todo("two")];
    for (const t of [one, two]) await store.setTodoState(BY_PLATFORM, t.id, "closed");
    await reviewedAt(store, origin.id, [one.id, two.id], 0);
    await store.setTodoState(BY_PLATFORM, one.id, "open");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
    // The verdict came before the next close, as the sweep's always does.
    await store.setTodoState(BY_PLATFORM, one.id, "closed");
    await reviewedAt(store, origin.id, [one.id, two.id], -1);
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
  });

  /* The user chose on 2026-09-18 to wait rather than review without them:
     work that is still coming has not finished. */
  it("waits for a scheduled or an iced todo, which is open like any other", async () => {
    const { store, explorer, filedBy } = await board();
    const origin = await explorer();
    const todo = filedBy(origin.id);
    const [done, later, iced] = [await todo("done"), await todo("later"), await todo("iced")];
    await store.setTodoSurfacesOn(BY_PLATFORM, later.id, "2099-01-01");
    await store.setTodoIced(BY_PLATFORM, iced.id, true);
    await store.setTodoState(BY_PLATFORM, done.id, "closed");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);

    await store.setTodoSurfacesOn(BY_PLATFORM, later.id, null);
    await store.setTodoIced(BY_PLATFORM, iced.id, false);
    for (const t of [later, iced]) await store.setTodoState(BY_PLATFORM, t.id, "closed");
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
  });

  /* AFK-5729. A finding held below upkeep's filing floor, or let go by
     upkeep's expiry, was closed by the platform without anyone working it,
     so it says nothing about the session's aim and draws no review. */
  const hold = async (store: Awaited<ReturnType<typeof board>>["store"], id: string, closer = FILING_FLOOR_CLOSER) =>
    await store.setTodoState(BY_PLATFORM, id, "closed", "wont_do", closer);

  it("never offers a session whose filings were all held below the floor", async () => {
    const { store, explorer, filedBy } = await board();
    const origin = await explorer();
    const todo = filedBy(origin.id);
    const [a, b] = [await todo("tier 6"), await todo("tier 7")];
    await hold(store, a.id);
    await hold(store, b.id, UPKEEP_EXPIRY_CLOSER);
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
    // A plan makes one worked todo enough, and still not a held one.
    await store.createDoc({ sessionId: origin.id, plan: true }, "The plan", "only findings");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
  });

  it("offers a session once its worked todos close, and not again for a held filing after", async () => {
    const { store, explorer, filedBy } = await board();
    const origin = await explorer();
    const todo = filedBy(origin.id);
    const [held, a, b] = [await todo("held"), await todo("a"), await todo("b")];
    await hold(store, held.id);
    await store.setTodoState(BY_PLATFORM, a.id, "closed");
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
    await store.setTodoState(BY_PLATFORM, b.id, "closed", "wont_do");
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
    await reviewedAt(store, origin.id, [a.id, b.id], 0);

    // Filed closed after the review, as add_todo files a tier 6 finding.
    const later = await todo("another finding");
    await laterMs();
    await hold(store, later.id);
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
  });

  it("counts a reopened finding a Do has since closed, and a close that names nobody", async () => {
    const { store, explorer, filedBy } = await board();
    const origin = await explorer();
    const todo = filedBy(origin.id);
    const [finding, plain] = [await todo("finding"), await todo("closed by nobody named")];
    await hold(store, finding.id);
    await store.setTodoState(BY_PLATFORM, plain.id, "closed", "done", null);
    // One worked close, and no plan: below the floor.
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);

    // Met again, it goes back into upkeep and holds the session back while open.
    await store.reopenHeldFinding(BY_PLATFORM, finding.id, "**Seen again by AC-9:** reopened.", HELD_FINDING_CLOSERS);
    expect(await store.listWorkToReview(HELD_FINDING_CLOSERS)).toEqual([]);
    // A session's close_todo writes its own id as the closer.
    const doRow = await store.createSession("todo", finding.id, "Do", "do");
    await store.setTodoState(BY_PLATFORM, finding.id, "closed", "done", doRow.id);
    expect(due(await store.listWorkToReview(HELD_FINDING_CLOSERS))).toEqual([origin.ref]);
  });
});

/* AFK-296. The wake is recorded and its outcome is not, so what a review
   produced has to be read off rows written after it. The seq/clock split
   matters here: the card is an event on the same session as the wake and is
   placed by `seq`; a todo and a document are placed by their timestamps, in
   a window that is half-open so nothing lands in two. */
describe("what came of each review", () => {
  const CARD = "mcp__harness__ask_questions";

  async function reviewed() {
    const { store, home, explorer, filedBy } = await board();
    const origin = await explorer("Drew it");
    const todo = filedBy(origin.id);
    const [a, b] = [await todo("a"), await todo("b")];
    for (const t of [a, b]) await store.setTodoState(BY_PLATFORM, t.id, "closed");
    await store.markWorkReviewed(origin.id);
    // The todos and the wake below are written inside one tick of
    // `strftime('%f')`, where a real sweep is five minutes behind the close
    // it is reacting to. Without this the session's own todos read as
    // something the review produced.
    await laterMs();
    return { store, home, origin, todo };
  }

  const wake = async (
    store: Awaited<ReturnType<typeof board>>["store"],
    sessionId: string,
    revived = true,
    payload: Record<string, unknown> = {},
  ) => await store.appendSessionEvent(sessionId, "work_review", { ...payload, revived });

  it("says nothing for a session nobody woke", async () => {
    const { store, origin } = await reviewed();
    expect(await store.workReviewTally(origin.id, CARD)).toEqual({ woken: 0, produced: 0 });
  });

  it("reads an empty outcome as a review that produced nothing", async () => {
    const { store, origin } = await reviewed();
    await wake(store, origin.id);
    expect(await store.workReviewTally(origin.id, CARD)).toEqual({ woken: 1, produced: 0 });
  });

  it("counts a card, a todo filed anywhere and a document against the wake they followed", async () => {
    for (const produce of ["card", "member", "document"] as const) {
      const { store, home, origin, todo } = await reviewed();
      await wake(store, origin.id);
      await laterMs();
      if (produce === "card") await store.appendSessionEvent(origin.id, "permission_request", { toolName: CARD });
      if (produce === "member") {
        const epic = await store.createEpic({ productId: home.id, title: "somebody else's" });
        await store.setTodoEpic(BY_PLATFORM, (await todo("a todo the plan needed")).ref, epic.ref);
      }
      if (produce === "document") await store.createDoc({ sessionId: origin.id, plan: true }, "The plan", "corrected");
      expect(await store.workReviewTally(origin.id, CARD)).toEqual({ woken: 1, produced: 1 });
    }
  });

  /* A card put out before the wake belongs to whatever the session was doing
     then, and a later wake must not claim it. */
  it("ignores what happened before the wake", async () => {
    const { store, origin, todo } = await reviewed();
    await store.appendSessionEvent(origin.id, "permission_request", { toolName: CARD });
    await todo("filed earlier");
    await laterMs();
    await wake(store, origin.id, false);
    expect(await store.workReviewTally(origin.id, CARD)).toEqual({ woken: 1, produced: 0 });
  });

  /* A second wake closes the first one's window, and a card for something
     other than a question is not an outcome. Wakes from before AFK-1319
     named an epic, one per group, and each is still one wake. */
  it("closes a wake's window when the next opens, and counts only question cards", async () => {
    const { store, origin } = await reviewed();
    await wake(store, origin.id, true, { epic: "AC-1" });
    await laterMs();
    await wake(store, origin.id, false, { epic: null });
    await laterMs();
    await store.appendSessionEvent(origin.id, "permission_request", { toolName: "Bash" });
    expect(await store.workReviewTally(origin.id, CARD)).toEqual({ woken: 2, produced: 0 });
    await store.appendSessionEvent(origin.id, "permission_request", { toolName: CARD });
    // The card falls in the second window, and the first stays empty.
    expect(await store.workReviewTally(origin.id, CARD)).toEqual({ woken: 2, produced: 1 });
  });
});
