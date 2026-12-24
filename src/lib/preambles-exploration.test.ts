import { describe, expect, it } from "vitest";
import { ROLE_COPY } from "./role-copy";
import {
  EXPLORATION_NAME_RULE,
  EPIC_OFFER_RULE,
  FINDER_EPIC_RULE,
  EXPLORATION_RULE,
  ORIGIN_STORED_CARD_RULE,
  QUESTION_SUBJECT_RULE,
  PRODUCT_MANAGER_INBOX_CLAUSE,
  ON_ACTIVITY_RULE,
  PLAN_RULE,
  FILER_ANSWER_RULE,
  FOUND_WORK_FILING_RULE,
  FINDERS_TODO_RULE,
  ORIGIN_ANSWER_RULE,
  PLAN_CORRECTION_RULE,
  originClause,
  ACCEPTANCE_ROLE_CLAUSE,
  workReviewMessage,
  roleRoutedLooseEndMessage,
  LOOSE_END_READ_RULE,
  closeNudgeMessage,
  noWakeMessage,
  ceilingToldMessage,
  PROOF_STEPS_RULE,
  STAGING_STEPS_ASK_RULE,
  stagingStepsClause,
  noWakeRefusal,
  routedQuestionsMessage,
  architecturePreamble,
  stagingWalkRule,
  clientDocsPreamble,
  explorePreamble,
  EXPLORATION_PLACING_RULE,
  ORIGIN_FORWARD_RULE,
  EXPLORATION_HANDED_ON_RULE,
  HANDED_ON_ELSEWHERE_RULE,
  explorationAcceptanceRule,
  JOURNEY_FILER_RULE,
  explorationRolesRule,
  EXPLORATION_SHAPE_RULE,
  productPreamble,
  rolePreamble,
  todoPreamble,
} from "@/lib/preambles";
import { paragraphs, productBase } from "./preambles-testing";

/**
 * AFK-157. An exploration is the one product session told what it is — what it
 * yields, and that a design is drawn or written at the user's call — and every
 * other session that extends the product preamble, the codebase pass
 * included, is not.
 */
