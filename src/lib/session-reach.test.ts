import { describe, expect, it } from "vitest";
import { planReach, waitsOnItsOwnEnd, type ReachFacts, type ReachPolicy } from "./session-reach";

const row = (over: Partial<Exclude<ReachFacts["target"], false>> = {}) => ({
  live: false,
  handle: true,
  resumable: true,
  role: false,
  byHand: false,
  warm: true,
  full: false,
  parkedDo: false,
  ...over,
});

const facts = (over: Partial<ReachFacts> = {}): ReachFacts => ({
  address: "session",
  target: row(),
  standInLive: false,
  onActivity: true,
  otherDo: false,
  ownEnd: false,
  ...over,
});

// Each caller's policy as SessionManager passes it.
const ORIGIN: ReachPolicy = { ifLive: "tell", standIn: "warmOrFresh", byHand: "revive", needs: "handle" };
const STALE_PARK: ReachPolicy = { ifLive: "tell", standIn: "live", byHand: "revive", needs: "handle", parked: "due" };
const ASK_FILER: ReachPolicy = { ifLive: "tell", standIn: "warmOrFresh", byHand: "revive", needs: "resumable", parked: "due" };
const ASSEMBLER: ReachPolicy = { ifLive: "tell", standIn: "live", byHand: "refuse", needs: "handle" };
const ORIGIN_ANSWERS: ReachPolicy = { ifLive: "tell", standIn: "none", byHand: "asRole", needs: "handle" };
const ENDED_ROLE: ReachPolicy = { ifLive: "leave", standIn: "warmOrFresh", byHand: "asRole", needs: "handle" };
const ASKER: ReachPolicy = { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "resumable" };
const LOST: ReachPolicy = { ifLive: "leave", standIn: "none", byHand: "revive", needs: "resumable" };
const ROLE: ReachPolicy = { ifLive: "tell", standIn: "live", byHand: "revive", needs: "handle" };
const TELL_DO: ReachPolicy = { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "handle", offActivity: "parked", parked: "due" };
const PEER_TO_DO: ReachPolicy = { ifLive: "leave", standIn: "none", byHand: "refuse", needs: "handle", offActivity: "first", parked: "due", untilOwnEnd: true };
const TELL_DO_ON_TODO: ReachPolicy = { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "handle", offActivity: "first", parked: "due" };
const ASKER_DO: ReachPolicy = { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "resumable", offActivity: "first", parked: "due" };
const REST: ReachPolicy = { ifLive: "leave", standIn: "none", byHand: "refuse", needs: "handle" };
const LIMIT: ReachPolicy = { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "resumable" };
const NEEDS_WRITTEN: ReachPolicy = { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "handle", offActivity: "first", parked: "leave" };
const TODO_EDITED: ReachPolicy = { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "handle", offActivity: "first", parked: "leave" };

