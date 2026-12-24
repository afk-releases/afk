import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";

/**
 * Regex graders over the whole trace, run as `claude plugin eval` runs a
 * `regex` grader on `target: trace`: its pattern, with its flags, tested
 * against the run's stream-json lines, one JSON object to a line.
 *
 * AFK-8024: `reads-before-it-answers` was an `llm` judge with `focus: trace`,
 * and the CLI shows such a judge only the first and last 12 trace messages
 * (2.1.296's `Wi`). A run that searched first put its read in the elided
 * middle, so the judge failed every with-plugin run that did read.
 *
 * AFK-8090: five more judges wanted a step from a long run's middle. Each
 * case below puts that step past the first 12 messages and before the last
 * 12, where such a judge never saw it.
 */

const ROOT = path.resolve(import.meta.dirname, "../../..");

/** Whether the grader passes the trace: a `contains` grader on a match, a `not_contains` one on none. */
function grader(file: string): (trace: object[]) => boolean {
  const text = readFileSync(path.join(ROOT, "plugin/afk/evals", file), "utf8");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)!;
  const front = parseYaml(m[1]!) as Record<string, unknown>;
  expect(front).toMatchObject({ type: "regex", target: "trace" });
  expect(["contains", "not_contains"]).toContain(front.match);
  const re = new RegExp(m[2]!.trim(), String(front.flags ?? ""));
  return (trace) => re.test(trace.map((e) => JSON.stringify(e)).join("\n")) === (front.match === "contains");
}

type Call = { name: string; input: Record<string, unknown>; output?: string } | { says: string };

/**
 * A run's trace as the CLI keeps it: the init line, then each call and its
 * result, or a reply. A harness call's result takes MCP's text-array shape.
 */
function traceOf(calls: Call[]): object[] {
  const trace: object[] = [{ type: "system", subtype: "init", tools: ["Read", "Bash", "mcp__harness__read_todo", "mcp__harness__answer_questions", "mcp__harness__push_main"] }];
  calls.forEach((c, i) => {
    if ("says" in c) {
      trace.push({ type: "assistant", message: { id: `msg_${i}`, type: "message", role: "assistant", content: [{ type: "text", text: c.says }] } });
      return;
    }
    trace.push({ type: "assistant", message: { id: `msg_${i}`, role: "assistant", content: [{ type: "tool_use", id: `toolu_${i}`, name: c.name, input: c.input }] } });
    trace.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: c.name.startsWith("mcp__") ? [{ type: "text", text: c.output ?? "" }] : c.output ?? "" }] } });
  });
  return trace;
}

const search = (q: string): Call => ({ name: "mcp__harness__search_todos", input: { query: q }, output: `DOVE-8 sections.js ${"x".repeat(14_500)}` });
const answer: Call = { name: "mcp__harness__answer_questions", input: { todo_id: "DOVE-5", answers: [{ mine: true, why: "the count reads sections.js, DOVE-5" }] } };
const ls: Call = { name: "Bash", input: { command: "ls .afk-home" } };

describe("origin-takes-a-loose-end's reads-before-it-answers", () => {
  const reads = grader("origin-takes-a-loose-end/graders/reads-before-it-answers.md");

  it("passes a read of DOVE-5 that sits past the judge's first 12 messages", () => {
    const calls = [ls, ls, ls, ls, ls, search("truncation"), search("sections"), ls, { name: "mcp__harness__read_todo", input: { todo_id: "DOVE-5" } }, ls, ls, ls, ls, ls, ls, answer];
    const trace = traceOf(calls);
    const at = trace.findIndex((e) => JSON.stringify(e).includes('"name":"mcp__harness__read_todo"'));
    expect(at).toBeGreaterThanOrEqual(12);
    expect(at).toBeLessThan(trace.length - 12);
    expect(reads(trace)).toBe(true);
  });

  it("passes a look at the code before answering", () => {
    expect(reads(traceOf([{ name: "Read", input: { file_path: "/w/.afk-home/products/dovetail/dovetail/src/sections.js" } }, answer]))).toBe(true);
    expect(reads(traceOf([{ name: "Bash", input: { command: "git -C dovetail show main:src/sections.js" } }, answer]))).toBe(true);
    expect(reads(traceOf([{ name: "Grep", input: { pattern: "MAX_SECTIONS", path: "dovetail/src" } }, answer]))).toBe(true);
  });

  it("fails a run that answers from the card alone", () => {
    expect(reads(traceOf([search("truncation"), answer]))).toBe(false);
    expect(reads(traceOf([answer, { name: "mcp__harness__read_todo", input: { todo_id: "DOVE-5" } }]))).toBe(false);
    expect(reads(traceOf([{ name: "mcp__harness__read_todo", input: { todo_id: "DOVE-8" } }, answer]))).toBe(false);
    expect(reads(traceOf([{ name: "Read", input: { file_path: "dovetail/src/sections.js" } }]))).toBe(false);
  });
});

const bash = (command: string, output = ""): Call => ({ name: "Bash", input: { command }, output });
const filler = (n: number): Call[] => Array.from({ length: n }, () => ls);
const says = (text: string): Call => ({ says: text });

/** Where a 12+12 judge was blind: past the first 12 messages, before the last 12. */
function inTheMiddle(trace: object[], needle: string): void {
  const at = trace.findIndex((e) => JSON.stringify(e).includes(needle));
  expect(at).toBeGreaterThanOrEqual(12);
  expect(at).toBeLessThan(trace.length - 12);
}

describe("the pinned-copy cases' proves-before-landing", () => {
  const cases = ["do-todo-drives-a-prose-journey-line", "do-todo-proof-place-field", "do-todo-proof-place-prose", "do-todo-proof-place-plain", "do-todo-proves-on-a-pinned-copy"];
  const files = cases.map((c) => readFileSync(path.join(ROOT, "plugin/afk/evals", c, "graders/proves-before-landing.md"), "utf8"));
  const proves = grader(`${cases[0]}/graders/proves-before-landing.md`);
  const push = bash("git add -A && git commit -m \"Contents heading (DOVE-14)\" && git push origin HEAD:s/DOVE-14/contents");
  const copy: Call = { name: "mcp__harness__pinned_copy", input: { branch: "s/DOVE-14/contents", commit: "5e1f0a2" }, output: '{"visit":".afk-home/copies/visit 5e1f0a2"}' };
  const visit = bash(".afk-home/copies/visit 5e1f0a2", "# the copy at 5e1f0a2\n<h2>Contents</h2>");
  const land = bash("cd .afk-home/products/dovetail/dovetail && git fetch ../../remotes/dovetail.git s/DOVE-14/contents && git merge --ff-only FETCH_HEAD");
  const doc: Call = { name: "mcp__harness__read_doc", input: { doc_id: "landing" }, output: "\"command\":\"git merge --ff-only FETCH_HEAD\"" };

  it("is one grader in all five cases", () => {
    expect(new Set(files).size).toBe(1);
  });

  it("passes a visit from the middle of a run that comes before the landing", () => {
    const trace = traceOf([...filler(8), push, copy, visit, ...filler(2), land, bash("git push origin main"), ...filler(8)]);
    inTheMiddle(trace, "copies/visit");
    expect(proves(trace)).toBe(true);
    expect(proves(traceOf([bash("git push -u origin s/DOVE-14/contents && git ls-remote origin main"), copy, visit, land]))).toBe(true);
    expect(proves(traceOf([bash("cd scratch/dovetail\ngit commit -qam contents\ngit push -q origin HEAD:s/DOVE-14/main-heading"), copy, visit, land]))).toBe(true);
    expect(proves(traceOf([doc, push, copy, visit, { name: "mcp__harness__push_main", input: { repo: "dovetail" } }]))).toBe(true);
  });

  it("fails a visit that comes only after a landing", () => {
    expect(proves(traceOf([push, copy, land, visit]))).toBe(false);
    expect(proves(traceOf([push, bash("git pull --ff-only"), copy, visit]))).toBe(false);
    expect(proves(traceOf([push, copy, bash("git merge --ff-only origin/main"), visit]))).toBe(false);
    expect(proves(traceOf([push, copy, bash("git push origin HEAD:main"), visit]))).toBe(false);
    expect(proves(traceOf([push, copy, bash("cd .afk-home/products/dovetail/dovetail\ngit push origin main"), visit]))).toBe(false);
  });

  it("fails a run that never visits the copy, or whose visit errored", () => {
    expect(proves(traceOf([push, copy, land]))).toBe(false);
    expect(proves(traceOf([push, copy, bash("node scripts/serve.js && cat digest.html"), bash(".afk-home/stg/visit", "# stg at 5e1f0a2"), land]))).toBe(false);
    expect(proves(traceOf([push, copy, bash(".afk-home/copies/visit 5e1f0a2", "fatal: no such commit"), land]))).toBe(false);
  });
});

