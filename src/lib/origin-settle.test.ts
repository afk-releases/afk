import { describe, expect, it } from "vitest";
import { ENDED, MINE_NOW, NOT_HELD, NOT_OUT, planSettle, type SettleMode, type SettleSpec } from "./origin-settle";

/**
 * How an origin's `answer_questions` settles what is out with it (AFK-1106):
 * one plan for the live card and the held rows, with the two forward
 * behaviours kept side by side by `mode`. The engines that write it are
 * pinned in `session-manager-*.test.ts`; this pins what they are handed.
 */
const spec = (question: string, header: string, ...labels: string[]): SettleSpec => ({
  question,
  header,
  options: labels.map((label) => ({ label })),
});
const OUT = [
  spec("Where does it go?", "Where", "Sidebar", "Row"),
  spec("How wide is the column?", "Cap", "40", "80"),
  spec("When does it ship?", "When", "Now", "Later"),
];
const MODES: SettleMode[] = ["live", "held"];

describe("planSettle", () => {
  describe("in both modes", () => {
    /* AFK-13476: a forward names whose call it is, and the plan carries it; a loose end names nobody. */
    it.each(MODES)("%s: carries a forward's kind, and refuses one on a loose end with nothing applied", (mode) => {
      const plan = planSettle(OUT, [{ question: "Where", forward: true, kind: "verification", why: "the tech lead's" }], mode);
      expect(plan.forward).toEqual([expect.objectContaining({ question: "Where does it go?", kind: "verification" })]);
      const finding = [{ ...spec("Is the cap silent?", "Cap silent", "File it"), loose_end: true }];
      expect(() => planSettle(finding, [{ question: "Cap silent", forward: true, kind: "verification", why: "w" }], mode)).toThrow(/loose end, which names no role/);
    });

    it.each(MODES)("%s: answers by text or header, in order, with typed words and mine", (mode) => {
      const plan = planSettle(OUT, [
        { question: "Where does it go?", labels: ["Row"], why: "w" },
        { question: "cap", other: "60", labels: ["Other"], why: "c" },
        { question: "When", mine: true, why: "m" },
      ], mode);
      expect(plan.apply).toEqual([
        { at: 0, question: "Where does it go?", labels: ["Row"], mine: false, why: "w" },
        { at: 1, question: "How wide is the column?", labels: [], typed: "60", mine: false, why: "c" },
        { at: 2, question: "When does it ship?", labels: [], typed: MINE_NOW, mine: true, why: "m" },
      ]);
      expect(plan.forward).toEqual([]);
      expect(plan.notApplied).toEqual([]);
    });

    it.each(MODES)("%s: refuses a bad label with AFK-285's hint, the same words either way", (mode) => {
      const call = () => planSettle(OUT, [{ question: "Cap", labels: ["Other"], why: "w" }], mode);
      expect(call).toThrow(
        '"Cap" ("How wide is the column?"): no option labelled "Other" — "Other" is the card\'s button for typed words, not an option, so put the words in `other` and leave it out of `labels`. Give labels verbatim, or your own words in `other`. Nothing in this call was applied — every question is still out with you, so send the whole batch again.',
      );
    });

    it.each(MODES)("%s: refuses a bad label anywhere in the batch before anything applies", (mode) => {
      expect(() =>
        planSettle(OUT, [
          { question: "Where", labels: ["Row"], why: "w" },
          { question: "Cap", labels: ["41"], why: "w" },
        ], mode),
      ).toThrow(/no option labelled "41"\. .*Nothing in this call was applied/);
    });

    /* The Security standard keeps a card's consent for the user: routing never
       puts one out with an origin, and the plan refuses one that arrives. */
    it.each(MODES)("%s: never lets the origin answer a question only the user may", (mode) => {
      const forUser = { ...spec("May I run it?", "Run", "Yes", "No"), for_user: true };
      for (const q of [forUser]) {
        expect(() => planSettle([q], [{ question: q.question, labels: ["Yes"], why: "w" }], mode)).toThrow(
          /only the user may answer it, so forward it rather than answer it\. Nothing in this call was applied/,
        );
        expect(() => planSettle([q], [{ question: q.question, other: "go ahead", why: "w" }], mode)).toThrow(/only the user may/);
        expect(() => planSettle([q], [{ question: q.question, mine: true, why: "w" }], mode)).toThrow(/only the user may/);
        // Sending it on to the user is still the origin's to do.
        expect(planSettle([q], [{ question: q.question, forward: true, why: "theirs" }], mode).forward).toMatchObject([
          { question: q.question, why: "theirs" },
        ]);
      }
    });

    it.each(MODES)("%s: says why a name resolved to nothing", (mode) => {
      const plan = planSettle(OUT, [{ question: "Colour", labels: ["Red"], why: "w" }], mode);
      expect(plan.apply).toEqual([]);
      expect(plan.notApplied[0]).toMatchObject({ at: 0, question: "Colour", reason: expect.stringMatching(/^no routed question reads "Colour"/) });
    });
  });

  describe("live: stops at the first forward", () => {
    it("forwards what it passed over and what it marked, and answers nothing past it", () => {
      const plan = planSettle(OUT, [
        { question: "When", forward: true, why: "the user's call" },
        { question: "Where", labels: ["Row"], why: "w" },
        { question: "Cap", forward: true, why: "theirs too" },
      ], "live");
      expect(plan.apply).toEqual([]);
      expect(plan.stoppedAt).toBe(0);
      expect(plan.forwardWhy).toBe("the user's call");
      expect(plan.forward).toEqual([
        { question: "Where does it go?", passedOver: true },
        { question: "When does it ship?", why: "the user's call" },
        { question: "How wide is the column?", why: "theirs too" },
      ]);
      expect(plan.notApplied).toEqual([
        { at: 1, question: "Where does it go?", reason: "past a forward: it comes back to you once the user has answered what you forwarded" },
      ]);
    });

    it("leaves labels past a forward unchecked, since they never apply", () => {
      expect(() =>
        planSettle(OUT, [
          { question: "Where", forward: true, why: "w" },
          { question: "Cap", labels: ["41"], why: "w" },
        ], "live"),
      ).not.toThrow();
    });

    it("refuses an answer out of order, and names what is behind it", () => {
      const plan = planSettle(OUT, [
        { question: "Where", labels: ["Row"], why: "w" },
        { question: "When", labels: ["Now"], why: "w" },
        { question: "Cap", labels: ["40"], why: "w" },
      ], "live");
      expect(plan.apply.map((a) => a.question)).toEqual(["Where does it go?"]);
      expect(plan.stoppedAt).toBe(1);
      expect(plan.notApplied).toEqual([
        { at: 1, question: "When does it ship?", reason: 'not the question on offer: answer in the order given, from "Cap" ("How wide is the column?")' },
        { at: 2, question: "How wide is the column?", reason: 'behind an item that did not apply: "When does it ship?"' },
      ]);
    });

    it("refuses a question it already answered as no longer out", () => {
      const plan = planSettle(OUT, [
        { question: "Where", labels: ["Row"], why: "w" },
        { question: "Where", labels: ["Sidebar"], why: "w" },
      ], "live");
      expect(plan.notApplied).toEqual([{ at: 1, question: "Where does it go?", reason: ENDED }]);
    });

    it("says nothing is out with it when nothing is", () => {
      expect(planSettle([], [{ question: "Where", labels: ["Row"], why: "w" }], "live").notApplied).toEqual([
        { at: 0, question: "Where", reason: NOT_OUT },
      ]);
    });
  });

  describe("held: settles item by item, in any order", () => {
    it("forwards each its own, answers past a forward, and takes any order", () => {
      const plan = planSettle(OUT, [
        { question: "When", forward: true, why: "the user's call" },
        { question: "Cap", labels: ["40"], why: "c" },
        { question: "Where", labels: ["Row"], why: "w" },
      ], "held");
      expect(plan.forward).toEqual([{ at: 0, question: "When does it ship?", why: "the user's call" }]);
      expect(plan.apply.map((a) => [a.at, a.question])).toEqual([
        [1, "How wide is the column?"],
        [2, "Where does it go?"],
      ]);
      expect(plan.notApplied).toEqual([]);
      expect(plan.stoppedAt).toBeUndefined();
    });

    it("checks labels past a forward, since they apply", () => {
      expect(() =>
        planSettle(OUT, [
          { question: "Where", forward: true, why: "w" },
          { question: "Cap", labels: ["41"], why: "w" },
        ], "held"),
      ).toThrow(/no option labelled "41"/);
    });

    it("settles a question once in a call, and goes on past what it cannot", () => {
      const plan = planSettle(OUT, [
        { question: "Where", labels: ["Row"], why: "w" },
        { question: "Where", labels: ["Sidebar"], why: "w" },
        { question: "Colour", labels: ["Red"], why: "w" },
        { question: "Cap", labels: ["80"], why: "c" },
      ], "held");
      expect(plan.apply.map((a) => a.at)).toEqual([0, 3]);
      expect(plan.notApplied).toMatchObject([
        { at: 1, question: "Where does it go?", reason: NOT_HELD },
        { at: 2, question: "Colour", reason: expect.stringMatching(/^no routed question reads/) },
      ]);
    });

    /* AFK-13163: a Do moved to another pod held the same question twice, and
       the role's answer by header applied to neither copy. */
    it("settles by its header a question held twice in the same words, and still refuses a header two questions share", () => {
      const twice = [...OUT, spec("Where does it go?", "Where", "Sidebar", "Row")];
      const plan = planSettle(twice, [{ question: "where", labels: ["Row"], why: "w" }], "held");
      expect(plan.apply).toEqual([{ at: 0, question: "Where does it go?", labels: ["Row"], mine: false, why: "w" }]);
      expect(plan.notApplied).toEqual([]);
      const shared = [...OUT, spec("Where does it live?", "Where", "Sidebar", "Row")];
      expect(planSettle(shared, [{ question: "Where", labels: ["Row"], why: "w" }], "held").notApplied).toEqual([
        { at: 0, question: "Where", reason: expect.stringMatching(/^2 questions out with you are headed "Where"/) },
      ]);
    });
  });
});
