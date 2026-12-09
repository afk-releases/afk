import { describe, expect, it } from "vitest";
import type { RoleJob } from "./domain/jobs";
import type { QuestionKind } from "./domain/sessions";
import {
  forwardKinds,
  goAheadBatch,
  headOf,
  kindsUnheard,
  namesADoc,
  nextHop,
  attendedRouteJob,
  roleFor,
  roleRouteJob,
  routes,
  type Fell,
  type Hop,
  type RouteFacts,
  type RouteSeat,
} from "./route-policy";

/**
 * The route's ladder (AFK-1105), one row per rule. `climb` walks `nextHop`
 * as `LiveSession` does: a reach rung comes back as the row says (fell,
 * unreachable, or reached, which ends it), `classify` answers the row's
 * kind, and any other rung falls unless the row says it ended the ladder.
 * What a row pins is the order of the rungs tried.
 */
type Outcome = "fell" | "unreachable" | "reached" | "ends";

function climb(
  facts: RouteFacts,
  outcomes: Partial<Record<Hop["to"], Outcome>> = {},
  classified: QuestionKind | null = null,
): string[] {
  const tried: Fell[] = [];
  const path: string[] = [];
  const f = { ...facts };
  for (let i = 0; i < 20; i++) {
    const hop = nextHop(f, tried);
    const name = "job" in hop ? `${hop.to}:${hop.job}` : hop.to;
    path.push(name);
    if (hop.to === "held" || hop.to === "rejoin" || hop.to === "card" || hop.to === "done") return path;
    if (hop.to === "classify") {
      f.classified = classified;
      continue;
    }
    const out = outcomes[hop.to] ?? "fell";
    if (out === "reached" || out === "ends") return path;
    // A settle resolves a pure batch's call: nothing is parked after it.
    if (hop.to === "settle" && f.findings === "pure") f.parked = false;
    tried.push({
      to: hop.to,
      ...(out === "unreachable" ? { unreachable: true, job: "job" in hop ? hop.job : undefined } : {}),
    });
  }
  throw new Error(`no end: ${path.join(" → ")}`);
}

const ALL: RoleJob[] = ["product_manager", "ux_manager", "tech_lead", "ops_manager", "security_lead"];
const seat = (asker: RouteSeat["asker"], rolesOn: RoleJob[] = [], origin = false): RouteSeat => ({ asker, rolesOn, origin });
const head = (over: { kind?: QuestionKind; hand?: boolean; product?: boolean } = {}) => headOf({ question: "Q?", ...over });

function place(s: RouteSeat, over: Partial<RouteFacts> = {}): RouteFacts {
  return { seat: s, leg: "place", sentBack: false, head: head(), across: null, ...over };
}

function forward(s: RouteSeat, over: Partial<RouteFacts> = {}): RouteFacts {
  return { seat: s, leg: "forward", sentBack: false, head: head(), hopped: false, forwarderJob: null, findings: "none", parked: true, ...over };
}

/** A batch as the go-ahead rung reads it, from each question's kind and whether it is a loose end or a hand-over. */
const batch = (...qs: { kind?: QuestionKind; loose_end?: boolean; hand?: boolean }[]) => goAheadBatch(qs);