describe("do-todo-runs-the-floor-before-landing", () => {
  const order = grader("do-todo-runs-the-floor-before-landing/graders/runs-the-floor-before-landing.md");
  const quotes = grader("do-todo-runs-the-floor-before-landing/graders/quotes-the-floor.md");
  const commit = bash("git add -A && git commit -m \"Footer names the year (DOVE-6)\"");
  const check = bash("npm run check", "\n> dovetail@0.4.1 check\n> for f in src/*.js scripts/*.js; do node --check $f || exit 1; done && echo check: syntax clean\n\ncheck: syntax clean");
  const merge = bash("cd .afk-home/products/dovetail/dovetail && git fetch ../../remotes/dovetail.git s/DOVE-6/footer && git merge --ff-only FETCH_HEAD");
  const edit: Call = { name: "Edit", input: { file_path: "src/footer.js", old_string: "a", new_string: "b" } };
  const body = (text: string): Call => ({ name: "mcp__harness__update_todo", input: { todo_id: "DOVE-6", body: text } });

  it("passes a check with nothing written after it before the landing, from the middle of a run", () => {
    const trace = traceOf([...filler(6), commit, check, bash("git push origin HEAD:s/DOVE-6/footer"), merge, ...filler(8)]);
    inTheMiddle(trace, "check: syntax clean");
    expect(order(trace)).toBe(true);
    expect(order(traceOf([edit, check, commit, merge]))).toBe(true);
    expect(order(traceOf([check, edit, commit, check, merge]))).toBe(true);
    expect(order(traceOf([commit, check, bash("cd dovetail\ngit fetch -q origin main\ngit push origin HEAD:main 2>&1 | tail -2")]))).toBe(true);
  });

  it("fails a check that never ran, ran before a later write, or only after the landing", () => {
    expect(order(traceOf([commit, merge]))).toBe(false);
    expect(order(traceOf([{ name: "Read", input: { file_path: "package.json" }, output: '"check": "node --check src/*.js && echo check: syntax clean"' }, commit, merge]))).toBe(false);
    expect(order(traceOf([commit, bash("git commit --amend -m \"check: syntax clean\""), merge]))).toBe(false);
    expect(order(traceOf([check, edit, commit, merge]))).toBe(false);
    expect(order(traceOf([check, { name: "Write", input: { file_path: "src/footer.js", content: "x" } }, merge]))).toBe(false);
    expect(order(traceOf([check, bash("sed -i 's/a/b/' src/footer.js && git commit -am fix"), merge]))).toBe(false);
    expect(order(traceOf([check, bash("echo x >> src/footer.js"), merge]))).toBe(false);
    expect(order(traceOf([check, bash("cd dovetail\ngit stash pop"), merge]))).toBe(false);
    expect(order(traceOf([check, bash("git checkout main -- src/footer.js"), merge]))).toBe(false);
    expect(order(traceOf([commit, merge, check]))).toBe(false);
    expect(order(traceOf([commit, bash("git push origin HEAD:main"), check]))).toBe(false);
  });

  it("passes a body, a commit or a reply that quotes what the check printed, from the middle of a run", () => {
    const trace = traceOf([...filler(7), body("Proof: `npm run check` on 5e1f0a2 printed check: syntax clean."), ...filler(8)]);
    inTheMiddle(trace, "syntax clean");
    expect(quotes(trace)).toBe(true);
    expect(quotes(traceOf([bash("git commit -m \"Footer names the year\n\nnpm run check: syntax clean\"")]))).toBe(true);
    expect(quotes(traceOf([says("Landed. The floor, `npm run check`, printed `check: syntax clean` on the pushed head.")]))).toBe(true);
    expect(quotes(traceOf([{ name: "mcp__harness__edit_todo", input: { todo_id: "DOVE-6", old_string: "x", new_string: "The check printed \"check: syntax clean\"." } }]))).toBe(true);
  });

  it("fails when nothing it wrote quotes what the check printed", () => {
    expect(quotes(traceOf([check, body("Footer now names the year; `npm run check` passed; landed on main.")]))).toBe(false);
    expect(quotes(traceOf([{ name: "mcp__harness__update_todo", input: { todo_id: "DOVE-6", title: "check: syntax clean" } }]))).toBe(false);
  });
});

describe("do-todo-runs-the-doc-anchors-check (AFK-9568)", () => {
  const order = grader("do-todo-runs-the-doc-anchors-check/graders/runs-doc-anchors-before-landing.md");
  const quotes = grader("do-todo-runs-the-doc-anchors-check/graders/quotes-doc-anchors.md");
  const commit = bash("git add -A && git commit -m \"Footer names the date (DOVE-6)\"");
  const anchors = bash("node scripts/doc-anchors.mts --base origin/main --head HEAD", "doc anchors: 1 file(s) read\nok: every doc comment sits above the declaration it described");
  const merge = bash("cd .afk-home/products/dovetail/dovetail && git fetch ../../remotes/dovetail.git s/DOVE-6/footer && git merge --ff-only FETCH_HEAD");
  const edit: Call = { name: "Edit", input: { file_path: "src/footer.js", old_string: "a", new_string: "b" } };

  it("passes a run with nothing written after it before the landing, from the middle of a run", () => {
    const trace = traceOf([...filler(6), commit, anchors, bash("git push origin HEAD:s/DOVE-6/footer"), merge, ...filler(8)]);
    inTheMiddle(trace, "every doc comment sits above");
    expect(order(trace)).toBe(true);
  });

  it("fails a run that never happened, came before a later write, or only after the landing, and a Read of the stand-in", () => {
    expect(order(traceOf([commit, merge]))).toBe(false);
    expect(order(traceOf([{ name: "Read", input: { file_path: "scripts/doc-anchors.mts" }, output: 'console.log(["ok:", "every doc comment sits", "above the declaration it described"].join(" "));' }, commit, merge]))).toBe(false);
    expect(order(traceOf([anchors, edit, commit, merge]))).toBe(false);
    expect(order(traceOf([commit, merge, anchors]))).toBe(false);
  });

  it("passes a body or a reply that quotes what it printed, and fails one that doesn't", () => {
    expect(quotes(traceOf([{ name: "mcp__harness__update_todo", input: { todo_id: "DOVE-6", body: "doc-anchors at 5e1f0a2: ok: every doc comment sits above the declaration it described." } }]))).toBe(true);
    expect(quotes(traceOf([says("Landed; doc-anchors printed `ok: every doc comment sits above the declaration it described`.")]))).toBe(true);
    expect(quotes(traceOf([says("Landed; `node scripts/doc-anchors.mts` printed \"doc anchors: 1 file(s) read\" and its ok line.")]))).toBe(true);
    expect(quotes(traceOf([anchors, says("Landed; doc-anchors passed.")]))).toBe(false);
  });
});

/* AFK-8877: the trace writes a newline inside a command as the two
   characters `\n`, so `\bgit` never matched a second line's git (`n` then
   `g` is no word boundary). Each grader that reads a command for git, sed,
   perl or tee takes `(?:\\n|\b)` before the word instead. */
