import { describe, expect, it } from "vitest";
import type { TodoReading } from "./domain/activity";
import type { JourneyThing, TodoJourney } from "./domain/todo-journey";
import type { Todo } from "./domain/todos";
import type { RequestSignal } from "./domain/requests";
import { changesCode, inPaneSession, journeySpan, journeySteps, journeyWhen, journeyWho, verifyRoundWords, verifyStep, type JourneyWho } from "./journey-steps";
import { NO_FACTS, standingOf } from "./standing";
import { NO_NEEDS, NO_PLACING } from "./todo-reading";

// Noon on a Tuesday, local time, so day words don't turn on the zone.
const NOW = new Date(2026, 9, 20, 12, 0).getTime();
const at = (d: number, h: number, m = 0) => new Date(2026, 9, d, h, m).toISOString();

function todo(over: Partial<Todo> = {}): Todo {
  const ref = "AFK-9";
  const title = "A todo";
  const creator = null;
  const kind = null;
  return {
    id: `id-${ref}`,
    ref,
    productId: "p1",
    title,
    body: "",
    state: "open",
    outcome: null,
    creator,
    creatorSessionId: null,
    filerPart: null,
    kind,
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: new Date(2026, 7, 28).toISOString(),
    // Exactly equal, as the store guarantees for an untouched row — the
    // byline reads strict inequality as "edited", so this is the quiet state.
    updatedAt: new Date(2026, 7, 28).toISOString(),
    rankedAt: new Date(2026, 7, 28).toISOString(),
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


const reading = (over: Partial<TodoReading> & { who?: JourneyWho } = {}): Pick<TodoReading, "filedBy" | "needs" | "session" | "placing"> & { who?: JourneyWho } => ({
  filedBy: null,
  needs: NO_NEEDS,
  session: null,
  placing: NO_PLACING,
  ...over,
});

const journey = (over: Partial<TodoJourney> = {}): TodoJourney => ({
  dos: null,
  landings: [],
  verify: [],
  projectedStart: null,
  releasesHref: "/p/acme/releases",
  roadmapHref: "/p/acme/plan",
  ...over,
});

const said = (steps: ReturnType<typeof journeySteps>) => steps.map((s) => `${s.tone}:${s.label}${s.words ? ` ${s.words}` : ""}`);

describe("journeyWhen and journeySpan", () => {
  it("say a moment by how near it is", () => {
    expect(journeyWhen(at(20, 9, 5), NOW)).toBe("09:05");
    expect(journeyWhen(at(21, 7, 30), NOW)).toBe("07:30 tomorrow");
    expect(journeyWhen(at(17, 11, 16), NOW)).toBe("Sat 11:16");
    expect(journeyWhen(at(2, 10), NOW)).toBe("2 Oct");
    expect(journeyWhen(new Date(2025, 9, 2).toISOString(), NOW)).toBe("2 Oct 2025");
  });

  it("say a span in minutes, hours or days", () => {
    expect(journeySpan(16 * 60_000)).toBe("16 min");
    expect(journeySpan(89 * 60_000)).toBe("1 h 29 min");
    expect(journeySpan(2 * 3600_000)).toBe("2 h");
    expect(journeySpan(4.5 * 86_400_000)).toBe("4 days");
  });
});

describe("journeySteps", () => {
  it("runs a closed todo that landed on two things released to the one still on its way, with the rest in its list", () => {
    const server: JourneyThing = {
      name: "server image",
      repo: "app",
      places: [
        { label: "Workshop", reached: true, at: at(17, 11, 20), next: null },
        { label: "stg", reached: true, at: at(19, 17, 20), next: null },
        { label: "prd", reached: false, at: null, next: { words: "your approval", you: true, underWay: false } },
      ],
    };
    const till: JourneyThing = {
      name: "till app",
      repo: "app",
      places: [{ label: "Workshop", reached: true, at: null, next: null }, { label: "TestFlight", reached: true, at: null, next: null }],
    };
    const steps = journeySteps(
      todo({ state: "closed", outcome: "done", createdAt: at(12, 9), closedAt: at(17, 11, 30) }),
      reading(),
      journey({
        dos: { firstId: "s1", lastId: "s1", count: 1, startedAt: at(16, 10), lastAt: at(17, 11, 29) },
        landings: [{ id: "l1", repo: "app", sha: "7e415e7aaaa", at: at(17, 11, 16), sessionId: "s1" }],
      }),
      [till, server],
      NOW,
    );
    expect(said(steps)).toEqual([
      "done:Filed 12 Oct",
      "done:Waited 4 days",
      "done:Do 1 day",
      "done:Landed Sat 11:16",
      "you:prd your approval · till app too",
    ]);
    expect(steps.at(-1)!.things).toEqual([till, server]);
    expect(steps.at(-1)!.href).toBe("/p/acme/releases");
  });

  it("reads Released as being read, Loading…, after Landed until where its change has got to arrives (AFK-4708)", () => {
    const steps = journeySteps(
      todo({ state: "closed", outcome: "done", closedAt: at(17, 12) }),
      reading(),
      journey({ landings: [{ id: "l1", repo: "app", sha: "abc", at: at(17, 11, 16), sessionId: null }] }),
      null,
      NOW,
    );
    expect(said(steps).slice(-2)).toEqual(["done:Landed Sat 11:16", "later:Released Loading…"]);
    // Merged through a pull request, it says so (AFK-10415).
    const merged = journeySteps(todo({ state: "closed", outcome: "done" }), reading(), journey({ landings: [{ id: "l1", repo: "app", sha: "abc1234", at: at(17, 11, 16), sessionId: null, pull: true }] }), [], NOW);
    expect(said(merged).at(-1)).toBe("done:Landed Sat 11:16 · merged on GitHub");
    expect(merged.at(-1)!.title).toMatch(/^app abc1234, .* · merged on GitHub$/);
    // And ends at Landed where the change touched nothing Releases shows.
    expect(said(journeySteps(todo({ state: "closed", outcome: "done" }), reading(), journey({ landings: [{ id: "l1", repo: "app", sha: "abc", at: at(17, 11, 16), sessionId: null }] }), [], NOW)).at(-1)).toBe("done:Landed Sat 11:16");
  });

  it("ticks the last place where every thing has arrived, and opens Releases from a single thing", () => {
    const steps = journeySteps(
      todo({ state: "closed", outcome: "done", createdAt: at(12, 9), closedAt: at(17, 12) }),
      reading(),
      journey({
        dos: { firstId: "s1", lastId: "s1", count: 1, startedAt: at(12, 10), lastAt: null },
        landings: [{ id: "l1", repo: "app", sha: "abc", at: at(17, 11, 16), sessionId: null }],
      }),
      [{ name: "web", repo: "app", places: [{ label: "Workshop", reached: true, at: at(18, 9), next: null }] }],
      NOW,
    );
    expect(said(steps).at(-1)).toBe("done:Workshop since Sun 09:00");
    expect(steps.at(-1)!.things).toBeUndefined();
  });

  it("shows an open todo waiting on another todo, ending at Closed where it changes no code", () => {
    const steps = journeySteps(
      todo({ landsCode: false, createdAt: at(19, 14, 36) }),
      reading({
        needs: { needs: [{ ref: "AFK-1384", id: "n1", title: "Prove it", state: "open", outcome: null, productId: "p1", productName: "afk" }], neededBy: [] },
      }),
      journey({ standing: { kind: "waiting", on: "needs" } }),
      null,
      NOW,
    );
    expect(said(steps)).toEqual(["done:Filed Mon 14:36", "info:Waits for AFK-1384 to close", "later:Do", "later:Closed changes no code"]);
    expect(steps[1].href).toBe("/todos/AFK-1384");
  });

  /* AFK-14299: waiting on a request, the step says where it stands with the team, late past a stall figure. */
  it("says where a request it waits on stands with the team, off Activity and parked on it", () => {
    const days = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
    const request: RequestSignal = { id: "n1", ref: "ACME-160", team: "Payments platform", holder: { id: "jo", name: "Jo Bell" }, place: "raised", filedAt: days(20), firstRaisedAt: days(12), latestRaisedAt: days(12), answeredAt: null, closedAt: null, stalled: true };
    const needs = { needs: [{ ref: "ACME-160", id: "n1", title: "Which version stays?", state: "open" as const, outcome: null, productId: "p1", productName: "afk", request }, { ref: "AFK-1384", id: "n2", title: "Prove it", state: "open" as const, outcome: null, productId: "p1", productName: "afk" }], neededBy: [] };
    const steps = journeySteps(todo({ landsCode: false, createdAt: at(19, 14, 36) }), reading({ needs }), journey({ standing: { kind: "waiting", on: "needs" } }), null, NOW);
    expect(said(steps)[1]).toBe("late:Waits on Payments platform raised 12 days ago, and 1 more");
    expect([steps[1].href, steps[1].ref, steps[1].title]).toEqual(["/todos/ACME-160", "ACME-160", "ACME-160 Which version stays?: Raised 12 days ago, no answer"]);
    // A Do parked on one not yet raised says whose it is to raise, not late before 3 days.
    const fresh = { ...request, place: "not_raised" as const, filedAt: days(1), firstRaisedAt: null, latestRaisedAt: null, stalled: false };
    const parked = journeySteps(
      todo({ landsCode: false, createdAt: at(19, 14, 36), onActivityAt: at(19, 15) }),
      reading({ needs: { needs: [{ ...needs.needs[0], request: fresh }], neededBy: [] } }),
      journey({ standing: { kind: "activity", column: "needs_you", card: "parked", resumes: false, yours: true } }),
      null,
      NOW,
    );
    expect(said(parked)[1]).toBe("info:Waits on Jo Bell to raise it 1 day");
  });

  it("draws no Do on a hold, and says what closes it (AFK-1997)", () => {
    const steps = (over: Partial<Todo>) => {
      const t = todo({ createdAt: at(19, 14, 36), ...over });
      return journeySteps(t, reading(), journey({ standing: standingOf(t, NO_FACTS) }), null, NOW);
    };
    const ask = (over: Partial<Todo> = {}) => steps({ hold: "ask", kind: "proof", ...over });
    expect(said(ask())).toEqual(["done:Filed Mon 14:36", "you:Waits on you the steps are yours", "later:Closed once you press Done"]);
    expect(ask().at(-1)!.title).toBe("Done when you press Done. Nothing can check this for you.");
    // A click op waits on your Approve, and says once it is approved (AFK-10219).
    const clickOp = { effect: "e", reach: "r", undo: "u", platform: "GitHub", account: "fixture-bot", hosts: ["github.com"], signIn: { kind: "screen" as const }, keeps: [], uses: [], approvers: "production" as const, approved: null, hash: "h" };
    expect(said(ask({ clickOp }))).toEqual(["done:Filed Mon 14:36", "you:Waits on you approve it", "later:Closed once afk does it"]);
    const approved = ask({ clickOp: { ...clickOp, approved: { at: at(19, 15, 0), by: { id: "p", name: "Lee Hart" } } } });
    expect(said(approved)[1]).toBe("info:Approved Mon 15:00");
    expect(approved[1].title).toBe("Approved by Lee Hart");
    // A click op on afk's own Settings closes once Approve makes its change, which no browser of afk's does (AFK-10221).
    const settings = { write: "key_reach" as const, productId: "p1", credentialId: "k1", envVar: "FIXTURE_KEY", todos: ["AFK-6702"] };
    expect(said(ask({ clickOp: { ...clickOp, settings } })).at(-1)).toBe("later:Closed once Approve makes the change");
    expect(said(ask({ clickOp: { ...clickOp, settings: null } })).at(-1)).toBe("later:Closed once afk does it");
    expect(said(steps({ hold: "trust" }))).toEqual(["done:Filed Mon 14:36", "you:Waits on you a change to trust", "later:Closed once its amendment is accepted"]);
    expect(steps({ hold: "trust" }).at(-1)!.title).toBe("Its role closes it once you accept its amendment and any entries it names are made");

    const closedWords = (over: Partial<Todo>) => ask(over).at(-1)!.words;
    const key = { name: "STRIPE_KEY", scope: "product" as const, jobs: [] };
    // A plain slot filed before AFK-10867 reads as a text field, which Done closes.
    expect(closedWords({ askSteps: [{ text: "Copy the ID", paste: { name: "CUSTOMER_ID", plain: true } }] })).toBe("once you press Done");
    expect(closedWords({ askSteps: [{ text: "Pick one", fields: [{ kind: "choice", name: "PICKED", label: "Which", options: ["A", "B"] }] }] })).toBe("once you press Done");
    expect(closedWords({ askSteps: [{ text: "Make the key", paste: key }], holdCheck: { kind: "credential", scope: "product", name: "STRIPE_KEY" } })).toBe("once the key is saved");
    expect(
      closedWords({
        askSteps: [{ text: "Make the key", paste: key }],
        holdCheck: { kind: "credential", scope: "product", name: "STRIPE_KEY", probe: { provider: "anthropic" } },
      }),
    ).toBe("once the key is saved and accepted");
    expect(closedWords({ holdCheck: { kind: "key_vault_secret", vault: "kv", secret: "s" } })).toBe("once you close it anyway");
    expect(closedWords({ holdCheck: { kind: "credential", scope: "client", name: "TOKEN" } })).toBe("once its check passes");
    expect(closedWords({ holdCheck: { kind: "assembly", check: "the DNS record resolves" } })).toBe("once you press Done or the ops manager checks");
  });

  it("shows a sent-back ask waiting on the ops manager (AFK-1997)", () => {
    const t = todo({ hold: "ask", createdAt: at(19, 14, 36), sentBackAt: at(19, 15, 0), askRaisedAt: null });
    const steps = journeySteps(t, reading(), journey({ standing: standingOf(t, NO_FACTS) }), null, NOW);
    expect(said(steps)).toEqual(["done:Filed Mon 14:36", "info:Sent back to the ops manager", "later:Closed once you press Done"]);
    expect(steps[1].title).toBe("It comes back to your Inbox once the ops manager rewrites the steps");
  });

  it("shows a todo in its Do resting on a wait, started when its first Do began", () => {
    const steps = journeySteps(
      todo({
        landsCode: false,
        createdAt: at(19, 1),
        onActivityAt: at(19, 6, 29),
        waitOn: { kind: "delivery", target: "hub", repo: "afk", commit: "d7b2a2e0000" },
        restWhy: "the train builds it",
      }),
      reading(),
      journey({ dos: { firstId: "s1", lastId: "s2", count: 2, startedAt: at(19, 6, 29), lastAt: at(20, 11) } }),
      null,
      NOW,
    );
    expect(said(steps)).toEqual(["done:Filed Mon 01:00", "done:Started Mon 06:29", "info:Do waiting on hub carrying afk d7b2a2e", "later:Closed"]);
    expect(steps[2].href).toBe("/sessions/s2");
    expect(steps[2].title).toBe("the train builds it");
  });

  it("reads a live Do as working, or needing you", () => {
    const t = todo({ onActivityAt: at(20, 9) });
    const j = journey({ dos: { firstId: "s1", lastId: "s1", count: 1, startedAt: at(20, 9), lastAt: null } });
    const live = { id: "s1", mode: "do" as const, rest: null, asks: 0 };
    expect(said(journeySteps(t, reading({ session: { ...live, status: "running" } }), j, null, NOW))[2]).toBe("working:Do working");
    expect(said(journeySteps(t, reading({ session: { ...live, status: "running", asks: 1 } }), j, null, NOW))[2]).toBe("you:Do needs you");
    // A code change still to come shows its Verify, Landed and a release step, faintly.
    expect(said(journeySteps(t, reading(), j, null, NOW)).slice(3)).toEqual(["later:Verified", "later:Landed", "later:Released"]);
  });

  /* AFK-1747: the Verifying, then Verified, step between Do and Landed, with its rounds. */
  it("reads its Verify between its Do and Landed: Verifying while a round runs, Verified once one passed", () => {
    const t = todo({ onActivityAt: at(20, 9) });
    const dos = { firstId: "s1", lastId: "s1", count: 1, startedAt: at(20, 9), lastAt: null };
    const r1 = { round: 1, state: "sent_back" as const, sessionId: "v1", findings: 3, at: at(20, 10, 31) };
    const running = { round: 2, state: "running" as const, sessionId: "v2", findings: 0, at: at(20, 11, 56) };
    const steps = journeySteps(t, reading(), journey({ dos, verify: [r1, running] }), null, NOW);
    expect(said(steps).slice(3)).toEqual(["info:Verifying round 2 · 4 min", "later:Landed", "later:Released"]);
    // Its Do, parked on its Verify, has done its part: its span, not its wait.
    const waiting = todo({ onActivityAt: at(20, 9), waitOn: { kind: "verify", verificationId: "v2", repo: "afk", branch: "b", round: 2 } });
    expect(said(journeySteps(waiting, reading(), journey({ dos: { ...dos, lastAt: at(20, 10, 48) }, verify: [r1, running] }), null, NOW))[2]).toBe("done:Do 1 h 48 min");
    expect(steps[3].href).toBe("/sessions/v2");
    expect(steps[3].rounds).toEqual([r1, running]);
    // Waiting for a slot, and sent back to the Do.
    const queued = { ...running, state: "queued" as const, sessionId: null };
    expect(said(journeySteps(t, reading(), journey({ dos, verify: [r1, queued] }), null, NOW))[3]).toBe("later:Verifying waiting for the Verify · round 2");
    expect(said(journeySteps(t, reading(), journey({ dos, verify: [r1] }), null, NOW))[3]).toBe("later:Verifying round 1 · the Verify sent back 3 findings");
    // Passed: Verified, the round and how many were fixed, then Landed.
    const passed = { ...running, state: "passed" as const, at: at(20, 13, 12) };
    const closed = todo({ state: "closed", outcome: "done", closedAt: at(20, 13, 30) });
    const done = journeySteps(
      closed,
      reading(),
      journey({ dos, verify: [r1, passed], landings: [{ id: "l1", repo: "afk", sha: "e41c9a2aaaa", at: at(20, 13, 20), sessionId: "s1" }] }),
      [],
      NOW,
    );
    expect(said(done).slice(3, 5)).toEqual(["done:Verified round 2 · 3 fixed", "done:Landed 13:20"]);
    expect(verifyRoundWords(r1)).toBe("Sent back 3 findings");
    expect(verifyRoundWords(passed)).toBe("Passed");
    // A todo landed before its Verify existed has no step.
    expect(verifyStep([])).toBeNull();
  });

  /* AFK-2292: a Do asleep on its landing reads Landing, then Proving from the push. */
  it("reads a landing that queues or runs as Landing, with no Do step, then Landed and Proving from the push", () => {
    const dos = { firstId: "s1", lastId: "s1", count: 1, startedAt: at(20, 9), lastAt: at(20, 11) };
    const passed = { round: 1, state: "passed" as const, sessionId: "v1", findings: 0, at: at(20, 11, 30) };
    const wait = { kind: "landing" as const, landingId: "l1", repo: "afk", branch: "fix" };
    const t = todo({ onActivityAt: at(20, 9), waitOn: wait });
    const queued = journeySteps(t, reading(), journey({ dos, verify: [passed], landing: { id: "l1", state: "queued", repo: "afk", ahead: 2 } }), null, NOW);
    expect(said(queued)).toEqual(["done:Filed 28 Aug", "done:Started 09:00", "done:Verified round 1", "info:Landing 2 ahead on afk", "later:Released"]);
    expect(queued[3].key).toBe("landing");
    // It opens the landing's own page (AFK-4952), by the wait's id before the journey's read names it.
    expect(queued[3].href).toBe("/landings/l1");
    expect(journeySteps(t, reading(), journey({ dos, verify: [passed] }), null, NOW)[3].href).toBe("/landings/l1");
    // Its place in `placeWords`, as its card, the picker and the landing's place read it (AFK-5125, AFK-5129).
    const at0 = (ahead: number) => said(journeySteps(t, reading(), journey({ dos, verify: [passed], landing: { id: "l1", state: "queued", repo: "afk", ahead } }), null, NOW))[3];
    expect([0, 1, 2].map(at0)).toEqual(["info:Landing starting on afk", "info:Landing next on afk", "info:Landing 2 ahead on afk"]);
    const running = journeySteps(
      t,
      reading(),
      journey({ dos, verify: [passed], landing: { id: "l1", state: "running", repo: "afk", step: "checking: suite", since: at(20, 11, 56) } }),
      null,
      NOW,
    );
    expect(said(running).slice(2)).toEqual(["done:Verified round 1", "info:Landing checking: suite · 4 min", "later:Released"]);
    // Before its read arrives, or where the row is gone, it still says where.
    expect(said(journeySteps(t, reading(), journey({ dos, verify: [passed] }), null, NOW))[3]).toBe("info:Landing on afk");
    // Its pull request open on GitHub (AFK-10415).
    expect(said(journeySteps(t, reading(), journey({ dos, verify: [passed], landing: { id: "l1", state: "in_review", repo: "afk", pull: 57 } }), null, NOW))[3]).toBe("info:Landing pull request #57 open");

    // A Do woken early by a message is live again: its own step says so.
    const live = { id: "s1", mode: "do" as const, rest: null, asks: 0, status: "running" as const };
    expect(said(journeySteps(t, reading({ session: live }), journey({ dos, verify: [passed] }), null, NOW))[2]).toBe("working:Do working");
  });

  it("reads a landing that failed as its Do's met wait, waiting for a slot, with Landed still to come", () => {
    const dos = { firstId: "s1", lastId: "s1", count: 1, startedAt: at(20, 9), lastAt: at(20, 11) };
    const passed = { round: 1, state: "passed" as const, sessionId: "v1", findings: 0, at: at(20, 11, 30) };
    const t = todo({
      onActivityAt: at(20, 9),
      waitOn: { kind: "landing", landingId: "l1", repo: "afk", branch: "fix", outcome: "failed" },
      waitMetAt: at(20, 11, 50),
    });
    expect(said(journeySteps(t, reading(), journey({ dos, verify: [passed] }), null, NOW)).slice(2)).toEqual([
      "done:Verified round 1",
      "info:Do the landing failed · waiting for a slot",
      "later:Landed",
      "later:Released",
    ]);
  });

  it("says where the Plan projects an unstarted todo starts", () => {
    const steps = journeySteps(
      todo({ createdAt: at(20, 8) }),
      reading({ placing: { ...NO_PLACING, queued: true, row: { key: "e1", name: "Releases", state: "placed", place: 1 } } }),
      journey({ projectedStart: at(21, 7, 30), standing: { kind: "queued" } }),
      null,
      NOW,
      false,
      null,
    );
    expect(said(steps)[1]).toBe("info:Plan starts 07:30 tomorrow");
    expect(steps[1].href).toBe("/p/acme/plan");
  });

  /* AFK-13320: a row a person iced on Plan leaves the todo out of the order, which is no want of a place. */
  it("says Iced with the row's name where its row is iced on Plan, never Not placed yet, and carries the row's ref", () => {
    const notPlaced = journey({ standing: { kind: "not_placed" } });
    const t = todo({ createdAt: at(20, 8) });
    const rows = [
      { key: "todo:id-ACME-12345", name: "ACME-12345, filed by hand", ref: "ACME-12345" },
      { key: "epic:e1", name: "ACME-7 Releases", ref: "ACME-7" },
      { key: "milestone:id-ACME-9", name: "ACME-9 Launch the shop", ref: "ACME-9" },
    ];
    for (const row of rows) {
      const steps = journeySteps(t, reading({ placing: { ...NO_PLACING, row: { ...row, state: "iced", place: null } } }), notPlaced, null, NOW);
      expect({ said: said(steps)[1], rowRef: steps[1].rowRef, href: steps[1].href, title: steps[1].title }).toEqual({
        said: `you:Iced ${row.name}`,
        rowRef: row.ref,
        href: "/p/acme/plan",
        title: "The row is iced in the Plan, so nothing starts it until someone thaws the row",
      });
    }
    // A held row still wants placing, and carries its ref too; a fallback's name carries none.
    const held = journeySteps(t, reading({ placing: { ...NO_PLACING, row: { ...rows[0], state: "held", place: null } } }), notPlaced, null, NOW);
    expect([said(held)[1], held[1].rowRef]).toEqual(["you:Not placed yet ACME-12345, filed by hand", "ACME-12345"]);
    const fallback = journeySteps(t, reading({ placing: { ...NO_PLACING, row: { key: "epic:gone", name: "An epic", state: "held", place: null } } }), notPlaced, null, NOW);
    expect([said(fallback)[1], "rowRef" in fallback[1]]).toEqual(["you:Not placed yet An epic", false]);
  });

  it("carries the row's ref on a Plan step only where its words are the row's name (AFK-13320)", () => {
    const placed = reading({ placing: { ...NO_PLACING, queued: true, row: { key: "e1", name: "ACME-7 Releases", ref: "ACME-7", state: "placed", place: 1 } } });
    const t = todo({ createdAt: at(20, 8) });
    const named = journeySteps(t, placed, journey({ projectedStart: null, standing: { kind: "queued" } }), null, NOW, false, null);
    expect([said(named)[1], named[1].rowRef]).toEqual(["info:Plan ACME-7 Releases", "ACME-7"]);
    const starts = journeySteps(t, placed, journey({ projectedStart: at(21, 7, 30), standing: { kind: "queued" } }), null, NOW, false, null);
    expect([said(starts)[1], "rowRef" in starts[1]]).toEqual(["info:Plan starts 07:30 tomorrow", false]);
    const room = journeySteps(t, placed, journey({ projectedStart: null, standing: { kind: "queued" } }), null, NOW, false, { next: t.ref, cell: "Staging's cell", ahead: 1 });
    expect([said(room)[1], "rowRef" in room[1]]).toEqual(["info:Plan Queued, waiting for room in Staging's cell, 1 ahead", false]);
  });

  it("says a queued todo waits for room in place of a start, as Plan's row does (AFK-7962)", () => {
    const placed = reading({ placing: { ...NO_PLACING, queued: true, row: { key: "e1", name: "Releases", state: "placed", place: 1 } } });
    const queued = journey({ projectedStart: at(20, 8, 30), standing: { kind: "queued" } });
    const t = todo({ createdAt: at(20, 8) });
    // The product's next start, held for room: no start time, and how many wait ahead.
    const next = journeySteps(t, placed, queued, null, NOW, false, { next: t.ref, cell: "Staging's cell", ahead: 1 });
    expect(said(next)[1]).toBe("info:Plan Queued, waiting for room in Staging's cell, 1 ahead");
    expect(next[1].href).toBe("/p/acme/plan");
    // A later queued todo of the same product waits behind it.
    const later = journeySteps(t, placed, queued, null, NOW, false, { next: "ACME-99", cell: "Staging's cell", ahead: 1 });
    expect(said(later)[1]).toBe("info:Plan Queued, after room frees in Staging's cell");
    // One a milestone pulled keeps its milestone, with the same words.
    const pulled = reading({ placing: { ...NO_PLACING, queued: true, milestone: "AFK-2674", row: { key: "e1", name: "Releases", state: "held", place: null } } });
    expect(said(journeySteps(t, pulled, queued, null, NOW, false, { next: t.ref, cell: "Staging's cell", ahead: 2 }))[1]).toBe(
      "info:With milestone AFK-2674 Queued, waiting for room in Staging's cell, 2 ahead",
    );
    // With no hold, the schedule's start.
    expect(said(journeySteps(t, placed, queued, null, NOW, false, null))[1]).toMatch(/^info:Plan starts /);
  });

  it("says the next start waits for room on its pool's accounts as Plan's row does, and leaves a later one its schedule's start (AFK-12491)", () => {
    const placed = reading({ placing: { ...NO_PLACING, queued: true, row: { key: "e1", name: "Releases", state: "placed", place: 1 } } });
    const queued = journey({ projectedStart: at(20, 8, 30), standing: { kind: "queued" } });
    const t = todo({ createdAt: at(20, 8) });
    const line = "the room left on Acme's accounts is kept for the sessions running there";
    expect(said(journeySteps(t, placed, queued, null, NOW, false, { next: t.ref, accounts: "Acme", line }))[1]).toBe("info:Plan Queued, waiting for room on Acme's accounts");
    expect(said(journeySteps(t, placed, queued, null, NOW, false, { next: "ACME-99", accounts: "Acme", line }))[1]).toMatch(/^info:Plan starts /);
  });

  it("says Loading… for a queued todo's start until the chrome's status says whether room holds it (AFK-4708)", () => {
    const placed = reading({ placing: { ...NO_PLACING, queued: true, row: { key: "e1", name: "Releases", state: "placed", place: 1 } } });
    const queued = journey({ projectedStart: at(20, 8, 30), standing: { kind: "queued" } });
    const t = todo({ createdAt: at(20, 8) });
    const steps = journeySteps(t, placed, queued, null, NOW, false, undefined);
    expect(said(steps)[1]).toBe("info:Plan Loading…");
    expect(steps[1].title).toBe("Loading…");
  });

  it("draws nothing the order gave while an act on the pane is newer than the journey's reading (AFK-3494)", () => {
    const placed = reading({ placing: { ...NO_PLACING, queued: true, row: { key: "e1", name: "Releases", state: "placed", place: 1 } } });
    const before = journey({ projectedStart: at(21, 7, 30), standing: { kind: "not_placed" } });
    // Placed, read before the press: neither Not placed yet nor a start, but updating.
    const held = journeySteps(todo({ createdAt: at(20, 8) }), placed, before, null, NOW, true);
    expect(said(held)[1]).toBe("info:Plan updating…");
    expect(held[1].href).toBe("/p/acme/plan");
    // Taken out, read when it was queued: no start from before either.
    const out = journeySteps(todo({ createdAt: at(20, 8) }), reading(), journey({ projectedStart: at(21, 7, 30), standing: { kind: "queued" } }), null, NOW, true);
    expect(said(out)[1]).toBe("info:Plan updating…");
    // What the todo itself says is drawn from the pane's own read of it: iced since, or thawed since.
    expect(said(journeySteps(todo({ createdAt: at(20, 8), icedAt: at(20, 11) }), placed, before, null, NOW, true))[1]).toBe("you:Iced 11:00");
    const thawed = journey({ standing: { kind: "waiting", on: "iced" } });
    expect(said(journeySteps(todo({ createdAt: at(20, 8) }), placed, thawed, null, NOW, true))[1]).toBe("info:Plan updating…");
    // A lifted wait reads no Waits on from before it.
    const waited = journey({ standing: { kind: "waiting", on: "awaiting" } });
    expect(said(journeySteps(todo({ createdAt: at(20, 8) }), placed, waited, null, NOW, true))[1]).toBe("info:Plan updating…");
    // Taken off Activity: its On Activity from before goes too.
    const board = journey({ standing: standingOf(todo({ onActivityAt: at(20, 9) }), NO_FACTS) });
    expect(said(journeySteps(todo({ createdAt: at(20, 8) }), placed, board, null, NOW, true))[1]).toBe("info:Plan updating…");
    // Unheld, the same reading draws as it says.
    expect(said(journeySteps(todo({ createdAt: at(20, 8) }), placed, before, null, NOW))[1]).toBe("you:Not placed yet Releases");
  });

  it("draws updating, never a throw, where the reading names a wait or a day the todo no longer carries (AFK-8006)", () => {
    // Start lifts a written wait, and the pane's read of the todo can land before the journey's.
    const waited = journey({ standing: { kind: "waiting", on: "awaiting" } });
    expect(said(journeySteps(todo({ createdAt: at(20, 8) }), reading(), waited, null, NOW))[1]).toBe("info:Plan updating…");
    const surfaced = journey({ standing: { kind: "waiting", on: "scheduled" } });
    expect(said(journeySteps(todo({ createdAt: at(20, 8) }), reading(), surfaced, null, NOW))[1]).toBe("info:Plan updating…");
    // A need the pane's read finds met, the journey's not yet.
    expect(said(journeySteps(todo({ createdAt: at(20, 8) }), reading(), journey({ standing: { kind: "waiting", on: "needs" } }), null, NOW))[1]).toBe("info:Plan updating…");
    // Still carried, each draws as it did.
    const written = { kind: "written", condition: "Laurence presses Start" } as const;
    expect(said(journeySteps(todo({ createdAt: at(20, 8), awaits: written }), reading(), waited, null, NOW))[1]).toBe("info:Waits on Laurence presses Start");
  });

  it("says an unstarted todo a milestone pulled starts with that milestone (AFK-2903)", () => {
    const steps = journeySteps(
      todo({ createdAt: at(20, 8) }),
      reading({ placing: { ...NO_PLACING, queued: true, milestone: "AFK-2674", row: { key: "e1", name: "Releases", state: "held", place: null } } }),
      journey({ projectedStart: at(21, 7, 30), standing: { kind: "queued" } }),
      null,
      NOW,
      false,
      null,
    );
    expect(said(steps)[1]).toBe("info:With milestone AFK-2674 starts 07:30 tomorrow");
    expect(steps[1].ref).toBe("AFK-2674");
  });

  it("says a milestone's need awaiting its readiness check goes with that milestone (AFK-2903)", () => {
    const steps = journeySteps(
      todo({ createdAt: at(20, 8) }),
      reading({ placing: { ...NO_PLACING, queued: true, milestone: "AFK-2674", row: { key: "e1", name: "Releases", state: "held", place: null } } }),
      journey({ projectedStart: null, standing: { kind: "checking" } }),
      null,
      NOW,
    );
    expect(said(steps)[1]).toBe("info:With milestone AFK-2674 waits for the readiness check");
    expect(steps[1].ref).toBe("AFK-2674");
  });

  it("names the filer after the moment, and links it", () => {
    const steps = journeySteps(
      todo({ creator: "agent", createdAt: at(19, 14, 36) }),
      reading({ filedBy: { ref: "AFK-1403", sessionId: "s9", title: "Do", href: "/sessions/s9" } }),
      null,
      null,
      NOW,
    );
    // Before the journey's read arrives, only the filing is said.
    expect(said(steps)).toEqual(["done:Filed Mon 14:36 · AFK-1403"]);
    expect(steps[0].href).toBe("/sessions/s9");
  });

  // AFK-1836: a Do has no ref of its own, so it is named by its todo's.
  it("names a Do that filed it by its todo's ref", () => {
    const steps = journeySteps(
      todo({ creator: "agent", createdAt: at(19, 14, 36) }),
      reading({ filedBy: { ref: null, todoRef: "AFK-1404", sessionId: "s8", title: "A Do's todo", href: "/sessions/s8" } }),
      null,
      null,
      NOW,
    );
    expect(said(steps)).toEqual(["done:Filed Mon 14:36 · AFK-1404"]);
    expect(steps[0].ref).toBe("AFK-1404");
    expect(steps[0].title).toContain("by AFK-1404 · A Do's todo");
  });

  // AFK-3213: a part of afk filed it, with no session behind it.
  it("names the part of afk that filed it, and nobody for a sessionless row from before", () => {
    const byLander = journeySteps(todo({ creator: "agent", filerPart: "lander", createdAt: at(19, 14, 36) }), reading(), null, null, NOW);
    expect(said(byLander)).toEqual(["done:Filed Mon 14:36 · the lander"]);
    expect(byLander[0].title).toContain("by the lander");
    expect(byLander[0].href).toBeNull();
    const legacy = journeySteps(todo({ creator: "agent", createdAt: at(19, 14, 36) }), reading(), null, null, NOW);
    expect(said(legacy)).toEqual(["done:Filed Mon 14:36"]);
  });

  it("knows what changes no code: afk's lands-code answer, as before while unread (AFK-3404)", () => {
    expect(changesCode({ hold: null, landsCode: true })).toBe(true);
    expect(changesCode({ hold: null, landsCode: null })).toBe(true);
    expect(changesCode({ hold: null, landsCode: false })).toBe(false);
    expect(changesCode({ hold: "ask", landsCode: null })).toBe(false);
  });

  it("ends an open todo read as landing nothing at Closed, and keeps Verified, Landed and Released for one read as landing a change (AFK-3404)", () => {
    const path = (landsCode: boolean | null) => said(journeySteps(todo({ landsCode, createdAt: at(19, 14, 36) }), reading(), journey(), null, NOW));
    expect(path(false).slice(-1)).toEqual(["later:Closed changes no code"]);
    for (const read of [true, null]) expect(path(read).slice(-3)).toEqual(["later:Verified", "later:Landed", "later:Released"]);
  });
});


// AFK-10697: which of the path's links open in Activity's pane, and as what.
describe("a step's link in Activity's pane", () => {
  it("opens a session or a landing for the steps that ran on the todo", () => {
    expect(inPaneSession("do", "/sessions/s%201")).toBe("s 1");
    expect(inPaneSession("waits", "/sessions/s1")).toBe("s1");
    expect(inPaneSession("round", "/sessions/v1")).toBe("v1");
    expect(inPaneSession("landed", "/landings/l1")).toBe("landing:l1");
    expect(inPaneSession("landing", "/landings/l2")).toBe("landing:l2");
  });

  it("keeps Filed, Released and any other page a link of its own", () => {
    expect(inPaneSession("filed", "/sessions/s1")).toBeNull();
    expect(inPaneSession("released", "/p/fixture/releases")).toBeNull();
    expect(inPaneSession("waits", "/p/fixture/plan")).toBeNull();
    expect(inPaneSession("do", null)).toBeNull();
  });
});

/* AFK-13961: whom the journey waits on reads "you" only to that person, their name to anyone else, and nobody where nobody is named or owns the work. */
describe("a journey read by whom it waits on and by anyone else", () => {
  const bo = { id: "p-bo", name: "Bo Lind" };
  const jo = { id: "p-jo", name: "Jo Park" };
  const as = (reader: { id: string; name: string }) => ({ ...reader, signOut: "/sign-out" });
  const onHub = (whom: Parameters<typeof journeyWho>[0], reader: { id: string; name: string }, forYou = false) => journeyWho(whom, as(reader), forYou);
  const dos = { firstId: "s1", lastId: "s1", count: 1, startedAt: at(20, 9), lastAt: null };

  it("says the On Activity step to the person, by name to another reader, and to a person where nobody is named", () => {
    const t = todo({ onActivityAt: at(20, 9), createdAt: at(19, 14, 36) });
    const j = journey({ standing: { kind: "activity", column: "needs_you", card: "waiting", resumes: false, yours: true } });
    const step = (who: ReturnType<typeof journeyWho>) => said(journeySteps(t, reading({ who }), j, null, NOW))[1];
    expect({
      person: step(onHub(bo, bo)),
      another: step(onHub(bo, jo)),
      nobody: step(onHub(null, jo)),
      // Its item in the reader's own Inbox makes it theirs, and a Mac's one person reads it as theirs.
      inbox: step(onHub(null, jo, true)),
      mac: step(journeyWho(bo, { id: "local", signOut: null })),
    }).toEqual({
      person: "you:On Activity waiting on you",
      another: "info:On Activity waiting on Bo Lind",
      nobody: "info:On Activity waiting on a person",
      inbox: "you:On Activity waiting on you",
      mac: "you:On Activity waiting on you",
    });
  });

  it("says a Do parked on a stored question, a sitting and a Security standard amendment by whose answer", () => {
    const parked = (waitOn: Todo["waitOn"]) => todo({ onActivityAt: at(20, 9), waitOn });
    const step = (t: Todo, who: ReturnType<typeof journeyWho>) => said(journeySteps(t, reading({ who }), journey({ dos }), null, NOW))[2];
    const card = parked({ kind: "card" });
    const amendment = parked({ kind: "guardrail", holdId: "h1", amendment: { ref: "AFK-7", title: "Let a fixture in" } });
    const approvers = { group: "the Policy approvers" };
    expect({
      person: step(card, onHub(bo, bo)),
      another: step(card, onHub(bo, jo)),
      nobody: step(card, onHub(null, jo)),
      approver: step(amendment, onHub(approvers, jo, true)),
      notApprover: step(amendment, onHub(approvers, jo)),
      assignee: step(amendment, onHub(bo, jo)),
      // An Accept is every steerer's own, whoever reads it.
      accept: step(parked({ kind: "accepted", repo: "afk", branch: "b" } as Todo["waitOn"]), onHub(null, jo)),
    }).toEqual({
      person: "you:Do waiting on your answer in the Inbox",
      another: "info:Do waiting on Bo Lind's answer in the Inbox",
      nobody: "info:Do waiting on an answer in the Inbox",
      approver: "info:Do waiting on your answer to the Security standard amendment AFK-7: Let a fixture in",
      notApprover: "info:Do waiting on the Policy approvers' answer to the Security standard amendment AFK-7: Let a fixture in",
      assignee: "info:Do waiting on Bo Lind's answer to the Security standard amendment AFK-7: Let a fixture in",
      accept: "info:Do waiting on your Accept of the journeys and still on afk",
    });
  });

  it("says a live Do's word as the session header does", () => {
    const t = todo({ onActivityAt: at(20, 9) });
    const live = { id: "s1", mode: "do" as const, rest: null, asks: 1, status: "running" as const };
    const step = (who: ReturnType<typeof journeyWho>) => said(journeySteps(t, reading({ session: live, who }), journey({ dos }), null, NOW))[2];
    // Nobody named or owning it: the first to answer takes it.
    expect([step(onHub(bo, bo)), step(onHub(bo, jo)), step(onHub(null, jo))]).toEqual(["you:Do needs you", "info:Do waiting on Bo Lind", "you:Do needs you"]);
  });

  it("says a hold waits on you to whom its item is for, and names them, or their group, to anyone else", () => {
    const steps = (over: Partial<Todo>, who: ReturnType<typeof journeyWho>) => {
      const t = todo({ createdAt: at(19, 14, 36), ...over });
      return said(journeySteps(t, reading({ who }), journey({ standing: standingOf(t, NO_FACTS) }), null, NOW))[1];
    };
    const ask = { hold: "ask" as const, kind: "proof" as const };
    const clickOp = { effect: "e", reach: "r", undo: "u", platform: "GitHub", account: "fixture-bot", hosts: ["github.com"], signIn: { kind: "screen" as const }, keeps: [], uses: [], approvers: "production" as const, approved: null, hash: "h" };
    const approvers = { group: "the Policy approvers" };
    expect({
      ask: [steps(ask, onHub(bo, bo, true)), steps(ask, onHub(bo, jo)), steps(ask, onHub({ group: "the Admins" }, jo))],
      clickOp: [steps({ ...ask, clickOp }, onHub(bo, bo, true)), steps({ ...ask, clickOp }, onHub({ group: "the Admins" }, jo))],
      trust: [steps({ hold: "trust" }, onHub(approvers, jo, true)), steps({ hold: "trust" }, onHub(approvers, jo)), steps({ hold: "trust" }, onHub(null, jo))],
      // A group the route read as reaching this reader is theirs, whatever their Inbox holds.
      reached: steps(ask, onHub({ group: "the Admins", you: true }, jo)),
    }).toEqual({
      ask: ["you:Waits on you the steps are yours", "info:Waits on Bo Lind the steps are theirs", "info:Waits on the Admins the steps are theirs"],
      clickOp: ["you:Waits on you approve it", "info:Waits on the Admins their approval"],
      trust: ["you:Waits on you a change to trust", "info:Waits on the Policy approvers a change to trust", "info:Waits on a person a change to trust"],
      reached: "you:Waits on you the steps are yours",
    });
  });
});
