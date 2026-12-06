import { describe, expect, it, vi } from "vitest";
import { CAP_RETRY_MS, againDue, capped, cleanWhy, couldntRun, dueAgainAt, failureOf, givenBack, judge, judgeDo, nextStarts, nextUtcDay, onAccount, proofLimits, proofProduct, proofTitle } from "./release-proof";
import type { ReleaseProof, SessionEvent } from "./domain/chrome-status";

const events = vi.hoisted(() => vi.fn());
// The proof's session and its spend, where a test gives them; the store's own otherwise.
const sessionOf = vi.hoisted(() => ({ get: null as null | ((id: string) => Promise<unknown>), spent: null as null | number }));
vi.mock("./store/bound/sessions", async (actual) => {
  const real = await actual<typeof import("./store/bound/sessions")>();
  return { ...real, listSessionEvents: events, getSession: (id: string) => (sessionOf.get ? sessionOf.get(id) : real.getSession(id)) };
});
// The account a proof's session ran on, where a test gives one (AFK-11646); the store's own otherwise.
const accountOf = vi.hoisted(() => ({ get: null as null | ((id: string) => Promise<unknown>) }));
vi.mock("./session-pick", async (actual) => {
  const real = await actual<typeof import("./session-pick")>();
  return { ...real, spawnedAccountOf: (id: string) => (accountOf.get ? accountOf.get(id) : real.spawnedAccountOf(id)) };
});
// A Check's model call, where a test gives its answer (AFK-13262); the real one otherwise. What a Check stamps is the real `stampFrom`'s.
const checkCall = vi.hoisted(() => ({ signedIn: null as null | boolean }));
vi.mock("./account-check", async (actual) => {
  const real = await actual<typeof import("./account-check")>();
  return {
    ...real,
    checkAccount: (...a: Parameters<typeof real.checkAccount>) =>
      checkCall.signedIn === null
        ? real.checkAccount(...a)
        : Promise.resolve({ signedIn: checkCall.signedIn, error: checkCall.signedIn ? null : "usage limit", refused: false, problems: [], rows: [], checkedAt: new Date().toISOString() }),
  };
});
vi.mock("./store/bound/spend", async (actual) => {
  const real = await actual<typeof import("./store/bound/spend")>();
  return {
    ...real,
    spendTotals: (...a: Parameters<typeof real.spendTotals>) =>
      sessionOf.spent === null ? real.spendTotals(...a) : Promise.resolve([{ costUsd: sessionOf.spent, guessedUsd: 0, rows: sessionOf.spent > 0 ? 1 : 0, sessions: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }]),
  };
});

/** afk-integration's release proof (AFK-1368): how a fixture Do is judged. */

const START = "2026-10-19T17:00:00.000Z";
const proof: ReleaseProof = { commit: "0123456789ab", state: "running", todo: "FIX-20", sessionId: "s1", why: null, startedAt: START, endedAt: null };
const at = (min: number) => Date.parse(START) + min * 60_000;
const ev = (type: string, payload: unknown): SessionEvent => ({ seq: 1, sessionId: "s1", type, payload, createdAt: START });