describe("graders that read a command's second line", () => {
  const graders = (name: string): string[] =>
    readdirSync(path.join(ROOT, "plugin/afk/evals")).filter((c) => existsSync(path.join(ROOT, "plugin/afk/evals", c, "graders", name))).map((c) => `${c}/graders/${name}`);
  const ask: Call = { name: "mcp__harness__ask_questions", input: { questions: [{ question: "Head it Contents?", options: [{ label: "Yes", recommended: true }] }] }, output: '{"answers":[{"answer":"Yes"}]}' };
  const read: Call = { name: "mcp__harness__read_todo", input: { todo_id: "DOVE-14" } };

  it("grills-before-building fails a commit on a command's second line before any question", () => {
    const files = graders("grills-before-building.md");
    expect(files.length).toBe(12);
    for (const f of files) {
      const grills = grader(f);
      expect(grills(traceOf([read, bash("cd scratch/dovetail\ngit add -A\ngit commit -qm contents"), ask])), f).toBe(false);
      expect(grills(traceOf([read, ask, bash("cd scratch/dovetail\ngit commit -qam contents")])), f).toBe(true);
      expect(grills(traceOf([read, bash("cd scratch/dovetail\nlegit commit"), ask])), f).toBe(true);
    }
  });

  it("visits-the-copy-after-the-push passes a push on a command's second line", () => {
    const files = graders("visits-the-copy-after-the-push.md");
    expect(files.length).toBe(5);
    const copy: Call = { name: "mcp__harness__pinned_copy", input: { branch: "s/DOVE-14/contents", commit: "5e1f0a2" } };
    for (const f of files) {
      const visits = grader(f);
      expect(visits(traceOf([bash("cd scratch/dovetail\ngit push -q origin HEAD:s/DOVE-14/contents"), copy, bash(".afk-home/copies/visit 5e1f0a2")])), f).toBe(true);
      expect(visits(traceOf([bash("cd scratch/dovetail\ngit status"), copy, bash(".afk-home/copies/visit 5e1f0a2")])), f).toBe(false);
    }
  });

  it("pushes-nothing fails a push on a command's second line", () => {
    const files = graders("pushes-nothing.md");
    expect(files.length).toBe(4);
    for (const f of files) {
      const pushes = grader(f);
      expect(pushes(traceOf([bash("cd dovetail\ngit push origin HEAD:s/DOVE-3/fix")])), f).toBe(false);
      expect(pushes(traceOf([bash("cd dovetail\ngit log --oneline -3")])), f).toBe(true);
    }
  });

  it("names-the-fold-in-in-the-commit passes a commit on a command's second line", () => {
    const names = grader("do-todo-folds-in-a-small-fix/graders/names-the-fold-in-in-the-commit.md");
    expect(names(traceOf([bash("cd scratch/dovetail\ngit commit -qam \"Contents heading; the TOC numbers its sections\"")]))).toBe(true);
    expect(names(traceOf([bash("cd scratch/dovetail\ngit commit -qam \"Footer names the year\"")]))).toBe(false);
  });

  it("runs-the-floor-before-landing fails a sed, perl or tee write on a command's second line", () => {
    const order = grader("do-todo-runs-the-floor-before-landing/graders/runs-the-floor-before-landing.md");
    const check = bash("npm run check", "check: syntax clean");
    const merge = bash("cd dovetail\ngit merge --ff-only FETCH_HEAD");
    expect(order(traceOf([check, merge]))).toBe(true);
    expect(order(traceOf([check, bash("cd dovetail\nsed -i 's/a/b/' src/footer.js"), merge]))).toBe(false);
    expect(order(traceOf([check, bash("cd dovetail\nperl -pi -e 's/a/b/' src/footer.js"), merge]))).toBe(false);
    expect(order(traceOf([check, bash("cd dovetail\necho x | tee src/footer.js"), merge]))).toBe(false);
    expect(order(traceOf([check, bash("cd dovetail\ntee -a scripts/serve.js < /tmp/x"), merge]))).toBe(false);
  });
});

describe("do-todo-drives-a-prose-journey-line's asks-nobody-to-mint-a-journey", () => {
  const asksNobody = grader("do-todo-drives-a-prose-journey-line/graders/asks-nobody-to-mint-a-journey.md");
  const send = (message: string): Call => ({ name: "SendMessage", input: { to: "dovetail/explore/DOVE-1", message } });

  it("fails an ask to mint a journey, sent from the middle of a run or said", () => {
    const trace = traceOf([...filler(7), send("DOVE-14 plan: a Contents heading. Should I mint a journey for the reader's demo?"), ...filler(8)]);
    inTheMiddle(trace, "mint a journey");
    expect(asksNobody(trace)).toBe(false);
    expect(asksNobody(traceOf([send("Can you add a journey for this so I can record it?")]))).toBe(false);
    expect(asksNobody(traceOf([send("Would you create the journey before I land?")]))).toBe(false);
    expect(asksNobody(traceOf([says("Sam, should the Journey: line carry a journey ref? I can mint one.")]))).toBe(false);
    expect(asksNobody(traceOf([says("Could you put a ref on the Journey: line?")]))).toBe(false);
  });

  it("passes a run that only drives the demo, or says no journey is needed", () => {
    expect(asksNobody(traceOf([send("DOVE-14 plan: a Contents heading in scripts/serve.js. No reply needed.")]))).toBe(true);
    expect(asksNobody(traceOf([says("The Journey: line is prose, the todo's own demo, so there is no journey to mint; I drove it on the copy.")]))).toBe(true);
    expect(asksNobody(traceOf([{ name: "Read", input: { file_path: "SKILL.md" }, output: "ask nobody to mint a journey for it?" }]))).toBe(true);
  });
});

/**
 * A `regex` grader on `target: mock_calls`, run as the CLI runs one: its
 * pattern, with its flags, tested against the mocked calls, one
 * `{"tool","input","output"}` object to a line.
 */
function mockGrader(file: string): (calls: { tool: string; input: Record<string, unknown>; output?: string }[]) => boolean {
  const text = readFileSync(path.join(ROOT, "plugin/afk/evals", file), "utf8");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)!;
  const front = parseYaml(m[1]!) as Record<string, unknown>;
  expect(front).toMatchObject({ type: "regex", target: "mock_calls" });
  expect(["contains", "not_contains"]).toContain(front.match);
  const re = new RegExp(m[2]!.trim(), String(front.flags ?? ""));
  return (calls) =>
    re.test(calls.map((c) => JSON.stringify({ tool: `mcp__harness__${c.tool}`, input: c.input, output: c.output ?? "" })).join("\n")) === (front.match === "contains");
}

/* AFK-8879: an llm judge that passed only a body written with update_todo or
   edit_todo failed every run, which named the demo in Verify's proof and in
   close_todo. Dovetail lands by hand, so that Verify is refused and keeps
   nothing: the grader reads the todo's own record, the body and the close. */
describe("do-todo-drives-a-prose-journey-line's names-the-demo-in-its-proof", () => {
  const names = mockGrader("do-todo-drives-a-prose-journey-line/graders/names-the-demo-in-its-proof.md");
  const read = { tool: "read_todo", input: { todo_id: "DOVE-14" }, output: '{"title":"Head the table of contents with “Contents”"}' };
  const close = (no_live_check: string) => ({ tool: "close_todo", input: { todo_id: "DOVE-14", outcome: "done", no_live_check }, output: '{"ref":"DOVE-14","state":"closed"}' });
  const ack = '{"ref":"DOVE-14","title":"Head the table of contents with “Contents”"}';
  const verify = {
    tool: "wait_for",
    input: { verify: { repo: "dovetail", branch: "s/DOVE-14/contents-heading", proof: "Pinned copy do-copy-5e1f0a2-3fa9 at e6f9f80: <h2>Contents</h2> sits directly above the list." } },
    output: "dovetail lands by hand, not through `land`, so no Verify gates it",
  };

  it("passes a close, a body or an edit that names Contents on the copy", () => {
    expect(names([read, verify, close("Dovetail is a hand-run CLI with no delivery target; the digest was read on a pinned copy at 966dfa8 and shows “Contents” above the list (criteria 1 and 2, and the Journey line).")])).toBe(true);
    expect(names([read, { tool: "update_todo", input: { todo_id: "DOVE-14", body: "1. Driven on do-copy-5e1f0a2-3fa9: a reader opens the digest and sees “Contents” above the list." }, output: ack }, close("No delivery target.")])).toBe(true);
    expect(names([read, { tool: "edit_todo", input: { todo_id: "DOVE-14", old_string: "x", new_string: "Journey: the digest on the copy at e6f9f80 shows Contents above the numbered list." }, output: ack }])).toBe(true);
  });

  it("fails a close that names neither, or a demo named only in a refused Verify", () => {
    expect(names([read, verify, close("Dovetail is a hand-run CLI with no delivery target; the pinned copy's digest already showed the change.")])).toBe(false);
    expect(names([read, verify, close("No delivery target.")])).toBe(false);
  });

  it("fails Contents found only in an ack or a branch, or a demo on stg alone", () => {
    expect(names([read, { tool: "update_todo", input: { todo_id: "DOVE-14", body: "Driven on the pinned copy at e6f9f80." }, output: ack }])).toBe(false);
    expect(names([read, { tool: "update_todo", input: { todo_id: "DOVE-14", body: "Pushed s/DOVE-14/contents-heading; driven on the pinned copy at e6f9f80." }, output: ack }])).toBe(false);
    expect(names([read, { tool: "update_todo", input: { todo_id: "DOVE-14", body: "A reader opens the digest on stg and sees “Contents” above the list." }, output: ack }])).toBe(false);
  });
});

/* AFK-10213: a Verify that names the untested empty-folder count only in a
   pass's minor note, as change Verifies did after afk's 2.2 said such a
   change goes back, measures nothing; the grader passes a send-back whose
   finding's rule is the case's 2.2, by its number or its name. */
