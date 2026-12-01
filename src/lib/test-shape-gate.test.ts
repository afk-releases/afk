import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { assertedCalls, CALLS_ASSERTED, CALLS_RISE, explainsCalls, listedTouches, paragraphsOf, rowsOf, testShapeLine, testShapeRefusal, touchesOf, type ListedTouch, type ShapeRow } from "./test-shape-gate";

/**
 * Rule 5.7's guard at a Verify ask (AFK-11532): the list's rows, the calls
 * a file asserts as the list counts them, what explains a rise, and the
 * words the refusal and the brief give.
 */

const LIST = [
  "The list's opening, with `a.ts` named in prose.",
  "",
  "| File | Minutes a landing | What breaks | Home |",
  "|---|---|---|---|",
  "| `src/a.test.ts` | 0.071 | calls (2) | *when touched* |",
  "| `src/app/api/todos/[id]/route.test.ts` | under 0.001 | edge (store); calls (1) | AFK-1 |",
].join("\n");

describe("the list's rows", () => {
  it("reads each table row by its backticked path, and no other line", () => {
    const rows = rowsOf(LIST);
    expect([...rows.keys()]).toEqual(["src/a.test.ts", "src/app/api/todos/[id]/route.test.ts"]);
    expect(rows.get("src/app/api/todos/[id]/route.test.ts")).toEqual({ path: "src/app/api/todos/[id]/route.test.ts", minutes: "under 0.001", breaks: "edge (store); calls (1)", home: "AFK-1" });
  });
});

describe("the calls a file asserts", () => {
  it("counts every form the list counts, by occurrence, `not.` forms and Jest's aliases among them", () => {
    const source = [
      "expect(f).toHaveBeenCalled();",
      "expect(f).not.toHaveBeenCalledWith(1);",
      "expect(f).toHaveBeenLastCalledWith(2); expect(f).toHaveBeenNthCalledWith(1, 3);",
      "expect(f).toHaveBeenCalledTimes(2); expect(f).toHaveBeenCalledOnce();",
      "expect(f).toBeCalledWith(4); expect(f).lastCalledWith(5);",
      "expect(f).toHaveReturned(); expect(f).toHaveLastReturnedWith(6);",
      "const [args] = f.mock.calls; f.mock.results[0]; f.mock.lastCall;",
      "// f.mock.instances counts nothing",
    ].join("\n");
    expect(assertedCalls(source)).toBe(13);
    expect(assertedCalls("expect(row).toEqual({ called: 1 });")).toBe(0);
  });
});

describe("what explains a rise", () => {
  it("takes one paragraph or list item that names the whole path and the words, never a path inside a longer one", () => {
    const msg = `The a test reads b\n\nThe calls asserted in src/a.test.ts are the requests b sends, outcomes at the edge.`;
    expect(explainsCalls(msg, "src/a.test.ts")).toBe(true);
    expect(explainsCalls(msg, "a.test.ts")).toBe(false);
    expect(explainsCalls("src/a.test.ts changes.\n\nThe calls asserted are outcomes.", "src/a.test.ts")).toBe(false);
  });

  it("holds a list of paths to the item that says why, so one explained file explains no other", () => {
    const msg = ["Files:", "- src/b.test.ts gains a case", `- src/a.test.ts: its ${CALLS_ASSERTED} rise by one, the push it sends`].join("\n");
    expect(paragraphsOf(msg)).toEqual(["Files:", "- src/b.test.ts gains a case", `- src/a.test.ts: its ${CALLS_ASSERTED} rise by one, the push it sends`]);
    expect(explainsCalls(msg, "src/a.test.ts")).toBe(true);
    expect(explainsCalls(msg, "src/b.test.ts")).toBe(false);
  });
});

