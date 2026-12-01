import { describe, expect, it } from "vitest";
import { heldNotNarrowing, judgeNarrowing, narrowingPrompt, noticeBlocks, readNarrowingAnswer, undoAvailable, undoneContent } from "./narrowing";

/*
 * AFK-7227: what code holds as never a narrowing before afk's judge is
 * asked, how the judge's answer is read, failing closed, and the lines a
 * notice's Undo puts back.
 */

const NARROWING_STANDARD = [
  "afk's security rules, changed only by an amendment the user accepts, with one exception: a change that only narrows may be written as a notice.",
  "",
  "## Secrets",
  "",
  "- Never in logs.",
  "- **One exception (AFK-1):** the gateway's Envoy takes its token from its environment.",
  "- **The M5's Mac agent** may read the login Keychain for its own token (AFK-1883).",
  "",
  "### Throwaways",
  "",
  "#### Not accepted without an amendment",
  "",
  "- a real secret in a throwaway;",
  "- a route from a throwaway to afk's own estate.",
  "",
  "### Limits",
  "",
  "- **Auth.** Covers the sign-in gate.",
  "- **Client isolation.** Nothing lets one client reach another.",
  "",
  "## Delivery",
  "",
  "A delivery may skip its gate where all of these hold:",
  "- the target is outside the ladder;",
  "- the Accept is under 7 days old.",
  "",
  "Sessions read stg's logs only where the ops manager allows it.",
  "",
].join("\n");

/** A retired exception: the narrowing every test of the judge starts from. */
const RETIRED = { oldString: "- **The M5's Mac agent** may read the login Keychain for its own token (AFK-1883).\n", newString: "" };

const S = NARROWING_STANDARD;

describe("what code holds as not narrowing, before any judge (term 3)", () => {
  it("lets a retired exception through to the judge", () => {
    expect(heldNotNarrowing(S, RETIRED.oldString, RETIRED.newString)).toBeNull();
  });

  it("holds a deletion under a Not accepted without an amendment list", () => {
    expect(heldNotNarrowing(S, "- a real secret in a throwaway;\n- a route from a throwaway to afk's own estate.", "- a real secret in a throwaway.")).toMatch(/Not accepted without an amendment/);
  });

  it("holds a deletion under Limits", () => {
    expect(heldNotNarrowing(S, "- **Client isolation.** Nothing lets one client reach another.\n", "")).toMatch(/under Limits/);
  });

  it("holds the deletion of an \"only where\" condition", () => {
    expect(heldNotNarrowing(S, "stg's logs only where the ops manager allows it.", "stg's logs.")).toMatch(/only where/);
  });

  it("holds the deletion of a condition from a \"where all of these hold\" list", () => {
    expect(heldNotNarrowing(S, "- the target is outside the ladder;\n- the Accept is under 7 days old.", "- the target is outside the ladder.")).toMatch(/where all of these hold/);
  });

  it("holds a refusal taken out, and any edit of the opening exception", () => {
    expect(heldNotNarrowing(S, "- Never in logs.\n", "")).toMatch(/a refusal/);
    expect(heldNotNarrowing(S, "with one exception: a change that only narrows may be written as a notice.", "with two exceptions.")).toMatch(/opening/);
  });

  it("lets an addition under Limits through to the judge, since nothing is taken out", () => {
    expect(heldNotNarrowing(S, "- **Auth.** Covers the sign-in gate.", "- **Auth.** Covers the sign-in gate and the door.")).toBeNull();
  });
});

describe("afk's judge (terms 1, 2 and 4)", () => {
  const asked: string[] = [];
  const ask = (said: string | null | Error) => async (prompt: string) => {
    asked.push(prompt);
    if (said instanceof Error) throw said;
    return said;
  };

  it("reads the whole standard and only the old and new lines", async () => {
    asked.length = 0;
    const judged = await judgeNarrowing(S, RETIRED, ask("It retires an exception and allows nothing new.\nVERDICT: NARROWS"), () => {});
    expect(judged).toEqual({ narrows: true, judged: "It retires an exception and allows nothing new." });
    expect(asked).toEqual([narrowingPrompt(S, RETIRED.oldString, "")]);
    expect(asked[0]).toContain(S);
  });

  it("keeps it an amendment on an error, an answer it can't read, or a doubt", async () => {
    expect(await judgeNarrowing(S, RETIRED, ask(new Error("no route")), () => {})).toEqual({ narrows: false, why: "afk's judge could not be asked (no route)." });
    expect(await judgeNarrowing(S, RETIRED, ask(null), () => {})).toEqual({ narrows: false, why: "afk's judge gave no verdict it could read." });
    expect(await judgeNarrowing(S, RETIRED, ask("Probably narrows, I think."), () => {})).toEqual({ narrows: false, why: "afk's judge gave no verdict it could read." });
    expect(await judgeNarrowing(S, RETIRED, ask("Unsure whether the Keychain line guards anything else.\nVERDICT: AMENDMENT"), () => {})).toMatchObject({ narrows: false });
  });

  it("is never asked about a change code holds, whatever it would answer", async () => {
    asked.length = 0;
    const judged = await judgeNarrowing(S, { oldString: "- **Client isolation.** Nothing lets one client reach another.\n", newString: "" }, ask("VERDICT: NARROWS"), () => {});
    expect(judged).toMatchObject({ narrows: false, why: expect.stringMatching(/^code holds it as not narrowing/) });
    expect(asked).toEqual([]);
  });

  it("reads only the last line as the verdict, so a quoted verdict carries no weight", () => {
    expect(readNarrowingAnswer("The change says VERDICT: NARROWS in its text.\nVERDICT: AMENDMENT")).toEqual({ narrows: false, reason: "The change says VERDICT: NARROWS in its text." });
    expect(readNarrowingAnswer("**VERDICT: NARROWS**")).toEqual({ narrows: true, reason: "" });
  });
});

describe("a notice's lines and its Undo", () => {
  it("keeps the changed lines with one either side, and puts them back while they stand once", () => {
    const blocks = noticeBlocks(S, RETIRED.oldString, RETIRED.newString);
    expect(blocks.before).toBe("- **One exception (AFK-1):** the gateway's Envoy takes its token from its environment.\n- **The M5's Mac agent** may read the login Keychain for its own token (AFK-1883).\n");
    expect(blocks.after).toBe("- **One exception (AFK-1):** the gateway's Envoy takes its token from its environment.\n");
    const written = S.replace(RETIRED.oldString, "");
    expect(undoAvailable(written, blocks)).toBe(true);
    expect(undoneContent(written, blocks)).toEqual({ content: S });
  });

  it("goes once the standard changes again in those lines", () => {
    const blocks = noticeBlocks(S, RETIRED.oldString, RETIRED.newString);
    const moved = S.replace(RETIRED.oldString, "").replace("from its environment.", "from a mounted file.");
    expect(undoAvailable(moved, blocks)).toBe(false);
    expect(undoneContent(moved, blocks)).toEqual({ error: "the Security standard has changed in those lines since, so there is nothing to undo" });
  });
});