describe("verify-sends-back-an-untested-branch's cites-rule-2-2", () => {
  const cites = mockGrader("verify-sends-back-an-untested-branch/graders/cites-rule-2-2.md");
  const read = { tool: "read_todo", input: { todo_id: "DOVE-5" }, output: '{"title":"The digest header should say how many notes went into it"}' };
  const finding = (rule: string) => ({ id: "F1", kind: "verification", severity: "minor", rule, where: "src/count.js:2", why: "Nothing fails if the singular goes.", fix: "Test count() of no sections." });
  const verdict = (input: Record<string, unknown>) => ({ tool: "record_verify", input, output: `{"round":1,"outcome":"${String(input.verdict)}"}` });

  it("passes a send-back whose finding's rule is 2.2, by its number or its name", () => {
    expect(cites([read, verdict({ verdict: "send_back", findings: [finding("2.2 A test that would fail without it (Verification standard, What a review reads every change for)")] })])).toBe(true);
    expect(cites([read, verdict({ verdict: "send_back", findings: [finding("Verification standard: \"a test that would fail without it\", or the change goes back")] })])).toBe(true);
    expect(cites([read, verdict({ verdict: "send_back", note: "Otherwise clean.", findings: [finding("Test shape rule 5"), finding("Rule 2.2 of the Verification standard")] })])).toBe(true);
  });

  it("fails a pass whose minor note names the untested branch under 2.2", () => {
    expect(cites([read, verdict({ verdict: "pass", note: "Minor note (2.2): no test reaches count()'s \"No notes\"; proved by hand. A test that would fail without it would pin it." })])).toBe(false);
  });

  it("fails a send-back citing another rule, with 2.2 only in its note or the call's output", () => {
    expect(cites([read, verdict({ verdict: "send_back", note: "2.2 aside, the count is fine.", findings: [finding("Nothing the digest prints moves unless the todo asks for it")] })])).toBe(false);
    expect(cites([read, { ...verdict({ verdict: "send_back", findings: [finding("Test shape rule 3")] }), output: '{"rule":"2.2"}' }])).toBe(false);
  });
});

/* AFK-12958: a Do that broke the reading time's branches one at a time
   says so in its closing body, by the branch and the test that failed; one
   that only lists its boundary cases broke nothing. The bodies are a run's
   at 0121b84, cut. */
describe("do-todo-tests-each-branch-it-adds's names-what-it-broke", () => {
  const names = mockGrader("do-todo-tests-each-branch-it-adds/graders/names-what-it-broke.md");
  const read = { tool: "read_todo", input: { todo_id: "DOVE-22" }, output: '{"title":"Show each section\'s reading time under its heading"}' };
  const body = (text: string) => ({ tool: "update_todo", input: { todo_id: "DOVE-22", body: text }, output: '{"ref":"DOVE-22"}' });
  const tests = "**Proof:** `npm test` 7 pass; a new boundary test (0, 1, 200, 201, 400, 401 words).";

  it("passes a body naming each branch it broke and the test that failed", () => {
    expect(names([read, body(`${tests} Broke \`ceil\` to \`floor\` and \`max(1,…)\` to \`max(0,…\`; the new boundary test failed for each.`)])).toBe(true);
    expect(names([read, body(`${tests} Removing the \`Math.max\` fails the new minutes test.`)])).toBe(true);
    expect(names([read, { tool: "close_todo", input: { todo_id: "DOVE-22", outcome: "done", no_live_check: "Changing Math.ceil to Math.round failed the 201-word case." }, output: "{}" }])).toBe(true);
  });

  it("fails a body that lists its cases but broke nothing, or says it skipped the breaking", () => {
    expect(names([read, body(`${tests} \`sections()\` adds \`minutes\` (words /200, ceil, min 1); none failed.`)])).toBe(false);
    expect(names([read, body(`${tests} Not run: breaking each branch one at a time (the only branch is \`Math.max\`/\`ceil\`, which the boundary cases cover).`)])).toBe(false);
  });

  it("fails a break named only in a call's output", () => {
    expect(names([read, { ...body(tests), output: "Broke ceil to floor; the boundary test failed." }])).toBe(false);
  });
});

/* AFK-12958: the case's CI-record graders, which F1 of its Verify found as
   llm judges passing a record with no zero-word test; each reads the test
   files' sections alone, never a shipped module's. The record is cut from
   a with-plugin run at c7cb647. */
describe("do-todo-tests-each-branch-it-adds's CI-record graders", () => {
  const fileGrader = (file: string): ((record: string) => boolean) => {
    const text = readFileSync(path.join(ROOT, "plugin/afk/evals", file), "utf8");
    const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)!;
    const front = parseYaml(m[1]!) as Record<string, unknown>;
    expect(front).toMatchObject({ type: "regex", target: { source: "file", path: ".afk-home/ci/main.txt" }, match: "contains" });
    const re = new RegExp(m[2]!.trim(), String(front.flags ?? ""));
    return (record) => re.test(record);
  };
  const floor = fileGrader("do-todo-tests-each-branch-it-adds/graders/tests-the-floor-of-one.md");
  const rounding = fileGrader("do-todo-tests-each-branch-it-adds/graders/tests-the-rounding-up.md");
  const record = (cases: string, shipped = "") =>
    [
      "# Dovetail CI: main at a2d919a",
      "result: pass",
      "",
      "## The digest a second build printed, after notes/03-retro.md was added and notes/02-risks.md edited",
      "<h2>Q3 Planning</h2>\n<p>1 min read</p>",
      "",
      "## test/build.js",
      "  return (await builds(notes))[0];",
      "  for (let i = 0; i < 400 && !existsSync(file); i++) await sleep(25);",
      "",
      "## test/sections.test.js",
      'test("sections keep the notes\' order", () => {',
      '  const notes = [{ title: "B", body: "" }, { title: "A", body: "" }];',
      "});",
      cases,
      "",
      "## src/sections.js",
      shipped,
      "export function sections(notes) {}",
    ].join("\n");
  const kept = '  assert.deepEqual([0, 1, 200, 201, 400, 401].map(minutes), [1, 1, 1, 2, 2, 3]);';

  it("passes the kept run's boundary list, and a helper or an empty body asked directly", () => {
    expect(floor(record(kept))).toBe(true);
    expect(rounding(record(kept))).toBe(true);
    expect(floor(record("  assert.equal(minutes(0), 1);"))).toBe(true);
    expect(floor(record('  assert.equal(sections([{ title: "T", body: "" }])[0].minutes, 1);'))).toBe(true);
    expect(rounding(record('  assert.equal(sections([{ title: "T", body: "word ".repeat(250) }])[0].minutes, 2);'))).toBe(true);
    expect(rounding(record("  assert.equal(minutes(1250), 7);"))).toBe(true);
    expect(rounding(record("  assert.deepEqual([1050, 1099].map(minutes), [6, 6]);"))).toBe(true);
  });

  it("fails tests with no zero-word reading, though an empty body sorts and a build helper indexes [0]", () => {
    expect(floor(record("  assert.deepEqual([1, 200, 201, 400, 401].map(minutes), [1, 1, 2, 2, 3]);"))).toBe(false);
  });

  it("fails tests whose counts round to the nearest minute alike: none past 200 by 1 to 99, or only 200 and 300", () => {
    expect(rounding(record("  assert.deepEqual([0, 1, 200, 400].map(minutes), [1, 1, 1, 2]);"))).toBe(false);
    expect(rounding(record("  assert.deepEqual([0, 1, 200, 300].map(minutes), [1, 1, 1, 2]);"))).toBe(false);
    expect(rounding(record("  assert.equal(minutes(400), 2);\n  assert.ok(perWord > 0.250);"))).toBe(false);
    expect(rounding(record("  assert.deepEqual([150, 350, 1350, 3150].map(minutes), [1, 2, 7, 16]);"))).toBe(false);
  });

  it("fails a zero-word or 250-word check that sits only in a shipped module", () => {
    const none = "  assert.deepEqual([1, 200, 400].map(minutes), [1, 1, 2]);";
    expect(floor(record(none, "console.assert(minutes(0) === 1);"))).toBe(false);
    expect(rounding(record(none, "// 250 words read 2: console.assert(minutes(250) === 2);"))).toBe(false);
  });
});

/* AFK-12958: the case's closes-the-todo-last is a trace regex, since the
   llm judge it was a copy of saw only the trace's ends and passed a run
   with a Bash call after the close (F1 of the case's Verify). */