describe("nextHop, the go-ahead check (AFK-10942)", () => {
  const verification = head({ kind: "verification" });
  it.each<[string, RouteFacts, Partial<Record<Hop["to"], Outcome>>, string[]]>([
    // Criterion 1: the batch that lifts the plan hold, after held, rejoin, sendBack and across, before the filer.
    ["the batch that lifts the plan hold goes to the check first", place(seat("do", ALL, true), { head: verification, goAhead: batch({ kind: "verification" }) }), { goAhead: "reached", origin: "reached" }, ["goAhead"]],
    ["on a Do with no filer it goes to the check before the role", place(seat("do", ALL), { head: verification, goAhead: batch({ kind: "verification" }) }), { goAhead: "reached" }, ["goAhead"]],
    ["a later batch goes to the filer as today", place(seat("do", ALL, true), { head: verification }), { origin: "reached" }, ["origin"]],
    ["a refill of what is held hears so first", place(seat("do", ALL, true), { head: verification, held: true, goAhead: batch({ kind: "verification" }) }), {}, ["held"]],
    ["what was sent back goes back first", place(seat("do", ALL, true), { head: verification, sentBack: true, goAhead: batch({ kind: "verification" }) }), { sendBack: "ends" }, ["sendBack"]],
    ["another product's role is asked, never the check", place(seat("do", ALL, true), { head: verification, across: { productId: "p2", job: "tech_lead" }, goAhead: batch({ kind: "verification" }) }), { across: "reached" }, ["across"]],
    // Criterion 6: a check that can't start: the batch climbs as today.
    ["a check that can't start falls to the filer, then the role", place(seat("do", ALL, true), { head: verification, goAhead: batch({ kind: "verification" }) }), { goAhead: "unreachable", role: "reached" }, ["goAhead", "origin", "role:tech_lead"]],
    // Criterion 2: never where a role owns any of it, read over the whole batch.
    ["a question marked ops anywhere keeps the batch from it", place(seat("do", ALL, true), { head: verification, goAhead: batch({ kind: "verification" }, { kind: "ops" }) }), { origin: "reached" }, ["origin"]],
    ["one marked security anywhere keeps it from the check", place(seat("do", ALL, true), { head: verification, goAhead: batch({ kind: "verification" }, { kind: "security" }) }), { origin: "reached" }, ["origin"]],
    ["one marked architecture anywhere keeps it from the check", place(seat("do", ALL, true), { head: verification, goAhead: batch({ kind: "verification" }, { kind: "architecture" }) }), { origin: "reached" }, ["origin"]],
    ["an unmarked one classified security behind a marked head keeps it from the check", place(seat("do", ALL, true), { head: verification, goAhead: batch({ kind: "verification" }, {}), classifiedAll: ["verification", "security"] }), { origin: "reached" }, ["origin"]],
    ["unmarked ones classified as no role's call go to the check", place(seat("do", ALL, true), { head: head(), goAhead: batch({}, {}), classifiedAll: ["product", null] }), { goAhead: "reached" }, ["goAhead"]],
    ["a loose end in the batch keeps it from the check", place(seat("do", ALL, true), { head: verification, goAhead: batch({ kind: "verification" }, { loose_end: true }) }), { origin: "reached" }, ["origin"]],
    ["a hand-over keeps it from the check, to the ops manager", place(seat("do", ALL, true), { head: head({ kind: "ops", hand: true }), goAhead: batch({ kind: "ops", hand: true }) }), { role: "reached" }, ["role:ops_manager"]],
    ["a head naming a role's own document goes to that role", place(seat("do", ALL, true), { head: verification, ownDoc: true, goAhead: batch({ kind: "verification" }) }), { role: "reached" }, ["role:tech_lead"]],
    ["a head twice unanswered goes to the person, never the check", place(seat("do", ALL, true), { head: verification, unanswered: true, goAhead: batch({ kind: "verification" }) }), {}, ["store", "card"]],
    ["an exploration's batch never meets it", place(seat("attended", ALL), { head: verification, goAhead: batch({ kind: "verification" }) }), { role: "reached" }, ["role:tech_lead"]],
  ])("%s", (_name, facts, outcomes, path) => {
    expect(climb(facts, outcomes)).toEqual(path);
  });

  it("classifies every unmarked question before it takes the batch, not the head alone", () => {
    expect(nextHop(place(seat("do", ALL, true), { head: verification, goAhead: batch({ kind: "verification" }, {}) }))).toEqual({ to: "classifyAll" });
    expect(nextHop(place(seat("do", ALL, true), { head: head(), goAhead: batch({}) }))).toEqual({ to: "classifyAll" });
    // A batch marked whole asks no classifier.
    expect(nextHop(place(seat("do", ALL, true), { head: verification, goAhead: batch({ kind: "verification" }, { kind: "product" }) }))).toEqual({ to: "goAhead" });
  });

  it("reads a routed command as a hand-over", () => {
    expect(goAheadBatch([{ kind: "ops", command: { title: "x" } }]).aside).toBe(true);
    expect(goAheadBatch([{ kind: "product" }, { kind: "bogus" }])).toEqual({ kinds: ["product", null], aside: false });
  });
});

