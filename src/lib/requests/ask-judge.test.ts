import { describe, expect, it } from "vitest";
import { askJudgePrompt, askRefusal, ASK_RUBRIC, judgeAsk, type JudgedAsk } from "./ask-judge";

/**
 * The Ask judge's wiring (AFK-14303): what its prompt shows, and how its
 * answer is read, failing closed. How a model reads the rubric is the
 * replay's to show (Verification standard 1.2.17), never this file's.
 */

const ASK: JudgedAsk = {
  title: "Submit the payment provider's change form",
  body: "The refund webhook needs the staging callback URL allowed.",
  steps: [
    { text: "Open **Change requests** on the payments portal." },
    { text: "Paste the change's number here.", fields: [{ kind: "text", name: "number", label: "Change number" }] },
  ],
  team: "Payments platform",
  teams: [
    { name: "Payments platform", products: ["payments-api"] },
    { name: "Identity", products: [] },
  ],
};

describe("the Ask judge (AFK-14303)", () => {
  it("shows the Ask with each step and what it asks for, the team it names and the client's teams, each fenced", () => {
    const prompt = askJudgePrompt(ASK);
    expect(prompt).toContain(
      "<<<ASK\nTitle: Submit the payment provider's change form\nWhy the work needs it: The refund webhook needs the staging callback URL allowed.\nSteps:\n1. Open **Change requests** on the payments portal.\n2. Paste the change's number here. (the person gives: Change number)\nASK>>>",
    );
    expect(prompt).toContain("<<<TEAM\nPayments platform\nTEAM>>>");
    expect(prompt).toContain("<<<TEAMS\n- Payments platform, running payments-api\n- Identity, running none\nTEAMS>>>");
    expect(prompt.endsWith("Should afk file this Ask?")).toBe(true);
    expect(askJudgePrompt({ ...ASK, team: null, teams: [], body: " " })).toContain("Why the work needs it: (not given)");
    expect(askJudgePrompt({ ...ASK, team: null, teams: [] })).toContain("<<<TEAM\n(none)\nTEAM>>>\n\nThe client's teams, between the markers:\n<<<TEAMS\n(none)\nTEAMS>>>");
  });

  it("refuses contact and lets a form through in its rubric, with the reason's word", () => {
    expect(ASK_RUBRIC).toContain('starts with "Contact:"');
    expect(ASK_RUBRIC).toContain("allow an Ask to submit a form");
  });

  it("reads an allow, a contact refusal, any other refusal, and fails closed on no verdict or an error", async () => {
    expect(await judgeAsk(ASK, async () => "A form their process requires.\nVERDICT: ALLOW", () => {})).toEqual({ ok: true });
    expect(await judgeAsk(ASK, async () => "Contact: step 2 emails their product owner\nVERDICT: REFUSE", () => {})).toEqual({ ok: false, contact: true, why: "step 2 emails their product owner." });
    expect(await judgeAsk(ASK, async () => "It's unclear.\nVERDICT: REFUSE", () => {})).toEqual({ ok: false, contact: false, why: "It's unclear." });
    expect(await judgeAsk(ASK, async () => "Probably fine.", () => {})).toEqual({ ok: false, contact: false, why: "afk's judge gave no verdict." });
    expect(await judgeAsk(ASK, async () => null, () => {})).toEqual({ ok: false, contact: false, why: "afk's judge gave no verdict." });
    const threw = await judgeAsk(
      ASK,
      async () => {
        throw new Error("no account to run on just now");
      },
      () => {},
    );
    expect(threw).toEqual({ ok: false, contact: false, why: "afk's judge could not be asked (no account to run on just now)." });
  });

  it("names file_request on a contact refusal, and on a rewrite says the ask was left as it was", () => {
    expect(askRefusal({ ok: false, contact: true, why: "step 2 emails them." }, "rewritten")).toMatch(/^afk's judge refused this ask, so the ask was left as it was: step 2 emails them\. An ask never reaches a team: .* which file_request files/);
    expect(askRefusal({ ok: false, contact: false, why: "afk's judge gave no verdict." }, "filed")).toBe("afk's judge didn't pass this ask, so nothing was filed: afk's judge gave no verdict. Call it again shortly.");
  });
});