describe("planReach", () => {
  // AFK-1921: a need written onto a Do's todo is told to it only while it runs; parked, the need joins its wait.
  it.each([
    ["a live Do is told", facts({ address: "do", target: row({ live: true }) }), { kind: "tell", who: "self" }],
    ["a parked Do is left alone", facts({ address: "do" }), { kind: "leave" }],
    ["a Do ended by hand is left alone", facts({ address: "do", target: row({ byHand: true }) }), { kind: "leave" }],
    ["a todo off Activity is gone", facts({ address: "do", onActivity: false }), { kind: "gone", why: "off Activity" }],
  ] as const)("a need written (tellDoOfNeeds): %s", (_, f, plan) => {
    expect(planReach(f, NEEDS_WRITTEN)).toEqual(plan);
  });

  // AFK-2732: someone else's edit of a Do's todo is told to it only while it runs; parked, its revive tells what was saved.
  it.each([
    ["a live Do is told", facts({ address: "do", target: row({ live: true }) }), { kind: "tell", who: "self" }],
    ["a parked Do is left alone", facts({ address: "do" }), { kind: "leave" }],
    ["a todo off Activity is gone", facts({ address: "do", onActivity: false }), { kind: "gone", why: "off Activity" }],
  ] as const)("a todo edited (tellDoOfEdits): %s", (_, f, plan) => {
    expect(planReach(f, TODO_EDITED)).toEqual(plan);
  });

  it.each([
    ["a live session is told", ORIGIN, facts({ target: row({ live: true }) }), { kind: "tell", who: "self" }],
    ["a live session is left to its CLI where the caller only revives", LOST, facts({ target: row({ live: true }) }), { kind: "leave" }],
    ["an ended session is revived", ORIGIN, facts(), { kind: "revive" }],
    ["nobody to address is gone", ORIGIN, facts({ target: false }), { kind: "gone", why: "no session" }],
    ["no handle is gone", ORIGIN, facts({ target: row({ handle: false, resumable: false }) }), { kind: "gone", why: "cannot be resumed" }],
    ["a retired job is gone where resumable is needed", ASKER, facts({ target: row({ resumable: false }) }), { kind: "gone", why: "cannot be resumed" }],
    ["a retired job is revived where only a handle is needed", ORIGIN, facts({ target: row({ resumable: false }) }), { kind: "revive" }],
  ] as const)("%s", (_, policy, f, plan) => {
    expect(planReach(f, policy)).toEqual(plan);
  });

  // The rule (AFK-1611): a person's End stands against every wake that would
  // carry on the session's own conversation, and a role's is reached as its
  // role. It gives way only to a runner lost mid-work, which ran after any
  // End, and to the wakes that put the work it filed to its filer.
  describe("ended by you (AFK-1611, AFK-1018)", () => {
    const ended = (address: ReachFacts["address"] = "session") => facts({ address, target: row({ byHand: true }) });
    const refused = { kind: "gone", why: "ended by hand" } as const;
    it.each([
      ["a routed question revives its filer (routeToOrigin)", ORIGIN, ended(), { kind: "revive" }],
      ["a work review revives its filer (reviewWork)", ORIGIN, ended(), { kind: "revive" }],
      ["a stale park revives its filer (surfaceStalePark)", STALE_PARK, ended(), { kind: "revive" }],
      ["the Delivery lead's ask revives its filer (askFiler)", ASK_FILER, ended(), { kind: "revive" }],
      ["a lost runner is restored (reviveLost)", LOST, ended(), { kind: "revive" }],
      ["a rest's hour is refused (reviveRest)", REST, ended("do"), refused],
      ["a reset usage window is refused (wakeAfterLimit)", LIMIT, ended(), refused],
      ["answers to a Do are refused (tellDo)", TELL_DO, ended("do"), refused],
      ["an exploration's answers are refused (deliverOriginAnswers)", ORIGIN_ANSWERS, ended(), refused],
      ["a peer's message to a Do is refused (deliverToParked)", PEER_TO_DO, ended("do"), refused],
      ["the platform's word to a Do is refused (tellDoOnTodo)", TELL_DO_ON_TODO, ended("do"), refused],
      ["a stored-card rewrite is refused (tellAsker)", ASKER, ended(), refused],
      ["a stored-card rewrite to a Do is refused (tellAsker)", ASKER_DO, ended("do"), refused],
      ["the assembler's pass note is refused (tellAssemblerOfPass)", ASSEMBLER, ended(), refused],
    ] as const)("%s", (_, policy, f, plan) => {
      expect(planReach(f, policy)).toEqual(plan);
    });

    it("a peer's message to an ended role reaches its role (deliverToEndedRole)", () => {
      expect(planReach(facts({ target: row({ byHand: true, role: true }) }), ENDED_ROLE)).toEqual({ kind: "fresh" });
      expect(planReach(facts({ target: row({ byHand: true }) }), ENDED_ROLE)).toEqual(refused);
    });

    it("a role's answers reach its live stand-in, else a fresh session of the role", () => {
      const role = row({ byHand: true, role: true });
      expect(planReach(facts({ target: role, standInLive: true }), ORIGIN_ANSWERS)).toEqual({ kind: "tell", who: "standIn" });
      expect(planReach(facts({ target: role }), ORIGIN_ANSWERS)).toEqual({ kind: "fresh" });
    });

    it("a role's answers with no handle are reached as its role too", () => {
      expect(planReach(facts({ target: row({ handle: false, resumable: false, role: true }) }), ORIGIN_ANSWERS)).toEqual({ kind: "fresh" });
    });

    it("a role's answers go to its own row while it can be revived, even with a stand-in live", () => {
      expect(planReach(facts({ target: row({ role: true }), standInLive: true }), ORIGIN_ANSWERS)).toEqual({ kind: "revive" });
    });
  });

  describe("a standing role's stand-in (AFK-449, AFK-700)", () => {
    const role = row({ role: true });
    it("a live session of the role hears it instead", () => {
      expect(planReach(facts({ target: role, standInLive: true }), ORIGIN)).toEqual({ kind: "tell", who: "standIn" });
      expect(planReach(facts({ target: role, standInLive: true }), STALE_PARK)).toEqual({ kind: "tell", who: "standIn" });
    });
    it("never where the caller allows none", () => {
      expect(planReach(facts({ target: role, standInLive: true }), ASKER)).toEqual({ kind: "revive" });
    });
    it("a warm role is revived, a cold one started fresh", () => {
      expect(planReach(facts({ target: role }), ORIGIN)).toEqual({ kind: "revive" });
      expect(planReach(facts({ target: row({ role: true, warm: false }) }), ORIGIN)).toEqual({ kind: "fresh" });
      expect(planReach(facts({ target: row({ role: true, handle: false, resumable: false }) }), ORIGIN)).toEqual({ kind: "fresh" });
    });
    it("a cold role is revived anyway where the caller takes a live stand-in only", () => {
      expect(planReach(facts({ target: row({ role: true, warm: false }) }), STALE_PARK)).toEqual({ kind: "revive" });
    });
    it("a peer's message to an ended role: left to the CLI while live, its role otherwise", () => {
      expect(planReach(facts({ target: row({ role: true, live: true }) }), ENDED_ROLE)).toEqual({ kind: "leave" });
      expect(planReach(facts({ target: row({ role: true, byHand: true, warm: true }) }), ENDED_ROLE)).toEqual({ kind: "fresh" });
      expect(planReach(facts({ target: row({ role: true }) }), ENDED_ROLE)).toEqual({ kind: "revive" });
    });
  });

  describe("a product's role by its job (AFK-556, AFK-560)", () => {
    const role = (over: Partial<ReachFacts> = {}) => facts({ address: "role", target: row({ role: true }), ...over });
    it.each([
      ["never run: started fresh", role({ target: false }), { kind: "fresh" }],
      ["its newest live: told", role({ target: row({ role: true, live: true }) }), { kind: "tell", who: "self" }],
      ["an older row live: that one told", role({ standInLive: true }), { kind: "tell", who: "standIn" }],
      ["newest warm: revived", role(), { kind: "revive" }],
      ["newest cold: started fresh", role({ target: row({ role: true, warm: false }) }), { kind: "fresh" }],
      ["newest left no handle: launched again under itself", role({ target: row({ role: true, handle: false, resumable: false }) }), { kind: "relaunch" }],
      ["newest ended by you: revived regardless", role({ target: row({ role: true, byHand: true }) }), { kind: "revive" }],
      // AFK-1738: a live session over the context ceiling hears nothing meant for its role.
      ["its newest live but full: started fresh", role({ target: row({ role: true, live: true, full: true }) }), { kind: "fresh" }],
      ["its newest live but full, another live and roomy: that one told", role({ target: row({ role: true, live: true, full: true }), standInLive: true }), { kind: "tell", who: "standIn" }],
    ] as const)("%s", (_, f, plan) => {
      expect(planReach(f, ROLE)).toEqual(plan);
    });

    it("a full live session addressed as itself is still told (AFK-1738)", () => {
      expect(planReach(facts({ target: row({ role: true, live: true, full: true }) }), ORIGIN)).toEqual({ kind: "tell", who: "self" });
    });
  });

  describe("the Do on a todo", () => {
    const doFacts = (over: Partial<ReachFacts> = {}) => facts({ address: "do", ...over });
    it("answers reach a live Do even off Activity, and are due for a parked one (AFK-589)", () => {
      expect(planReach(doFacts({ target: row({ live: true }), onActivity: false }), TELL_DO)).toEqual({ kind: "tell", who: "self" });
      expect(planReach(doFacts(), TELL_DO)).toEqual({ kind: "due" });
      expect(planReach(doFacts({ onActivity: false }), TELL_DO)).toEqual({ kind: "gone", why: "off Activity" });
      expect(planReach(doFacts({ target: row({ byHand: true }) }), TELL_DO)).toEqual({ kind: "gone", why: "ended by hand" });
      expect(planReach(doFacts({ target: row({ handle: false }) }), TELL_DO)).toEqual({ kind: "gone", why: "cannot be resumed" });
    });
    it("a peer's message never reaches a Do off Activity, beside another Do, or ended by you", () => {
      expect(planReach(doFacts({ onActivity: false, target: row({ live: true }) }), PEER_TO_DO)).toEqual({ kind: "gone", why: "off Activity" });
      expect(planReach(doFacts({ otherDo: true }), PEER_TO_DO)).toEqual({ kind: "gone", why: "another Do" });
      expect(planReach(doFacts({ target: row({ byHand: true }) }), PEER_TO_DO)).toEqual({ kind: "gone", why: "ended by hand" });
    });
    it("a peer's message to a live Do is left to the CLI's own send", () => {
      expect(planReach(doFacts({ target: row({ live: true }) }), PEER_TO_DO)).toEqual({ kind: "leave" });
    });
  });

  // The rule (AFK-1649): a wake of a parked Do waits for a slot — saved and
  // due for the ready sweep — unless it restores a slot that was held (a
  // lost runner) or holds none (an origin woken to answer, AFK-673).
  describe("a parked Do waits for a slot (AFK-1649)", () => {
    const doFacts = (over: Partial<ReachFacts> = {}) => facts({ address: "do", ...over });
    const doFiler = (over: Partial<Exclude<ReachFacts["target"], false>> = {}) => facts({ target: row({ parkedDo: true, ...over }) });
    it.each([
      ["a peer's message (deliverToParked)", PEER_TO_DO, doFacts()],
      ["the platform's word (tellDoOnTodo)", TELL_DO_ON_TODO, doFacts()],
      ["answers (tellDo)", TELL_DO, doFacts()],
      ["a stored-card rewrite (tellAsker)", ASKER_DO, doFacts()],
      ["a stale park put to a Do filer (surfaceStalePark)", STALE_PARK, doFiler()],
      ["the Delivery lead's ask to a Do filer (askFiler)", ASK_FILER, doFiler()],
    ] as const)("%s is due", (_, policy, f) => {
      expect(planReach(f, policy)).toEqual({ kind: "due" });
    });
    // AFK-5119: a Do asleep on its own landing or Verify has a peer's message saved for that end, and is not due;
    // what else reaches it still stamps it due.
    it.each(["landing", "verify"] as const)("a peer's message to a Do asleep on its %s is saved, not due", (until) => {
      expect(planReach(doFacts({ ownEnd: until }), PEER_TO_DO)).toEqual({ kind: "saved", until });
      expect(planReach(doFacts({ ownEnd: until, target: row({ live: true }) }), PEER_TO_DO)).toEqual({ kind: "leave" });
      expect(planReach(doFacts({ ownEnd: until, target: row({ byHand: true }) }), PEER_TO_DO)).toEqual({ kind: "gone", why: "ended by hand" });
      expect(planReach(doFacts({ ownEnd: until, otherDo: true }), PEER_TO_DO)).toEqual({ kind: "gone", why: "another Do" });
    });
    it.each([
      ["the platform's word (tellDoOnTodo)", TELL_DO_ON_TODO],
      ["answers (tellDo)", TELL_DO],
      ["a stored-card rewrite (tellAsker)", ASKER_DO],
    ] as const)("%s still stamps a Do asleep on its landing due (AFK-5119)", (_, policy) => {
      expect(planReach(doFacts({ ownEnd: "landing" }), policy)).toEqual({ kind: "due" });
    });
    it("a stale park or the Delivery lead's ask to a Do filer asleep on its Verify is still due (AFK-5119)", () => {
      expect(planReach({ ...doFiler({}), ownEnd: "verify" }, STALE_PARK)).toEqual({ kind: "due" });
      expect(planReach({ ...doFiler({}), ownEnd: "verify" }, ASK_FILER)).toEqual({ kind: "due" });
    });
    it("a Do filer the user ended is still due: the work it filed is put to it (AFK-1611)", () => {
      expect(planReach(doFiler({ byHand: true }), STALE_PARK)).toEqual({ kind: "due" });
      expect(planReach(doFiler({ byHand: true }), ASK_FILER)).toEqual({ kind: "due" });
    });
    it("a Do filer off Activity is not parked, and is revived as before", () => {
      expect(planReach(facts(), STALE_PARK)).toEqual({ kind: "revive" });
      expect(planReach(facts(), ASK_FILER)).toEqual({ kind: "revive" });
    });
    it.each([
      ["an origin woken to answer holds no slot (routeToOrigin, AFK-673)", ORIGIN, doFiler()],
      ["a work review never targets a Do, and would revive (reviewWork)", ORIGIN, doFiler()],
      ["a lost runner restores the slot it held (reviveLost)", LOST, doFiler()],
      ["the sweep's own revive is the slot (reviveRest)", REST, doFacts()],
    ] as const)("%s", (_, policy, f) => {
      expect(planReach(f, policy)).toEqual({ kind: "revive" });
    });
    it("a rest's hour reads no Activity, and leaves a live Do to its CLI", () => {
      expect(planReach(doFacts({ onActivity: false }), REST)).toEqual({ kind: "revive" });
      expect(planReach(doFacts({ target: row({ live: true }) }), REST)).toEqual({ kind: "leave" });
      expect(planReach(doFacts({ target: false }), REST)).toEqual({ kind: "gone", why: "no session" });
    });
  });

  // One rule (AFK-1611): every wake addressed to a todo's Do is gone where
  // another Do holds the todo, before anything is saved, stamped due or
  // revived; `revive`'s own check-and-claim is only the race's guard.
  describe("another Do holds the todo (AFK-1611)", () => {
    const beside = facts({ address: "do", otherDo: true });
    it.each([
      ["answers (tellDo)", TELL_DO],
      ["a peer's message (deliverToParked)", PEER_TO_DO],
      ["the platform's word (tellDoOnTodo)", TELL_DO_ON_TODO],
      ["a stored-card rewrite (tellAsker)", ASKER_DO],
      ["a rest's hour (reviveRest)", REST],
    ] as const)("%s is gone", (_, policy) => {
      expect(planReach(beside, policy)).toEqual({ kind: "gone", why: "another Do" });
    });
    it("a live Do is still told or left to its CLI", () => {
      const live = facts({ address: "do", otherDo: true, target: row({ live: true }) });
      expect(planReach(live, TELL_DO)).toEqual({ kind: "tell", who: "self" });
      expect(planReach(live, REST)).toEqual({ kind: "leave" });
    });
  });
});

