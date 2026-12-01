import { describe, expect, it } from "vitest";
import { cardSubject, cardTerms, matchStoredCards, sameCard } from "./card-match";

const DELIVERY = "mcp__harness__delivery";
const DECLARED_TOOL = "mcp__harness__declared_tool";
const UPSTREAM_ISSUE = "mcp__harness__upstream_issue";

const card = (id: string, tool: string, proposal: Record<string, unknown>) => ({ id, card: { tool, proposal } });

/** A call voids only an answered card about the same thing (AFK-3074). */
describe("which stored cards a call takes and voids", () => {
  const prd = { kind: "delivery", product: "acme", target: "prd", version: "abc1234", changeSet: "[image] api sha256:1", what: "the api" };
  const stg = { ...prd, target: "stg", version: "def5678" };

  it("takes the identical card and voids nothing", () => {
    const cards = [card("a", DELIVERY, prd), card("b", DELIVERY, stg)];
    expect(matchStoredCards(cards, DELIVERY, { ...prd })).toEqual({ same: cards[0], void: [] });
  });

  it("leaves a card for another target standing", () => {
    const cards = [card("a", DELIVERY, prd)];
    expect(matchStoredCards(cards, DELIVERY, stg)).toEqual({ same: undefined, void: [] });
  });

  it("voids a card for the same target whose proposal moved", () => {
    const cards = [card("a", DELIVERY, prd), card("b", DELIVERY, stg)];
    expect(matchStoredCards(cards, DELIVERY, { ...prd, version: "0ff1ce0" }).void.map((q) => q.id)).toEqual(["a"]);
  });

  it("keeps kinds that share a slot and a name apart", () => {
    const target = { kind: "target", action: "change", product: "acme", name: "hub", current: ["a"], proposed: ["b"], spec: null };
    const chain = { kind: "chain", action: "change", product: "acme", name: "hub", current: ["a"], proposed: ["c"], spec: null };
    expect(matchStoredCards([card("t", DELIVERY, target)], DELIVERY, chain).void).toEqual([]);
    const remote = { kind: "remote", action: "set", product: "acme", repo: "api", current: null, proposed: "git@x:a.git" };
    const branch = { kind: "release-branch", action: "set", product: "acme", repo: "api", current: null, proposed: "release" };
    expect(matchStoredCards([card("r", DELIVERY, remote)], DELIVERY, branch).void).toEqual([]);
    // A push branch names the same repo too (AFK-10294).
    const pushing = { ...branch, kind: "push-branch" };
    expect(matchStoredCards([card("b", DELIVERY, branch)], DELIVERY, pushing).void).toEqual([]);
    // And so does a pull-request mode (AFK-10411).
    const prs = { ...branch, kind: "pull-requests" };
    expect(matchStoredCards([card("b", DELIVERY, pushing)], DELIVERY, prs).void).toEqual([]);
    const declaration = { kind: "declaration", action: "change", product: "acme", name: "plan", current: null, proposed: null, spec: null };
    const call = { kind: "call", product: "acme", tool: "plan", step: "plan", args: {}, asks: ["x"], lines: [] };
    expect(matchStoredCards([card("d", DECLARED_TOOL, declaration)], DECLARED_TOOL, call).void).toEqual([]);
  });

  it("leaves an Accept for one public-tracker issue standing through a filing of another (AFK-6129)", () => {
    const issue = { kind: "upstream-issue", product: "widget", tracker: "GitHub acme/widget", for: "AFK-1", title: "Crash on empty input", body: "Steps…", fields: {} };
    const other = { ...issue, title: "Typo in the README", body: "Line 3" };
    const cards = [card("u", UPSTREAM_ISSUE, issue)];
    expect(matchStoredCards(cards, UPSTREAM_ISSUE, other)).toEqual({ same: undefined, void: [] });
    expect(matchStoredCards(cards, UPSTREAM_ISSUE, { ...issue })).toEqual({ same: cards[0], void: [] });
    expect(matchStoredCards(cards, UPSTREAM_ISSUE, { ...issue, body: "Steps, redrafted" }).void.map((q) => q.id)).toEqual(["u"]);
  });

  it("never reaches a card on another slot", () => {
    expect(matchStoredCards([card("a", DELIVERY, prd)], DECLARED_TOOL, prd)).toEqual({ same: undefined, void: [] });
  });
});

/** A delivery card's Accept covers what the delivery writes, never the waiters it shows (AFK-2887). */
describe("what an Accept of a card covers", () => {
  const prd = { kind: "delivery", product: "acme", target: "prd", version: "abc1234", changeSet: "[image] api sha256:1", what: "the api" };
  const waiting = [{ ref: "ACME-1", title: "a todo the version lifts" }];

  it("leaves a delivery's waiters out of its terms", () => {
    expect(cardTerms(DELIVERY, { ...prd, waiting })).toEqual(prd);
    expect(sameCard(DELIVERY, { ...prd, waiting }, prd)).toBe(true);
    expect(sameCard(DELIVERY, prd, { ...prd, waiting: [...waiting, { ref: "ACME-2", title: "a Do parked on it" }] })).toBe(true);
  });

  it("takes an Accepted card whose waiters moved, and voids one whose change set or what moved", () => {
    const cards = [card("a", DELIVERY, { ...prd, waiting })];
    expect(matchStoredCards(cards, DELIVERY, prd)).toEqual({ same: cards[0], void: [] });
    expect(matchStoredCards(cards, DELIVERY, { ...prd, changeSet: "[image] api sha256:2", waiting }).void.map((q) => q.id)).toEqual(["a"]);
    expect(matchStoredCards(cards, DELIVERY, { ...prd, what: "the api and its worker", waiting }).void.map((q) => q.id)).toEqual(["a"]);
  });

  it("judges a tool's declaration on its spec and the row it was drawn over, never on the lines read from its steps' targets (AFK-2704)", () => {
    const spec = { description: "plan", steps: [{ step: "stg", credential: "k" }] };
    const drawn = { kind: "declaration", action: "change", product: "acme", name: "plan", current: ["on stg: can't run"], proposed: ["on stg: can't run"], spec, was: { ...spec, description: "old" } };
    const later = { ...drawn, current: ["on stg: as k"], proposed: ["on stg: as k"] };
    expect(cardTerms(DECLARED_TOOL, drawn)).toEqual({ kind: "declaration", action: "change", product: "acme", name: "plan", spec, was: drawn.was });
    expect(sameCard(DECLARED_TOOL, drawn, later)).toBe(true);
    expect(sameCard(DECLARED_TOOL, drawn, { ...later, was: spec })).toBe(false);
    expect(sameCard(DECLARED_TOOL, drawn, { ...later, spec: { ...spec, description: "plans" } })).toBe(false);
    // A card drawn before `was` keeps its lines, so a call judged on less never takes it.
    const { was: _was, ...unmarked } = drawn;
    expect(cardTerms(DECLARED_TOOL, unmarked)).toEqual(unmarked);
    expect(sameCard(DECLARED_TOOL, unmarked, drawn)).toBe(false);
  });

  it("covers every other shape whole, a `waiting` field included", () => {
    const declaration = { kind: "declaration", product: "acme", name: "promote", waiting };
    expect(cardTerms(DECLARED_TOOL, declaration)).toEqual(declaration);
    expect(sameCard(DECLARED_TOOL, declaration, { ...declaration, waiting: [] })).toBe(false);
  });
});
