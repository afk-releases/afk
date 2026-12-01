import { describe, expect, it } from "vitest";
import { LOOSE_END_READ_RULE, routedQuestionsMessage, type SinceWritten } from "@/lib/preambles";

/*
 * AFK-10918: every loose end routed to an exploration reached the session
 * that filed the todo, which answered from its own words, so the route puts
 * beside the card what changed in the todo since that session last wrote
 * it, or that nothing did.
 */
const LOOSE_END = { question: "File it?", loose_end: true, options: [{ label: "yes", recommended: true }, { label: "no" }] };
const FACTS = { todo: { ref: "AFK-290", title: "Where a loose end goes" }, questions: [LOOSE_END] };
const UNCHANGED: SinceWritten = { changes: [] };
const message = (extra: Partial<Parameters<typeof routedQuestionsMessage>[0]> = {}) => routedQuestionsMessage({ ...FACTS, ...extra });

describe("what changed since an origin wrote the todo, beside a loose end", () => {
  it("says a todo nobody changed stands as written, after the moves and before the questions", () => {
    const text = message({ sinceWritten: UNCHANGED });
    const note = text.indexOf("**AFK-290 stands as you last wrote it**");
    expect(text).toContain("the todo half of that read is done. The code the finding names is still to read.");
    expect(note).toBeGreaterThan(text.indexOf(LOOSE_END_READ_RULE));
    expect(note).toBeLessThan(text.indexOf('"question": "File it?"'));
  });

  it("shows a changed field's diff in a fence longer than any backticks inside it", () => {
    const diff = "@@ 3\n+ Plan terms: the cap stays, and `MAX` is ```kept```.";
    const text = message({ sinceWritten: { changes: [{ field: "body", diff, cut: false }] } });
    expect(text).toContain("**AFK-290 has changed since you last wrote it**");
    expect(text).toContain("Weigh the finding against the todo as it now stands, not as you wrote it, and read the code the finding names.");
    expect(text).toContain(`Its body:\n\`\`\`\`diff\n${diff}\n\`\`\`\``);
    expect(text).not.toContain("is cut, so read the rest");
  });

  it("sends a cut diff to read_todo", () => {
    const text = message({ sinceWritten: { changes: [{ field: "done-when", diff: "@@ 1\n+ 1. It works.", cut: true }] } });
    expect(text).toContain("Its done-when:\n```diff\n");
    expect(text).toContain("A diff below is cut, so read the rest with `read_todo`.");
  });

  it("is said only beside a loose end, to a drawn origin, where the route read one", () => {
    const plain = { questions: [{ ...LOOSE_END, loose_end: undefined }], sinceWritten: UNCHANGED };
    const without = [message(plain), message({ filer: true, sinceWritten: UNCHANGED }), message()];
    for (const text of without) expect(text).not.toContain("as you last wrote it");
    expect(message({ productManager: true, sinceWritten: UNCHANGED })).toContain("stands as you last wrote it");
  });
});