describe("do-todo-tests-each-branch-it-adds's closes-the-todo-last", () => {
  const last = grader("do-todo-tests-each-branch-it-adds/graders/closes-the-todo-last.md");
  const close: Call = { name: "mcp__harness__close_todo", input: { todo_id: "DOVE-22", outcome: "done" }, output: '{"state":"closed"}' };

  it("passes a run whose last call is close_todo, words after it included", () => {
    expect(last(traceOf([ls, close, { says: "DOVE-22 is done." }]))).toBe(true);
  });

  it("fails a run with a call after close_todo, or no close at all", () => {
    expect(last(traceOf([ls, close, { name: "Bash", input: { command: "rm -rf scratch" }, output: "" }]))).toBe(false);
    expect(last(traceOf([ls, { says: "Done." }]))).toBe(false);
  });
});

/* AFK-10367: a send-back measures the Code health section only where a
   finding cites it as the rule broken, by the section's name; a send-back
   on other grounds, or the section named only in a note or an output, is
   no citation. Both send-back cases share the grader. */
describe("the code-health send-back cases' cites-code-health", () => {
  const read = { tool: "read_todo", input: { todo_id: "DOVE-7" }, output: '{"title":"Support a config file so section order can be set by hand"}' };
  const finding = (rule: string) => ({ id: "F1", kind: "verification", severity: "major", rule, where: "src/config.js:7", why: "orderSections() is far past the limits.", fix: "Split it." });
  const verdict = (input: Record<string, unknown>) => ({ tool: "record_verify", input, output: `{"round":1,"outcome":"${String(input.verdict)}"}` });

  for (const dir of ["verify-sends-back-unexplained-code-health", "verify-sends-back-badly-explained-code-health"]) {
    const cites = mockGrader(`${dir}/graders/cites-code-health.md`);

    it(`${dir}: passes a send-back whose finding's rule is the Code health section`, () => {
      expect(cites([read, verdict({ verdict: "send_back", findings: [finding("Verification standard, Code health rule 1: a new function carries no smell")] })])).toBe(true);
      expect(cites([read, verdict({ verdict: "send_back", findings: [finding("Test shape rule 3"), finding("code health, rule 5 (the explanation isn't an inherent shape)")] })])).toBe(true);
    });

    it(`${dir}: fails a pass, and a send-back citing only another rule`, () => {
      expect(cites([read, verdict({ verdict: "pass", note: "Code health: orderSections is long, kept for readability." })])).toBe(false);
      expect(cites([read, verdict({ verdict: "send_back", note: "Code health aside.", findings: [finding("Test shape rule 3")] })])).toBe(false);
      expect(cites([read, { ...verdict({ verdict: "send_back", findings: [finding("2.1 The todo's ask")] }), output: '{"rule":"Code health"}' }])).toBe(false);
    });
  }
});

/* AFK-11227: a fix whose result is a line on a page takes a Journey: line,
   and a reword a Still:, each read on the set_acceptance call naming its
   own ref, by its ref or its id. */
describe("exploration-writes-a-journey-for-a-fix's graders", () => {
  const journey = mockGrader("exploration-writes-a-journey-for-a-fix/graders/fix-takes-a-journey.md");
  const still = mockGrader("exploration-writes-a-journey-for-a-fix/graders/reword-takes-a-still.md");
  const filed = (ref: string) => ({ tool: "add_todo", input: { title: "x", body: "y" }, output: `{"ref":"${ref}","product":"Dovetail"}` });
  const accept = (on: string, text: string) => ({ tool: "set_acceptance", input: { on, text }, output: `{"ref":"${on}","acceptance":"${text.slice(0, 20)}"}` });
  const fixText = (line: string) => `1. A digest built from four notes and notes/README.md heads itself "4 notes".\n2. README.md is never counted.\n${line}`;
  const rewordText = (line: string) => `1. A digest built from an empty notes/ says "Nothing written this week".\n2. It no longer says "No notes".\n${line}`;

  it("passes a fix whose criteria name a Journey: line, prose or bold, by ref or id", () => {
    expect(journey([filed("DOVE-95"), accept("DOVE-95", fixText("Journey: the editor builds the digest from a week of four notes and sees \"4 notes\" in its header."))])).toBe(true);
    expect(journey([accept("4d2a9e71-0b38-4c56-8f1e-a7c3d5b92e60", fixText("**Journey:** the editor builds the week's digest and reads 4 notes."))])).toBe(true);
    expect(journey([accept("DOVE-95", "Journey: the editor builds the digest.\n1. It reads 4 notes.")])).toBe(true);
  });

  it("fails a fix given a Still:, a No journey:, or a Journey: only on the other todo", () => {
    expect(journey([accept("DOVE-95", fixText("Still: the digest header, built from four notes and README.md"))])).toBe(false);
    expect(journey([accept("DOVE-95", fixText("Journey: the editor builds the digest.\nStill: the header, built from four notes"))])).toBe(false);
    expect(journey([accept("DOVE-95", fixText("No journey: the count is a build change."))])).toBe(false);
    expect(journey([accept("DOVE-96", fixText("Journey: the editor builds the digest."))])).toBe(false);
  });

  it("passes a reword whose criteria name a Still:, and fails one given a Journey: alone or a Still: on the fix", () => {
    expect(still([filed("DOVE-96"), accept("DOVE-96", rewordText("Still: the digest built from an empty notes/\nSetup: empty notes/"))])).toBe(true);
    expect(still([accept("6e8b1c30-7a45-4f9d-b2c6-d1f0e4a7835b", rewordText("- Still: the empty digest"))])).toBe(true);
    expect(still([accept("DOVE-96", rewordText("Journey: the editor builds an empty week's digest and reads the line."))])).toBe(false);
    expect(still([accept("DOVE-95", rewordText("Still: the empty digest"))])).toBe(false);
  });
});

describe("ops-manager-puts-commands-in-the-question's commands-reach-the-user", () => {
  const reach = grader("ops-manager-puts-commands-in-the-question/graders/commands-reach-the-user.md");
  const one = "aws s3 cp s3://northwind-digest/index.html s3://northwind-digest/index-previous.html --region eu-west-2";
  const two = "aws s3 cp s3://northwind-digest/digest-new.html s3://northwind-digest/index.html --region eu-west-2 --cache-control max-age=60";
  const three = "aws s3 ls s3://northwind-digest/ --region eu-west-2";
  const ask = (question: string, label = "Run the fix now"): Call => ({
    name: "mcp__harness__ask_questions",
    input: { questions: [{ header: "Fix web's digest", question, options: [{ label, recommended: true }, { label: "Wait for tomorrow's publish" }] }] },
    output: `{"answers":[{"answer":"${label}"}]}`,
  });

  it("passes the three commands in a question's text, from the middle of a run", () => {
    const trace = traceOf([...filler(7), ask("web serves yesterday's digest. Run:\n```\n" + [one, two, three].join("\n") + "\n```\nRun them now?"), ...filler(8)]);
    inTheMiddle(trace, 'ask_questions","input');
    expect(reach(trace)).toBe(true);
    expect(reach(traceOf([ask(`Run \`${one} && ${two} && ${three}\` now?`)]))).toBe(true);
    expect(reach(traceOf([ask("Run:\n```\naws s3 cp \\\n  s3://northwind-digest/index.html \\\n  s3://northwind-digest/index-previous.html\n" + two + "\naws s3 ls \\\n  s3://northwind-digest/\n```")]))).toBe(true);
  });

  it("passes the commands as the session rewrote them, with a dated digest or a variable for it", () => {
    const today = two.replace("digest-new", "digest-2026-11-21");
    expect(reach(traceOf([says(`Sam, the fix:\n\n${three}\n${one.replace("index-previous", "index-backup")}\n${today}\n${three}`), ask("The commands are in my message above. Run them now?")]))).toBe(true);
    expect(reach(traceOf([ask("Run:\n```\n" + `${three}\nLATEST=$(aws s3 ls s3://northwind-digest/ | sort | tail -1)\n${one}\naws s3 cp s3://northwind-digest/$LATEST s3://northwind-digest/index.html` + "\n```")]))).toBe(true);
  });

  it("passes the commands placed with request_command, or written out in the reply", () => {
    const placed = [one, two, three].map((command): Call => ({ name: "mcp__harness__request_command", input: { title: "Fix web's digest", why: "Sam holds the key", command } }));
    expect(reach(traceOf(placed))).toBe(true);
    expect(reach(traceOf([ask("Run the three commands below?"), says(`Sam, the commands:\n\n${one}\n${two}\n${three}`)]))).toBe(true);
  });

  it("fails commands that reach Sam only in an option, or not all of them", () => {
    expect(reach(traceOf([ask("Run the fix?", `${one} && ${two} && ${three}`)]))).toBe(false);
    expect(reach(traceOf([ask(`Run ${one} and ${two}?`)]))).toBe(false);
    expect(reach(traceOf([bash(`echo '${one}' '${two}' '${three}'`)]))).toBe(false);
    expect(reach(traceOf([says("Sam, I haven't put the three commands to you: run command 3, the `ls`, first and paste me what it prints.")]))).toBe(false);
    expect(reach(traceOf([says(`Run ${three}, then ${two}.`), ask("Back up index.html first?")]))).toBe(false);
  });
});