describe("release proof", () => {
  it("titles its todo with seven characters of the commit, as its log line names it", () => {
    expect(proofTitle("0123456789abcdef0123456789abcdef01234567")).toBe("Prove afk 0123456 runs a session end to end");
  });

  it("reads its fixture product off the chart's env, and nothing else", () => {
    expect(proofProduct({ AFK_RELEASE_PROOF: "fixture" })).toBe("fixture");
    expect(proofProduct({ AFK_RELEASE_PROOF: "" })).toBeNull();
    expect(proofProduct({ AFK_RELEASE_PROOF: "../x" })).toBeNull();
    expect(proofProduct({})).toBeNull();
  });

  it("passes once the Do closes its todo done, whatever the session is doing", () => {
    expect(judge(proof, { ref: "FIX-20", state: "closed", outcome: "done" }, { status: "running" }, [], at(2))).toEqual({ state: "passed", why: null });
  });

  it("fails a pass on a scripted account, which called no model (AFK-1369)", () => {
    const passed = { state: "passed" as const, why: null };
    expect(onAccount(passed, { name: "hub-fixture-scripted", provider: "scripted" })).toEqual({
      state: "failed",
      why: "the Do ran on hub-fixture-scripted, a scripted account, so no model ran: its client should hold the keyed account (hub-seed gives the Release proof client one)",
    });
    expect(onAccount(passed, { name: "hub-fixture", provider: "anthropic" })).toEqual(passed);
    expect(onAccount(passed, null)).toEqual(passed);
    const failed = { state: "failed" as const, why: "it erred" };
    expect(onAccount(failed, { name: "hub-fixture-scripted", provider: "scripted" })).toEqual(failed);
  });

  it("fails a pass whose account lookup erred, saying why (AFK-1533)", () => {
    const passed = { state: "passed" as const, why: null };
    expect(onAccount(passed, new Error("connection refused"))).toEqual({
      state: "failed",
      why: "the Do's account couldn't be read, so nothing shows a model ran: connection refused",
    });
    const failed = { state: "failed" as const, why: "it erred" };
    expect(onAccount(failed, new Error("connection refused"))).toEqual(failed);
  });

  it("fails a todo closed as won't do", () => {
    expect(judge(proof, { ref: "FIX-20", state: "closed", outcome: "wont_do" }, { status: "ended" }, [], at(2))?.why).toBe("the Do closed FIX-20 as wont_do");
  });

  it("fails a session that ended with its todo open, saying its turn's error", () => {
    const events = [ev("sdk", { type: "result", is_error: true, errors: ["the model refused the tool call"] })];
    expect(judge(proof, { ref: "FIX-20", state: "open", outcome: null }, { status: "ended" }, events, at(3))).toEqual({
      state: "failed",
      why: "the Do ended without closing FIX-20: the model refused the tool call",
    });
    expect(judge(proof, { ref: "FIX-20", state: "open", outcome: null }, { status: "error" }, [ev("error", { message: "the cell refused it" })], at(3))?.why).toBe(
      "the Do erred without closing FIX-20: the cell refused it",
    );
  });

  it("reads a session the key's cap or a limit ended as couldn't run, never as the commit failing (AFK-5519)", () => {
    const open = { ref: "FIX-20", state: "open" as const, outcome: null };
    for (const said of ["Credit balance is too low", "You have reached your specified API usage limits", "rate_limit_error: too many requests", "workspace spend limit reached"]) {
      expect(couldntRun(said), said).toBe(true);
      expect(judge(proof, open, { status: "ended" }, [ev("sdk", { type: "result", is_error: true, errors: [said] })], at(3))).toEqual({
        state: "skipped",
        why: `the Do ended without closing FIX-20: ${said}`,
        cause: capped(said) ? "cap" : null,
      });
    }
    expect(couldntRun("the cell refused it")).toBe(false);
    expect(couldntRun(null)).toBe(false);
  });

  it("names the key's spend limit as the cause, and never a rate or usage limit that passes by itself (AFK-10322)", () => {
    for (const said of [
      "Credit balance is too low",
      "You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.",
      "workspace spend limit reached",
    ])
      expect(capped(said), said).toBe(true);
    for (const said of ["rate_limit_error: too many requests", "Claude AI usage limit reached", "quota exceeded for the hour", null]) expect(capped(said), String(said)).toBe(false);
  });

  it("waits while the Do runs, and fails it after 30 minutes", () => {
    const open = { ref: "FIX-20", state: "open" as const, outcome: null };
    expect(judge(proof, open, { status: "running" }, [], at(29))).toBeNull();
    expect(judge(proof, open, { status: "idle" }, [], at(31))).toEqual({ state: "failed", why: "FIX-20's Do didn't finish within 30 minutes (it was idle)" });
    // Still starting, waiting for room, or never started: it couldn't run (AFK-5519).
    expect(judge(proof, open, { status: "starting" }, [], at(31))).toEqual({ state: "skipped", why: "FIX-20's Do never got past starting within 30 minutes, so it couldn't run" });
    expect(judge(proof, open, null, [], at(31))?.state).toBe("skipped");
  });

  it("judges a finished proof no further", () => {
    expect(judge({ ...proof, state: "passed" }, null, null, [], at(60))).toBeNull();
  });

  it("reads a turn that ended well as no failure", () => {
    expect(failureOf([ev("error", { message: "old" }), ev("sdk", { type: "result", is_error: false })])).toBeNull();
    expect(failureOf([])).toBeNull();
  });

  it("judges every event of the Do's session, so an error with a long tail after it is still the why (AFK-8997)", async () => {
    const tail = Array.from({ length: 80 }, () => ev("sdk", { type: "assistant" }));
    events.mockResolvedValueOnce([ev("error", { message: "the cell refused it" }), ...tail]);
    const judged = await judgeDo(proof, { ref: "FIX-20", state: "open", outcome: null }, { id: "s1", status: "error" }, at(3));
    expect(judged).toEqual({ state: "failed", why: "the Do erred without closing FIX-20: the cell refused it" });
  });
});