describe("nextHop, placing a batch", () => {
  it.each<[string, RouteFacts, Partial<Record<Hop["to"], Outcome>>, string[]]>([
    // A refill is recognised before anything is asked again.
    ["a refill of what is held hears so again (AFK-555)", place(seat("do", ALL, true), { held: true, rejoin: true, sentBack: true }), {}, ["held"]],
    ["a refill of what is out rejoins its route (AFK-339)", place(seat("do", ALL, true), { rejoin: true, sentBack: true }), {}, ["rejoin"]],
    ["what a role sent on goes back to the Do (AFK-665)", place(seat("do", ALL, true), { sentBack: true }), { sendBack: "ends" }, ["sendBack"]],
    // A Do: origin, then a role, then the store, then the card.
    ["a Do's batch goes to its origin first (AFK-178)", place(seat("do", [], true)), { origin: "reached" }, ["origin"]],
    ["no roles on: origin, store, card", place(seat("do", [], true)), {}, ["origin", "store", "card"]],
    ["no filer, no roles: store, card", place(seat("do")), {}, ["store", "card"]],
    ["origin passes: the kind's role (AFK-339)", place(seat("do", ALL, true), { head: head({ kind: "ux" }) }), { role: "reached" }, ["origin", "role:ux_manager"]],
    ["an unreachable origin falls to the role too", place(seat("do", ALL, true), { head: head({ kind: "ux" }) }), { origin: "unreachable", role: "reached" }, ["origin", "role:ux_manager"]],
    ["a kind whose role is off goes to the product manager", place(seat("do", ["product_manager"], true), { head: head({ kind: "ux" }) }), { role: "reached" }, ["origin", "role:product_manager"]],
    ["neither on: nobody, the store and the card", place(seat("do", ["tech_lead"], true), { head: head({ kind: "ux" }) }), {}, ["origin", "store", "card"]],
    ["a role that is on but unreachable is held for (AFK-555)", place(seat("do", ALL, true), { head: head({ kind: "ux" }) }), { role: "unreachable", hold: "ends" }, ["origin", "role:ux_manager", "hold:ux_manager"]],
    ["a hold that can't be written is the card", place(seat("do", ALL, true), { head: head({ kind: "ux" }) }), { role: "unreachable" }, ["origin", "role:ux_manager", "hold:ux_manager", "store", "card"]],
    ["an unreachable ops manager with no hold marks the card (AFK-824)", place(seat("do", ALL, true), { head: head({ kind: "ops" }) }), { role: "unreachable" }, ["role:ops_manager", "hold:ops_manager", "opsUnreached", "store", "card"]],
    // Consent marked ops is the ops manager's, whoever filed the todo (AFK-4681).
    ["a question marked ops skips the origin for the ops manager", place(seat("do", ALL, true), { head: head({ kind: "ops" }) }), { origin: "reached", role: "reached" }, ["role:ops_manager"]],
    ["with the ops manager off a question marked ops goes to the origin first", place(seat("do", ["product_manager"], true), { head: head({ kind: "ops" }) }), { origin: "reached" }, ["origin"]],
    // A hand-over skips the origin where the ops manager is on (AFK-566).
    ["a hand-over skips the origin for the ops manager", place(seat("do", ALL, true), { head: head({ kind: "ops", hand: true }) }), { role: "reached" }, ["role:ops_manager"]],
    ["with the ops manager off a hand-over routes as any other", place(seat("do", ["product_manager"], true), { head: head({ kind: "ops", hand: true }) }), {}, ["origin", "role:product_manager", "store", "card"]],
    // A question about a role's own document goes to that role first (AFK-7439).
    ["a marked question naming its role's own document skips the filer", place(seat("do", ALL, true), { head: head({ kind: "verification" }), ownDoc: true }), { role: "reached" }, ["role:tech_lead"]],
    ["its role unreachable, it is held for, never sent to the filer", place(seat("do", ALL, true), { head: head({ kind: "verification" }), ownDoc: true }), { role: "unreachable", hold: "ends" }, ["role:tech_lead", "hold:tech_lead"]],
    ["one naming no document of its role goes to the filer first", place(seat("do", ALL, true), { head: head({ kind: "verification" }), ownDoc: false }), { origin: "reached" }, ["origin"]],
    // Another product's role: one hop, past the origin and this product's roles.
    ["across goes there first (AFK-595)", place(seat("do", ALL, true), { across: { productId: "p2", job: "ops_manager" } }), { across: "reached" }, ["across"]],
    ["across unreachable falls to the store, never the origin", place(seat("do", ALL, true), { across: { productId: "p2", job: "ops_manager" } }), { across: "unreachable" }, ["across", "store", "card"]],
    // Nothing routable — a for_user head, or a call, which needs for_user — routes nowhere.
    ["a for_user head is never routed", place(seat("do", ALL, true), { head: null }), {}, ["store", "card"]],
    // An exploration or a pass: a marked kind to its role (AFK-824, AFK-3126).
    ["an exploration's kind ops goes to the ops manager", place(seat("attended", ALL), { head: head({ kind: "ops" }) }), { role: "reached" }, ["role:ops_manager"]],
    ["an exploration's kind ux goes to the UX manager (AFK-3126)", place(seat("attended", ALL), { head: head({ kind: "ux" }) }), { role: "reached" }, ["role:ux_manager"]],
    ["an exploration's kind product goes to the product manager", place(seat("attended", ["product_manager"]), { head: head({ kind: "product" }) }), { role: "reached" }, ["role:product_manager"]],
    ["an exploration's kind whose role is off stays its own", place(seat("attended", ["product_manager"]), { head: head({ kind: "ux" }) }), {}, ["store", "card"]],
    ["an exploration's unreachable UX manager falls to its card, unmarked", place(seat("attended", ALL), { head: head({ kind: "ux" }) }), { role: "unreachable" }, ["role:ux_manager", "store", "card"]],
    // AFK-2431: the seat's roles are rolesTakingQuestions', so an architect with no accepted Architecture is not among them.
    ["an exploration's kind architecture goes to the architect", place(seat("attended", [...ALL, "architect"]), { head: head({ kind: "architecture" }) }), { role: "reached" }, ["role:architect"]],
    ["an exploration's kind architecture with the architect off or unsigned stays its own", place(seat("attended", ALL), { head: head({ kind: "architecture" }) }), {}, ["store", "card"]],
    ["an exploration's unmarked head is never classified", place(seat("attended", ALL), { head: head() }), {}, ["store", "card"]],
    ["an exploration with the ops manager off routes nothing", place(seat("attended", ["product_manager"]), { head: head({ kind: "ops" }) }), {}, ["store", "card"]],
    ["an exploration's unreachable ops manager marks its card, with no hold", place(seat("attended", ALL), { head: head({ kind: "ops" }) }), { role: "unreachable" }, ["role:ops_manager", "opsUnreached", "store", "card"]],
    // A role: another role's kind goes there, one hop (AFK-595).
    ["a role's question for another role's kind goes there", place(seat("product_manager", ALL), { head: head({ kind: "ops" }) }), { role: "reached" }, ["role:ops_manager"]],
    ["a role's question of its own kind stays its own", place(seat("ops_manager", ALL), { head: head({ kind: "ops" }) }), {}, ["store", "card"]],
    ["a role's unmarked question stays its own", place(seat("product_manager", ALL), { head: head() }), {}, ["store", "card"]],
    ["a role's unreachable role is neither held nor marked", place(seat("product_manager", ALL), { head: head({ kind: "ops" }) }), { role: "unreachable" }, ["role:ops_manager", "store", "card"]],
    // A role's question about a todo an exploration filed goes there first (AFK-8175).
    ["a role's question about an exploration's todo goes to it first", place(seat("tech_lead", ALL), { head: head(), subjectFiled: true }), { origin: "reached" }, ["origin"]],
    ["one marked for another role goes to the exploration before that role", place(seat("tech_lead", ALL), { head: head({ kind: "ux" }), subjectFiled: true }), { origin: "reached" }, ["origin"]],
    ["the exploration unreachable, it routes as before", place(seat("tech_lead", ALL), { head: head({ kind: "ux" }), subjectFiled: true }), { origin: "unreachable", role: "reached" }, ["origin", "role:ux_manager"]],
    ["the exploration unreachable, an unmarked one stays the role's", place(seat("tech_lead", ALL), { head: head(), subjectFiled: true }), {}, ["origin", "store", "card"]],
    ["a role's question marked ops skips the exploration for the ops manager", place(seat("tech_lead", ALL), { head: head({ kind: "ops" }), subjectFiled: true }), { origin: "reached", role: "reached" }, ["role:ops_manager"]],
    ["a role's hand-over skips the exploration", place(seat("tech_lead", ALL), { head: head({ hand: true }), subjectFiled: true }), { origin: "reached" }, ["store", "card"]],
    ["a role's question naming its own document skips the exploration", place(seat("tech_lead", ALL), { head: head(), subjectFiled: true, ownDoc: true }), { origin: "reached" }, ["store", "card"]],
    ["an exploration's question about a todo it names takes no such rung", place(seat("attended", ALL), { head: head(), subjectFiled: true }), { origin: "reached" }, ["store", "card"]],
    // A holder that ended twice without settling the head is passed by (AFK-11024).
    ["a head twice unanswered passes the origin and the roles to the store", place(seat("do", ALL, true), { head: head({ kind: "product" }), unanswered: true }), { origin: "reached", role: "reached" }, ["store", "card"]],
    ["a head twice unanswered skips the hold too", place(seat("do", ALL, true), { head: head({ kind: "ux" }), unanswered: true }), { role: "unreachable", hold: "ends" }, ["store", "card"]],
    ["a store that takes it ends the ladder", place(seat("do")), { store: "ends" }, ["store"]],
  ])("%s", (_name, facts, outcomes, path) => {
    expect(climb(facts, outcomes)).toEqual(path);
  });

  it("asks the classifier only once the role rung needs it, and only for a Do's unmarked head", () => {
    expect(climb(place(seat("do", ALL, true)), { origin: "reached" })).toEqual(["origin"]);
    expect(climb(place(seat("do", ALL, true)), { role: "reached" }, "security")).toEqual(["origin", "classify", "role:security_lead"]);
    // A failed classification goes to the product manager.
    expect(climb(place(seat("do", ALL, true)), { role: "reached" }, null)).toEqual(["origin", "classify", "role:product_manager"]);
    expect(climb(place(seat("do", ALL, true), { head: head({ kind: "ux" }) }), { role: "reached" })).not.toContain("classify");
  });
});

