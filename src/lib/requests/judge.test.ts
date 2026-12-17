import { describe, expect, it } from "vitest";
import { judgeRequest, requestJudgePrompt, REQUEST_RUBRIC, type JudgedRequest } from "./judge";
import { requestNotWantedMessage } from "../wakes";
import { trackerRequestRefusal } from "./press";

/**
 * The request judge's wiring (AFK-14295): what its prompt shows, and how its
 * answer is read, failing closed. How a model reads the rubric is the
 * replay's to show (Verification standard 1.2.17), never this file's.
 */

const REQUEST: JudgedRequest = {
  title: "Can one refund be split across two cards?",
  kind: "know",
  need: "Whether the payments API can pay one refund back to two cards.",
  why: "An order paid with two cards is refunded by hand today.",
  known: [{ line: "A refund names one payment.", source: "Refunds in the payments API's docs" }],
  team: { name: "Payments platform", roles: ["Tech lead", "Product owner"], products: ["payments-api"] },
  others: [{ name: "Identity", products: [] }],
};

describe("the request judge (AFK-14295)", () => {
  it("shows the request, its team and the client's other teams, each fenced, and no agreement off the tracker route", () => {
    const prompt = requestJudgePrompt(REQUEST);
    expect(prompt).toContain("<<<REQUEST\nTitle: Can one refund be split across two cards?\nKind: to know\nWhat we need: Whether the payments API can pay one refund back to two cards.\nWhy: An order paid with two cards is refunded by hand today.\nWhat we already know:\n- A refund names one payment. (source: Refunds in the payments API's docs)\nREQUEST>>>");
    expect(prompt).toContain("<<<TEAM\nName: Payments platform\nIts people's roles: Tech lead, Product owner\nProducts it runs: payments-api\nTEAM>>>");
    expect(prompt).toContain("<<<OTHERS\n- Identity, running none\nOTHERS>>>");
    expect(prompt).not.toContain("<<<AGREEMENT");
    expect(prompt.endsWith("Should afk file this request?")).toBe(true);
  });

  it("shows the product's agreement, by its four sections, on the tracker route", () => {
    const prompt = requestJudgePrompt({ ...REQUEST, kind: "have_done", tracker: { product: "payments-api", agreement: "# Working agreement\n\n## What not to file\n\n- Refactoring suggestions.\n" } });
    expect(prompt).toContain("Kind: to have done");
    expect(prompt).toContain("It goes into payments-api's issue tracker.");
    expect(prompt).toContain("## What not to file\n- Refactoring suggestions.");
  });

  it("names the four reasons and the agreement's in its rubric, and refuses when unsure", () => {
    for (const reason of ["- Means:", "- Already answered:", "- Another team:", "- A form:", "- Agreement:"]) expect(REQUEST_RUBRIC).toContain(reason);
    expect(REQUEST_RUBRIC).toContain("When unsure, refuse.");
  });

  it("reads an allow, a refusal with its reason, and fails closed on no verdict or an error", async () => {
    expect(await judgeRequest(REQUEST, async () => "A need only this team gives.\nVERDICT: ALLOW", () => {})).toEqual({ ok: true });
    expect(await judgeRequest(REQUEST, async () => "A form: it asks to fill in their access form\nVERDICT: REFUSE", () => {})).toEqual({ ok: false, reason: "A form", why: "it asks to fill in their access form." });
    expect(await judgeRequest(REQUEST, async () => "Probably fine.", () => {})).toEqual({ ok: false, reason: null, why: "afk's judge gave no verdict." });
    expect(await judgeRequest(REQUEST, async () => null, () => {})).toEqual({ ok: false, reason: null, why: "afk's judge gave no verdict." });
    expect(
      await judgeRequest(
        REQUEST,
        async () => {
          throw new Error("the account is at its limit");
        },
        () => {},
      ),
    ).toEqual({ ok: false, reason: null, why: "afk's judge could not be asked (the account is at its limit)." });
  });
});

describe("what a request's closing tells a session (AFK-14295)", () => {
  it("tells the Do on waiting work what a no leaves, and what to do about it", () => {
    expect(String(requestNotWantedMessage({ requestRef: "ACME-163", team: "Payments platform", reason: "One URL per merchant", workRef: "ACME-131" }))).toBe(
      'Payments platform said no to ACME-163, saying "One URL per merchant", so the request closed won\'t do, and ACME-131 needed it: a need closed won\'t do is never met, so ACME-131 stays blocked as it stands. Re-plan around the no: re-aim the work so it no longer needs it, file a different request with file_request where the reason points to one, or close the work, and say which in its body. Never file the same request again unchanged.',
    );
  });

  it("tells a person closing a tracker request where it closes", () => {
    expect(trackerRequestRefusal("ACME-159", "PAY-1482")).toBe(
      "ACME-159 was raised in the team's tracker as PAY-1482, and closes when the issue there does: the team marks it done there, and a session drops it with close_todo, which closes the issue as not planned.",
    );
  });
});