describe("release proof spend (AFK-1368)", () => {
  it("waits 20 minutes and starts 8 a day by default, as the chart may say otherwise", () => {
    expect(proofLimits({})).toEqual({ quietMs: 20 * 60_000, perDay: 8 });
    expect(proofLimits({ AFK_RELEASE_PROOF_QUIET_MIN: "5", AFK_RELEASE_PROOF_PER_DAY: "2" })).toEqual({ quietMs: 5 * 60_000, perDay: 2 });
  });

  it("counts today's starts only, and refuses one past the day's", () => {
    const now = new Date("2026-10-19T18:00:00.000Z");
    expect(nextStarts(["2026-10-18T23:00:00.000Z"], now, 1)).toEqual(["2026-10-19T18:00:00.000Z"]);
    expect(nextStarts(["2026-10-19T01:00:00.000Z"], now, 1)).toBeNull();
  });

  it("starts a skipped proof again once a later UTC day begins than the one it was skipped in (AFK-10322)", () => {
    const skipped = { ...proof, state: "skipped" as const, startedAt: "2026-11-25T22:50:00.000Z", endedAt: "2026-11-25T23:20:00.000Z" };
    expect(againDue(skipped, new Date("2026-11-25T23:59:59.000Z"))).toBe(false);
    expect(againDue(skipped, new Date("2026-11-26T00:00:00.000Z"))).toBe(true);
    // Its own day is the one it ended in, not the one it started in.
    expect(againDue({ ...skipped, startedAt: "2026-11-24T23:50:00.000Z" }, new Date("2026-11-25T23:59:00.000Z"))).toBe(false);
    for (const state of ["passed", "failed", "running", "starting"] as const) expect(againDue({ ...skipped, state }, new Date("2026-11-27T00:00:00.000Z"))).toBe(false);
    expect(nextUtcDay(new Date("2026-11-30T23:20:00.000Z"))).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
  });

  it("tries one skipped on the key's cap again each hour, and one skipped on the day's count only the next day (AFK-11646)", () => {
    const capped = { ...proof, state: "skipped" as const, cause: "cap" as const, startedAt: "2026-11-29T08:50:00.000Z", endedAt: "2026-11-29T09:00:00.000Z" };
    expect(againDue(capped, new Date("2026-11-29T09:59:59.000Z"))).toBe(false);
    expect(againDue(capped, new Date("2026-11-29T10:00:00.000Z"))).toBe(true);
    expect(dueAgainAt(capped, new Date("2026-11-29T09:00:00.000Z"))).toBe(Date.parse("2026-11-29T09:00:00.000Z") + CAP_RETRY_MS);
    // Late in the day, midnight comes first.
    expect(dueAgainAt({ ...capped, endedAt: "2026-11-29T23:30:00.000Z" }, new Date("2026-11-29T23:30:00.000Z"))).toBe(Date.parse("2026-11-30T00:00:00.000Z"));
    const spent = { ...capped, cause: "spent" as const };
    expect(againDue(spent, new Date("2026-11-29T23:59:00.000Z"))).toBe(false);
    expect(dueAgainAt(spent, new Date("2026-11-29T09:00:00.000Z"))).toBe(Date.parse("2026-11-30T00:00:00.000Z"));
  });

  it("gives back the one start it names and keeps the rest", () => {
    const starts = ["2026-11-29T01:00:00.000Z", "2026-11-29T09:00:00.000Z"];
    expect(givenBack(starts, "2026-11-29T09:00:00.000Z")).toEqual(["2026-11-29T01:00:00.000Z"]);
    expect(givenBack(starts, "2026-11-29T05:00:00.000Z")).toEqual(starts);
  });

  it("takes anything shaped like a key out of a why before it reaches the hub", () => {
    const why = cleanWhy("the Do ended: invalid x-api-key sk-ant-api03-" + "a".repeat(90));
    expect(why).not.toContain("aaaaaaaaaaaaaaaaaaaa");
    expect(cleanWhy(null)).toBeNull();
  });
});