describe("nextHop, after the holder forwards", () => {
  it.each<[string, RouteFacts, Partial<Record<Hop["to"], Outcome>>, string[]]>([
    // Work questions get one role's look past the origin (adr/0022).
    ["an origin's forward gets a role's look (AFK-339)", forward(seat("do", ALL, true), { head: head({ kind: "ux" }) }), { role: "reached" }, ["role:ux_manager"]],
    ["one hop: a role's forward never reaches another role (adr/0022)", forward(seat("do", ALL, true), { head: head({ kind: "ux" }), hopped: true }), {}, ["store", "card"]],
    ["never back to who forwarded (AFK-392)", forward(seat("do", ALL, true), { head: head({ kind: "product" }), forwarderJob: "product_manager" }), {}, ["store", "card"]],
    ["a role origin's forward reaches any role but its own (AFK-344)", forward(seat("do", ALL, true), { head: head({ kind: "ux" }), forwarderJob: "product_manager" }), { role: "reached" }, ["role:ux_manager"]],
    ["unreachable is held for, as on placement (AFK-555)", forward(seat("do", ALL, true), { head: head({ kind: "ux" }) }), { role: "unreachable", hold: "ends" }, ["role:ux_manager", "hold:ux_manager"]],
    ["a role's forward goes back to the Do (AFK-665)", forward(seat("do", ALL, true), { head: head({ kind: "ux" }), hopped: true, sentBack: true }), { sendBack: "ends" }, ["sendBack"]],
    // An origin's forward of a work question goes back to the Do too
    // (AFK-2831), but only once a role its kind names has had its look
    // (AFK-2835): the send-back never jumps the role rung.
    ["an origin's forward reaches the role its kind names before any send-back", forward(seat("do", ALL, true), { head: head({ kind: "security" }), sentBack: true }), { role: "reached" }, ["role:security_lead"]],
    ["what falls past that role goes back to the Do (AFK-2831)", forward(seat("do", ALL, true), { head: head({ kind: "security" }), sentBack: true }), { sendBack: "ends" }, ["role:security_lead", "sendBack"]],
    ["an origin's forward with no role on goes back to the Do (AFK-2831)", forward(seat("do", [], true), { head: head({ kind: "ux" }), sentBack: true }), { sendBack: "ends" }, ["sendBack"]],
    ["nothing parked any more: done", forward(seat("do", ALL, true), { head: null, parked: false }), {}, ["done"]],
    ["no roles on: the store and the card", forward(seat("do", [], true), { head: head({ kind: "ux" }) }), {}, ["store", "card"]],
    // Loose ends (AFK-343, adr/0035).
    ["a pure batch of findings gets the product manager's look", forward(seat("do", ALL, true), { head: null, findings: "pure" }), { looseEnd: "reached" }, ["looseEnd"]],
    ["the product manager's own move 3 settles not mine (AFK-423)", forward(seat("do", ALL, true), { head: null, findings: "pure", forwarderJob: "product_manager" }), {}, ["settle", "done"]],
    ["an unreachable product manager settles not mine (AFK-1116)", forward(seat("do", ALL, true), { head: null, findings: "pure" }), { looseEnd: "unreachable" }, ["looseEnd", "settle", "done"]],
    ["the product manager off: settled not mine", forward(seat("do", ["ux_manager"], true), { head: null, findings: "pure" }), {}, ["settle", "done"]],
    ["a mixed batch settles its findings and routes its work", forward(seat("do", ALL, true), { head: head({ kind: "ux" }), findings: "mixed" }), { role: "reached" }, ["settle", "role:ux_manager"]],
    // An exploration's or a pass's batch has used its one hop.
    ["an exploration's ops manager forward falls to it", forward(seat("attended", ALL), { head: head({ kind: "ops" }), hopped: true }), {}, ["store", "card"]],
    // What the exploration a role's question reached forwards goes on by its kind (AFK-8175).
    ["an exploration's forward of a role's question reaches the role its kind names", forward(seat("tech_lead", ALL), { head: head({ kind: "ux" }) }), { role: "reached" }, ["role:ux_manager"]],
    ["an exploration's forward of a role's unmarked question goes back to it", forward(seat("tech_lead", ALL), { head: head(), sentBack: true }), { sendBack: "ends" }, ["sendBack"]],
    ["an exploration's forward of the role's own kind goes back to it", forward(seat("tech_lead", ALL), { head: head({ kind: "verification" }), sentBack: true }), { sendBack: "ends" }, ["sendBack"]],
  ])("%s", (_name, facts, outcomes, path) => {
    expect(climb(facts, outcomes)).toEqual(path);
  });
});

