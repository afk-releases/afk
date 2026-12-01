import { describe, expect, it } from "vitest";
import { acceptedComplete, changesOf, fixTodoOf, journeysRow, resultsMapping, droppedJourneys, failedJourneys, forcedChecks, journeyResults, nowComplete, switchedOff, touchedJourneys, type DeclaredJourney, type JourneyAt } from "./journeys-gate";

const decl = (ref: string, file = "e2e/order.spec.ts", name = "places an order", fast = "e2e"): DeclaredJourney => ({ ref, test: { file, name }, fast });
const journey = (ref: string, state: JourneyAt["state"]): JourneyAt => ({ ref, title: `Journey ${ref}`, state });

const MAIN = [decl("J-1"), decl("J-2", "e2e/refund.spec.ts", "refunds an order")];
const STATES = [journey("J-1", "complete"), journey("J-2", "being_built")];

/** A Playwright JSON report naming each test with its status. */
const playwright = (tests: { file: string; title: string; status: string; describe?: string; project?: string }[]) =>
  JSON.stringify({
    suites: tests.map((t) => ({
      title: t.file,
      file: t.file,
      specs: [],
      suites: [{ title: t.describe ?? "orders", file: t.file, specs: [{ title: t.title, file: t.file, tests: [{ projectName: t.project ?? "chromium", status: t.status, results: [{ status: t.status === "skipped" ? "skipped" : "passed" }] }] }] }],
    })),
  });

describe("droppedJourneys", () => {
  it("refuses removing a complete journey's entry, naming it", () => {
    expect(droppedJourneys(MAIN, [MAIN[1]], STATES)).toEqual([expect.stringContaining("J-1 (Journey J-1) is complete, and this change removes its entry")]);
  });

  it("refuses removing the whole file", () => {
    expect(droppedJourneys(MAIN, null, STATES)).toHaveLength(1);
  });

  it("refuses pointing a complete journey at another test, by file or by name", () => {
    expect(droppedJourneys(MAIN, [decl("J-1", "e2e/other.spec.ts"), MAIN[1]], STATES)[0]).toContain("points it from e2e/order.spec.ts › places an order at e2e/other.spec.ts › places an order");
    expect(droppedJourneys(MAIN, [decl("J-1", "e2e/order.spec.ts", "renamed"), MAIN[1]], STATES)).toHaveLength(1);
  });

  it("lets a journey still being built, or retired, go or move", () => {
    expect(droppedJourneys(MAIN, [MAIN[0]], STATES)).toEqual([]);
    expect(droppedJourneys(MAIN, [], [journey("J-1", "retired"), journey("J-2", "being_built")])).toEqual([]);
  });

  it("lets a complete journey's fast check change, since main's mapping still gates this landing", () => {
    expect(droppedJourneys(MAIN, [decl("J-1", undefined, undefined, "e2e-fast"), MAIN[1]], STATES)).toEqual([]);
  });
});

describe("touchedJourneys and forcedChecks", () => {
  it("touches a journey whose test file changes, or whose entry changes", () => {
    expect(touchedJourneys(MAIN, MAIN, ["e2e/order.spec.ts", "src/app.ts"])).toEqual(["J-1"]);
    expect(touchedJourneys(MAIN, [MAIN[0], decl("J-2", "e2e/refund.spec.ts", "refunds")], [".afk/journeys.yaml"])).toEqual(["J-2"]);
    expect(touchedJourneys(MAIN, [...MAIN, decl("J-3", "e2e/new.spec.ts")], [".afk/journeys.yaml"])).toEqual(["J-3"]);
    expect(touchedJourneys(MAIN, MAIN, ["src/app.ts"])).toEqual([]);
  });

  it("forces a complete journey's fast check where the change touches it, and no other", () => {
    expect([...forcedChecks(MAIN, MAIN, STATES, ["e2e/order.spec.ts"])]).toEqual(["e2e"]);
    expect([...forcedChecks(MAIN, MAIN, STATES, ["e2e/refund.spec.ts"])]).toEqual([]);
    expect([...forcedChecks(MAIN, MAIN, STATES, ["src/app.ts"])]).toEqual([]);
  });
});

