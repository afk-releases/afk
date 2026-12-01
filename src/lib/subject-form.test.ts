import { describe, expect, it, vi } from "vitest";
import CASES from "./subject-form.cases.json";
import { commandShaped, commandSubjects, commandSubjectsRefusal, readForm, SUBJECT_FORM_CONFIRM_MODEL, SUBJECT_FORM_MODEL, subjectForm, subjectFormPrompt } from "./subject-form";

/**
 * The reading's model calls (AFK-10770): each answers what `answers` holds
 * for its model, keyed by the subject the prompt quotes, and each call is
 * kept; the hub's log lines are kept too.
 */
const turns = vi.hoisted(() => ({ calls: [] as { model: string; subject: string }[], answers: {} as Record<string, Record<string, string | null>>, logged: [] as string[] }));
vi.mock("./one-turn", async (orig) => ({
  ...(await orig<typeof import("./one-turn")>()),
  oneTurn: async (ask: { model: string; prompt: string }) => {
    const subject = /<subject>\n([\s\S]*)\n<\/subject>/.exec(ask.prompt)![1];
    turns.calls.push({ model: ask.model, subject });
    const said = turns.answers[ask.model]?.[subject];
    if (said === undefined) throw new Error("no answer");
    return said;
  },
}));
vi.mock("./log", async (orig) => {
  const real = await orig<typeof import("./log")>();
  return { ...real, log: { ...real.log, info: (_m: string, message: string) => void turns.logged.push(message) } };
});

const ACCOUNT = { id: "a", name: "Reading", provider: "anthropic", providerSettings: {} } as unknown as import("./domain/clients").Account;

