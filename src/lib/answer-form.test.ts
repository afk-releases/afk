import { describe, expect, it } from "vitest";
import {
  EMPTY_FORM,
  OTHER,
  answerOf,
  answerText,
  complete,
  optionLabels,
  pick,
  summaryOf,
  toggle,
  typeOther,
  type FormQuestion,
} from "./answer-form";

const single: FormQuestion = { question: "Which?", options: [{ label: "A" }, { label: "B" }] };
const multi: FormQuestion = { question: "Which ones?", options: [{ label: "A" }, { label: "B" }], multiSelect: true };

describe("optionLabels", () => {
  it("lists the options in order and ends on Other", () => {
    expect(optionLabels(single)).toEqual(["A", "B", OTHER]);
  });
});

describe("toggle", () => {
  it("swaps a single-select question to the label pressed", () => {
    expect(toggle([], "A")).toEqual(["A"]);
    expect(toggle(["A"], "B")).toEqual(["B"]);
  });

  it("clears a single-select question pressed on its own pick", () => {
    expect(toggle(["A"], "A")).toEqual([]);
  });

  it("adds and removes one label of a multi-select question, keeping pick order", () => {
    expect(toggle(["B"], "A", true)).toEqual(["B", "A"]);
    expect(toggle(["B", "A"], "B", true)).toEqual(["A"]);
  });
});

describe("complete", () => {
  it("needs something picked", () => {
    expect(complete({ labels: [], otherText: "" })).toBe(false);
    expect(complete({ labels: ["A"], otherText: "" })).toBe(true);
  });

  it("needs Other's text, not just whitespace", () => {
    expect(complete({ labels: [OTHER], otherText: "  " })).toBe(false);
    expect(complete({ labels: ["A", OTHER], otherText: "" })).toBe(false);
    expect(complete({ labels: [OTHER], otherText: " mine " })).toBe(true);
  });
});

describe("the form", () => {
  it("keys each question's answer by its text", () => {
    let form = pick(EMPTY_FORM, single, "A");
    form = pick(form, multi, "B");
    form = typeOther(form, multi, "typed");
    expect(answerOf(form, single)).toEqual({ labels: ["A"], otherText: "" });
    expect(answerOf(form, multi)).toEqual({ labels: ["B"], otherText: "typed" });
  });

  it("gives an unanswered question an empty answer", () => {
    expect(answerOf(EMPTY_FORM, single)).toEqual({ labels: [], otherText: "" });
  });

  it("toggles by the question's own select mode", () => {
    expect(answerOf(pick(pick(EMPTY_FORM, single, "A"), single, "B"), single).labels).toEqual(["B"]);
    expect(answerOf(pick(pick(EMPTY_FORM, multi, "A"), multi, "B"), multi).labels).toEqual(["A", "B"]);
  });

  it("never changes the form it was given", () => {
    const before = pick(EMPTY_FORM, single, "A");
    pick(before, single, "B");
    typeOther(before, single, "x");
    expect(before).toEqual({ selections: { "Which?": ["A"] }, otherText: {} });
    expect(EMPTY_FORM).toEqual({ selections: {}, otherText: {} });
  });
});

describe("answerText", () => {
  it("joins the labels picked, with Other's trimmed text last", () => {
    expect(answerText({ labels: ["A"], otherText: "" })).toBe("A");
    expect(answerText({ labels: [OTHER, "B"], otherText: " mine " })).toBe("B, mine");
  });
});

describe("summaryOf", () => {
  it("keeps pick order, Other as its trimmed text", () => {
    expect(summaryOf({ labels: [OTHER, "B"], otherText: " mine " })).toBe("mine, B");
  });

  it("drops a blank Other", () => {
    expect(summaryOf({ labels: ["A", OTHER], otherText: "" })).toBe("A");
  });
});