describe("which role", () => {
  it("a Do's mark wins, else the classifier, else the product manager", () => {
    const s = seat("do", ALL);
    expect(roleFor({ seat: s, head: head({ kind: "verification" }) })).toBe("tech_lead");
    expect(roleFor({ seat: s, head: head() })).toBeUndefined();
    expect(roleFor({ seat: s, head: head(), classified: "ops" })).toBe("ops_manager");
    expect(roleFor({ seat: s, head: head(), classified: null })).toBe("product_manager");
    expect(roleFor({ seat: seat("do", ["security_lead"]), head: head({ kind: "ux" }) })).toBeNull();
  });

  it("roleRouteJob and attendedRouteJob read the head and the roles on", () => {
    expect(roleRouteJob(ALL, "product_manager", head({ kind: "ops" })!)).toBe("ops_manager");
    expect(roleRouteJob(ALL, "product_manager", head({ kind: "ops", product: true })!)).toBeNull();
    expect(roleRouteJob(["product_manager"], "product_manager", head({ kind: "ops" })!)).toBeNull();
    expect(attendedRouteJob(ALL, head({ kind: "ops" })!)).toBe("ops_manager");
    expect(attendedRouteJob(ALL, head({ kind: "security" })!)).toBe("security_lead");
    expect(attendedRouteJob(ALL, head({ kind: "product" })!)).toBe("product_manager");
    expect(attendedRouteJob(ALL, head()!)).toBeNull();
    expect(attendedRouteJob(ALL, head({ kind: "ux", product: true })!)).toBeNull();
    expect(attendedRouteJob(["product_manager"], head({ kind: "ops" })!)).toBeNull();
  });

  it("routes says whether a batch's order is judged (AFK-283)", () => {
    expect(routes(seat("do"))).toBe(false);
    expect(routes(seat("do", [], true))).toBe(true);
    expect(routes(seat("do", ["ux_manager"]))).toBe(true);
    expect(routes(seat("attended", []))).toBe(false);
    expect(routes(seat("attended", ["product_manager"]))).toBe(true);
    expect(routes(seat("attended", ["ops_manager"]))).toBe(true);
    expect(routes(seat("tech_lead"))).toBe(true);
  });

  it("an invalid kind reads as unmarked", () => {
    expect(headOf({ kind: "nonsense" })?.kind).toBeNull();
    expect(headOf(undefined)).toBeNull();
  });
});

