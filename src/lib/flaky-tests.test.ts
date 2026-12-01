import { describe, expect, it } from "vitest";
import { createLanding, finishCheckRun, startCheckRun } from "@/lib/store/bound/landings";
import { testFileWindows } from "@/lib/store/bound/line-speed";
import { createProduct, getTodo, listOpenTodosForProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { fixBody, fixTitle, isSightingLine, recordFlakyTests, recordReports, sightingLine, testTitle, type FlakySighting } from "./flaky-tests";
import type { ReportedTest } from "./test-report";
import { UPKEEP } from "./order";
import { filedByPart } from "./order-testing";
import { onPlan, WINDOWS } from "./title-cut";

const flake = (file: string | null, name: string, message: string | null = "AssertionError: expected 2 to be 1"): ReportedTest => ({ file, name, state: "flaky", message });

const sighting = (landingId: string, at = new Date("2026-10-28T09:41:00Z")): FlakySighting => ({ landingId, branch: "s/AFK-9/fix-it", todoRef: "AFK-9", check: "suite", at });

const fresh = async () => createProduct(`Flaky ${Math.random().toString(36).slice(2)}`);

const jestReport = (tests: { file: string; title: string; flaky: boolean }[]) =>
  JSON.stringify({
    testResults: tests.map((t) => ({ name: `/work/${t.file}`, assertionResults: [{ ancestorTitles: [], title: t.title, status: "passed", failureMessages: t.flaky ? ["Error: first go"] : [] }] })),
  });

describe("a flaky test's fix todo (AFK-3086)", () => {
  it("files one, in upkeep, naming the test, its check and a dated sighting of the landing", async () => {
    const product = await fresh();
    const [r] = await recordFlakyTests(product, [flake("src/lib/memo.test.ts", "a memo › reads once")], sighting("0123456789abcdef"));
    expect(r).toMatchObject({ file: "src/lib/memo.test.ts", name: "a memo › reads once", filed: true });
    const todo = (await getTodo(r.todo))!;
    // Headed by the work and what fails, its file and full name in the body (AFK-5731, AFK-11295).
    expect(todo.title).toBe("Fix “reads once”, which passes only on a retry");
    expect(todo.epicId ?? null).toBeNull();
    expect(todo.creator).toBe("agent");
    // Filed by the lander, not before afk recorded filers (AFK-3213): upkeep's, and named.
    expect(await filedByPart(r.todo)).toMatchObject({ part: "lander", row: UPKEEP, filed: expect.stringContaining("the lander") });
    expect(todo.body).toContain("- **Test:** `src/lib/memo.test.ts` › a memo › reads once");
    expect(todo.body).toContain("- **Check:** `suite`");
    expect(todo.body).toContain("- 28 Oct 2026 09:41 UTC: landing 01234567 of `s/AFK-9/fix-it` (AFK-9), check `suite`, `memo.test.ts` › a memo › reads once: AssertionError: expected 2 to be 1");
  });

  it("adds a second sighting to the same todo rather than filing another", async () => {
    const product = await fresh();
    const t = flake("src/lib/memo.test.ts", "a memo › reads once");
    const [first] = await recordFlakyTests(product, [t], sighting("aaaaaaaa11111111"));
    const [second] = await recordFlakyTests(product, [t], sighting("bbbbbbbb22222222", new Date("2026-10-29T10:00:00Z")));
    expect(second).toMatchObject({ todo: first.todo, filed: false });
    const body = (await getTodo(first.todo))!.body;
    expect(body).toContain("landing aaaaaaaa");
    expect(body).toContain("- 29 Oct 2026 10:00 UTC: landing bbbbbbbb");
    expect((await listOpenTodosForProduct(product.id)).length).toBe(1);
  });

  it("records a landing's sighting once, though its checks run again", async () => {
    const product = await fresh();
    const t = flake("src/lib/memo.test.ts", "a memo › reads once");
    const [first] = await recordFlakyTests(product, [t], sighting("cccccccc33333333"));
    await recordFlakyTests(product, [t], sighting("cccccccc33333333"));
    expect((await getTodo(first.todo))!.body.match(/landing cccccccc/g)).toHaveLength(1);
  });

  it("gives a sighting to an open todo whose title names the test's file, as AFK-2882's did", async () => {
    const product = await fresh();
    const named = await createTodo(product.id, "order-shared.test.ts reads the open work twice under load", { creator: "agent" }, "Seen in landing f90f15ce.");
    const [r] = await recordFlakyTests(product, [flake("src/lib/order-shared.test.ts", "the shared orders › are one reading")], sighting("dddddddd44444444"));
    expect(r).toMatchObject({ todo: named.ref, filed: false });
    expect((await getTodo(named.id))!.body).toContain("landing dddddddd");
  });

  it("gives a sighting to an open todo whose body names the file by its path, as AFK-3055's did", async () => {
    const product = await fresh();
    const named = await createTodo(product.id, "read-memo's Inbox 304 test fails a landing now and then", { creator: "agent" }, "**Seen:** `src/lib/read-memo.test.ts` > an unchanged read > answers the Inbox with a 304.");
    const [r] = await recordFlakyTests(product, [flake("src/lib/read-memo.test.ts", "an unchanged read › answers the Inbox with a 304")], sighting("eeeeeeee55555555"));
    expect(r).toMatchObject({ todo: named.ref, filed: false });
  });

  it("passes over a body that only mentions the test's file, and files the test's own (AFK-3795)", async () => {
    const product = await fresh();
    const mentions = await createTodo(product.id, "Decide what changed a journey", { creator: "agent" }, "A test-only change, such as one to `e2e/explore.spec.ts`, changes no journey.");
    const [r] = await recordFlakyTests(product, [flake("explore.spec.ts", "an idea explored and filed as a todo")], sighting("9999999900000000"));
    expect(r.filed).toBe(true);
    expect(r.todo).not.toBe(mentions.ref);
    expect((await getTodo(mentions.id))!.body).not.toContain("landing 99999999");
  });

  it("passes over a body whose only line naming the test is a sighting this wrote, as AFK-3754's is (AFK-3795)", async () => {
    const product = await fresh();
    const t = flake("explore.spec.ts", "an idea explored and filed as a todo");
    const misplaced = sightingLine(t, sighting("e27e3dc800000000", new Date("2026-10-30T05:42:00Z")));
    await createTodo(product.id, "Decide what changed a journey", { creator: "agent" }, `A test-only change, such as one to \`e2e/explore.spec.ts\`, changes no journey.\n\n${misplaced}`);
    const [r] = await recordFlakyTests(product, [t], sighting("abababab00000000"));
    expect(r.filed).toBe(true);
  });

  it("passes over a body naming the file on one line and the test's title on another (AFK-3795)", async () => {
    const product = await fresh();
    await createTodo(product.id, "The explore journey", { creator: "agent" }, "Its test is `e2e/explore.spec.ts`.\n\nThe journey: an idea explored and filed as a todo.");
    const [r] = await recordFlakyTests(product, [flake("explore.spec.ts", "an idea explored and filed as a todo")], sighting("cdcdcdcd00000000"));
    expect(r.filed).toBe(true);
  });

  it("matches a Playwright name with its project to a body naming the title without it (AFK-3795)", async () => {
    const product = await fresh();
    const named = await createTodo(product.id, "The explore journey flakes", { creator: "agent" }, "**Seen:** `explore.spec.ts` › an idea explored and filed as a todo, twice this week.");
    const [r] = await recordFlakyTests(product, [flake("explore.spec.ts", "explore › an idea explored and filed as a todo [chromium]")], sighting("efefefef00000000"));
    expect(r).toMatchObject({ todo: named.ref, filed: false });
  });

  it("knows its own sighting lines, and a test's own title", () => {
    expect(isSightingLine(sightingLine(flake("a.test.ts", "x › y"), sighting("0123456789abcdef", new Date("2026-01-05T03:04:00Z"))))).toBe(true);
    expect(isSightingLine(sightingLine(flake(null, "y", null), sighting("fedcba9876543210")))).toBe(true);
    expect(isSightingLine("- **Test:** `a.test.ts` › y")).toBe(false);
    expect(testTitle("a describe › its test [webkit]")).toBe("its test");
    expect(testTitle("alone")).toBe("alone");
  });

  it("passes over a title naming a file of that name in another directory", async () => {
    const product = await fresh();
    await createTodo(product.id, "src/other/index.test.ts is slow", { creator: "agent" });
    await createTodo(product.id, "xindex.test.ts reads twice", { creator: "agent" });
    const [r] = await recordFlakyTests(product, [flake("src/lib/index.test.ts", "reads once")], sighting("7777777700000000"));
    expect(r.filed).toBe(true);
    const named = await createTodo(product.id, "`index.test.ts` flakes under load", { creator: "agent" });
    const [again] = await recordFlakyTests(product, [flake("src/app/index.test.ts", "reads once")], sighting("8888888800000000"));
    expect(again).toMatchObject({ todo: named.ref, filed: false });
  });

  it("passes over a closed todo that named the file, and one on another product", async () => {
    const product = await fresh();
    const other = await fresh();
    const closed = await createTodo(product.id, "memo.test.ts was flaky", { creator: "agent" });
    await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    await createTodo(other.id, "memo.test.ts is flaky there", { creator: "agent" });
    const [r] = await recordFlakyTests(product, [flake("src/lib/memo.test.ts", "reads once")], sighting("ffffffff66666666"));
    expect(r.filed).toBe(true);
  });

  it("prefers the todo it filed for the very test over one that only names the file", async () => {
    const product = await fresh();
    const [own] = await recordFlakyTests(product, [flake("src/lib/memo.test.ts", "reads once")], sighting("1111111100000000"));
    await createTodo(product.id, "memo.test.ts is slow", { creator: "agent" });
    const [again] = await recordFlakyTests(product, [flake("src/lib/memo.test.ts", "reads once")], sighting("2222222200000000"));
    expect(again.todo).toBe(own.todo);
  });

  it("matches a test with no file only to its own todo", async () => {
    const product = await fresh();
    await createTodo(product.id, "paysByCard is slow", { creator: "agent" });
    const [first] = await recordFlakyTests(product, [flake(null, "paysByCard")], sighting("3333333300000000"));
    expect(first.filed).toBe(true);
    const [second] = await recordFlakyTests(product, [flake(null, "paysByCard")], sighting("4444444400000000"));
    expect(second).toMatchObject({ todo: first.todo, filed: false });
  });

  it("heads a todo with the work and the test's own title, whole on Plan's row at a desk, and no file (AFK-5731, AFK-11295)", () => {
    const desk = (title: string) => onPlan(title, { kind: "todo", ref: "AFK-99999" })[WINDOWS[0].key];
    const named = fixTitle({ name: "the lander › a landing › keeps one hold whose gaps grow" }, "AFK");
    expect(named).toBe("Fix “keeps one hold whose gaps grow”, which passes only on a retry");
    expect(desk(named)).toBe("shows whole");
    // One too long is cut at a word before its last words, and the work and what follows stay whole.
    const long = fixTitle({ name: `a describe › ${"word ".repeat(80)}` }, "AFK");
    expect(long.startsWith("Fix “word word")).toBe(true);
    expect(long).toMatch(/ word…”, which passes only on a retry$/);
    expect(desk(long)).toBe("shows whole");
    expect(long).not.toContain("a describe");
    // A wider prefix leaves the title less room.
    expect(fixTitle({ name: "x".repeat(400) }, "LONGPREFIX").length).toBeLessThanOrEqual(fixTitle({ name: "x".repeat(400) }, "AFK").length);
    // A name whose last segment is empty falls back to the whole name.
    expect(fixTitle({ name: "a describe › " }, "AFK")).toBe("Fix “a describe ›”, which passes only on a retry");
  });

  it("asks a fix for a run that forces the cause, not for ten unforced runs no session can make (AFK-5731)", () => {
    const body = fixBody(flake("src/lib/memo.test.ts", "reads once"), sighting("0123456789abcdef"));
    expect(body).toContain("a run that forces that cause");
    expect(body).toContain("fails before the change and passes after it");
    expect(body).not.toMatch(/ten whole-suite runs|check's own container|rule \d/);
  });

  it("gives a sighting to its test's todo, filed with the old title and done-when or with the new (AFK-5731)", async () => {
    const product = await fresh();
    const t = flake("src/lib/memo.test.ts", "a memo › reads once");
    const oldBody = fixBody(t, sighting("1010101000000000")).replace(/\*\*Done when\*\*.*/, "**Done when** the cause is found and fixed, or the test is made to hold under the lander's load, and the file passes ten whole-suite runs in a row in the check's own container.");
    const old = await createTodo(product.id, "memo.test.ts › a memo › reads once passes only on a retry", { creator: "agent", part: "lander" }, oldBody);
    const [r] = await recordFlakyTests(product, [t], sighting("2020202000000000"));
    expect(r).toMatchObject({ todo: old.ref, filed: false });
    await setTodoState(BY_PLATFORM, old.id, "closed", "done");
    const [filed] = await recordFlakyTests(product, [t], sighting("3030303000000000"));
    expect(filed.filed).toBe(true);
    expect((await getTodo(filed.todo))!.title).toBe("Fix “reads once”, which passes only on a retry");
    const [next] = await recordFlakyTests(product, [t], sighting("4040404000000000"));
    expect(next).toMatchObject({ todo: filed.todo, filed: false });
  });

  it("gives another test's todo none of a test's sightings, though its title and a sighting name the file, as AFK-5187's did (AFK-5731)", async () => {
    const product = await fresh();
    const a = flake("src/lib/lander-landing.test.ts", "the lander › retries a landing once");
    const b = flake("src/lib/lander-landing.test.ts", "the lander › keeps one hold whose gaps grow");
    // As the record stands: A's todo, under the old title, already took a sighting of B.
    const misplaced = sightingLine(b, sighting("5187518700000000", new Date("2026-11-05T10:00:00Z")));
    const aTodo = await createTodo(product.id, "lander-landing.test.ts › the lander › retries a landing once passes only on a retry", { creator: "agent", part: "lander" }, `${fixBody(a, sighting("abcdabcd00000000"))}\n${misplaced}`);
    const [r] = await recordFlakyTests(product, [b], sighting("5808580800000000"));
    expect(r.filed).toBe(true);
    expect(r.todo).not.toBe(aTodo.ref);
    expect((await getTodo(aTodo.id))!.body).not.toContain("landing 58085808");
    // A's own next sighting still goes to A's.
    const [again] = await recordFlakyTests(product, [a], sighting("6969696900000000"));
    expect(again).toMatchObject({ todo: aTodo.ref, filed: false });
  });

  it("still gives a hand-filed todo naming the file in its title, with no Test line, the sighting (AFK-5731)", async () => {
    const product = await fresh();
    const hand = await createTodo(product.id, "lander-landing.test.ts flakes under load", BY_HUMAN, "Seen twice this week.");
    const [r] = await recordFlakyTests(product, [flake("src/lib/lander-landing.test.ts", "the lander › keeps one hold whose gaps grow")], sighting("7070707000000000"));
    expect(r).toMatchObject({ todo: hand.ref, filed: false });
  });

  it("writes a sighting's message without backticks that would break its line", () => {
    expect(sightingLine(flake("a.test.ts", "t", "expected `a` to be `b`"), sighting("5555555500000000"))).toContain(": expected 'a' to be 'b'");
  });
});

describe("a landing's reports (AFK-3086)", () => {
  it("records each check's flaky tests, from a passed check and a failed one, and says why a report went unread", async () => {
    const product = await fresh();
    const read = await recordReports(
      product,
      [
        { name: "suite", report: { text: jestReport([{ file: "src/a.test.ts", title: "one", flaky: true }, { file: "src/b.test.ts", title: "two", flaky: false }]) } },
        { name: "e2e", report: { text: jestReport([{ file: "e2e/c.test.ts", title: "three", flaky: true }]) } },
        { name: "types" },
        { name: "lost", report: { missing: "the check wrote no report at r.json" } },
        { name: "garbled", report: { text: "AWS_SECRET=abc123" } },
      ],
      { landingId: "6666666600000000", branch: "s/AFK-9/x", todoRef: "AFK-9", at: new Date("2026-10-28T09:41:00Z") },
    );
    expect(read.flaky.map((f) => [f.check, f.file, f.name, f.filed])).toEqual([
      ["suite", "src/a.test.ts", "one", true],
      ["e2e", "e2e/c.test.ts", "three", true],
    ]);
    // Never the parser's own message, which would quote what it read.
    expect(read.unread).toEqual(["lost: the check wrote no report at r.json", "garbled: its report doesn't parse, as it is neither XML nor JSON"]);
    const filed = (await getTodo(read.flaky[1].todo))!;
    expect(filed.body).toContain("check `e2e`");
  });
});

describe("each test file's time from a landing's reports (AFK-2361)", () => {
  it("keeps each file's time against its check's run, from a passed check and a failed one, and keeps none without a run", async () => {
    const product = await fresh();
    const todo = await createTodo(product.id, "Land it", BY_HUMAN);
    const session = await createSession("todo", todo.id, "a Do", "do");
    const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: session.id, ref: todo.ref, branch: "x", headSha: "abc" });
    const run = (name: string) => startCheckRun({ productId: product.id, repoName: "app", landingId: landing.id, name, trigger: "land", sha: "abc" });
    const [suite, e2e] = [await run("suite"), await run("e2e")];
    const timed = JSON.stringify({ testResults: [{ name: "/work/src/a.test.ts", startTime: 1_000, endTime: 4_500, assertionResults: [{ title: "one", status: "passed", failureMessages: [] }] }] });
    const junit = '<testsuite name="e2e/b.spec.ts" time="2"><testcase classname="e2e/b.spec.ts" name="b" time="2"><failure message="no"/></testcase></testsuite>';
    const read = await recordReports(
      product,
      [
        { name: "suite", runId: suite.id, report: { text: timed } },
        { name: "e2e", runId: e2e.id, report: { text: junit } },
        { name: "unrecorded", report: { text: timed } },
      ],
      { landingId: "7777777700000000", branch: "s/AFK-9/x", todoRef: "AFK-9", at: new Date() },
    );
    expect(read.timed).toEqual([
      { check: "suite", files: 1 },
      { check: "e2e", files: 1 },
    ]);
    expect(read.unread).toEqual([]);
    // Line speed reads the passing run's; the failed run's is kept, and counts toward no median.
    await finishCheckRun(suite.id, "passed", "");
    await finishCheckRun(e2e.id, "failed", "");
    const rows = await testFileWindows([{ from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() }], { productIds: [product.id] });
    expect(rows.map((r) => [r.name, r.file, r.runs, r.p50, r.whole])).toEqual([["suite", "src/a.test.ts", 1, 3_500, false]]);
  });
});
