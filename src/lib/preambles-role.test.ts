import { describe, expect, it } from "vitest";
import { ROLE_COPY } from "./role-copy";
import {
  EXPLORATION_NAME_RULE,
  EPIC_OFFER_RULE,
  FINDER_EPIC_RULE,
  roleToolNames,
  EXPLORATION_RULE,
  ORIGIN_ANSWER_RULE,
  STANDARD_SETTLES_RULE,
  PRODUCT_MANAGER_ORIGIN_ANSWER_RULE,
  PRODUCT_MANAGER_EPIC_RULE,
  architecturePreamble,
  explorePreamble,
  ORIGIN_FORWARD_RULE,
  productPreamble,
  rolePreamble,
  UNMANAGED_ROLE_RULE,
  UNMANAGED_WORKSPACE,
  type RoleFacts,
} from "@/lib/preambles";
import { paragraphs, productBase } from "./preambles-testing";

describe("a product afk doesn't manage (AFK-2659)", () => {
  it("says its repos are mirrors to read, and tells nothing of landing, runs or a checkout", () => {
    const append = productPreamble({ ...productBase, commitsSinceArchPass: 0, landing: { lander: false, byHand: true }, unmanaged: true });
    expect(append).toContain(UNMANAGED_WORKSPACE);
    expect(append).not.toContain("**Direct to main**");
    expect(append).not.toContain("Nothing makes a two-repo change atomic");
    expect(append).not.toContain("A product's environments run in the cell");
    expect(productPreamble({ ...productBase, commitsSinceArchPass: 0 })).not.toContain(UNMANAGED_WORKSPACE);
  });
});