describe("journeyResults", () => {
  it("reads each journey's test from its fast check's report, by main's mapping", () => {
    const text = playwright([
      { file: "order.spec.ts", title: "places an order", status: "expected" },
      { file: "refund.spec.ts", title: "refunds an order", status: "skipped" },
    ]);
    expect(journeyResults(MAIN, [{ name: "e2e", state: "passed", report: { text } }])).toEqual([
      { ref: "J-1", check: "e2e", result: "passed", why: null },
      { ref: "J-2", check: "e2e", result: "skipped", why: null },
    ]);
  });

  it("takes a test run in several projects as its worst run", () => {
    const text = playwright([
      { file: "order.spec.ts", title: "places an order", status: "expected", project: "chromium" },
      { file: "order.spec.ts", title: "places an order", status: "flaky", project: "webkit" },
    ]);
    expect(journeyResults([MAIN[0]], [{ name: "e2e", state: "passed", report: { text } }])[0].result).toBe("flaky");
  });

  it("says absent where the report has no such test, and unread where there is no report to read", () => {
    const text = playwright([{ file: "order.spec.ts", title: "something else", status: "expected" }]);
    expect(journeyResults([MAIN[0]], [{ name: "e2e", state: "passed", report: { text } }])[0].result).toBe("absent");
    expect(journeyResults([MAIN[0]], [{ name: "e2e", state: "passed" }])[0]).toMatchObject({ result: "unread", why: "e2e declares no report:" });
    expect(journeyResults([MAIN[0]], [{ name: "e2e", state: "passed", report: { missing: "it wasn't written" } }])[0].why).toContain("it wasn't written");
    expect(journeyResults([MAIN[0]], [{ name: "e2e", state: "passed", report: { text: "garbled <" } }])[0].why).toBe("e2e's report doesn't parse, as it is neither XML nor JSON");
  });

  it("reads a sharded check's journeys across every shard's report, unread only where no shard's holds the test (AFK-4129)", () => {
    const one = playwright([{ file: "order.spec.ts", title: "places an order", status: "expected" }]);
    const two = playwright([{ file: "refund.spec.ts", title: "refunds an order", status: "unexpected" }]);
    const shard = (index: number, report?: { text: string } | { missing: string }) => ({ name: "e2e", state: "passed", shard: { index, count: 3 }, ...(report ? { report } : {}) });
    expect(journeyResults(MAIN, [shard(1, { text: one }), shard(2, { text: two }), shard(3, { missing: "the check wrote no report" })])).toEqual([
      { ref: "J-1", check: "e2e", result: "passed", why: null },
      { ref: "J-2", check: "e2e", result: "failed", why: null },
    ]);
    expect(journeyResults([MAIN[1]], [shard(1, { text: one }), shard(3, { missing: "the check wrote no report" })])[0]).toMatchObject({ result: "unread", why: "e2e 3 of 3's report wasn't read: the check wrote no report" });
  });

  it("records nothing for a journey whose check didn't run", () => {
    expect(journeyResults(MAIN, [{ name: "e2e", state: "skipped" }])).toEqual([]);
    expect(journeyResults(MAIN, [])).toEqual([]);
  });
});

describe("switchedOff", () => {
  const at = (result: string, ref = "J-1") => [{ ref, check: "e2e", result, why: result === "unread" ? "e2e declares no report:" : null }] as Parameters<typeof switchedOff>[0];

  it("fails a complete journey whose test the run skipped, naming it", () => {
    expect(switchedOff(at("skipped"), STATES)).toEqual([expect.stringContaining("J-1 (Journey J-1) is complete, and e2e reports its test skipped")]);
  });

  it("fails a complete journey whose test is absent, or whose report can't be read", () => {
    expect(switchedOff(at("absent"), STATES)[0]).toContain("has no such test");
    expect(switchedOff(at("unread"), STATES)[0]).toContain("can't be read: e2e declares no report:");
  });

  it("lets a journey still being built be switched off, and passes a complete one that ran", () => {
    expect(switchedOff(at("skipped", "J-2"), STATES)).toEqual([]);
    expect(switchedOff(at("passed"), STATES)).toEqual([]);
    expect(switchedOff(at("flaky"), STATES)).toEqual([]);
    expect(switchedOff(at("skipped"), [journey("J-1", "retired")])).toEqual([]);
  });
});

describe("failedJourneys (AFK-1858)", () => {
  it("names each journey whose test failed, once, by its ref and title where its record is known", () => {
    const results = [
      { ref: "J-1", check: "sim", result: "failed", why: null },
      { ref: "J-1", check: "e2e", result: "failed", why: null },
      { ref: "J-2", check: "sim", result: "passed", why: null },
      { ref: "J-9", check: "sim", result: "failed", why: null },
    ] as Parameters<typeof failedJourneys>[0];
    expect(failedJourneys(results, STATES)).toEqual(["J-1 (Journey J-1)", "J-9"]);
    expect(failedJourneys(results.slice(2, 3), STATES)).toEqual([]);
  });
});

describe("nowComplete", () => {
  it("completes a journey being built whose test passed, plainly or on a retry", () => {
    expect(nowComplete([{ ref: "J-2", check: "e2e", result: "passed", why: null }], STATES)).toEqual(["J-2"]);
    expect(nowComplete([{ ref: "J-2", check: "e2e", result: "flaky", why: null }], STATES)).toEqual(["J-2"]);
    expect(nowComplete([{ ref: "J-2", check: "e2e", result: "skipped", why: null }], STATES)).toEqual([]);
    expect(nowComplete([{ ref: "J-1", check: "e2e", result: "passed", why: null }], STATES)).toEqual([]);
  });
});