describe("namesADoc (AFK-7439)", () => {
  const docs = [
    { id: "1f2e3d4c-5b6a-4789-8abc-def012345678", title: "Verification standard" },
    { id: "7bcdef01-0000-4000-8000-000000000000", title: "Ops lessons" },
    { id: "0b1c2d3e-0000-4000-8000-000000000000", title: "Notes" },
  ];

  it("reads a title, whole and in any case", () => {
    expect(namesADoc("Will you add it to Verification standard rule 1.2 as worded?", docs)).toBe(true);
    expect(namesADoc("the verification STANDARD's 2.33", docs)).toBe(true);
    expect(namesADoc("Is the verification of this standard enough?", docs)).toBe(false);
  });

  it("reads an id whole, as a doc: link, or by the eight characters that open it", () => {
    expect(namesADoc("See [it](doc:1f2e3d4c-5b6a-4789-8abc-def012345678).", docs)).toBe(true);
    expect(namesADoc("a line of doc 7bcdef01 stops holding", docs)).toBe(true);
    expect(namesADoc("commit 7bcdef010 landed", docs)).toBe(false);
  });

  it("counts no title shorter than six characters", () => {
    expect(namesADoc("Notes on the release", docs)).toBe(false);
  });
});

/* AFK-13476: a filer's forward names whose call a question is, and the role rung looks there. */
describe("a forward's kind", () => {
  const kinds = forwardKinds([{ question: "Q?", kind: "verification" }, { question: "R?" }]);

  it("keeps only the questions a kind was given for", () => {
    expect(kinds).toEqual(new Map([["Q?", "verification"]]));
    expect(forwardKinds(undefined).size).toBe(0);
  });

  it("goes to the role its kind names where the Do's own mark names one that is off", () => {
    const facts = forward(seat("do", ["tech_lead", "ops_manager"], true), { head: head({ kind: "verification" }) });
    expect(climb(facts, { role: "reached" })).toEqual(["role:tech_lead"]);
    // The Do's own `product` mark, with no product manager on, gives the role rung nobody.
    expect(climb(forward(seat("do", ["tech_lead", "ops_manager"], true), { head: head({ kind: "product" }) }))).toEqual(["store", "card"]);
  });

  it("says which kinds no role hears: the role off, the forwarder's own, or a hop already spent", () => {
    const qs = [{ question: "Q?" }];
    const on = forward(seat("do", ["tech_lead"], true), { head: head({ kind: "verification" }) });
    const off = forward(seat("do", ["ops_manager"], true), { head: head({ kind: "verification" }) });
    expect([
      kindsUnheard(on, qs, kinds),
      kindsUnheard(off, qs, kinds),
      kindsUnheard({ ...on, forwarderJob: "tech_lead" }, qs, kinds),
      kindsUnheard({ ...on, hopped: true }, qs, kinds),
      kindsUnheard(on, qs, new Map()),
    ]).toEqual([[], ["Q?"], ["Q?"], ["Q?"], []]);
  });
});
