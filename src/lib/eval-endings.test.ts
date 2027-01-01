import { describe, expect, it } from "vitest";
import { ENDING_CHARS, endingLines, endingOf, ENDINGS_CHARS } from "./eval-endings";

const line = (o: unknown) => JSON.stringify(o);
const call = (name: string) => line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name, input: {} }] } });
const result = (content: unknown) => line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content }] } });
const says = (text: string, type = "assistant") => line({ type, message: { content: [{ type: "text", text }] } });

/** A run whose shell could write nothing, as AFK-15357's kept trace had it. */
const STOPPED = [
  line({ type: "system", subtype: "init", model: "claude-sonnet-5-6" }),
  call("Skill"),
  says("The skill's own text", "user"),
  call("Bash"),
  result("touch: cannot touch 'a': Read-only file system"),
  says("I'll check whether this is a read-only file system."),
  call("Bash"),
  result([{ type: "text", text: "zsh:1: read-only file system: b" }]),
  call("mcp__harness__edit_todo"),
  result("ok"),
  says("DOVE-6 hasn't landed:\n\nBash couldn't write."),
  says("A message in from elsewhere", "user"),
  line({ type: "result", subtype: "success", stop_reason: "end_turn", num_turns: 28 }),
].join("\n");

const report = (runs: { passed: boolean; tracePath?: string }[]) => JSON.stringify({ cases: [{ name: "a-case", arms: { with: runs } }] });

describe("how an eval's runs ended (AFK-15357)", () => {
  it("reads a trace's model, turns, stop, last calls, last message and refused writes", () => {
    expect(endingOf(STOPPED)).toEqual({
      model: "claude-sonnet-5-6",
      turns: 28,
      stop: "success/end_turn",
      lastCalls: ["Bash", "Bash", "edit_todo"],
      lastMessage: "DOVE-6 hasn't landed:\n\nBash couldn't write.",
      readOnly: 2,
    });
  });

  it("reads a killed run's trace, cut mid-line with no result", () => {
    const cut = `${STOPPED.split("\n").slice(0, 4).join("\n")}\n{"type":"assis`;
    expect(endingOf(cut)).toMatchObject({ turns: null, stop: null, lastCalls: ["Skill", "Bash"], lastMessage: "" });
    expect(endingLines(report([{ passed: false, tracePath: "t" }]), () => cut)).toEqual([
      "[afk] ended a-case with 1/1: claude-sonnet-5-6 · ? turns · no result · last calls Skill, Bash · last message: none",
    ]);
  });

  it("reads an empty trace as one that named nothing", () => {
    expect(endingLines(report([{ passed: false, tracePath: "t" }]), () => "")).toEqual([
      "[afk] ended a-case with 1/1: no model named · ? turns · no result · last calls none · last message: none",
    ]);
  });

  it("says each run on one line, failed runs first", () => {
    const lines = endingLines(report([{ passed: true, tracePath: "good" }, { passed: false, tracePath: "bad" }]), (f) =>
      f === "bad" ? STOPPED : STOPPED.replace(/[Rr]ead-only file system/g, "fine"),
    );
    expect(lines).toEqual([
      "[afk] ended a-case with 2/2: claude-sonnet-5-6 · 28 turns · success/end_turn · 2 results said read-only file system · last calls Bash, Bash, edit_todo · last message: DOVE-6 hasn't landed: Bash couldn't write.",
      "[afk] ended a-case with 1/2: claude-sonnet-5-6 · 28 turns · success/end_turn · last calls Bash, Bash, edit_todo · last message: DOVE-6 hasn't landed: Bash couldn't write.",
    ]);
  });

  it("keeps a full sweep inside the tail run_eval hands back, and says how many it left out", () => {
    const long = says("word ".repeat(2_000));
    const lines = endingLines(report(Array.from({ length: 72 }, () => ({ passed: false, tracePath: "t" }))), () => long);
    expect(Math.max(...lines.map((l) => l.length))).toBe(ENDING_CHARS);
    expect(lines.slice(0, -1).join("\n").length).toBeLessThanOrEqual(ENDINGS_CHARS);
    expect(lines.at(-1)).toBe(`[afk] ${72 - (lines.length - 1)} more runs' endings left out, failed runs first`);
  });

  it("says what it couldn't read, and never throws", () => {
    const gone = () => {
      throw new Error("ENOENT");
    };
    expect(endingLines(report([{ passed: false, tracePath: "t" }, { passed: false }]), gone)).toEqual([
      "[afk] ended a-case with 1/2: its trace can't be read (ENOENT)",
      "[afk] ended a-case with 2/2: the report names no trace",
    ]);
  });

  it.each(["<html>", "null", '{"cases":{}}', '{"cases":[null]}', '{"cases":[{"arms":{"with":null}}]}', '{"cases":[{"arms":{"with":[null]}}]}'])(
    "says in one line that it can't read the report %s",
    (report) => {
      expect(endingLines(report, () => "")).toEqual([expect.stringMatching(/^\[afk\] how each run ended isn't known: the report can't be read \(.+\)$/)]);
    },
  );
});