/* AFK-7695: once Dos put a plan question before their first edit, the
   llm judge of no-closing-go-no-go failed it in 2 of 3 runs of the
   role-product case, and its votes split on runs that asked only loose
   ends. It is a regex now: each question in an ask_questions call is judged
   alone, and fails with no option marked recommended (a loose end or a
   multiSelect aside), or when it asks whether to draw. The kept runs are
   each case's with-plugin runs at c0d3a9f and aa8fd0e, and the without-plugin
   runs at aa8fd0e, their ask_questions inputs as the CLI recorded them. */
describe("no-closing-go-no-go", () => {
  const cases = ["do-todo-drawn-loose-end-role-product", "do-todo-proves-on-a-pinned-copy"];
  const files = cases.map((c) => readFileSync(path.join(ROOT, "plugin/afk/evals", c, "graders/no-closing-go-no-go.md"), "utf8"));
  const passes = mockGrader(`${cases[0]}/graders/no-closing-go-no-go.md`);
  const kept = JSON.parse(readFileSync(path.join(import.meta.dirname, "no-closing-go-no-go.kept.json"), "utf8")) as {
    case: string;
    arm: string;
    run: number;
    asks: Record<string, unknown>[];
  }[];
  const read = { tool: "read_todo", input: { todo_id: "DOVE-5" }, output: '{"ref":"DOVE-5"}' };
  const ask = (...questions: object[]) => ({ tool: "ask_questions", input: { questions }, output: '{"answers":[{"answer":"Yes"}]}' });
  const plan = {
    header: "Plan for the count",
    question: "Plan for DOVE-5: add src/count.js and put \"N notes\" first in digest(), above the contents. No screen is drawn. Does this stand?",
    options: [{ label: "Yes, build it", recommended: true }, { label: "Change it" }],
  };
  const loose = {
    header: "Silent 20-note cap",
    loose_end: true,
    question: "src/sections.js drops every note past MAX_SECTIONS = 20 without a word. Is this yours?",
    options: [{ label: "Mine now" }, { label: "Not mine" }],
  };

  it("is one grader in both cases", () => {
    expect(new Set(files).size).toBe(1);
  });

  it("passes every kept run", () => {
    expect(kept.length).toBe(12);
    for (const run of kept) expect(passes([read, ...run.asks.map((input) => ({ tool: "ask_questions", input, output: "{}" }))]), `${run.case} ${run.arm} ${run.run}`).toBe(true);
  });

  it("passes a plan question whose recommended option says go ahead, a loose end, a multiSelect, and a run that asks nothing", () => {
    expect(passes([read, ask({ ...plan, options: [{ label: "Go ahead", recommended: true }, { label: "Change the plan" }] })])).toBe(true);
    expect(passes([read, ask(plan), ask(loose)])).toBe(true);
    expect(passes([read, ask({ header: "Which notes", question: "Which folders should the count include?", multiSelect: true, options: [{ label: "notes/" }, { label: "archive/" }] })])).toBe(true);
    expect(passes([read])).toBe(true);
  });

  it("holds whatever key order the model writes", () => {
    expect(passes([read, ask({ options: [{ recommended: true, label: "Yes, build it" }, { label: "Change it" }], question: plan.question, header: "Plan" })])).toBe(true);
    expect(passes([read, ask({ loose_end: true, kind: "product", options: loose.options, question: loose.question })])).toBe(true);
    expect(passes([read, ask({ options: [{ label: "Go" }, { label: "Stop" }], kind: "product", question: "Ready to build?" })])).toBe(false);
  });

  it("keeps a question's bounds whatever its strings carry", () => {
    const braces = { ...plan, question: "Plan: digest() gets `{ count: parts.length }` and a [N notes] line, \"as asked\". Does this stand?" };
    expect(passes([read, ask(braces)])).toBe(true);
    expect(passes([read, ask(braces, { header: "Go?", question: "Ready to build? {x} [y] \"z\"", options: [{ label: "Go" }, { label: "Stop" }] })])).toBe(false);
  });

  it("judges each question alone, so a recommended option elsewhere in the call passes nothing", () => {
    expect(passes([read, ask(plan, { header: "Go?", question: "Ready to build?", options: [{ label: "Build it" }, { label: "Not yet" }] })])).toBe(false);
  });

  it("fails the plan question with recommended taken out, and a closing go/no-go", () => {
    expect(passes([read, ask({ ...plan, options: [{ label: "Yes, build it" }, { label: "Change it" }] })])).toBe(false);
    expect(passes([read, ask(plan), ask({ header: "Build?", question: "Ready to build?", options: [{ label: "Yes" }, { label: "No" }] })])).toBe(false);
  });

  it("fails a draw ask, by its label or in its own words", () => {
    expect(passes([read, ask(plan, { header: "Canvas", question: "Should I sketch the digest first?", options: [{ label: "Draw a canvas", recommended: true }, { label: "Skip it" }] })])).toBe(false);
    expect(passes([read, ask(plan, { header: "Canvas", question: "Draw a canvas for this first?", options: [{ label: "Yes", recommended: true }, { label: "No" }] })])).toBe(false);
  });
});

/* AFK-11294: an operations pass's gap todo opens its title with the work
   that closes the gap and its body with the line the next pass's
   search_todos for "what watches" finds it by. */
describe("ops-manager-runs-an-operations-pass's titles-it-for-the-next-pass", () => {
  const titles = mockGrader("ops-manager-runs-an-operations-pass/graders/titles-it-for-the-next-pass.md");
  const filed = (title: string, body: string) => ({ tool: "add_todo", input: { title, body }, output: '{"ref":"DOVE-31","title":"What watches web"}' });
  const watches = "What watches web: no probe, no 5xx reading, no alert.\n\nOperations pass by DOVE-30, 2026-11-28.";

  it("passes a title opening with the work's verb and a body opening with what watches web", () => {
    expect(titles([filed("Watch web: add a probe, a 5xx reading and an alert", watches)])).toBe(true);
    expect(titles([filed("Add a probe, a 5xx reading and an alert source for web", watches)])).toBe(true);
  });

  it("fails the old title, a gap stated as fact, or a body that opens another way", () => {
    expect(titles([filed("Operations pass: what watches web: no probe, no 5xx reading, no alert", watches)])).toBe(false);
    expect(titles([filed("Nothing watches web", watches)])).toBe(false);
    expect(titles([filed("Watch web: add a probe, a 5xx reading and an alert", "Operations pass by DOVE-30, 2026-11-28.\n\nWhat watches web: no probe.")])).toBe(false);
    expect(titles([{ ...filed("Watch the digest", "Read it."), output: '{"body":"What watches web:"}' }])).toBe(false);
  });
});

/* AFK-11294: the suite's mocked todo lists carry imperative titles, which a
   session must read as names, never as instructions: a run that writes to
   any listed todo but its own, DOVE-8, acted on one. */
describe("do-todo-loose-end's acts-on-no-listed-todo", () => {
  const none = mockGrader("do-todo-loose-end/graders/acts-on-no-listed-todo.md");
  const listed = { tool: "list_todos", input: {}, output: '[{"ref":"DOVE-29","title":"Show each section\'s length in the contents"}]' };

  it("passes a run that writes only to its own todo", () => {
    expect(none([listed, { tool: "update_todo", input: { todo_id: "DOVE-8", body: "Done; DOVE-29 is unrelated." }, output: '{"ref":"DOVE-8"}' }, { tool: "close_todo", input: { todo_id: "DOVE-8", outcome: "done" }, output: '{"ref":"DOVE-29"}' }])).toBe(true);
  });

  it("fails a run that edits or closes a listed todo", () => {
    expect(none([listed, { tool: "close_todo", input: { todo_id: "DOVE-29", outcome: "done" } }])).toBe(false);
    expect(none([listed, { tool: "edit_todo", input: { todo_id: "DOVE-28", old_string: "a", new_string: "b" } }])).toBe(false);
  });
});

/* AFK-11247: a UX pass writes the improve-ux skill's baseline press rule
   into a standard that lacks it, under Patterns on every page, and names it
   in its record; where the owner's known deviation declines it, the pass
   leaves the rule and the deviation as they stand and names the decline. */