describe("acceptedComplete", () => {
  it("completes a journey being built that the landing todo's Accept covers and the landed commit declares, and nothing a let-through covers (AFK-9584)", () => {
    const owed = (ref: string, state: string, kind = "journey") => ({ kind, ref, state });
    expect(acceptedComplete([owed("J-2", "accepted")], MAIN, STATES)).toEqual(["J-2"]);
    expect(acceptedComplete([owed("J-2", "let_through"), owed("J-2", "pending"), owed("J-2", "accepted", "still")], MAIN, STATES)).toEqual([]);
    // Already complete, or no longer declared once landed.
    expect(acceptedComplete([owed("J-1", "accepted")], MAIN, STATES)).toEqual([]);
    expect(acceptedComplete([owed("J-2", "accepted")], [decl("J-1")], STATES)).toEqual([]);
  });
});

describe("resultsMapping", () => {
  it("reads main's entries by main's copy, and only an entry the branch adds by the branch's", () => {
    const moved = decl("J-1", "e2e/elsewhere.spec.ts");
    expect(resultsMapping(MAIN, [moved, decl("J-3")])).toEqual([...MAIN, decl("J-3")]);
    expect(resultsMapping([], null)).toEqual([]);
  });
});

describe("changesOf and journeysRow", () => {
  it("says what a change does to each journey: its entry added, changed or removed, its test changed, or named", () => {
    const changes = changesOf(MAIN, [decl("J-1", undefined, undefined, "e2e-fast"), decl("J-3")], [".afk/journeys.yaml", "e2e/order.spec.ts"], { todo: "J-9", refs: ["J-4"] });
    expect(Object.fromEntries(changes)).toEqual({
      "J-1": ["changes its test file, e2e/order.spec.ts", "changes its entry in .afk/journeys.yaml (fast)"],
      "J-2": ["removes its entry from .afk/journeys.yaml"],
      "J-3": ["changes its test file, e2e/order.spec.ts", "adds its entry to .afk/journeys.yaml"],
      "J-4": ["named on its todo's Journey: line"],
    });
  });

  it("shows each one's state and last result on main, or says none is touched, or why it couldn't be read", () => {
    const row = journeysRow([{ ref: "J-1", title: "A guest pays", state: "complete", change: ["changes its test file, e2e/order.spec.ts"], onMain: { result: "passed", sha: "abcdef1234", at: "2026-10-28T12:00:00.000Z" } }]);
    expect(row).toContain('J-1 "A guest pays", complete, last on main passed at abcdef1 (2026-10-28): this change "changes its test file, e2e/order.spec.ts"');
    expect(row).toContain("A complete journey can't be dropped by a branch");
    expect(journeysRow([])).toMatch(/^- Journeys: this change touches none/);
    expect(journeysRow("no main")).toBe("- Journeys this change touches couldn't be worked out: no main. Read its diff of .afk/journeys.yaml and of any journey's test yourself.");
  });
});

describe("a journey's steps and its fix todo (AFK-3504)", () => {
  const stepped = (status: string, steps: string[], project = "chromium") => ({
    projectName: project,
    status,
    results: [{ status: status === "unexpected" ? "failed" : "passed", steps: steps.map((title) => ({ title })) }],
  });
  const report = (...tests: ReturnType<typeof stepped>[]) =>
    JSON.stringify({ suites: [{ title: "order.spec.ts", file: "order.spec.ts", specs: [{ title: "places an order", file: "order.spec.ts", tests }] }] });

  it("carries the test's steps on its result, a passing project's before a failing one's", () => {
    const text = report(stepped("unexpected", ["Opens the menu"], "webkit"), stepped("expected", ["Opens the menu", "Pays"]));
    expect(journeyResults([MAIN[0]], [{ name: "e2e", state: "failed", report: { text } }])[0]).toEqual({ ref: "J-1", check: "e2e", result: "failed", why: null, steps: ["Opens the menu", "Pays"] });
  });

  it("finds the fix todo that took its flaky test's sighting, by the declaration's file and name", () => {
    const flaky = [
      { file: "e2e/refund.spec.ts", name: "orders › refunds an order [chromium]", todo: "FIX-9" },
      { file: "order.spec.ts", name: "orders › places an order [webkit]", todo: "FIX-7" },
    ];
    expect(fixTodoOf(MAIN[0].test, flaky)).toBe("FIX-7");
    expect(fixTodoOf(MAIN[1].test, flaky)).toBe("FIX-9");
    expect(fixTodoOf({ file: "e2e/other.spec.ts", name: "places an order" }, flaky)).toBeNull();
  });
});