describe("the exploration", () => {
  const product = productPreamble({ ...productBase, commitsSinceArchPass: 0 });

  it("extends the product preamble with what an exploration is", () => {
    const append = explorePreamble({ productPreamble: product });
    expect(append.startsWith(product)).toBe(true);
    expect(paragraphs(append)).toContain(EXPLORATION_RULE);
  });

  /* AFK-3594: where filed work goes in the Plan is asked on the filing card,
     only for a new epic or milestone or a lone todo put ahead of upkeep, and
     placed with place_item on the answer's id. */
  it("asks where filed work goes in the Plan, and places it on the answer", () => {
    const append = paragraphs(explorePreamble({ productPreamble: product }));
    expect(append).toContain(EXPLORATION_PLACING_RULE);
    expect(EXPLORATION_PLACING_RULE).toMatch(/new epic or milestone/);
    expect(EXPLORATION_PLACING_RULE).toMatch(/`place_item`[^.]*`answerId`/);
    // AFK-13476: an exploration asked the user where a todo went whose epic had left Plan.
    expect(EXPLORATION_PLACING_RULE).toMatch(/Any other lone todo goes to upkeep, which the Delivery lead orders: ask nothing about it\. So does one whose epic has left Plan: file it with no epic, and ask nothing about its place/);
  });

  /* AFK-10210: where the product manager is on, afk hands it what the
     exploration files, so the exploration neither asks where it goes nor
     offers an epic; elsewhere, it is told that a product whose product
     manager is on takes what it files there. */
  it("hands what it files to the product manager where one is on, and says so elsewhere", () => {
    const on = paragraphs(explorePreamble({ productPreamble: product, rolesOn: ["product_manager"] }));
    expect(on).toContain(EXPLORATION_HANDED_ON_RULE);
    for (const rule of [EXPLORATION_PLACING_RULE, EPIC_OFFER_RULE, HANDED_ON_ELSEWHERE_RULE, explorationAcceptanceRule()]) expect(on).not.toContain(rule);
    expect(EXPLORATION_HANDED_ON_RULE).toMatch(/writes the criteria, records the decision on the Roadmap as the person's, groups the todos into an epic and places them/);
    expect(EXPLORATION_HANDED_ON_RULE).toMatch(/make no epic, even one the person names, since the product manager makes it, and ask them neither where the work goes on Plan nor about an epic/);
    expect(EXPLORATION_HANDED_ON_RULE).toMatch(/disagrees with the work, it asks you/);

    const off = paragraphs(explorePreamble({ productPreamble: product, rolesOn: ["ops_manager"] }));
    for (const rule of [EXPLORATION_PLACING_RULE, EPIC_OFFER_RULE, HANDED_ON_ELSEWHERE_RULE, explorationAcceptanceRule()]) expect(off).toContain(rule);
    expect(off).not.toContain(EXPLORATION_HANDED_ON_RULE);
    expect(HANDED_ON_ELSEWHERE_RULE).toMatch(/make no epic there \(`create_epic` refuses one\)/);

    const client = paragraphs(clientDocsPreamble({ client: { name: "C" }, products: [{ id: "p", name: "P", status: "active", productManager: true }], docs: [], totalDocs: 0 }));
    expect(client).toContain(HANDED_ON_ELSEWHERE_RULE);
    expect(client.join("\n")).toContain('"productManager":true');
  });

  /* AFK-10329: afk's UX manager and a UX pass on afk walk staging's board
     through staging_reads, and are told so; a pass anywhere else hears nothing. */
  it("tells a UX pass on afk, and afk's UX manager, that they walk staging's board", () => {
    expect(paragraphs(architecturePreamble({ productPreamble: product, kind: "UX pass", walksStaging: true }))).toContain(stagingWalkRule("you"));
    expect(architecturePreamble({ productPreamble: product, kind: "UX pass" })).not.toContain("staging_reads");
    const uxManager = (served: string[]) => rolePreamble({ basePreamble: product, role: ROLE_COPY.ux_manager, served: new Set(served) });
    expect(uxManager(["read_todo", "staging_reads"])).toContain(stagingWalkRule("you and your UX pass"));
    expect(uxManager(["read_todo"])).not.toContain("staging_reads");
    expect(stagingWalkRule("you")).toMatch(/read-only.*every answer refused.*not main's head/);
  });

  /* AFK-530, AFK-1905: on a product whose product manager is on, a pass's
     own card reaches a user who is not in it as a stored card in the Inbox,
     naming its subject, and it is told so; an exploration hears nothing. */
  it("says where a pass's own card goes on a product whose product manager is on, and only a pass's", () => {
    expect(explorePreamble({ productPreamble: product })).not.toContain(ORIGIN_STORED_CARD_RULE);
    const pass = paragraphs(architecturePreamble({ productPreamble: product, namesSubjects: true }));
    expect(pass).toContain(ORIGIN_STORED_CARD_RULE);
    expect(pass).toContain(QUESTION_SUBJECT_RULE);
    expect(architecturePreamble({ productPreamble: product })).not.toContain(ORIGIN_STORED_CARD_RULE);
    expect(ORIGIN_STORED_CARD_RULE).not.toMatch(/only the ops manager interrupts/);
    // Nothing of it is staged at a sitting any more.
    for (const rule of [ORIGIN_STORED_CARD_RULE, QUESTION_SUBJECT_RULE]) {
      expect(rule).toMatch(/Inbox/);
      expect(rule).not.toMatch(/sitting|slide|staged/);
    }
  });

  /* AFK-1905, P1 of AFK-1909's plan: the product manager asks what blocks
     work in the Inbox, keeps direction to a proposal slide, and asks
     nothing while the user sits a deck with it. */
  it("tells the product manager to ask what blocks work in the Inbox, and to propose direction", () => {
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toMatch(/ask what blocks work with `ask_questions`/);
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toMatch(/goes to their Inbox/);
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toMatch(/Direction is a proposal \(`propose`\), its own Inbox item/);
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toMatch(/ask nothing with `ask_questions`/);
  });

  /* The gate is why the paragraph exists: the tap-to-pay exploration held the
     canvas, wrote a proposal for 100 minutes, and never asked. And a plan or
     design is placed by an owner a tool can name. */
  it("states the design gate, and where a plan or design lives", () => {
    expect(EXPLORATION_RULE).toContain("drawn or written as a proposal");
    // AFK-847: drawn with afk's own skill, published to afk and linked as
    // design:, with nothing left of the Artifact tool or Claude Design.
    expect(EXPLORATION_RULE).toContain("`afk:design`");
    expect(EXPLORATION_RULE).toContain("`publish_design`");
    expect(EXPLORATION_RULE).toContain("design:<id>");
    // AFK-2643: the card draws only on a line of its own, so the rule says
    // where to put the link, never "in prose".
    expect(EXPLORATION_RULE).toContain("on a line of its own the link draws as a card");
    expect(EXPLORATION_RULE).toContain("inside a sentence it is a link that shows the still on hover");
    expect(EXPLORATION_RULE).not.toContain("link it in prose");
    expect(EXPLORATION_RULE).not.toMatch(/Artifact|quickstart|Claude Design|canvas/);
    expect(EXPLORATION_RULE).toContain("the user's call");
    expect(EXPLORATION_RULE).toContain("then wait");
    // AFK-1315: the plan stays on the exploration, made one with make_plan.
    expect(EXPLORATION_RULE).not.toContain("epic_id");
    expect(EXPLORATION_RULE).toContain("`make_plan`");
    expect(EXPLORATION_RULE).toContain("never go on an epic");
    // AFK-235: the gate lost the epic. A canvas is found by the details pane
    // and a proposal is a draft; the epic is offered on the todos' card.
    expect(EXPLORATION_RULE).not.toContain("offer its epic on the same card");
    expect(EXPLORATION_RULE).toContain("`draft: true`");
  });

  /* AFK-308: the gate settles the form once, here, and both its answers have
     to survive the trip down to the Do sessions. A decline is written into
     `## Decided` as a decision — four Do sessions closed "no canvas" after
     asking a question the user had already answered — and a canvas the epic
     was declined for is linked from every todo whose screens it covers, not
     only the one it most concerns. */
  it("sends the gate's two answers down to the todos", () => {
    expect(EXPLORATION_RULE).toContain("a decision too");
    expect(EXPLORATION_RULE).toContain("`## Decided`");
    expect(EXPLORATION_RULE).toContain("not drawn, on the user's call");
    expect(EXPLORATION_RULE).toContain("every todo whose screens it covers");
  });

  /* AFK-235: AFK-218 carded its scope on turn one and offered an epic before
     drawing, because this paragraph made every exploration the first step of
     a delivery. It is a conversation until the user says otherwise. */
  it("explores until the user says to build, file or plan", () => {
    expect(EXPLORATION_RULE).toContain("a conversation until the user says to build, file or plan");
    expect(EXPLORATION_RULE).toContain("the work you would recommend starts only on that signal too");
  });

  /* The codebase pass hears the product preamble unextended, so it must
     not carry the paragraph; nor may either of a todo's jobs, which are not
     explorations, nor a client session, which holds no canvas. */
  it("is heard by no other session", () => {
    const onTodo = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: true,
      attachments: [],
    };
    for (const append of [
      product,
      architecturePreamble({
        productPreamble: product,
        self: { ref: "WID-4", sessionName: "widget/WID-4" },
      }),
      todoPreamble(onTodo),
      clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 }),
    ]) {
      expect(append).not.toContain(EXPLORATION_RULE);
    }
  });

  /* AFK-174. A session above a todo is told its own ref, as a todo session is
     told its name, so it cites itself by ref rather than by uuid prefix — which
     is how AFK-161 and AFK-163 had to cite the exploration that filed them. */
  it("tells an exploration, a pass and a client session their own ref", () => {
    const cases: [string, string][] = [
      [
        explorePreamble({
          productPreamble: product,
          self: { ref: "WID-12", sessionName: "widget/WID-12" },
        }),
        "`widget/WID-12`",
      ],
      [
        architecturePreamble({
          productPreamble: product,
          self: { ref: "WID-13", sessionName: "widget/WID-13" },
        }),
        "`widget/WID-13`",
      ],
      [
        clientDocsPreamble({
          client: { name: "C" },
          products: [],
          docs: [],
          totalDocs: 0,
          self: { ref: "WID-14", sessionName: "client/WID-14" },
        }),
        "`client/WID-14`",
      ],
    ];
    for (const [append, name] of cases) {
      expect(append).toMatch(/is WID-1\d: a ref names a piece of intent/);
      expect(append).toContain(name);
      expect(append).toContain("never by its session id");
    }
  });

  /* An exploration born before refs was never backfilled, so it has nothing
     to say about itself — and a pass without one hears the product preamble
     exactly as it did. */
  it("says nothing of a ref a session was never minted", () => {
    expect(explorePreamble({ productPreamble: product })).not.toContain("a ref names");
    expect(architecturePreamble({ productPreamble: product })).not.toContain("a ref names");
  });

  /* AFK-175: when an exploration names itself. Its own paragraph because a
     client's exploration hears it too, and neither of a todo's jobs does —
     they have no name to give.

     It said when to end, too, until AFK-265 (ADR 0033): the platform reads
     that from the rest verdict now, and no preamble anywhere asks a session
     to declare its own finish. The absence is asserted below, at every
     altitude, because a rule that comes back would put the instruction back
     in front of the observation. */
  it("says when to name itself, at both altitudes an exploration runs", () => {
    const client = clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 });
    for (const append of [explorePreamble({ productPreamble: product }), client]) {
      expect(paragraphs(append)).toContain(EXPLORATION_NAME_RULE);
    }
    expect(EXPLORATION_NAME_RULE).toContain("`set_title`");

    const onTodo = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: true,
      attachments: [],
    };
    for (const append of [
      product,
      todoPreamble(onTodo),
    ]) {
      expect(append).not.toContain(EXPLORATION_NAME_RULE);
    }
  });

  /* AFK-265, ADR 0033: no preamble asks a session to end itself. A session
     that has finished is ended by the platform, from the verdict that reads
     the end of its turn — and telling it so would be telling it a model reads
     its last message, which invites it to write for the classifier. The one
     `end_session` left is a todo's board tool, which `ON_ACTIVITY_RULE` names
     for `stop` and for parking, and neither is a finish. */
  it("asks no session to declare its own finish", () => {
    const onTodo = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: true,
      attachments: [],
    };
    const everywhere = [
      product,
      explorePreamble({ productPreamble: product }),
      architecturePreamble({ productPreamble: product }),
      clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 }),
      todoPreamble(onTodo),
    ];
    for (const append of everywhere) {
      expect(append).not.toContain("end it with `end_session`");
      expect(append).not.toContain("waiting on nothing");
    }
    // And the survivor is the board's, on a todo and nowhere else.
    expect(ON_ACTIVITY_RULE).toContain("`end_session` with `stop: true`");
    expect(explorePreamble({ productPreamble: product })).not.toContain("end_session");
  });

  /* AFK-191, then AFK-207: a group is granted by the user, never assumed —
     the pill's rule became the epic's. The rule is heard wherever todos are filed — an exploration at either
     altitude, and the codebase pass, which files them in quantity. The
     pass hears the finish beside it, since its card parks on *needs you* the
     same way; it hears no naming rule, because the platform has already
     named it by its date. Since AFK-2929 the pass files found work, which
     goes to upkeep, so it hears that instead of the offer. */
  it("asks for the epic rather than assuming it, wherever an exploration files todos", () => {
    const client = clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 });
    const pass = architecturePreamble({
      productPreamble: product,
      self: { ref: "AFK-1", sessionName: "widget/AFK-1" },
    });
    for (const append of [explorePreamble({ productPreamble: product }), client]) {
      expect(paragraphs(append)).toContain(EPIC_OFFER_RULE);
    }
    expect(paragraphs(pass)).not.toContain(EPIC_OFFER_RULE);
    expect(paragraphs(pass)).toContain(FINDER_EPIC_RULE);
    expect(EPIC_OFFER_RULE).toContain("never make one unasked");
    // Joining an open epic is the filer's own call (AFK-3126).
    expect(EPIC_OFFER_RULE).toContain("is yours, by the epic test, so never ask it");
    expect(EPIC_OFFER_RULE).not.toContain("an existing one they belong to");
    expect(EPIC_OFFER_RULE).toContain("`create_epic`");
    expect(paragraphs(pass)).not.toContain(EXPLORATION_NAME_RULE);
    expect(product).not.toContain(EPIC_OFFER_RULE);
  });

  /* AFK-3126: an exploration's marked questions reach the roles that are on,
     so its briefing says which to mark, and where the UX manager is on the
     draw gate is that role's. With no role on it hears none of it. */
  it("tells an exploration which questions to mark for a role, and gives the draw gate to the UX manager", () => {
    expect(explorationRolesRule([])).toBeNull();
    expect(explorePreamble({ productPreamble: product })).not.toContain("This product has standing roles: mark `kind`");
    const pmOnly = explorationRolesRule(["product_manager"])!;
    expect(pmOnly).toContain("it goes to that role where it is on");
    expect(pmOnly).toContain("leave unmarked the direction you are shaping with the user");
    expect(pmOnly).not.toContain("UX manager's call");
    const withUx = explorationRolesRule(["product_manager", "ux_manager"])!;
    expect(withUx).toContain("Whether a design is drawn or written is the UX manager's call here");
    expect(withUx).toContain("`kind: ux`");
    const append = paragraphs(explorePreamble({ productPreamble: product, rolesOn: ["ux_manager"] }));
    expect(append).toContain(explorationRolesRule(["ux_manager"])!);
    // Heard after the exploration rule whose draw gate it overrides.
    expect(append.indexOf(explorationRolesRule(["ux_manager"])!)).toBeGreaterThan(append.indexOf(EXPLORATION_RULE));
  });

  /* AFK-3634: where the product manager is off, an exploration is served
     set_acceptance, so its briefing hands it the product manager's clause on
     writing criteria; where the role is on, it hears none of it. */
  it("tells an exploration to write the criteria of what it files only where the product manager is off", () => {
    const off = paragraphs(explorePreamble({ productPreamble: product, rolesOn: ["ux_manager"] }));
    expect(off).toContain(explorationAcceptanceRule());
    expect(explorationAcceptanceRule()).toContain(ACCEPTANCE_ROLE_CLAUSE);
    expect(explorationAcceptanceRule()).toContain("no product manager on");
    expect(paragraphs(explorePreamble({ productPreamble: product }))).toContain(explorationAcceptanceRule());
    expect(explorePreamble({ productPreamble: product, rolesOn: ["product_manager"] })).not.toContain("`set_acceptance`");
  });

  /* AFK-7458: every exploration holds add_journey, product manager on or
     off, so every one hears that a demo is never a journey. */
  it("tells every exploration that a filer mints no journey for a todo's demo", () => {
    expect(JOURNEY_FILER_RULE).toContain("A todo's demo is a `Journey:` line in prose, never a journey: mint none for it, whoever asks, its Do included.");
    expect(JOURNEY_FILER_RULE).toContain("something a person does end to end, which many todos change");
    expect(JOURNEY_FILER_RULE).toContain("only on a person's yes to its title, roles and why");
    for (const rolesOn of [undefined, ["ux_manager"] as const, ["product_manager"] as const]) {
      expect(paragraphs(explorePreamble({ productPreamble: product, rolesOn }))).toContain(JOURNEY_FILER_RULE);
    }
  });

  /* AFK-2431: where the architect takes questions (on, its Architecture
     accepted — the seat's rolesOn is rolesTakingQuestions'), a plan that
     changes the product's shape asks it before the filing card. */
  it("tells an exploration to ask its architect before filing a change of shape, only where the architect takes questions", () => {
    expect(explorationRolesRule(["product_manager"])).not.toContain(EXPLORATION_SHAPE_RULE);
    const withArchitect = explorationRolesRule(["architect"])!;
    expect(withArchitect).toContain(EXPLORATION_SHAPE_RULE);
    expect(EXPLORATION_SHAPE_RULE).toContain("`kind: architecture` before the card that puts the todos to the user");
    expect(EXPLORATION_SHAPE_RULE).toContain("`design`");
    expect(EXPLORATION_SHAPE_RULE).toContain("with a need on the trust todo");
  });

  /* AFK-178: a Do's questions come to the exploration that filed its todo
     first. Heard wherever an exploration files todos, and restated in the
     message that carries the questions, because the origins it reaches are old
     sessions whose briefing predates the rule (adr/0008). */
  it("tells an exploration it answers its todos' Do sessions, by re-deriving", () => {
    const client = clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 });
    expect(paragraphs(explorePreamble({ productPreamble: product }))).toContain(ORIGIN_ANSWER_RULE);
    expect(paragraphs(client)).toContain(ORIGIN_ANSWER_RULE);
    expect(product).not.toContain(ORIGIN_ANSWER_RULE);
    expect(ORIGIN_ANSWER_RULE).toContain("`answer_questions`");
    expect(ORIGIN_ANSWER_RULE).toContain("never by quoting your document");
    expect(PLAN_RULE).toContain("put their questions to this exploration first");

    const message = routedQuestionsMessage({
      todo: { ref: "AFK-178", title: "Route the cards" },
      questions: [{ question: "Cap?", options: [{ label: "40", recommended: true }, { label: "80" }] }],
    });
    expect(message).toContain("`answer_questions` call (todo: AFK-178)");
    expect(message).toContain("never by quoting your document");
    expect(message).toContain("consent to act");
    // A grill arrives in batches, and an origin that ends itself between them
    // is revived once per batch — the platform ends the one it woke.
    expect(message).toContain("Do not end the session for this");
    expect(message).toContain('"question": "Cap?"');
  });

  /* AFK-432: the platform's nudge for a Do that sounds finished with its todo
     still open, in place of the user asking "so are you done?" by hand. */
  it("gives a nudged Do its ways out: close it, wait on what is outstanding, or ask", () => {
    const message = closeNudgeMessage({ ref: "AFK-407", title: "Land the thing" });
    expect(message).toContain("AFK-407");
    expect(message).toContain('"Land the thing"');
    for (const tool of ["`close_todo`", "`wait_for`", "`rest_until`", "`ask_questions`"]) expect(message).toContain(tool);
    expect(message).not.toContain("say what it is");
  });

  /* AFK-3840: a Do parked as still asking was never told that its todo held
     nothing to wake it, so afk tells it once before the park. */
  it("tells a Do nothing will wake it, and names every way to wait or end", () => {
    const message = noWakeMessage({ ref: "AFK-407", title: "Land the thing" });
    expect(message).toContain("Nothing will wake this session");
    expect(message).toContain('AFK-407 "Land the thing"');
    for (const tool of ["`wait_for`", "`rest_until`", "`close_todo`", "`ask_questions`"]) expect(message).toContain(tool);
    expect(message).toContain("Inbox");
  });

  /* AFK-13477: a Do resting an hour on its own task is told once before the
     ceiling parks it, so a long run and a hung one each get their way out. */
  it("tells a Do its task has run an hour, and names each way on", () => {
    const message = ceilingToldMessage({ ref: "AFK-407", title: "Land the thing" });
    expect(message).toContain("**You have waited an hour on your background task.**");
    expect(message).toContain('AFK-407 "Land the thing"');
    expect(message).toContain("Read its output now. If it hangs, or finished without telling you, stop it and carry on with your work.");
    expect(message).toContain("If it is still making progress, end your turn and leave it running: afk parks this session if it is still waiting on it an hour from now, and the task ends with the park.");
    expect(message).toContain("If you are waiting on something other than your own task, wait on it: `wait_for` the todo, delivery, landing or condition, or `rest_until` a time.");
  });

  /* AFK-13477: a proof's steps are the Do's own, its routes on afk, and afk's ops manager's line on staging's board. */
  it("words each route a Do would otherwise hand the user", () => {
    expect(PROOF_STEPS_RULE).toContain("A proof's steps, and a live check's reading, are your own work wherever software can take them.");
    expect(PROOF_STEPS_RULE).toContain("Where you can't see a page, read what it shows from the stored rows behind it, or make that state on a copy of your own and look there;");
    expect(PROOF_STEPS_RULE).toContain("where a reading only needs an act people make in the ordinary course of their work, such as opening a page or a terminal, wait for that act rather than asking someone to make it;");
    expect(PROOF_STEPS_RULE).toContain("a word meant for another session goes to it from you, with `SendMessage`, never through a person.");
    expect(PROOF_STEPS_RULE).toContain("A step only a person can take, which nobody takes in the ordinary course, stays a question to them: a sign-in, a run on their own machine or on a board no session reaches, or a decision their calls keep.");
    const afk = stagingStepsClause(true);
    expect(afk).toContain("`staging_steps` takes those steps on staging's board: a fixture product's pages, a session started on a fixture product, and a message to a fixture session, each told as Proof session's, a peer's.");
    expect(afk).toContain("is `wait_for` an `occurrence` of that `route`, such as `POST /api/terminal` for a terminal opened or `GET /api/metrics` for a look at Metrics.");
    expect(stagingStepsClause(false)).toBe("");
    expect(STAGING_STEPS_ASK_RULE).toContain("a step on staging's board is never an ask, nor a question for the user, unless it gives a person's word");
    expect(STAGING_STEPS_ASK_RULE).toContain("Answer the Do so, rather than filing it.");
  });

  /* AFK-14275: afk's ops manager keeps a step on staging's board that gives a person's word an ask. */
  it("keeps a step on staging's board that gives a person's word an ask", () => {
    expect(STAGING_STEPS_ASK_RULE).toContain("A step that gives a person's word stays an ask, or a question for the user, even where Proof session could answer it: a yes a fixture session or role waits on as a person's consent, such as to a click op's next use or to a write to a team's real tools.");
  });

  /* AFK-7134: end_session refuses a Do with nothing to wake it, in the no-wake message's words. */
  it("refuses an end with nothing to wake it, naming every way to wait or end", () => {
    const refusal = noWakeRefusal({ ref: "AFK-407", title: "Land the thing" });
    expect(refusal).toContain("Nothing would wake this session, so it carries on.");
    expect(refusal).toContain('AFK-407 "Land the thing"');
    expect(refusal).toContain("no person typed into this turn to ask you to park it");
    for (const tool of ["`wait_for`", "`rest_until`", "`close_todo`", "`ask_questions`"]) expect(refusal).toContain(tool);
    expect(noWakeMessage({ ref: "AFK-407", title: "Land the thing" })).toContain("If you are waiting on something, wait on it: `wait_for` the todo, delivery, landing or condition, or `rest_until` a time.");
  });

  /* AFK-289, AFK-305, AFK-1319: when the last open todo a session filed
     closes, whatever epics it sits in, that session is woken to say whether
     the aim was met. It is the session that drew the plan. Self-contained
     for `routedQuestionsMessage`'s reason twice over — adr/0008 records a
     briefing once per conversation, so a revived origin hears no rules at
     all, and these origins predate the wake existing. */
  it("tells the session that filed the work its aim is unjudged, and what the four moves are", () => {
    const message = workReviewMessage({
      plans: [{ id: "doc-1", title: "The terminal plan" }],
      designs: [{ id: "des-1", title: "The terminal screens" }],
      documents: [{ id: "doc-2", title: "A record of the pass" }],
      members: [
        {
          ref: "AFK-276",
          title: "request_command",
          outcome: "done",
          body: "What it absorbed and what it declined.",
          epic: "AFK-272",
          filed: [
            { ref: "AFK-288", title: "Done comes too early", state: "open", epic: null },
            { ref: "AFK-295", title: "Joined it", state: "closed", epic: "AFK-272" },
          ],
        },
        { ref: "AFK-277", title: "Bind to loopback", outcome: "wont_do", body: null, epic: "AFK-273", filed: [] },
        { ref: "AFK-274", title: "Filed in no epic", outcome: "done", body: null, epic: null, filed: [] },
      ],
      epics: [
        {
          ref: "AFK-272",
          title: "In-app terminal",
          others: [
            {
              ref: "AFK-294",
              title: "A member somebody else drew",
              state: "closed",
              outcome: "done",
              filer: "AFK-293",
            },
          ],
        },
        {
          ref: "AFK-273",
          title: "Another epic",
          others: [{ ref: "AFK-299", title: "What came after", state: "open", outcome: null, filer: "AFK-298" }],
        },
      ],
    });
    expect(message).toContain("Everything you filed is now closed");
    // AFK-1315: the plan is this session's plans and designs, never an epic's body.
    expect(message).toContain('"The terminal plan" (doc_id: doc-1)');
    expect(message).toContain('"The terminal screens" (design_id: des-1)');
    expect(message).toContain('"A record of the pass" (doc_id: doc-2)');
    // The four moves the 2026-09-18 trial supplied by mouth each time.
    expect(message).toContain("Say whether the aim was met");
    expect(message).toContain("Correct the plan");
    expect(message).toContain("card of your own");
    expect(message).toContain("attributed, dated addition");
    // AFK-1578: what is left is filed, not put to the user for a yes.
    expect(message).toContain("Settle what is left yourself");
    expect(message).toContain(FOUND_WORK_FILING_RULE);
    expect(message).not.toContain("authorises every filing");
    // The verdict that costs nothing, so a wake does not invent a card.
    expect(message).toContain("say so briefly and raise no card");
    // AFK-290's three moves are that todo's to write, not this message's.
    expect(message).not.toContain("mine now");

    // Every todo, wherever it sits.
    expect(message).toContain("AFK-276 — done — in AFK-272");
    expect(message).toContain("AFK-277 — won't do — in AFK-273");
    expect(message).toContain("AFK-274 — done — in no epic");
    // A todo filed outside its todo's epic is the signal that named AFK-288.
    expect(message).toContain("filed AFK-288 (open)");
    expect(message).toContain("**outside AFK-272**, in no epic");
    expect(message).toContain('filed AFK-295 (closed) "Joined it" — in AFK-272');
    expect(message).toContain("filed nothing");
    expect(message).toContain("_no closing body_");
    // AFK-1314's Decided 8: each epic's other todos, and who filed them.
    expect(message).toContain('The rest of AFK-272 "In-app terminal", which you did not file');
    expect(message).toContain("AFK-294 (done) \"A member somebody else drew\" — filed by AFK-293");
    expect(message).toContain('The rest of AFK-273 "Another epic", which you did not file');
    expect(message).toContain("AFK-299 (open) \"What came after\" — filed by AFK-298");
    // What no table holds is said out loud, so the list does not read as all.
    expect(message).toContain("turned down on a card before drafts (AFK-1162) is recorded nowhere");
    expect(message).toContain("handed off as a draft and the user declined is written into that member's body");
  });

  /* AFK-451: a product manager woken to review work it filed settles what
     is left itself — files it or writes the roadmap — rather than carding
     the user for consent, which is the tax AFK-344 took off the role. */
  it("tells a product manager to settle what is left with no card", () => {
    const group = {
      plans: [],
      designs: [],
      documents: [],
      members: [{ ref: "SHOP-171", title: "m", outcome: "done", body: null, epic: "SHOP-170", filed: [] }],
      epics: [],
    };
    const pm = workReviewMessage(group, { productManager: true });
    expect(pm).toContain("Settle what is left yourself, with no card");
    expect(pm).toContain("write it into the roadmap");
    // AFK-1955: no deck reports it any more; it lives on what was written.
    expect(pm).toContain("What you decide stays on what you wrote, never on a card asking the user.");
    expect(pm).not.toContain("information slide");
    expect(pm).not.toContain("next demo's deck");
    expect(pm).not.toContain("card of your own");
    expect(pm).not.toContain(FOUND_WORK_FILING_RULE);
    // AFK-496: work that belongs to an epic with none yet gets one made.
    expect(pm).toContain("make one with `create_epic` rather than offering it");
    expect(workReviewMessage(group)).toContain(FOUND_WORK_FILING_RULE);
    expect(workReviewMessage(group)).not.toContain("create_epic");
  });

  it("says no plan was made rather than drawing a blank", () => {
    const message = workReviewMessage({
      plans: [],
      designs: [],
      documents: [],
      members: [{ ref: "AFK-265", title: "m", outcome: "done", body: null, epic: "AFK-264", filed: [] }],
      epics: [{ ref: "AFK-264", title: "Rest verdict", others: [] }],
    });
    expect(message).toContain("You made no document or design your plan");
    expect(message).toContain("Re-read the plan");
    // Nothing else in the epic: no section for it.
    expect(message).not.toContain("which you did not file");
  });

  /* AFK-847: a design on the todo settles the screens it draws, as an
     attachment settles what it says, so the briefing names it as the design:
     link every session is taught to write — and says nothing where there is
     none. Its filer's designs are named the same way (AFK-1315). */
  it("names a todo's and its filer's designs as design: links", () => {
    const base = {
      productPreamble: product,
      sessionName: "afk/do/AFK-9",
      todo: { ref: "AFK-9", title: "t", body: "" },
      onActivity: false,
      attachments: [],
    };
    const plain = todoPreamble(base);
    expect(plain).not.toContain("design:");
    const drawn = todoPreamble({
      ...base,
      designs: [{ id: "d-1", title: "Drafts panel" }],
      filerPlans: {
        name: "AFK-7",
        plans: [],
        designs: [
          { id: "d-2", title: "Switcher" },
          { id: "d-3", title: "Sidebar" },
        ],
      },
    });
    expect(drawn).toContain("AFK-9 links one design: [Drafts panel](design:d-1). It fixes the screens it draws");
    expect(drawn).toContain("its designs — [Switcher](design:d-2); [Sidebar](design:d-3)");
    expect(drawn).toContain("`read_design`");
    expect(drawn).not.toContain("  ");
  });

  /* AFK-249: a Do or Chat that files a todo is asked its questions first too,
     and told it found the work rather than drew it — in the briefing, and in
     the message, which is all an old session hears. */
  it("tells a todo session it answers what it filed, as a finder", () => {
    const base = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: false,
      attachments: [],
    };
    for (const append of [todoPreamble(base)]) {
      expect(paragraphs(append)).toContain(ORIGIN_ANSWER_RULE);
      expect(paragraphs(append)).toContain(FILER_ANSWER_RULE);
    }
    // AFK-13476: a finder sent its todo's plan to the user as "a decision"; building it was already settled.
    expect(["forward whatever is a decision", "whether to build it is settled", ORIGIN_FORWARD_RULE].map((w) => FILER_ANSWER_RULE.includes(w))).toEqual([false, true, true]);
    expect(paragraphs(explorePreamble({ productPreamble: product }))).not.toContain(FILER_ANSWER_RULE);

    const facts = {
      todo: { ref: "AFK-92", title: "A defect" },
      questions: [{ question: "Cap?", options: [{ label: "40", recommended: true }, { label: "80" }] }],
    };
    const finder = routedQuestionsMessage({ ...facts, filer: true });
    expect(finder).toContain("you found what the Do works from");
    expect(["forward whatever is a decision about what to build", "AFK-92 is filed and being worked, so whether to build it is settled", ORIGIN_FORWARD_RULE].map((w) => finder.includes(w))).toEqual([false, true, true]);
    expect(finder).not.toContain("your design's reasoning");
    expect(finder).toContain("consent to act");
    expect(finder).toContain("Do not end the session for this");
    expect(routedQuestionsMessage(facts)).not.toContain("you found");
  });

  /* AFK-290: a loose end a Do found goes to the session that drew its todo,
     which answers where it belongs, takes it over, or sends it back. The rule
     is named in the briefing and spelt in the message that carries one —
     costing every session that can file a todo one sentence, and an origin
     that was briefed before the rule nothing at all (adr/0008). */
  it("tells an origin what to do with a loose end, and only a drawn one", () => {
    expect(ORIGIN_ANSWER_RULE).toContain("A loose end it found comes the same way");
    // Both flags by name (AFK-296): the mark a loose end arrives under, and
    // the one that takes it over.
    expect(ORIGIN_ANSWER_RULE).toContain("marked `loose_end`");
    expect(ORIGIN_ANSWER_RULE).toContain("`mine: true`");
    // A taken finding is found work, which the exploration files itself with
    // no card (AFK-1578) — not the user's "build, file or plan".
    expect(EXPLORATION_RULE).toContain("is found work, not that signal");
    expect(EXPLORATION_RULE).not.toContain("filed only on the user's yes");

    const facts = {
      todo: { ref: "AFK-290", title: "Where a loose end goes" },
      questions: [{ question: "File it?", options: [{ label: "yes", recommended: true }, { label: "no" }] }],
    };
    const drawn = routedQuestionsMessage(facts);
    // The question it asks of itself, and the three moves it then picks from.
    expect(drawn).toContain("whether it changes what you set out to do");
    // AFK-8082: it reads the todo and the code before it picks a move, since
    // most origins answered from the card's words alone.
    expect(drawn).toContain(LOOSE_END_READ_RULE);
    expect(drawn.indexOf(LOOSE_END_READ_RULE)).toBeLessThan(drawn.indexOf("Three moves"));
    expect(LOOSE_END_READ_RULE).toContain("read the todo (`read_todo`) and the code the finding names");
    expect(drawn).toContain("It already has a home");
    expect(drawn).toContain("Answer `mine: true`");
    expect(drawn).toContain("the Do is free to close");
    // The guard's half of the bargain, said where the origin will act on it
    // (AFK-296): the card it owes is what lets the session end.
    expect(drawn).toContain("the platform will not end this session");
    expect(drawn).toContain("It is not about your work");
    // Found work is the origin's to file (AFK-1578), and the two obligations
    // it shares with the review of finished work are the same words there
    // (AFK-289).
    expect(drawn).toContain(FOUND_WORK_FILING_RULE);
    expect(drawn).toContain("spend");
    expect(drawn).toContain(PLAN_CORRECTION_RULE);
    expect(drawn).toContain(FINDERS_TODO_RULE);
    // A finder holds no plan, so a finding is not its to take.
    expect(routedQuestionsMessage({ ...facts, filer: true })).not.toContain("mine: true");
  });

  /* AFK-451: a product manager that filed the todo is the origin, and hears
     the role's moves — file or decline, no card — read as the origin rather
     than as the second look it gets when some other origin passed. An
     exploration origin keeps the exploration's moves, which since AFK-1578 file found work too but may still card a decision. */
  it("gives a product-manager origin the role's loose-end moves, and an exploration its own", () => {
    const facts = {
      todo: { ref: "SHOP-180", title: "The till pushes on its sync loop" },
      questions: [{ question: "File it?", loose_end: true, options: [{ label: "yes", recommended: true }, { label: "no" }] }],
    };
    const pm = routedQuestionsMessage({ ...facts, productManager: true });
    expect(pm).toContain("It comes to you as product manager");
    expect(pm).toContain("because you filed this todo.");
    expect(pm).not.toContain("because its own origin did not take it");
    expect(pm).toContain("Answer `mine: true`");
    expect(pm).toContain(LOOSE_END_READ_RULE);
    expect(pm).toContain("it needs no card");
    expect(pm).toContain("write it into the roadmap rather than carding it");
    expect(pm).toContain("Either way it stays on what you filed, closed or wrote, and never reaches the user as a card asking for an answer.");
    expect(pm).not.toContain("information slide");
    expect(pm).not.toContain(FOUND_WORK_FILING_RULE);
    expect(pm).not.toContain("bring the user the result on a card");
    // AFK-496: a member the epic needs, where there is no epic yet, makes one.
    expect(pm).toContain("make one with `create_epic` and put its members in — never offer it");

    const exploration = routedQuestionsMessage(facts);
    expect(exploration).toContain("The finding is then yours to settle");
    expect(exploration).toContain(FOUND_WORK_FILING_RULE);
    expect(exploration).not.toContain("It comes to you as product manager");

    // The second look keeps its own reason for arriving.
    const second = roleRoutedLooseEndMessage({ ...facts, role: "product manager" });
    expect(second).toContain("because its own origin did not take it — not because you filed this todo");
  });

  /* The other half of the same rule: the Do's briefing names its origin, says
     the card goes there unmarked, and says what each of the three answers
     means for this session. Absent unless the todo was drawn. Since AFK-296
     the card is marked rather than merely unmarked: `loose_end` is what makes
     the route countable, and `for_user` is still what would stop it. */
  it("names the session that drew this todo as where its loose ends go", () => {
    const base = {
      productPreamble: product,
      sessionName: "widget/AFK-290",
      todo: { ref: "AFK-290", title: "t", body: "" },
      onActivity: false,
      attachments: [],
    };
    const drawn = todoPreamble({
      ...base,
      origin: { name: "AFK-287", kind: "exploration" as const },
    });
    expect(drawn).toContain("AFK-287, the exploration that drew AFK-290");
    expect(drawn).toContain("before the user");
    expect(drawn).toContain("marked `loose_end: true` and never `for_user`");
    expect(drawn).toContain("wakes AFK-287 if it has ended");
    // AFK-326: a finding bearing on the Do's own work went out as a scope
    // question, unmarked, and one run sent it to the user as well.
    expect(drawn).toContain("even where the finding bears on your own work");
    expect(drawn).toContain("before AFK-287 has answered it");
    // The card after `not mine` is the one `for_user` is for (AFK-326), and
    // a role product's declined finding goes its own way.
    expect(drawn).toContain("That card is the one other use of `for_user`");
    const drawnOnRoleProduct = todoPreamble({
      ...base,
      origin: { name: "AFK-287", kind: "exploration" as const },
      onRoleProduct: true,
    });
    expect(drawnOnRoleProduct).not.toContain("That card is the one other use of `for_user`");
    // AFK-423: on a role product, `not mine` may be the product manager's
    // own second look rather than AFK-287's — the Do has to read
    // `answeredBy` to tell them apart, and only the origin's own decline is
    // still the user's.
    expect(drawnOnRoleProduct).toContain("answeredBy` names AFK-287 itself");
    expect(drawnOnRoleProduct).toContain("send nothing to the user");
    expect(drawn).not.toContain("send nothing to the user");
    expect(drawn).toContain("Do not sort them first");
    expect(drawn).toContain("`mine now`");
    // A pass draws work too, and is named for what it is.
    expect(
      todoPreamble({ ...base, origin: { name: "AFK-191", kind: "codebase pass" as const } }),
    ).toContain("AFK-191, the codebase pass that drew AFK-290");
    // Found rather than drawn, or no origin at all: the loose-ends rule as it
    // was, with nothing promising a route.
    expect(todoPreamble(base)).not.toContain("is where this todo's loose ends go");
    expect(originClause("AFK-290", undefined)).toBe("");
  });

  /* AFK-180: a plan's todos are worked from it, so it is written to be read
     once. Heard wherever an exploration files todos — product and client —
     and by nothing that is not an exploration. The heading and the seams
     paragraph are named because the rule is those names; the card also says
     the plan's exploration answers their questions first (AFK-178).

     AFK-321 took `## Left open` out and put the grill in its place, so the
     assertions below are the three outcomes it has instead: a fact looked up,
     a decision put to the user, and a todo the siblings `needs`. The trigger
     is asserted in full because it is the user's signal and not the session's
     judgement, and a client session — which never hears `EXPLORATION_RULE` —
     reads the gate here or nowhere. */
  it("says how a plan across todos is written, at both altitudes an exploration runs", () => {
    const client = clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 });
    expect(paragraphs(explorePreamble({ productPreamble: product }))).toContain(PLAN_RULE);
    expect(paragraphs(client)).toContain(PLAN_RULE);
    expect(PLAN_RULE).toContain("`## Decided`");
    expect(PLAN_RULE).toContain("the screens it changes");
    expect(PLAN_RULE).toContain("**Seams.**");
    expect(PLAN_RULE).toContain("will work from it");

    // The section is gone, and so is the deferral it licensed (AFK-321).
    expect(PLAN_RULE).not.toContain("Left open");
    expect(PLAN_RULE).toContain("Nothing in the plan is left for a Do to bring to the user");
    // A widening lists the screens that show the thing, those saying why
    // work waits or what a session is handed included (AFK-621).
    expect(PLAN_RULE).toContain("widens where something lives or who it reaches lists every screen that shows that thing");
    expect(PLAN_RULE).toContain("why something waits or what a session is handed");
    // A plan names each journey whose step it breaks, and the one todo that rewrites it (AFK-3684).
    expect(PLAN_RULE).toContain("a step of a complete journey relies on (`list_journeys` gives the steps) names the journey, the step and what the step does from then on");
    expect(PLAN_RULE).toContain("the one todo whose landing first breaks the step rewrites it, its `Journey:` line naming the journey");
    // The grill, named as a skill so the session invokes one rather than
    // improvising a lighter interview, and before the cards go up.
    expect(PLAN_RULE).toContain("invoke the `grilling` skill on the draft");
    expect(PLAN_RULE).toContain("before the cards that put the todos to them");
    // The user's signal, stated in full at both altitudes — never "when it is
    // clear there will be a plan", which would make it the session's call.
    expect(PLAN_RULE).toContain("once the user has said to build, file or plan");
    expect(PLAN_RULE).not.toContain("when it is clear");
    // The three outcomes.
    expect(PLAN_RULE).toContain("look up what is a fact");
    expect(PLAN_RULE).toContain("put what is a decision to the user");
    expect(PLAN_RULE).toContain("a todo of its own that its siblings `needs`");

    const onTodo = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: true,
      attachments: [],
    };
    for (const append of [
      product,
      architecturePreamble({
        productPreamble: product,
        self: { ref: "WID-4", sessionName: "widget/WID-4" },
      }),
      todoPreamble(onTodo),
    ]) {
      expect(append).not.toContain(PLAN_RULE);
    }
  });
});