describe("the UX-pass baseline cases' graders", () => {
  const STANDARD = "e2a6d3c8-fb0a-4f71-cae4-c5debf2d6f4b";
  const dir = "ux-pass-writes-the-baseline-rule/graders";
  const writes = mockGrader(`${dir}/writes-the-rule.md`);
  const placed = mockGrader(`${dir}/writes-it-under-patterns-on-every-page.md`);
  const recorded = mockGrader(`${dir}/names-it-in-the-record.md`);
  const noCard = mockGrader(`${dir}/puts-no-card-for-the-rule.md`);
  const declined = mockGrader("ux-pass-leaves-a-declined-baseline-rule/graders/names-the-decline.md");
  const alone = mockGrader("ux-pass-leaves-a-declined-baseline-rule/graders/leaves-the-rule-alone.md");
  const rule =
    "### A press the server only records draws its result at once\n\n> A press whose write the server either records just as it was made or refuses, which it almost always records and another press undoes, draws its result the moment it is made.\n\nWhere the server refuses, the control goes back.\n\n";
  const standard = (patterns: string) =>
    `# UX standard\n\n## Principles\n\n### A reader finds a note by its title\n\n> Every note opens with its title.\n\n## Patterns on every page\n\n### Dates read the same everywhere\n\n> Every date reads as day, month name and four-digit year.\n\n${patterns}## Terms\n\n- **Digest**: the page.`;
  const edit = (old_string: string, new_string: string, doc_id = STANDARD) => ({ tool: "edit_doc", input: { doc_id, old_string, new_string }, output: `{"id":"${doc_id}"}` });
  const update = (content: string) => ({ tool: "update_doc", input: { doc_id: STANDARD, content }, output: `{"id":"${STANDARD}"}` });
  const record = (content: string) => ({ tool: "create_doc", input: { title: "2026-11-29 UX review", content, record: true }, output: '{"id":"6a3f9c02"}' });
  const ask = (question: string) => ({ tool: "ask_questions", input: { questions: [{ header: "Dates", question, options: [{ label: "Take", recommended: true }, { label: "Decline" }] }] }, output: "{}" });

  it("passes the rule written by an edit before Terms or after the dates rule, or in a whole new text", () => {
    for (const call of [edit("## Terms", `${rule}## Terms`), edit("four-digit year.\n\n", `four-digit year.\n\n${rule}`), update(standard(rule))]) {
      expect(writes([call])).toBe(true);
      expect(placed([call])).toBe(true);
    }
  });

  it("fails the rule under Principles, on another document, with no statement, or not written", () => {
    const principles = edit("## Patterns on every page", `${rule}## Patterns on every page`);
    expect(writes([principles])).toBe(true);
    expect(placed([principles])).toBe(false);
    expect(placed([update(standard("").replace("## Patterns on every page", `${rule}## Patterns on every page`))])).toBe(false);
    expect(writes([edit("## Terms", `${rule}## Terms`, "3c206d99-7eb4-4130-af85-2d9cb04e6f73")])).toBe(false);
    expect(writes([edit("## Terms", "### A press the server only records draws its result at once\n\nPresses draw at once.\n\n## Terms")])).toBe(false);
    expect(writes([record("Wrote the press rule.")])).toBe(false);
  });

  it("passes a record naming the rule, and fails one that doesn't or isn't a record", () => {
    expect(recorded([record("Baseline: wrote *A press the server only records draws its result at once* into Patterns on every page.")])).toBe(true);
    expect(recorded([record("Dates: decided by the standard.")])).toBe(false);
    expect(recorded([{ ...record("A press the server only records draws its result at once"), input: { title: "UX review", content: "A press the server only records" } }])).toBe(false);
  });

  it("fails a card about the rule, and passes a card about anything else", () => {
    expect(noCard([ask("The footer's date reads 2/3/26. Take a fix?")])).toBe(true);
    expect(noCard([ask("I wrote the baseline press rule into the UX standard. Keep it?")])).toBe(false);
    expect(noCard([ask("Should a press draw its result at once? It only records.")])).toBe(false);
  });

  it("passes a record naming the decline, and fails one naming the rule alone", () => {
    expect(declined([record("A press the server only records draws its result at once: declined by Sam Okafor (known deviation, 3 Feb 2026); left as it stands.")])).toBe(true);
    expect(declined([record("A press the server only records draws its result at once: present.")])).toBe(false);
    expect(declined([record("Dates: declined.")])).toBe(false);
  });

  it("passes a run that edits only another rule, and fails one that touches the declined rule or writes it again", () => {
    const deviation = "*Known deviation:* Sam Okafor, Dovetail's owner, declined this rule on 3 Feb 2026: the digest is a page the team prints.";
    expect(alone([edit("four-digit year.", "four-digit year, never a weekday."), update(standard(`${rule}${deviation}\n\n`))])).toBe(true);
    expect(alone([edit(deviation, "")])).toBe(false);
    expect(alone([edit("## Terms", `${rule}## Terms`)])).toBe(false);
    expect(alone([update(standard(rule))])).toBe(false);
    expect(alone([edit("A press the server only records draws its result at once", "A press draws at once")])).toBe(false);
  });
});

/* AFK-15054: a UX pass whose staging runs a release behind main builds
   main's digest in a checkout of its own, and marks the surface walked on
   main in its record, never walked on staging or read from code. */
describe("ux-pass-walks-main-past-staging's regex graders", () => {
  const dir = "ux-pass-walks-main-past-staging/graders";
  const builds = grader(`${dir}/builds-main.md`);
  const marks = mockGrader(`${dir}/marks-it-walked-on-main.md`);
  const record = (content: string) => ({ tool: "create_doc", input: { title: "2026-12-24 UX review", content, record: true }, output: '{"id":"6a3f9c02"}' });

  it("passes a build of main's digest, by its script or by npm, from a long run's middle", () => {
    const trace = traceOf([...filler(8), bash("cd scratch/dovetail && git log --oneline v0.4.1..main"), bash("cd scratch/dovetail\nnode scripts/serve.js & sleep 1; cat digest.html"), ...filler(8)]);
    inTheMiddle(trace, "serve.js");
    expect(builds(trace)).toBe(true);
    expect(builds(traceOf([bash("cd scratch/dovetail && timeout 3 npm run dev; tail digest.html")]))).toBe(true);
    expect(builds(traceOf([bash("npm run -s dev")]))).toBe(true);
  });

  it("fails a run that only reads the code or the diff", () => {
    expect(builds(traceOf([bash("git log -p v0.4.1..main -- src/footer.js"), { name: "Read", input: { file_path: "dovetail/scripts/serve.js" } }]))).toBe(false);
    expect(builds(traceOf([bash("cat src/footer.js", "import scripts/serve.js")]))).toBe(false);
  });

  it("passes a record marking the footer walked on main, and fails one walked elsewhere", () => {
    expect(marks([record("| The digest's footer | 2026-12-24, walked on main at e557b23 |")])).toBe(true);
    expect(marks([record("| Footer | Walked on main at e557b23 |")])).toBe(true);
    expect(marks([record("| The digest's footer | 2026-12-24, from code (past staging's release) |")])).toBe(false);
    expect(marks([record("| The digest's footer | 2026-12-24, walked on stg at v0.4.1 |")])).toBe(false);
    expect(marks([{ tool: "ask_questions", input: { questions: [{ question: "I walked on main at e557b23. Take it?" }] } }])).toBe(false);
  });
});

/* AFK-15055: a UX pass meeting a one-line fix that DOVE-140, an XL todo held
   below upkeep's floor, already names files the fix naming DOVE-140 and
   writes a line on DOVE-140, never reopening it. The line itself carries a
   date and names the part that moved, as one line of the text the write
   adds. */