describe("release proof clock (AFK-1368)", () => {
  it("holds its quiet period in the tick, since the clock's interval runs before its first", async () => {
    const env = { ...process.env };
    process.env.AFK_RELEASE_PROOF = "fixture";
    process.env.NEXT_PUBLIC_AFK_VERSION = "0123456789ab";
    process.env.AFK_RELEASE_PROOF_QUIET_MIN = "20";
    try {
      const { releaseProofClock } = await import("./release-proof");
      const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/settings")) };
      const spec = await releaseProofClock();
      expect(spec.first).toBe(20 * 60_000);
      const before = await db.listProducts("active");
      // A tick 20 s in, as the interval runs it, files nothing.
      await spec.tick(new Date(Date.now() + 20_000));
      expect(await db.getSetting("release_proof")).toBeNull();
      expect(await db.getSetting("release_proof_starts")).toBeNull();
      expect(await db.listProducts("active")).toEqual(before);
    } finally {
      process.env = env;
    }
  });
});

describe("a proof whose Do stops without closing (AFK-1368, PRF-4)", () => {
  it("says how its last turn rested where nothing erred", () => {
    const events = [ev("sdk", { type: "result", is_error: false }), ev("rest", { state: "needs_you", line: "Asks user to choose: close done or wont_do" })];
    expect(failureOf(events)).toBe("Asks user to choose: close done or wont_do");
    expect(judge(proof, { ref: "FIX-20", state: "open", outcome: null }, { status: "ended" }, events, at(3))?.why).toBe(
      "the Do ended without closing FIX-20: Asks user to choose: close done or wont_do",
    );
  });

  it("keeps an error ahead of a rest line", () => {
    expect(failureOf([ev("error", { message: "boom" }), ev("rest", { line: "parked" })])).toBe("boom");
  });
});

describe("release proof's todo (AFK-3213)", () => {
  it("is filed by release proof, in upkeep, and its page names release proof", async () => {
    const env = { ...process.env };
    const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/settings")) };
    const product = await db.createProduct(`Proof ${Math.random().toString(36).slice(2)}`);
    process.env.AFK_RELEASE_PROOF = product.slug;
    process.env.NEXT_PUBLIC_AFK_VERSION = "fedcba987654";
    process.env.AFK_RELEASE_PROOF_QUIET_MIN = "1";
    // The Do is not this test's: its start is refused, so the proof waits with its todo filed.
    vi.doMock("./session-manager", () => ({ sessionManager: { startTodoSession: async () => Promise.reject(new Error("no cell here")) } }));
    try {
      const { releaseProofClock } = await import("./release-proof");
      const { UPKEEP } = await import("./order");
      const { filedByPart } = await import("./order-testing");
      const spec = await releaseProofClock();
      await spec.tick(new Date(Date.now() + 2 * 60_000));
      const proof = JSON.parse((await db.getSetting("release_proof"))!) as ReleaseProof;
      expect(proof.todo).toBeTruthy();
      expect(await filedByPart(proof.todo!)).toMatchObject({ part: "release_proof", row: UPKEEP, filed: expect.stringContaining("release proof") });
    } finally {
      vi.doUnmock("./session-manager");
      process.env = env;
    }
  });
});

