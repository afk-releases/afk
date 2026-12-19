import { describe, expect, it } from "vitest";
import { amendmentSets, linkedSets, setLimit, type AmendmentDecision, type PolicyAmendment } from "./policy-amendments";
import type { AmendedDocument } from "./amendments";

/*
 * AFK-14538: waiting amendments carrying one decision draw as one set,
 * whoever linked what, so long as the joined set breaks no set limit; `with`
 * links alone still decide what a filing joins.
 */

type Member = Pick<PolicyAmendment, "id" | "trustTodoId" | "createdAt" | "with" | "decision" | "document" | "rewrites" | "creates">;

const PLAN: AmendmentDecision = { kind: "plan", id: "plan-1" };

/** The nth amendment filed, on trust todo `t<n>`, an edit of the Security standard carrying PLAN unless told otherwise. */
const member = (n: number, over: Partial<Member> = {}): Member => ({
  id: `a${n}`,
  trustTodoId: `t${n}`,
  createdAt: `2026-12-16T12:${String(20 + n).padStart(2, "0")}:00Z`,
  with: [],
  decision: PLAN,
  document: "security_lead" as AmendedDocument,
  rewrites: null,
  creates: false,
  ...over,
});

const ids = (sets: Member[][]) => sets.map((s) => s.map((a) => a.id));

describe("the sets the Inbox draws (AFK-14538)", () => {
  it("joins one decision's lone amendment and its two linked chains into one set, in filing order", () => {
    // 16 Dec: one lone amendment, then a chain of three, then a chain of three not linked to it, all on one plan.
    const waiting = [
      member(1),
      member(2, { with: ["t3"] }),
      member(3, { with: ["t4"] }),
      member(4),
      member(6, { with: ["t5"] }),
      member(5, { with: ["t7"] }),
      member(7),
    ];
    expect(ids(linkedSets(waiting))).toEqual([["a1"], ["a2", "a3", "a4"], ["a5", "a6", "a7"]]);
    expect(ids(amendmentSets(waiting))).toEqual([["a1", "a2", "a3", "a4", "a5", "a6", "a7"]]);
  });

  it("keeps apart amendments carrying another decision or none, each set in the order of its oldest member", () => {
    const other: AmendmentDecision = { kind: "answer", id: "q-1" };
    const waiting = [member(1, { decision: null }), member(2, { decision: other }), member(3), member(4, { decision: null }), member(5, { decision: other }), member(6)];
    expect(ids(amendmentSets(waiting))).toEqual([["a1"], ["a2", "a5"], ["a3", "a6"], ["a4"]]);
  });

  it("joins a linked member naming no decision with its set's decision, the joined set in filing order", () => {
    const waiting = [member(1), member(2, { decision: null, with: ["t4"] }), member(3), member(4)];
    expect(ids(linkedSets(waiting))).toEqual([["a1"], ["a2", "a4"], ["a3"]]);
    expect(ids(amendmentSets(waiting))).toEqual([["a1", "a2", "a3", "a4"]]);
  });

  it("leaves a first draft carrying the decision apart, and joins the rest", () => {
    const waiting = [member(1), member(2, { creates: true, document: "architect" }), member(3, { document: "ops_manager" })];
    expect(ids(amendmentSets(waiting))).toEqual([["a1", "a3"], ["a2"]]);
  });

  it("leaves a rewrite apart where another member changes its document, and joins one on a document of its own", () => {
    const beside = [member(1), member(2, { rewrites: 4 }), member(3)];
    expect(ids(amendmentSets(beside))).toEqual([["a1", "a3"], ["a2"]]);
    const alone = [member(1), member(2, { rewrites: 4, document: "ops_manager" }), member(3)];
    expect(ids(amendmentSets(alone))).toEqual([["a1", "a2", "a3"]]);
  });

  it("leaves a whole linked set apart where one of its members breaks a limit, since its links hold it together", () => {
    const waiting = [member(1), member(2, { document: "ops_manager", with: ["t3"] }), member(3, { rewrites: 4 }), member(4)];
    expect(ids(amendmentSets(waiting))).toEqual([["a1", "a4"], ["a2", "a3"]]);
  });

  it("joins nothing for a decision where a linked set already carries two", () => {
    const waiting = [member(1), member(2, { with: ["t3"] }), member(3, { decision: { kind: "answer", id: "q-1" } }), member(4), member(5)];
    expect(ids(amendmentSets(waiting))).toEqual([["a1"], ["a2", "a3"], ["a4"], ["a5"]]);
  });
});

describe("the set limits (AFK-13045, AFK-14538)", () => {
  it("reads each limit, with the member that breaks it, and none on a set of one", () => {
    expect([
      setLimit([member(1)]),
      setLimit([member(1, { creates: true })]),
      setLimit([member(1), member(2)]),
      setLimit([member(1), member(2, { decision: { kind: "answer", id: "q-1" } })]),
      setLimit([member(1), member(2, { creates: true })])?.limit,
      setLimit([member(1), member(2, { rewrites: 1 })])?.limit,
      setLimit([member(1), member(2, { rewrites: 1, document: "ops_manager" })]),
    ]).toEqual([null, null, null, { limit: "decisions", count: 2 }, "first", "rewrite", null]);
    const rewrite = member(2, { rewrites: 1 });
    expect(setLimit([member(1), rewrite])).toEqual({ limit: "rewrite", member: rewrite });
  });
});