describe("waitsOnItsOwnEnd (AFK-5119)", () => {
  const landing = { kind: "landing", landingId: "l", repo: "afk", branch: "b" } as const;
  const verify = { kind: "verify", verificationId: "v", repo: "afk", branch: "b", round: 1 } as const;
  it("names a landing or Verify not yet ended", () => {
    expect(waitsOnItsOwnEnd({ waitOn: landing, waitMetAt: null })).toBe("landing");
    expect(waitsOnItsOwnEnd({ waitOn: verify, waitMetAt: null })).toBe("verify");
  });
  it("is false once it carries how it ended, once anything stamped it met, and for any other wait", () => {
    expect(waitsOnItsOwnEnd({ waitOn: { ...landing, outcome: "landed" }, waitMetAt: null })).toBe(false);
    expect(waitsOnItsOwnEnd({ waitOn: { ...verify, outcome: "passed" }, waitMetAt: null })).toBe(false);
    expect(waitsOnItsOwnEnd({ waitOn: landing, waitMetAt: "2026-11-06T12:00:00Z" })).toBe(false);
    const onTodo = { kind: "todo", todoId: "x", ref: "AFK-1" };
    expect(waitsOnItsOwnEnd({ waitOn: onTodo, waitMetAt: null })).toBe(false);
    expect(waitsOnItsOwnEnd({ waitOn: null, waitMetAt: null })).toBe(false);
  });
});