describe("a standing role", () => {
  const product = productPreamble({ ...productBase, commitsSinceArchPass: 0 });
  const role: RoleFacts = {
    self: "product manager",
    accountable: "product goals, the roadmap and the Plan.",
    documents: ["Roadmap", "Acceptance criteria"],
  };

  it("extends the product preamble with its accountability, tools and documents", () => {
    const append = rolePreamble({ basePreamble: product, role });
    expect(append.startsWith(product)).toBe(true);
    expect(append).toContain("standing role rather than a one-off conversation");
    expect(append).toContain(role.accountable);
    expect(append).toContain("`answer_questions`");
    expect(append).toContain("`add_todo`");
    expect(append).toContain("`create_doc`");
    expect(append).toContain("`edit_doc`");
    expect(append).toContain("`create_epic`");
    expect(append).toContain('"Roadmap" and "Acceptance criteria"');
    expect(append).toContain("your own documents");
  });

  it("names set_auto_mode to no role, the ops manager included (AFK-1010)", () => {
    const ops: RoleFacts = {
      self: "ops manager",
      accountable: "uptime, supportability, and what may be touched and when.",
      documents: ["Ops policy"],
    };
    expect(rolePreamble({ basePreamble: product, role: ops })).not.toContain("set_auto_mode");
  });

  /* AFK-10253: a Security lead on a hub with no query_history connection is
     served read_session alone, so its briefing names that in its place. */
  it.each([
    ["security_lead", "query_history reads each stretch", "read_session reads each stretch"],
    ["tech_lead", "(query_history reads them)", "(read_session reads them in each Verify's session)"],
  ] as const)("names query_history to the %s only where its seat is served it", (job, words, instead) => {
    const role = ROLE_COPY[job];
    const all = rolePreamble({ basePreamble: product, role });
    const served = new Set(roleToolNames(role).concat("query_history", "read_session"));
    const withHistory = rolePreamble({ basePreamble: product, role, served });
    served.delete("query_history");
    const without = rolePreamble({ basePreamble: product, role, served });
    for (const text of [all, withHistory]) expect(text).toContain(words);
    expect(without).toContain(instead);
    expect(without.slice(product.length)).not.toContain("query_history");
  });

  it("leaves no role's briefing naming query_history where its seat isn't served it", () => {
    for (const role of Object.values(ROLE_COPY)) {
      const served = new Set(roleToolNames(role).concat("read_session"));
      expect(rolePreamble({ basePreamble: product, role, served }).slice(product.length), role.self).not.toContain("query_history");
    }
  });

  /* AFK-342: no code template exists for a role's own document, so the
     Ops policy's shape is stated in prose here — the one role fact this is
     true of, hence `docShape` rather than a fifth hard-coded paragraph. */
  it("states the Ops policy's shape for the ops manager, and says nothing extra for a role with none", () => {
    const ops: RoleFacts = {
      self: "ops manager",
      accountable: "uptime, supportability, and what may be touched and when.",
      documents: ["Ops policy"],
      docShape: "The Ops policy is an environments document, not a narrative.",
    };
    expect(rolePreamble({ basePreamble: product, role: ops })).toContain(ops.docShape);
    expect(
      rolePreamble({ basePreamble: product, role }),
    ).not.toContain("environments document");
  });

  /* AFK-7135: a question that only explains an item already waiting is a
     second item for one act, so the ops manager's brief sends that why to
     the item's own what. */
  it("tells the ops manager an item's why goes in its own what, never a question of its own", () => {
    const text = rolePreamble({ basePreamble: product, role: ROLE_COPY.ops_manager });
    expect(text).toContain("The why of an item already waiting for the user goes in that item's own what — a delivery's `what`, an ask's body, an amendment's reason, a command's why — never in a question of its own");
    expect(rolePreamble({ basePreamble: product, role })).not.toContain("never in a question of its own");
  });

  /* AFK-7227: a Security standard change that only narrows is filed marked
     as narrowing, judged by afk's judge, and written as a notice the user can
     undo; the Security lead's brief says so, and no other role's does. */
  it("tells the Security lead how a narrowing is filed and what an Undo means, and no other role", () => {
    const text = rolePreamble({ basePreamble: product, role: ROLE_COPY.security_lead });
    expect(text).toContain("you file with file_trust's `narrowing: true`, as one old_string → new_string edit");
    expect(text).toContain("afk's judge reads it against the whole standard, never your title, body or why");
    expect(text).toContain("Never mark a widening, an accepted risk or a change to that exception as narrowing.");
    // AFK-7945: a mixed change and a reworded rule were both flagged narrowing.
    expect(text).toContain("Where one change narrows and also rewrites, file the narrowing alone as its own `narrowing: true` edit and the rest as an ordinary amendment.");
    expect(text).toContain("A correction that renames, re-homes or rewords a rule is not narrowing unless the new words allow nothing the old ones didn't: a new kind of data, a wider set of hosts or a new reading of an image allows more.");
    // AFK-9614: a relax-later rule, a change of control and a new-subject rule were flagged narrowing.
    expect(text).toContain(`Three more shapes are never narrowing, so file each as an amendment: a rule that says when it may later be relaxed ("accepted only where…") or that a gap stays open until a todo lands; a change to which control counts for a rule; and a new rule on a subject the standard didn't name before, since naming it says what is accepted there.`);
    // AFK-13473: retired conditional exceptions and open-gap markers were flagged narrowing, then refused.
    expect(text).toContain("(a tightening, an exception taken out whole that carries no condition or refusal of its own, a dropped name that grants nothing)");
    expect(text).not.toContain("a retired exception");
    expect(text).toContain(`Nor is retiring an exception that carries a condition or refusal or sits under Limits, since code holds any of those taken out, or a gap's "open until AFK-n lands" marker, since nothing in the change shows its control is live: file each as an amendment.`);
    expect(text).toContain("An Undo reaches you with the user's reason: take it as their word against the change.");
    expect(text).toContain("While the user is away, an amendment, or a narrowing afk's judge writes as a notice, is the only way the standard changes.");
    for (const other of ["ops_manager", "tech_lead", "architect", "delivery_lead"] as const) {
      expect(rolePreamble({ basePreamble: product, role: ROLE_COPY[other] })).not.toContain("`narrowing: true`");
    }
  });

  /* AFK-7230: a role forwards to the user only the calls its standard keeps
     for them, and rules on every other, so each role's brief names that list. */
  it("names in every role's brief the calls its standard keeps for the user, and tells it every other is its own", () => {
    for (const [job, copy] of Object.entries(ROLE_COPY)) {
      expect([job, copy.keeps?.endsWith(".")]).toEqual([job, true]);
      const text = rolePreamble({ basePreamble: product, role: copy });
      expect(text).toContain(`Your standard keeps these calls for the user: ${copy.keeps} Rule on every other call your own documents make, with your recommendation, and forward only a call that list names or one needing context only the user holds, saying which in the why. Another role's call goes back to be asked of that role by its kind, never to the user.`);
    }
    expect(rolePreamble({ basePreamble: product, role })).not.toContain("Your standard keeps these calls");
  });

  /* AFK-7407: the architect, told only the Architecture's title, never found
     its Architecture reference, and left a moved key out of it. A role that
     keeps a reference is told it by doc_id, or how to make it. */
  it("names a role's reference beside its documents by doc_id, or says how to make it, and nothing for a role with none", () => {
    const text = rolePreamble({ basePreamble: product, role: ROLE_COPY.architect, reference: { title: "Architecture reference", id: "ref-1" } });
    expect(text).toContain("you answer from your own documents, \"Architecture\". Read them on every wake");
    expect(text).toContain("Beside them: your Architecture reference (doc_id: ref-1), a document of your own. Read it with them, and write what belongs in it there, with `edit_doc` on that doc_id.");
    const none = rolePreamble({ basePreamble: product, role: ROLE_COPY.ops_manager, reference: { title: "Ops reference", id: null } });
    expect(none).toContain("Beside them: your Ops reference, a document of your own, which does not exist yet. `create_doc` under that title makes it among your own documents.");
    expect(rolePreamble({ basePreamble: product, role: ROLE_COPY.security_lead })).not.toContain("Beside them:");
  });

  it("tells the Delivery lead it places single todos, and that the user orders milestones and epics", () => {
    const keeps = ROLE_COPY.delivery_lead.keeps!;
    expect(keeps).toContain("the order of milestones and epics on Plan");
    expect(keeps).toContain("You order single todos, so a question about where a single todo goes is yours, and where the Balance standard names no rule for it, you decide its place yourself.");
  });

  it("tells the Security lead it rules a finding's tier and every call its standard makes, and keeps widenings for the user", () => {
    const keeps = ROLE_COPY.security_lead.keeps!;
    expect(keeps).toContain("a widening of the Security standard and an accepted risk");
    expect(keeps).toContain("You rule the tier of a finding, whether a design meets the fence, and every other call your standard makes.");
  });

  it("names the Ops policy's own sections for what the ops manager forwards, rather than copying their items", () => {
    const keeps = ROLE_COPY.ops_manager.keeps!;
    expect(keeps).toContain("*What is production* and *Always the user's own hand*");
    expect(keeps).toContain("any change to the policy, which reaches them as an amendment");
    expect(keeps).toContain("`ask` and `ask-destructive`");
  });

  /* The document-write habit is this preamble's own — true of a role and of
     nothing else, so it is not one of the shared consts an exploration or a
     pass also carries. */
  /* AFK-2659: on a product afk doesn't manage, what a role finds goes to the
     team's tracker through the agreement, and each role hears its own line. */
  it("tells a role on an unmanaged product where its filings go, then its own line, and says nothing of it elsewhere", () => {
    const lead: RoleFacts = { ...role, self: "security lead", unmanaged: "Scan its mirrors." };
    const append = rolePreamble({ basePreamble: product, role: lead, unmanaged: true });
    expect(append).toContain(`${UNMANAGED_ROLE_RULE} Scan its mirrors.`);
    expect(append).toContain("`add_todo` on this product files an issue in the team's own tracker");
    expect(append).toContain("`wiki: true`");
    expect(rolePreamble({ basePreamble: product, role: lead })).not.toContain(UNMANAGED_ROLE_RULE);
    expect(rolePreamble({ basePreamble: product, role, unmanaged: true })).toContain(UNMANAGED_ROLE_RULE);
  });

  it("tells a role to write back what its documents did not already say", () => {
    const append = rolePreamble({ basePreamble: product, role });
    expect(append).toContain("An answer they do not already imply is written into them");
    expect(append).toContain("in the same turn");
  });

  /* A role's origin-facing half is an exploration's: it may file todos, and
     its Do sessions ask it first. Its gate is not: no build-file-or-plan
     conversation, no canvas, no name to earn by filing. */
  it("hears an exploration's origin-facing rules but not its conversation gate", () => {
    const ux: RoleFacts = { self: "UX manager", accountable: "the product's UX.", documents: ["UX standard"] };
    const append = rolePreamble({ basePreamble: product, role: ux });
    expect(paragraphs(append)).toContain(ORIGIN_ANSWER_RULE);
    expect(paragraphs(append)).toContain(FINDER_EPIC_RULE);
    expect(append).not.toContain(EXPLORATION_RULE);
    expect(append).not.toContain(EXPLORATION_NAME_RULE);
  });

  /* AFK-1579: the UX manager and the tech lead decide what their standard
     settles and stage only taste it leaves open; a role without the mark
     (the product manager, the ops manager) hears nothing of it. */
  it("tells a design role to decide what its standard settles, and stage only taste", () => {
    const ux: RoleFacts = { self: "UX manager", accountable: "the product's UX.", documents: ["UX standard"], settlesByStandard: true };
    expect(paragraphs(rolePreamble({ basePreamble: product, role: ux }))).toContain(STANDARD_SETTLES_RULE);
    expect(rolePreamble({ basePreamble: product, role })).not.toContain(STANDARD_SETTLES_RULE);
    expect(STANDARD_SETTLES_RULE).toContain("While the user is not in this conversation");
    // A declined finding goes under the rule it breaks: the UX standard has
    // no Known deviations section (AFK-3457).
    expect(STANDARD_SETTLES_RULE).toContain("a *Known deviation:* paragraph under the UX standard's rule it breaks");
    expect(STANDARD_SETTLES_RULE).not.toContain("Known deviations");
    // No deck reports it any more (AFK-1905, AFK-1955).
    expect(STANDARD_SETTLES_RULE).not.toContain("information slide");
    expect(STANDARD_SETTLES_RULE).not.toMatch(/Stage a question/);
    expect(STANDARD_SETTLES_RULE).toContain("taste or direction");
  });

  /* AFK-1579: an origin answers with its recommendation, and forwards only
     for context the user holds, which its why names. */
  it("tells an origin to recommend, and forward only for the user's context", () => {
    for (const rule of [ORIGIN_ANSWER_RULE, PRODUCT_MANAGER_ORIGIN_ANSWER_RULE]) {
      expect(rule).toContain("Answer with your recommendation wherever you can");
      expect(rule).toContain(ORIGIN_FORWARD_RULE);
      expect(rule).not.toContain("Forward what neither settles");
    }
  });

  /* AFK-13476: an origin forwards to the user only what decision 6 keeps for
     them, or context only they hold, and a role's call by `kind`. */
  it("names what an origin forwards to the user, and sends a role's call to the role", () => {
    for (const words of ["destroys data or widens the fence", "a journey or still", "direction", "context only they hold", "what the user holds that you do not", "with `kind` naming it"]) {
      expect(ORIGIN_FORWARD_RULE).toContain(words);
    }
  });

  /* AFK-451: the product manager settles a loose end it takes by filing,
     declining or writing the roadmap — never a card — so its briefing says
     so, rather than contradicting the routed message it will be sent. */
  it("tells the product manager a taken loose end is filed or declined, with no card", () => {
    const append = paragraphs(rolePreamble({ basePreamble: product, role }));
    expect(append).toContain(PRODUCT_MANAGER_ORIGIN_ANSWER_RULE);
    expect(append).not.toContain(ORIGIN_ANSWER_RULE);
    expect(PRODUCT_MANAGER_ORIGIN_ANSWER_RULE).toContain("`mine: true`");
    expect(PRODUCT_MANAGER_ORIGIN_ANSWER_RULE).toContain("write it into the roadmap — no card");
    expect(PRODUCT_MANAGER_ORIGIN_ANSWER_RULE).not.toContain("the card to the user becomes yours");
  });

  /* AFK-496: ADR 0041 took away the card `EPIC_OFFER_RULE` offers an epic
     on, so the product manager makes one itself and reports it. Since
     AFK-2929 every other role files found work, which goes to upkeep: it
     neither offers an epic nor holds `create_epic`. */
  it("tells the product manager to make an epic itself, and every other role its filing goes to upkeep", () => {
    const append = paragraphs(rolePreamble({ basePreamble: product, role }));
    expect(append).toContain(PRODUCT_MANAGER_EPIC_RULE);
    expect(append).not.toContain(EPIC_OFFER_RULE);
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("you make one yourself, with no card");
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("a Do that asks you to group its builds");
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("`update_todo`'s `epic`");
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("On a single todo make none");
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("It needs no ask: the epic is its own record.");
    expect(PRODUCT_MANAGER_EPIC_RULE).not.toContain("information slide");
    expect(PRODUCT_MANAGER_EPIC_RULE).not.toContain("unasked: on the card");

    const ux: RoleFacts = { self: "UX manager", accountable: "the product's UX.", documents: ["UX standard"] };
    const other = paragraphs(rolePreamble({ basePreamble: product, role: ux }));
    expect(other).toContain(FINDER_EPIC_RULE);
    expect(other).not.toContain(EPIC_OFFER_RULE);
    expect(other).not.toContain(PRODUCT_MANAGER_EPIC_RULE);
    expect(roleToolNames(role)).toContain("create_epic");
    expect(roleToolNames(ux)).not.toContain("create_epic");
    expect(FINDER_EPIC_RULE).toContain("goes in no epic, so to upkeep");
  });

  it("tells a role its own ref, in its own words", () => {
    const append = rolePreamble({
      basePreamble: product,
      role,
      self: { ref: "WID-9", sessionName: "widget/WID-9" },
    });
    expect(append).toContain("This product manager is WID-9");
    expect(append).toContain("`widget/WID-9`");
  });

  it("is heard by no other session", () => {
    const append = rolePreamble({ basePreamble: product, role });
    for (const other of [
      product,
      explorePreamble({ productPreamble: product }),
      architecturePreamble({ productPreamble: product }),
    ]) {
      expect(other).not.toContain(role.accountable);
    }
    expect(append).not.toContain(EXPLORATION_RULE);
  });
});