describe("what a Do is told to write is what explains a rise (AFK-11802)", () => {
  const touch: ListedTouch = { row: { path: "src/a.test.ts", minutes: "0.071", breaks: "calls (2)", home: "*when touched*" }, headPath: "src/a.test.ts", base: 2, head: 3 };

  it("says one paragraph or list item in the refusal and in the words wait_for and the Landing lines carry", () => {
    expect(testShapeRefusal([touch])).toContain(`say so in a commit message: one paragraph or list item naming the file's whole path and the words "${CALLS_ASSERTED}"`);
    expect(CALLS_RISE).toContain(`unless one paragraph or list item of a commit message on the branch names the file's whole path and "${CALLS_ASSERTED}"`);
  });

  it("takes a list item naming the path and the words, and never a lead line over a list of paths", () => {
    const lead = [`The ${CALLS_ASSERTED} rise in these files, each the push it sends, an outcome at the edge:`, "- src/a.test.ts", "- src/b.test.ts"].join("\n");
    expect(explainsCalls(lead, "src/a.test.ts")).toBe(false);
    expect(explainsCalls(lead, "src/b.test.ts")).toBe(false);
    expect(testShapeRefusal(touchesOf(new Map([[touch.row.path, touch.row]]), [touch.row.path], new Map([[touch.row.path, touch]]), [{ sha: "abc1234", message: `The a test reads b\n\n${lead}` }]))).not.toBeNull();

    const item = ["Files:", `- src/a.test.ts: its ${CALLS_ASSERTED} rise by one, the push it sends`, "- src/b.test.ts gains a case"].join("\n");
    expect(explainsCalls(item, "src/a.test.ts")).toBe(true);
    expect(testShapeRefusal(touchesOf(new Map([[touch.row.path, touch.row]]), [touch.row.path], new Map([[touch.row.path, touch]]), [{ sha: "abc1234", message: `The a test reads b\n\n${item}` }]))).toBeNull();
  });
});

describe("the refusal and the brief's line", () => {
  const row: ShapeRow = { path: "src/a.test.ts", minutes: "0.071", breaks: "calls (2)", home: "*when touched*" };
  const rows = new Map([[row.path, row]]);

  it("refuses a rise no message explains, naming the file, its row and both counts, and what to write", () => {
    const touches = touchesOf(rows, ["src/a.test.ts", "src/b.ts"], new Map([["src/a.test.ts", { headPath: "src/a.test.ts", base: 2, head: 3 }]]), [{ sha: "abc1234", message: "The a test reads b" }]);
    const refused = testShapeRefusal(touches)!;
    expect(refused).toContain('- `src/a.test.ts`, whose row reads "calls (2)" (home "*when touched*", 0.071 minutes a landing), asserts 2 calls at the merge base and 3 at the head.');
    expect(refused).toContain(`one paragraph or list item naming the file's whole path and the words "${CALLS_ASSERTED}", with why`);
    expect(refused).toContain("No Verify was asked for.");
  });

  it("refuses nothing where a commit explains the rise or the count doesn't rise, and the brief names the row and the commit either way", () => {
    const counts = new Map([["src/a.test.ts", { headPath: "src/c.test.ts", base: 2, head: 3 }]]);
    const explained = touchesOf(rows, ["src/a.test.ts"], counts, [{ sha: "def5678", message: `The a test moves\n\nsrc/c.test.ts: ${CALLS_ASSERTED} 2 to 3, the push c sends.` }]);
    expect(testShapeRefusal(explained)).toBeNull();
    expect(testShapeLine(explained)).toContain("`src/a.test.ts` (`src/c.test.ts` at the head), whose row reads \"calls (2)\"");
    expect(testShapeLine(explained)).toContain("a rise commit def5678 explains as the Do's claim");

    const level = touchesOf(rows, ["src/a.test.ts"], new Map([["src/a.test.ts", { headPath: "src/a.test.ts", base: 2, head: 2 }]]), []);
    expect(testShapeRefusal(level)).toBeNull();
    expect(testShapeLine(level)).toContain("asserts 2 calls at the merge base and 2 at the head.");
    expect(testShapeLine([])).toBeNull();
  });
});

describe("the counts read from git", () => {
  it("counts each listed file at the merge base and at the head, following a rename, a deleted file at nought", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-test-shape-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...args], { cwd: dir, encoding: "utf8" }).trim();
    const call = "expect(f).toHaveBeenCalled();\n";
    writeFileSync(path.join(dir, "a.test.ts"), `${call}// a's own long body that a rename keeps\n`.repeat(4));
    writeFileSync(path.join(dir, "gone.test.ts"), call);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");
    const base = git("rev-parse", "HEAD");
    git("mv", "a.test.ts", "moved.test.ts");
    git("rm", "-q", "gone.test.ts");
    git("commit", "-qm", "The a test moves");
    const head = git("rev-parse", "HEAD");
    const list = "| `a.test.ts` | 0.1 | calls (4) | *when touched* |\n| `gone.test.ts` | 0.1 | calls (1) | *when touched* |\n";
    const touches = await listedTouches(dir, { base, head }, ["a.test.ts", "moved.test.ts", "gone.test.ts"], list);
    expect(touches.map((t) => ({ path: t.row.path, headPath: t.headPath, base: t.base, head: t.head }))).toEqual([
      { path: "a.test.ts", headPath: "moved.test.ts", base: 4, head: 4 },
      { path: "gone.test.ts", headPath: null, base: 1, head: 0 },
    ]);
  });
});