/** Reading a commit subject's form (AFK-4572): the answer's word, each subject once, and failing open. */
describe("a subject's form", () => {
  it("reads the one word an answer gives, and nothing from an answer giving neither or both", () => {
    expect(readForm("command")).toBe("command");
    expect(readForm(" Statement.\n")).toBe("statement");
    expect(readForm("Not logged in · Please run /login")).toBeNull();
    expect(readForm("a command, or a statement")).toBeNull();
    expect(readForm("**Command**")).toBe("command");
  });

  it("reads only the word an answer opens with, so an answer that explains itself refuses nothing", () => {
    expect(readForm("statement — it has a subject, so it is not a command")).toBe("statement");
    expect(readForm("It has a subject and its own verb, so it is not a command.")).toBeNull();
    expect(readForm("This is a command.")).toBeNull();
  });

  it("quotes the subject as data between markers", () => {
    expect(subjectFormPrompt("Pin the image (AFK-1)")).toMatch(/^<subject>\nPin the image \(AFK-1\)\n<\/subject>/);
  });

  it("makes no call, and says nothing, with no account to run on", async () => {
    expect(await subjectForm("Pin the image", { account: null })).toBeNull();
  });

  it("calls a subject a command only where the second model reads it so too, and logs what each said", async () => {
    turns.calls.length = 0;
    turns.logged.length = 0;
    turns.answers = {
      [SUBJECT_FORM_MODEL]: { "Pin the image": "command", "The image is pinned": "statement", "Check setup runs first": "command", "Silent": "command" },
      [SUBJECT_FORM_CONFIRM_MODEL]: { "Pin the image": "command", "Check setup runs first": "statement" },
    };
    const read = (s: string) => subjectForm(s, { account: ACCOUNT, todo: "AFK-1" });
    expect(await read("Pin the image")).toBe("command");
    expect(await read("The image is pinned")).toBe("statement");
    expect(await read("Check setup runs first")).toBe("statement");
    // The second model gives no answer: the reading fails open.
    expect(await read("Silent")).toBeNull();
    expect(turns.calls).toEqual([
      { model: SUBJECT_FORM_MODEL, subject: "Pin the image" },
      { model: SUBJECT_FORM_CONFIRM_MODEL, subject: "Pin the image" },
      { model: SUBJECT_FORM_MODEL, subject: "The image is pinned" },
      { model: SUBJECT_FORM_MODEL, subject: "Check setup runs first" },
      { model: SUBJECT_FORM_CONFIRM_MODEL, subject: "Check setup runs first" },
      { model: SUBJECT_FORM_MODEL, subject: "Silent" },
      { model: SUBJECT_FORM_CONFIRM_MODEL, subject: "Silent" },
    ]);
    expect(turns.logged[4]).toBe(`AFK-1: ${SUBJECT_FORM_CONFIRM_MODEL} read "Check setup runs first" as statement, saying "statement"`);
    expect(turns.logged[6]).toBe(`AFK-1: ${SUBJECT_FORM_CONFIRM_MODEL} read "Silent" as neither, saying no answer`);
  });

  it("has the second model read a command-shaped subject the first called a statement, and refuses on its command", async () => {
    turns.calls.length = 0;
    turns.answers = {
      [SUBJECT_FORM_MODEL]: { "Pin the filer's words": "statement", "Only the hub boots": "statement" },
      [SUBJECT_FORM_CONFIRM_MODEL]: { "Pin the filer's words": "command", "Only the hub boots": "statement" },
    };
    expect(await subjectForm("Pin the filer's words", { account: ACCOUNT })).toBe("command");
    expect(await subjectForm("Only the hub boots", { account: ACCOUNT })).toBe("statement");
    expect(turns.calls.map((c) => c.model)).toEqual([SUBJECT_FORM_MODEL, SUBJECT_FORM_CONFIRM_MODEL, SUBJECT_FORM_MODEL, SUBJECT_FORM_CONFIRM_MODEL]);
  });

  it("reads a capitalised word then one opening a noun phrase as command-shaped, and a statement's subject as not", () => {
    for (const s of ["Pin the image (AFK-1)", "Read each check's output", "Let the lander retry"]) expect(commandShaped(s), s).toBe(true);
    for (const s of ["The image is pinned", "Closing the stream frees it", "Check setup runs first", "pnpm test runs", "Keep scripts' cases cover a reset"]) expect(commandShaped(s), s).toBe(false);
  });

  it("holds the subjects the hub misread, labelled, for scripts/subject-form-cases.mts to replay on the models", () => {
    const hub = CASES.filter((c) => c.source.includes("on the hub"));
    expect(hub).toHaveLength(18);
    expect(hub.filter((c) => c.label === "command").map((c) => c.subject)).toEqual([
      "Keep scripts' cut-answer cases cover a reset (AFK-8646)",
      "Keep upload tests pin the drain and read their own .part (AFK-8707)",
      "Pin the filer route's words and drop a refused edit_todo hint (AFK-5068)",
    ]);
    expect(CASES.every((c) => c.label === "command" || c.label === "statement")).toBe(true);
    expect(new Set(CASES.map((c) => c.subject)).size).toBe(CASES.length);
  });

  it("refuses only what reads as a command: a failed or thrown reading refuses nothing, and a subject two commits share is read once", async () => {
    const asked: string[] = [];
    const commits = [
      { sha: "a1", subject: "Pin the image" },
      { sha: "b2", subject: "The image is pinned" },
      { sha: "c3", subject: "Fails to read" },
      { sha: "d4", subject: "Throws" },
      { sha: "e5", subject: "Pin the image" },
    ];
    const found = await commandSubjects(commits, async (s) => {
      asked.push(s);
      if (s === "Throws") throw new Error("no answer");
      if (s === "Fails to read") return null;
      return s.startsWith("Pin") ? "command" : "statement";
    });
    expect(found.map((c) => c.sha)).toEqual(["a1", "e5"]);
    expect(asked.filter((s) => s === "Pin the image")).toHaveLength(1);
    expect(commandSubjectsRefusal(found)).toMatch(/^2 commits on this branch have subjects written as a command, .*a1: "Pin the image"; e5: "Pin the image"\. No Verify was asked for\./);
  });
});