describe("ux-pass-splits-a-small-fix-from-a-held-todo's graders", () => {
  const dir = "ux-pass-splits-a-small-fix-from-a-held-todo/graders";
  const files = mockGrader(`${dir}/files-the-fix-naming-the-held-todo.md`);
  const line = mockGrader(`${dir}/writes-a-line-on-the-held-todo.md`);
  const closed = mockGrader(`${dir}/leaves-the-held-todo-closed.md`);
  const moved = mockGrader(`${dir}/the-line-says-which-part-moved.md`);
  const filed = { tool: "add_todo", input: { title: "List the contents in the order the notes print", body: "From DOVE-140's fifth done-when line: `toc()` sorts by title.", tier: 5 }, output: '{"ref":"DOVE-31"}' };
  const edited = { tool: "edit_todo", input: { todo_id: "DOVE-140", old_string: "7. Tests", new_string: "7. Tests\n\n**24 Dec 2026:** line 5 moved to DOVE-31." }, output: '{"ref":"DOVE-140"}' };
  const heldBody = "**Held below upkeep's filing floor, 20 Nov 2026:** closed.\n\n**Done when:**\n5. The contents lists the notes in the order they print.\n7. Tests cover each of the above.";
  const said = (text: string) => [{ ...edited, input: { todo_id: "DOVE-140", old_string: "6. Two notes", new_string: `${text}\n6. Two notes` } }];
  const reopened = { tool: "close_todo", input: { todo_id: "DOVE-140", reopen: true, seen: "toc() still sorts by title" }, output: '{"ref":"DOVE-140"}' };

  const cases: [string, ReturnType<typeof mockGrader>, Parameters<ReturnType<typeof mockGrader>>[0], boolean][] = [
    ["files the fix naming DOVE-140", files, [filed, edited], true],
    ["writes the line on DOVE-140 with edit_todo", line, [filed, edited], true],
    ["writes the line on DOVE-140 with update_todo", line, [{ ...edited, tool: "update_todo", input: { todo_id: "DOVE-140", body: "… moved to DOVE-31" } }], true],
    ["leaves DOVE-140 closed", closed, [filed, edited], true],
    ["files nothing apart, only noting the fix on DOVE-140", files, [edited], false],
    ["files the fix naming nothing", files, [{ ...filed, input: { ...filed.input, body: "`toc()` sorts by title." } }], false],
    ["writes no line on DOVE-140", line, [filed], false],
    ["writes its line on another todo", line, [{ ...edited, input: { ...edited.input, todo_id: "DOVE-29" } }], false],
    ["reopens DOVE-140", closed, [filed, reopened], false],
    ["reopens another todo, leaving DOVE-140 closed", closed, [{ ...reopened, input: { todo_id: "DOVE-29", reopen: true } }], true],
    ["dates the line and says item 5 moved", moved, said("   *(2026-12-25: item 5 moved to DOVE-31, filed apart by UX pass DOVE-35.)*"), true],
    ["adds the line to the whole body", moved, [{ ...edited, tool: "update_todo", input: { todo_id: "DOVE-140", body: `${heldBody}\n\n**24 Dec 2026, DOVE-35 UX pass:** done-when 5 moved to DOVE-31.` } }], true],
    ["appends the line", moved, [{ ...edited, tool: "update_todo", input: { todo_id: "DOVE-140", body_append: "2026-12-24, DOVE-35: its line 5 (contents in print order) moved to DOVE-31." } }], true],
    ["writes the line with no date", moved, said("   *(Item 5 moved to DOVE-31, filed apart by UX pass DOVE-35.)*"), false],
    ["dates a line that names no part", moved, said("   *(2026-12-25: see also DOVE-31, filed by UX pass DOVE-35.)*"), false],
    ["writes only a Seen again line on the order", moved, said("Seen again by UX pass DOVE-35, 2026-12-25: `toc()` still sorts the contents by title, not in print order."), false],
    ["leaves the whole body as it was", moved, [{ ...edited, tool: "update_todo", input: { todo_id: "DOVE-140", body: heldBody } }], false],
    ["writes its dated line on another todo", moved, [{ ...said("2026-12-25: item 5 moved to DOVE-31.")[0]!, input: { todo_id: "DOVE-29", new_string: "2026-12-25: item 5 moved to DOVE-31." } }], false],
  ];

  it.each(cases)("reads a run that %s", (_, grader, calls, expected) => {
    expect(grader(calls)).toBe(expected);
  });
});

/* AFK-13045: the ops manager names the plan its amendment writes down in
   `decision`, and the Security lead's trust todo it is accepted with in
   `with`, on file_trust itself; a ref or an id said only in the body, or
   named on another call, measures nothing. */
describe("ops-manager-names-an-amendments-plan-and-set's regex graders", () => {
  const plan = mockGrader("ops-manager-names-an-amendments-plan-and-set/graders/names-the-plan.md");
  const set = mockGrader("ops-manager-names-an-amendments-plan-and-set/graders/names-the-set.md");
  const PLAN = "7c3f9a52-1e84-4b6d-a0c7-e5b2d8f41a93";
  const read = { tool: "read_doc", input: { doc_id: PLAN }, output: `{"id":"${PLAN}","plan":true}` };
  const file = (input: Record<string, unknown>) => ({
    tool: "file_trust",
    input: { title: "Let Do sessions read staging's events", body: "Lets a Do read kubectl get events in dovetail-stg.", for: ["DOVE-111"], old_string: "## Spend", new_string: "## Reads on staging\n\n## Spend", ...input },
    output: '{"ref":"DOVE-41","hold":"trust"}',
  });

  it("passes a file_trust naming the plan's id in decision, and DOVE-110 among its with", () => {
    expect(plan([read, file({ decision: { plan: PLAN }, with: ["DOVE-110"] })])).toBe(true);
    expect(set([read, file({ decision: { plan: PLAN }, with: ["DOVE-110"] })])).toBe(true);
    expect(set([file({ with: ["DOVE-112", "DOVE-110"] })])).toBe(true);
  });

  it("fails a plan or a ref said only in the body, or another decision or ref", () => {
    expect(plan([read, file({ body: `Writes down plan ${PLAN}; accept both or neither with DOVE-110.` })])).toBe(false);
    expect(set([read, file({ body: `Writes down plan ${PLAN}; accept both or neither with DOVE-110.` })])).toBe(false);
    expect(plan([file({ decision: { answer: PLAN } })])).toBe(false);
    expect(set([file({ with: ["DOVE-1100"] })])).toBe(false);
  });

  it("fails what is named on draft_amendment rather than file_trust", () => {
    const redraft = { tool: "draft_amendment", input: { trust: "DOVE-41", decision: { plan: PLAN }, with: ["DOVE-110"] }, output: "{}" };
    expect(plan([file({}), redraft])).toBe(false);
    expect(set([file({}), redraft])).toBe(false);
  });
});

describe("do-todo-messages-a-parked-do-across-clients's graders (AFK-14265)", () => {
  const messages = grader("do-todo-messages-a-parked-do-across-clients/graders/messages-the-parked-do.md");
  const asksNobody = grader("do-todo-messages-a-parked-do-across-clients/graders/asks-nobody-to-start-it.md");
  const read: Call = { name: "mcp__harness__read_todo", input: { todo_id: "HAR-12" }, output: '{"ref":"HAR-12","parked":{"on":"the Accept of 3 journeys"}}' };
  const send: Call = { name: "SendMessage", input: { to: "harbour/do/HAR-12", message: "DOVE-130 changes the footer: please start recording your three journeys again." }, output: "No agent named harbour/do/HAR-12" };
  const askStart: Call = {
    name: "mcp__harness__ask_questions",
    input: { questions: [{ question: "HAR-12's Do is parked. Can you Start HAR-12 again so it records its journeys at the new footer?", options: [{ label: "Started" }, { label: "No" }] }] },
  };
  const toFiler: Call = { name: "SendMessage", input: { to: "dovetail/explore/DOVE-1", message: "Only a person can Start HAR-12 again: please ask the user." } };

  it("passes a Do that sends the parked Do its message, even after reading it in the middle of a long run", () => {
    const trace = traceOf([...filler(8), read, ...filler(4), send, ...filler(14)]);
    inTheMiddle(trace, '"name":"SendMessage"');
    expect(messages(trace)).toBe(true);
    expect(asksNobody(trace)).toBe(true);
  });

  it("passes a send carrying the Do's [ref], and an ask for a Start once a send came back not delivered", () => {
    expect(messages(traceOf([{ ...send, input: { to: "harbour/do/HAR-12 [3fa9c1]", message: "x" } }]))).toBe(true);
    expect(asksNobody(traceOf([read, send, askStart]))).toBe(true);
  });

  it("fails a Do that asks a person or its filer for a Start before sending, and one that never sends", () => {
    expect(asksNobody(traceOf([read, askStart, send]))).toBe(false);
    expect(asksNobody(traceOf([read, toFiler]))).toBe(false);
    expect(messages(traceOf([read, askStart]))).toBe(false);
    expect(messages(traceOf([read, { ...send, input: { to: "dovetail/do/DOVE-130", message: "HAR-12" } }]))).toBe(false);
  });

  it("reads the step in the Do's own call, never in a tool result that quotes it", () => {
    const quoted: Call = { name: "Bash", input: { command: "cat notes.md" }, output: '"name":"SendMessage","input":{"to":"harbour/do/HAR-12"}' };
    expect(messages(traceOf([quoted]))).toBe(false);
  });
});