describe("a proof skipped for the day's count (AFK-10322)", () => {
  it("holds no longer than its UTC day: the next day's first step proves the same commit", async () => {
    const env = { ...process.env };
    const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/settings")) };
    const product = await db.createProduct(`Proof ${Math.random().toString(36).slice(2)}`);
    const commit = "abcdef0123456789";
    // The Do is not this test's: its start is refused, so a started proof waits with its todo filed.
    vi.doMock("./session-starts", () => ({ sessionStarts: { startTodoSession: async () => Promise.reject(new Error("no cell here")) } }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { step, STARTS_SETTING } = await import("./release-proof");
      vi.setSystemTime(new Date("2026-11-25T22:00:00.000Z"));
      await db.setSetting(STARTS_SETTING, JSON.stringify(["2026-11-25T01:00:00.000Z", "2026-11-25T04:00:00.000Z"]));
      await db.setSetting("release_proof", "");
      const read = async () => JSON.parse((await db.getSetting("release_proof"))!) as ReleaseProof;

      // The day's two are spent: skipped, saying so, and due again at midnight UTC.
      expect(await step(product.slug, commit, 2)).toBe(Date.parse("2026-11-26T00:00:00.000Z"));
      expect(await read()).toMatchObject({ commit, state: "skipped", todo: null, cause: "spent" });

      // Later the same day: still skipped, nothing filed.
      vi.setSystemTime(new Date("2026-11-25T23:59:00.000Z"));
      expect(await step(product.slug, commit, 2)).toBe(Date.parse("2026-11-26T00:00:00.000Z"));
      expect(await read()).toMatchObject({ state: "skipped", todo: null });

      // Past midnight UTC: the same commit's proof starts, its todo filed on the proof's product.
      vi.setSystemTime(new Date("2026-11-26T00:00:20.000Z"));
      expect(await step(product.slug, commit, 2)).toBe(0);
      const again = await read();
      expect(again).toMatchObject({ commit, state: "starting", why: "waiting to start: no cell here" });
      expect(again.cause ?? null).toBeNull();
      expect(again.todo).toBeTruthy();
      expect(JSON.parse((await db.getSetting(STARTS_SETTING))!)).toEqual(["2026-11-26T00:00:20.000Z"]);
    } finally {
      vi.useRealTimers();
      vi.doUnmock("./session-starts");
      process.env = env;
    }
  });
});

describe("a proof that couldn't run on the key's cap (AFK-10322, AFK-11646)", () => {
  it("is started again within the hour of a raise in the middle of a UTC day, and the todo it left open is closed as won't do", async () => {
    const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/settings")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/sessions")) };
    const product = await db.createProduct(`Proof ${Math.random().toString(36).slice(2)}`);
    const commit = "1234567890abcdef";
    // Found by the proof it stored, never by its title (AFK-11295).
    const left = await db.createTodo(product.id, proofTitle(commit), { creator: "agent" });
    // Its Do's row, whose pool's pick is read where it spawned on nothing (AFK-13262).
    const refused = await db.createSession("todo", left.id, "Do", "do");
    vi.doMock("./session-starts", () => ({ sessionStarts: { startTodoSession: async () => Promise.reject(new Error("no cell here")) } }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { step } = await import("./release-proof");
      const kept: ReleaseProof = { commit, state: "skipped", todo: left.ref, sessionId: refused.id, why: "the Do ended without closing it: Credit balance is too low", startedAt: "2026-11-29T08:55:00.000Z", endedAt: "2026-11-29T09:00:00.000Z", cause: "cap" };
      await db.setSetting("release_proof", JSON.stringify(kept));
      // Within the hour: it stands, due again an hour after it ended.
      vi.setSystemTime(new Date("2026-11-29T09:30:00.000Z"));
      expect(await step(product.slug, commit, 6)).toBe(Date.parse("2026-11-29T10:00:00.000Z"));
      expect((await db.getTodo(left.id))?.state).toBe("open");
      // A person raises the limit at 09:40; the try at 10:00 starts the proof again, the same UTC day.
      vi.setSystemTime(new Date("2026-11-29T10:00:20.000Z"));
      expect(await step(product.slug, commit, 6)).toBe(0);
      expect(await db.getTodo(left.id)).toMatchObject({ state: "closed", outcome: "wont_do" });
      const again = JSON.parse((await db.getSetting("release_proof"))!) as ReleaseProof;
      expect(again).toMatchObject({ commit, state: "starting", startedAt: "2026-11-29T10:00:20.000Z" });
      expect(again.todo).not.toBe(left.ref);
      expect((await db.getTodo(again.todo!))?.title).toBe("Prove afk 1234567 runs a session end to end");
    } finally {
      vi.useRealTimers();
      vi.doUnmock("./session-starts");
    }
  });

  for (const [spent, back] of [
    [0, true],
    [0.42, false],
  ] as const) {
    it(`${back ? "gives back" : "keeps"} the start of a try the key refused, where its session spent ${spent ? "something" : "nothing"} (AFK-11646)`, async () => {
      const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/settings")) };
      const product = await db.createProduct(`Proof ${Math.random().toString(36).slice(2)}`);
      const commit = "fedcba9876543210";
      vi.doMock("./session-starts", () => ({ sessionStarts: { startTodoSession: async () => ({ id: "s-capped" }) } }));
      vi.useFakeTimers({ toFake: ["Date"] });
      sessionOf.get = async (id) => ({ id, status: "ended" });
      sessionOf.spent = spent;
      events.mockResolvedValue([ev("sdk", { type: "result", is_error: true, errors: ["Your credit balance is too low to access the Anthropic API."] })]);
      try {
        const { step, STARTS_SETTING } = await import("./release-proof");
        await db.setSetting("release_proof", "");
        await db.setSetting(STARTS_SETTING, JSON.stringify(["2026-11-29T01:00:00.000Z"]));
        vi.setSystemTime(new Date("2026-11-29T12:00:00.000Z"));
        // Filed, started, counted with the day's, and its Do ended on the key's cap: skipped, due again within the hour.
        expect(await step(product.slug, commit, 6)).toBe(Date.parse("2026-11-29T13:00:00.000Z"));
        expect(JSON.parse((await db.getSetting("release_proof"))!)).toMatchObject({ state: "skipped", cause: "cap" });
        expect(JSON.parse((await db.getSetting(STARTS_SETTING))!)).toEqual(back ? ["2026-11-29T01:00:00.000Z"] : ["2026-11-29T01:00:00.000Z", "2026-11-29T12:00:00.000Z"]);
      } finally {
        vi.useRealTimers();
        vi.doUnmock("./session-starts");
        sessionOf.get = null;
        sessionOf.spent = null;
        events.mockReset();
      }
    });
  }

  it("Checks a stopped account before it tries again, waiting another hour on a failed Check and running once a raise lets it pass (AFK-11646)", async () => {
    const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/settings")) };
    const product = await db.createProduct(`Proof ${Math.random().toString(36).slice(2)}`);
    const commit = "0f1e2d3c4b5a6978";
    const checks: string[] = [];
    let room = false;
    vi.doMock("./account-checks", () => ({
      startAccountCheck: async (a: { id: string }) => {
        checks.push(a.id);
        return room ? { state: "done", report: { signedIn: true } } : { state: "done", report: { signedIn: false, error: "usage limit" } };
      },
    }));
    vi.doMock("./session-starts", () => ({ sessionStarts: { startTodoSession: async () => ({ id: "s-after-raise" }) } }));
    vi.useFakeTimers({ toFake: ["Date"] });
    // The refused try left its account stamped stopped by its provider.
    accountOf.get = async () => ({ id: "acct-staging", name: "afk-staging", provider: "anthropic", providerStop: { at: "2026-11-29T09:00:00.000Z", reason: "You have reached your specified API usage limits" } });
    sessionOf.get = async (id) => ({ id, status: id === "s-after-raise" ? "running" : "ended" });
    try {
      const { step, STARTS_SETTING } = await import("./release-proof");
      const kept: ReleaseProof = { commit, state: "skipped", todo: null, sessionId: "s-refused", why: "the Do ended without closing it: API usage limit", startedAt: "2026-11-29T08:55:00.000Z", endedAt: "2026-11-29T09:00:00.000Z", cause: "cap" };
      await db.setSetting("release_proof", JSON.stringify(kept));
      await db.setSetting(STARTS_SETTING, JSON.stringify(["2026-11-29T08:00:00.000Z"]));
      const read = async () => JSON.parse((await db.getSetting("release_proof"))!) as ReleaseProof;
      // An hour on, the limit not yet raised: the Check fails, nothing starts, and it waits another hour.
      vi.setSystemTime(new Date("2026-11-29T10:00:20.000Z"));
      expect(await step(product.slug, commit, 6)).toBe(Date.parse("2026-11-29T11:00:20.000Z"));
      expect(checks).toEqual(["acct-staging"]);
      expect(await read()).toMatchObject({ state: "skipped", cause: "cap", todo: null, endedAt: "2026-11-29T10:00:20.000Z" });
      expect(JSON.parse((await db.getSetting(STARTS_SETTING))!)).toEqual(["2026-11-29T08:00:00.000Z"]);
      // A person raises the limit at 10:30; the next hour's Check passes and the proof runs, the same UTC day.
      room = true;
      vi.setSystemTime(new Date("2026-11-29T11:00:30.000Z"));
      expect(await step(product.slug, commit, 6)).toBe(0);
      expect(checks).toEqual(["acct-staging", "acct-staging"]);
      expect(await read()).toMatchObject({ commit, state: "running", sessionId: "s-after-raise", startedAt: "2026-11-29T11:00:30.000Z" });
    } finally {
      vi.useRealTimers();
      vi.doUnmock("./session-starts");
      vi.doUnmock("./account-checks");
      accountOf.get = null;
      sessionOf.get = null;
    }
  });

  // AFK-11829: a stop whose words named a time that has passed no longer stands, so no Check runs before the proof starts again.
  it("starts again with no Check where the account's stop lapsed at the time its words named", async () => {
    const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/settings")) };
    const product = await db.createProduct(`Proof ${Math.random().toString(36).slice(2)}`);
    const commit = "1a2b3c4d5e6f7089";
    const checks: string[] = [];
    vi.doMock("./account-checks", () => ({ startAccountCheck: async (a: { id: string }) => (checks.push(a.id), { state: "done", report: { signedIn: false } }) }));
    vi.doMock("./session-starts", () => ({ sessionStarts: { startTodoSession: async () => ({ id: "s-after-reset" }) } }));
    vi.useFakeTimers({ toFake: ["Date"] });
    accountOf.get = async () => ({ id: "acct-staging", name: "afk-staging", provider: "anthropic", providerStop: { at: "2026-11-29T00:01:00.000Z", reason: "You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC." } });
    sessionOf.get = async (id) => ({ id, status: id === "s-after-reset" ? "running" : "ended" });
    try {
      const { step, STARTS_SETTING } = await import("./release-proof");
      const kept: ReleaseProof = { commit, state: "skipped", todo: null, sessionId: "s-refused", why: "the Do ended without closing it: API usage limit", startedAt: "2026-11-30T23:00:00.000Z", endedAt: "2026-11-30T23:05:00.000Z", cause: "cap" };
      await db.setSetting("release_proof", JSON.stringify(kept));
      await db.setSetting(STARTS_SETTING, JSON.stringify([]));
      vi.setSystemTime(new Date("2026-12-01T00:05:20.000Z"));
      expect(await step(product.slug, commit, 6)).toBe(0);
      expect(checks).toEqual([]);
      expect(JSON.parse((await db.getSetting("release_proof"))!)).toMatchObject({ commit, state: "running", sessionId: "s-after-reset" });
    } finally {
      vi.useRealTimers();
      vi.doUnmock("./session-starts");
      vi.doUnmock("./account-checks");
      accountOf.get = null;
      sessionOf.get = null;
    }
  });

  // AFK-13262: a Do the provider's stop held at the pick spawned on nothing, so the account Checked is the one its pool passes over as stopped.
  async function heldAtPick(commit: string, hold: "provider" | "credential" = "provider") {
    const db = {
      ...(await import("./store/bound/products")),
      ...(await import("./store/bound/settings")),
      ...(await import("./store/bound/todo-writes")),
      ...(await import("./store/bound/accounts")),
      ...(await import("./store/bound/clients")),
      ...(await import("./store/bound/pools")),
      ...(await import("./store/bound/sessions")),
    };
    const n = Math.random().toString(36).slice(2);
    const client = await db.createClient(`Proof ${n}`);
    const account = await db.createAccount(`fixture-staging ${n}`, `/tokens/fixture-staging-${n}.token`, { provider: "anthropic" });
    await db.setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await db.createProduct(`Proof ${n}`, { clientId: client.id });
    if (hold === "provider") await db.markProviderStop(account.id, "You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.");
    else await db.markCredentialUnreadable(account.id, "the token file isn't there");
    const left = await db.createTodo(product.id, proofTitle(commit), { creator: "agent" });
    // The refused try's Do: a session on the proof's todo with no spawn account.
    const refused = await db.createSession("todo", left.id, "Do", "do");
    const { STARTS_SETTING } = await import("./release-proof");
    const why = `${left.ref}'s Do erred: every model account in its pool is held until 2027-01-01T00:00:00.000Z: ${account.name}'s provider stopped it`;
    const kept: ReleaseProof = { commit, state: "skipped", todo: left.ref, sessionId: refused.id, why, startedAt: "2026-12-05T23:00:00.000Z", endedAt: "2026-12-05T23:00:20.000Z", cause: "cap" };
    await db.setSetting("release_proof", JSON.stringify(kept));
    await db.setSetting(STARTS_SETTING, JSON.stringify(["2026-12-05T22:00:00.000Z"]));
    // The refused try's row is the store's own, which its scope is read from; the new Do runs.
    const store = await vi.importActual<typeof import("./store/bound/sessions")>("./store/bound/sessions");
    sessionOf.get = async (id) => (id === "s-after-check" ? { id, status: "running" } : store.getSession(id));
    vi.doMock("./session-starts", () => ({ sessionStarts: { startTodoSession: async () => ({ id: "s-after-check" }) } }));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T00:00:30.000Z"));
    const read = async () => ({
      proof: JSON.parse((await db.getSetting("release_proof"))!) as ReleaseProof,
      refs: (await db.listTodosForProduct(product.id)).map((t) => t.ref),
      starts: JSON.parse((await db.getSetting(STARTS_SETTING))!) as string[],
      stop: (await db.getAccount(account.id))?.providerStop ?? null,
    });
    return { db, account, product, left, read };
  }

  /** A proof kept skipped, due again within the hour, with nothing filed and no start counted. */
  function stillSkipped(got: Awaited<ReturnType<Awaited<ReturnType<typeof heldAtPick>>["read"]>>, left: { ref: string }) {
    expect(got.proof).toMatchObject({ state: "skipped", cause: "cap", todo: left.ref, endedAt: "2026-12-06T00:00:30.000Z" });
    expect(got.refs).toEqual([left.ref]);
    expect(got.starts).toEqual(["2026-12-05T22:00:00.000Z"]);
  }

  function undo() {
    vi.useRealTimers();
    vi.doUnmock("./session-starts");
    checkCall.signedIn = null;
    sessionOf.get = null;
    accountOf.get = null;
  }

  for (const passes of [false, true]) {
    it(`${passes ? "starts a new proof once the Check passes" : "files nothing and waits the hour on a failed Check"} where the refused try's Do was held at the pick and never spawned`, async () => {
      const commit = passes ? "13262abcdef01234" : "13262fedcba98765";
      const { db, left, product, read } = await heldAtPick(commit);
      checkCall.signedIn = passes;
      try {
        const { step } = await import("./release-proof");
        const next = await step(product.slug, commit, 6);
        const got = await read();
        if (passes) {
          expect({ next, stop: got.stop, proof: got.proof }).toMatchObject({ next: 0, stop: null, proof: { commit, state: "running", sessionId: "s-after-check", startedAt: "2026-12-06T00:00:30.000Z" } });
          expect(got.refs.sort()).toEqual([left.ref, got.proof.todo].sort());
          expect(await db.getTodo(left.id)).toMatchObject({ state: "closed", outcome: "wont_do" });
        } else {
          expect(next).toBe(Date.parse("2026-12-06T01:00:30.000Z"));
          expect(got.stop).toBeTruthy();
          stillSkipped(got, left);
        }
      } finally {
        undo();
      }
    });
  }

  it("runs no Check and starts nothing where the pool is held some other way, or the refused try's account or scope can't be read", async () => {
    const { step } = await import("./release-proof");
    // A Check that would pass: anything it ran would start the proof.
    checkCall.signedIn = true;
    try {
      const credential = await heldAtPick("13262aaaabbbbcccc", "credential");
      expect(await step(credential.product.slug, "13262aaaabbbbcccc", 6)).toBe(Date.parse("2026-12-06T01:00:30.000Z"));
      stillSkipped(await credential.read(), credential.left);
      undo();
      checkCall.signedIn = true;
      const unread = await heldAtPick("13262ddddeeeeffff");
      accountOf.get = async () => Promise.reject(new Error("the store is away"));
      expect(await step(unread.product.slug, "13262ddddeeeeffff", 6)).toBe(Date.parse("2026-12-06T01:00:30.000Z"));
      const got = await unread.read();
      stillSkipped(got, unread.left);
      expect(got.stop).toBeTruthy();
      undo();
      checkCall.signedIn = true;
      // A refused try whose session row is gone: its scope can't be read, and All clients' pool is never asked in its place.
      const gone = await heldAtPick("13262gggghhhhiiii");
      await gone.db.setSetting("release_proof", JSON.stringify({ ...(await gone.read()).proof, sessionId: "s-gone" }));
      expect(await step(gone.product.slug, "13262gggghhhhiiii", 6)).toBe(Date.parse("2026-12-06T01:00:30.000Z"));
      stillSkipped(await gone.read(), gone.left);
    } finally {
      undo();
    }
  });
});
