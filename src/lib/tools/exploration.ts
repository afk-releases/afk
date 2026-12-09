import { bySession } from "../domain/todos";
import { z } from "zod";
import { getEpicClaim, settleEpicClaim } from "../store/bound/epic-claims";
import { createEpic, updateEpic } from "../store/bound/epics";
import { addJourney, getJourney, journeysOnProduct, updateJourney } from "../store/bound/journeys";
import { completeJourneySteps } from "../verify-journeys";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession, setSessionTitle } from "../store/bound/sessions";
import { normalizeRef } from "../refs";
import { retitleOnExplorations, retitleOnPlan } from "../title-cut";
import { voiceOf } from "./voice";
import { itemOfRef, personAnswerRefusal, placeItem, PlaceRefused, waitingField, type ItemSpot } from "../place";
import { nudgeTick } from "../ready-sweep";
import { JOURNEY_ROLE_MAX, JOURNEY_ROLES_MAX, JOURNEY_WHY_MAX, type Journey } from "../domain/journeys";
import { QUESTION_KINDS, isRoleJob } from "../domain/sessions";
import { EXPLORATION_LABEL_MAX } from "../exploration-pill";
import { EPIC_TITLE_HINT, EXPLORATION_TITLE_HINT, todoBodySchema, todoTitleSchema } from "./catalogue";
import { answerQuestionsSchema, validateOriginAnswers, WHY_MAX } from "./questions";
import type { OriginAnswerItem } from "../question-types";
import { requireEpic } from "./side-door";
import { callerFor, placeOf, requireEdit, requireRead } from "../reach";
import { defTool, type HarnessTool } from "../harness-tool";
import { STALE_ANSWERS } from "../domain/delivery-chains";
import { type SessionJob } from "../domain/jobs";
import { plansEpics } from "../job-profiles";
import type { SessionHooks } from "../session-channels";
export type { SessionHooks } from "../session-channels";

/**
 * What an exploration can do to itself (AFK-175): name itself.
 *
 * It could end itself too, until AFK-265. That tool was AFK-175's answer to a
 * card that read *needs you* at every idle turn whether the session had asked
 * a question or had simply run out of things to say — a declared finish being
 * the only fact anything had. There is a better one now: the rest verdict
 * reads the end of the turn and says which it was, the surfaces paint it
 * (AFK-266), and the platform ends a `finished` session itself after a hold.
 * Replayed over every `end_session` in the log, the verdict agreed with the
 * declaration 94 times in 104 — and eight of the ten disagreements were
 * sessions ending themselves with an ask still open, which is the failure the
 * instruction could not see and the observation could. So the declaration
 * goes, here and in `SESSION_FINISH_RULE`.
 *
 * A todo's surface keeps an `end_session` (`tools/rest.ts`), and it is not
 * this one: there it carries `stop`, which takes a card off Activity, and its
 * absence parks one. Those are the user's instructions about a board, not a
 * session's claim about itself, and no verdict can observe them.
 *
 * The name is the row's title. It is born as the prompt's opening and nothing
 * renamed it, so a card said the first sixty characters of whatever was typed,
 * forever. The prompt is not lost by renaming: the first `user_input` event
 * keeps it whole, and the surfaces show it beneath the name.
 *
 * It used to carry the pill's words too (AFK-185, AFK-191). The pill is the
 * epic's now (ADR 0025): a session names itself and no longer chips itself,
 * because a pill on the session grouped everything it filed, strays included.
 *
 * `hooks` survives the finish's removal because `answer_questions` hangs off
 * it: an exploration is the commonest origin there is.
 */
export function explorationSessionTools(
  sessionId: string,
  hooks: SessionHooks | undefined,
  /** The product a product exploration is on; a client's has none. */
  ownProductId: string | undefined,
  /** The seat's job: `create_epic` is an exploration's and the product manager's alone (AFK-2929, `plansEpics`). */
  job: SessionJob | null,
  /** Whether its own product's product manager is on: there an exploration makes no epic, since the product manager groups what it files (AFK-10210). */
  managed = false,
): HarnessTool[] {
  return [
    defTool(
      "set_title",
      "Name this exploration, now that you know what it is about. It replaces the starting name of the session, which is only the opening of the prompt, on the Activity card and the row in Explorations, and the prompt stays beneath it. Call it when you file todos or write a document, and again if what this exploration is has changed.",
      { title: todoTitleSchema(false, EXPLORATION_TITLE_HINT) },
      async ({ title }) => {
        if (!await setSessionTitle(sessionId, title)) throw new Error(`no session ${sessionId}`);
        return JSON.stringify({ ...retitleOnExplorations(title), title, ...voiceOf([{ text: title }], "title") });
      },
    ),
    ...epicTools(sessionId, ownProductId, job === "explore").filter(
      (t) => t.name !== "create_epic" || (plansEpics(job) && !(job === "explore" && managed)),
    ),
    // The session that files the work that builds a journey adds it (AFK-1850).
    ...(plansEpics(job) ? journeyTools(sessionId, ownProductId) : []),
    claimFoundWorkTool(sessionId),
    ...answerQuestionsTools(hooks),
  ];
}

/**
 * `place_item` (AFK-3594, P4 of AFK-3553's plan): where an exploration puts
 * what it filed in its product's Plan, on a person's answer to its placing
 * question. The answer is named by the id the exploration heard with it, so
 * a placing always rests on what a person said, and the row records the
 * exploration as the hand and that answer.
 */
export function placeItemTool(sessionId: string, productId: string): HarnessTool {
  return defTool(
    "place_item",
    "Put what you filed in this product's Plan, where the user said in answer to your placing question: an epic, a milestone, a journey, or a lone todo, which becomes an item of its own. `item` is its ref; a todo in an epic places that epic. `at` is `top`, `end`, `{ after: <a placed item's ref> }`, or `{ milestone: <a milestone's ref> }`, which makes the item's open todos that milestone's needs instead of placing it. `answer` is the answerId the user's answer came with: refused where it is not a person's answer to a question you asked. Call it only on such an answer, once per item, as it says. Work you placed nowhere waits in Not placed yet, or in upkeep for a lone todo.",
    {
      item: z.string().min(1).describe("The ref of the epic, milestone, journey or todo to place"),
      at: z
        .union([
          z.enum(["top", "end"]),
          z.object({ after: z.string().min(1).describe("A placed item's ref: the epic, milestone, journey or todo it goes just after") }).strict(),
          z.object({ milestone: z.string().min(1).describe("The milestone's ref") }).strict(),
        ])
        .describe("Where it goes: top, end, after an item, or into a milestone"),
      answer: z.string().min(1).describe("The answerId of the user's answer to your placing question"),
    },
    async ({ item, at, answer }) => {
      const refused = await personAnswerRefusal(sessionId, answer);
      if (refused) throw new Error(`${refused}: place_item places only on the user's own answer to your placing question`);
      try {
        const key = await itemOfRef(item, productId);
        let spot: ItemSpot;
        if (typeof at === "string") spot = at;
        else if ("after" in at) spot = { after: await itemOfRef(at.after, productId) };
        else {
          const milestone = await getTodo(at.milestone);
          if (!milestone) throw new PlaceRefused(`no milestone ${at.milestone}`);
          spot = { milestone: milestone.id };
        }
        const result = await placeItem(productId, key, spot, {
          move: { by: "exploration", sessionId, answer: answer.trim() },
          actor: bySession(sessionId),
        });
        nudgeTick();
        return JSON.stringify({
          item: normalizeRef(item),
          ...(result.added.length > 0 || typeof at === "object" && "milestone" in at
            ? { intoMilestone: normalizeRef((at as { milestone: string }).milestone), added: result.added }
            : { placed: result.placed, moved: result.moved }),
          ...(result.needs.length > 0 ? { needsBroughtAlong: result.needs } : {}),
          // Left as they are, the item's work waiting on each (AFK-12885).
          ...waitingField(result.waiting),
        });
      } catch (e) {
        if (e instanceof PlaceRefused) throw new Error(`nothing was placed: ${e.message}`);
        throw e;
      }
    },
  );
}

/**
 * `claim_found_work` (AFK-2929, D3 of AFK-2908's plan): how an epic's creator
 * settles the found work the platform offered it once — the todos Dos and
 * roles filed into its epic before only explorations and the product manager
 * could. One call per epic: the refs it names stay, the rest of what was
 * offered goes to upkeep at once, and the offer is stamped settled, so the
 * sweep never releases or offers it again.
 *
 * Served wherever an epic's creator can be reached: an exploration, and a
 * role, since `reach` hands a role's wake to a live or fresh session of that
 * role. So the epic's creator may call it, or a session of the creator's role
 * on that product; nobody else.
 */
function claimFoundWorkTool(sessionId: string): HarnessTool {
  return defTool(
    "claim_found_work",
    "Settle the found work the platform offered you in an epic you made: the todos Dos and standing roles filed into it, which none has started. Name the epic and, in `claimed`, the refs of those it would be undelivered without — they stay in it. Every other todo offered goes to upkeep at once, where the Delivery lead orders it. An empty `claimed` claims none. One call per epic, and only on an epic from the platform's message: you settle each offer once.",
    {
      epic: z.string().min(1).describe("The epic's ref, from the platform's message"),
      claimed: z.array(z.string().min(1)).describe("The refs you keep in the epic, each one the message listed; empty for none"),
    },
    async ({ epic, claimed }) => {
      const found = await requireEpic(epic, await callerFor(sessionId));
      const claim = await getEpicClaim(found.id);
      if (!claim) throw new Error(`${found.ref} was never offered: claim_found_work works only on found work a platform message listed`);
      if (claim.settledAt) throw new Error(`${found.ref}'s found work is already settled (${claim.settledHow}): you settle an offer once`);
      if (!(await speaksForCreator(sessionId, claim.creatorSessionId))) {
        throw new Error(`${found.ref}'s found work is for the session that created the epic to settle, or a session of the same role on that product`);
      }
      const offered = new Map(claim.todos.map((t) => [t.ref.toUpperCase(), t]));
      const kept = claimed.map((ref) => {
        const todo = offered.get(normalizeRef(ref).toUpperCase());
        if (!todo) throw new Error(`${normalizeRef(ref)} was not offered in ${found.ref}: claim only the refs the message listed. Nothing was settled.`);
        return todo;
      });
      const settled = await settleEpicClaim(bySession(sessionId), found.id, "claimed", kept.map((t) => t.id), sessionId);
      if (!settled) throw new Error(`${found.ref}'s found work is already settled: you settle an offer once`);
      return JSON.stringify({
        epic: found.ref,
        kept: settled.todos.filter((t) => t.claimed).map((t) => t.ref),
        toUpkeep: settled.todos.filter((t) => !t.claimed).map((t) => t.ref),
      });
    },
  );
}

/** The epic's creator itself, or a session of its role on its product: who `reach` may have told. */
async function speaksForCreator(sessionId: string, creatorSessionId: string | null): Promise<boolean> {
  if (!creatorSessionId) return false;
  if (sessionId === creatorSessionId) return true;
  const [caller, creator] = await Promise.all([getSession(sessionId), getSession(creatorSessionId)]);
  return (
    !!caller && !!creator && isRoleJob(creator.job) && caller.job === creator.job &&
    caller.altitude === "product" && creator.altitude === "product" && caller.attachId === creator.attachId
  );
}

/**
 * `answer_questions`: how a session that filed a todo settles what that
 * todo's Do put to it first (AFK-178). Served wherever a session could be an
 * origin — both exploration surfaces, and a todo's since AFK-249 — which is
 * wherever the hook was handed in. The caps are in the description for the
 * reason `ask_questions` gives: a nested field's metadata does not survive the
 * SDK's schema conversion — and so is what `question` may name (AFK-271),
 * which is the half of that fix a model actually reads.
 */
export function answerQuestionsTools(hooks?: SessionHooks): HarnessTool[] {
  if (!hooks?.answerQuestions) return [];
  const answer = hooks.answerQuestions;
  const answerStale = hooks.answerStale;
  return [
    ...(answerStale
      ? [
          defTool(
            "answer_stale",
            `Answer the Delivery lead about a todo you filed. It asks, in a message naming each todo, whether one that has sat unmoved, or that work landing touched, still applies; whether you will set a wait on one whose condition is only written in prose; or whether an incident it judges no longer live should stay marked. It changes nothing itself, so you act on your own todo first and then answer: \`applies\` if it still applies as written; \`changed\` once you have changed it (update_todo, edit_todo, a wait with update_todo's \`wait\`, an incident mark cleared with \`incident: null\`); \`no_longer\` once you have closed it with close_todo, outcome wont_do. \`line\` gives the reason, in one line (at most ${WHY_MAX} characters), and the Delivery lead's page shows it. Answer each todo the message lists. Where you can't write the todo (another client's list, with no grant letting your product edit it), answer it as it stands: \`no_longer\`, or \`changed\` with the act in \`line\` (the narrowed scope, the wait, the need to cut, the mark to clear), and the Delivery lead makes that act. The Delivery lead itself answers with it too: the user's answer about a todo nobody filed, and its own judgement of a todo whose filer can't be woken; and, once no ask about it is open, it says with it that it made the act a filer that can't write named, which read_upkeep lists under \`actOn\`.`,
            {
              todo: z.string().min(1).describe("The todo's ref"),
              answer: z.enum(STALE_ANSWERS),
              line: z.string().min(1).max(WHY_MAX),
            },
            async ({ todo, answer: a, line }) => await answerStale(todo, a, line),
          ),
        ]
      : []),
    defTool(
      "answer_questions",
      `Answer questions a Do session put to you. When a todo you filed is being worked, question cards from the Do session working it come to you first, in a message about the todo; the user can see the card meanwhile and may answer first. A role is also asked by another role on its product, and by any session on another product; that message gives the asker's own ref, which goes in \`todo\` the same way. Settle every question in that message in one call, in the order given. Name each in \`question\` verbatim from the message — the full text, or the shorter \`header\` — and either answer it (option \`labels\` verbatim, or your own words in \`other\`) or send it on to the user with \`forward: true\`, always with a one-line \`why\` (at most ${WHY_MAX} characters). A forward may name whose call the question is with \`kind\` (${QUESTION_KINDS.join(", ")}): where that role is on, isn't you, and no role has looked at it yet, it gets that look before the user does, and the result's \`kindUnheard\`, where present, lists those no role will see. \`kind\` goes only on a forward, never on an answer or a loose end. \`labels\` takes option labels and nothing else: the card's Other button is not one of them, so your own words go in \`other\` alone. A label that matches no option fails the whole call, with nothing applied. Derive each answer from the code and the reasoning behind the todo, never by quoting a document, and answer with your recommendation wherever you can, a choice included. Answers apply in order and stop at a forward, or at a pick other than the recommended one, since the questions after it assumed that pick — but never at a \`loose_end\` question, which nothing is premised on, so a batch of findings settles whole however you answer each one. Mark \`forward\` only on what is the user's to settle — where they hold context you cannot supply — each with a why of its own giving that context: the questions after a forward that you did not forward go to the user for now, and come back to you once they have answered it. A question you leave out is forwarded and stays with the user — one you passed over ahead of a forward you did mark, and, where you forward nothing at all, everything you did not answer. A question marked \`loose_end\` is not about the work: it is a finding the Do made on the way, and yours to weigh — it already has a home (answer where, in \`labels\` or \`other\`), or it is about your work and you take it over (\`mine: true\`, which is the whole answer, so put your reasoning in \`why\` and leave \`labels\` and \`other\` out), or it is not yours and you forward it. A loose end with \`draft\` comes from a Do that has already closed, so a forward files it, as written and unplaced, with no card — one about another product goes to the user's Inbox as a card instead: add \`epic\` to that forward — an epic's ref, or null for none — and it is filed there, where you are an exploration or the product manager and the epic would be undelivered without it; from any other origin \`epic\` is refused, and without one the draft goes to upkeep. \`epic\` goes on nothing else. Taking one over ends the part the Do plays and makes the finding yours to settle: re-read your plan against it, then file it, decline it with your reason, or put a decision that is the user's to them on a card of your own — until you do, the platform will not let this session be ended. On a product with a sitting, such a card asked while the user is not in this conversation reaches them as a question slide there instead, and that counts. Your answers are marked as yours on the Do's transcript, reach no permission classifier, and the user can override them.`,
      answerQuestionsSchema,
      ({ todo, answers }) => {
        validateOriginAnswers(answers as OriginAnswerItem[]);
        return answer(todo, answers as OriginAnswerItem[]);
      },
    ),
  ];
}

/** The pill's words, as both epic tools take them. */
const EPIC_LABEL_HINT = `The pill: one to three words (at most ${EXPLORATION_LABEL_MAX} characters) shown beside every member on the board — \`Pills and kinds\`, not a sentence. Left out, the pill shows the ref.`;

/**
 * Making and naming epics (AFK-207, ADR 0025): an exploration's, and since
 * AFK-496 the product manager's. `create_epic` leaves every other seat this
 * surface serves (AFK-2929, `plansEpics`).
 *
 * Served on both exploration surfaces. A product exploration's epic is homed
 * on its own product unless it names another; a client exploration has no
 * product, so it must name one, and the refusal says where the ids are. Who
 * made it is recorded, as a filed todo's filer is, and is provenance only.
 *
 * `update_epic` reaches any epic, as `update_todo` reaches any todo: the user
 * asking one exploration to fix another's is the ordinary case. *
 * An exploration is refused an epic homed on a product whose product
 * manager is on (AFK-10210): the product manager groups what it files there.
 * A product exploration on such a product isn't served it at all.
 *
 * The description says nothing of who may make one unasked (AFK-496): an
 * exploration offers it on a card (`EPIC_OFFER_RULE`), the product manager
 * makes it itself (`PRODUCT_MANAGER_EPIC_RULE`), and every session holding
 * this tool hears one of the two. A tool text that
 * took a side contradicted the product manager's briefing, and a job-gated
 * variant could not reach the eval suite's one shared catalogue.
 */
function epicTools(sessionId: string, ownProductId: string | undefined, explores: boolean): HarnessTool[] {
  return [
    defTool(
      "create_epic",
      `Make an epic: a deliverable, and the label that orders the todos in it — a group of todos under one piece of intent, homed on one product, which mints its ref from the counter todos share. It has no documents: your plan and designs stay on this exploration (make_plan). Follow your briefing on whether you make one unasked or offer it first. Make it before you file the todos where you can, so the ref is there for \`add_todo\`'s \`epic\`; todos already filed go in with \`update_todo\`'s \`epic\`. Members may be on any product. ${
        ownProductId
          ? "Homed on this session's product unless you name another with product_id."
          : "Name the product it is homed on with product_id — `list_products` for the ids."
      } Returns the ref.`,
      {
        title: todoTitleSchema(false, EPIC_TITLE_HINT),
        label: z.string().trim().max(EXPLORATION_LABEL_MAX).optional().describe(EPIC_LABEL_HINT),
        body: todoBodySchema("Optional markdown: what the group is for, beyond its title."),
        product_id: ownProductId
          ? z.string().min(1).optional().describe("The product it is homed on — omit for this session's own.")
          : z.string().min(1).describe("The product it is homed on."),
      },
      async ({ title, label, body, product_id }) => {
        const productId = product_id ?? ownProductId;
        const home = productId ? await getProduct(productId) : null;
        if (!productId || !home) {
          throw new Error(`no product ${productId} — call list_products for the valid ids`);
        }
        if (explores && home.rolesOn.includes("product_manager")) {
          throw new Error(
            `${home.name}'s product manager is on, so it groups what you file there into epics and places them: file the todos with no new epic, and afk hands them to it`,
          );
        }
        // Homing an epic is writing on that product's list (AFK-993).
        await requireEdit(await callerFor(sessionId), await placeOf({ productId }), { what: `Created epic "${title}"` });
        const epic = await createEpic({ productId, title, label, body, creatorSessionId: sessionId });
        return JSON.stringify({
          ...retitleOnPlan(epic.title, { kind: "epic", pill: epic.label ?? epic.ref }, "update_epic"),
          ref: epic.ref,
          id: epic.id,
          title: epic.title,
          ...(epic.label ? { label: epic.label } : {}),
          ...voiceOf([{ text: title }, { text: body }], "epic"),
        });
      },
    ),
    updateEpicTool(sessionId),
  ];
}

/**
 * `update_epic` alone: an exploration's, which may edit the words of any
 * epic, though this tool never makes one or moves a member.
 */
export function updateEpicTool(sessionId: string | null = null): HarnessTool {
  return defTool(
    "update_epic",
    "Write an epic's title, label and/or body — any epic your reach lets you edit, wherever it is homed. Takes the epic ref or id. Only the fields passed change; an empty label or body clears it. Membership is not written here: an exploration's `update_todo` moves a todo in or out with `epic`.",
    {
      epic: z.string().min(1).describe("The epic's ref or id"),
      title: todoTitleSchema(true, EPIC_TITLE_HINT),
      label: z.string().trim().max(EXPLORATION_LABEL_MAX).optional().describe(EPIC_LABEL_HINT),
      body: todoBodySchema("The complete new markdown body; empty clears it."),
    },
    async ({ epic, title, label, body }) => {
      if (title === undefined && label === undefined && body === undefined) {
        throw new Error("nothing to update: pass title, label and/or body");
      }
      const caller = await callerFor(sessionId);
      const found = await requireEpic(epic, caller);
      await requireEdit(
        caller,
        await placeOf({ productId: found.productId }),
        { what: `Edited epic ${found.ref}` },
        found.creatorSessionId,
      );
      const updated = (await updateEpic(found.id, { title, label, body }))!;
      return JSON.stringify({
        ...(title !== undefined ? retitleOnPlan(updated.title, { kind: "epic", pill: updated.label ?? updated.ref }, "update_epic") : {}),
        ref: updated.ref,
        id: updated.id,
        title: updated.title,
        ...(updated.label ? { label: updated.label } : {}),
        ...voiceOf([{ text: title, before: found.title }, { text: body, before: found.body }], "epic"),
      });
    },
  );
}

/** A journey as the journey tools hand it back: its record, which carries no acceptance. */
function journeyOut(j: Journey) {
  return { ref: j.ref, id: j.id, title: j.title, roles: j.roles, why: j.why, state: j.state };
}

const JOURNEY_TITLE_HINT = "What a person does, end to end, as the row on the Journeys page shows it: `An idea explored and filed as a todo`.";
const JOURNEY_ROLES_HINT = `Who does it, by short name such as Manager, Guest or On-call engineer, the one it starts with first: at least one, at most ${JOURNEY_ROLES_MAX}, each at most ${JOURNEY_ROLE_MAX} characters. No invented people and no "As a…" template.`;
const JOURNEY_WHY_HINT = `One line on why it matters to the people who do it, at most ${JOURNEY_WHY_MAX} characters.`;

/**
 * Journeys (AFK-1850, epic AFK-1847): the session that files the work that
 * builds a journey adds it and words it — an exploration, or the product
 * manager (`plansEpics`). A journey's record is its ref, title, roles and
 * why; where it stands and whether a person has accepted it are never
 * written here, since an acceptance is a person's press on the board alone
 * (AFK-1862) and its state follows its test and a person's Retire.
 *
 * A journey is a lasting gate only a person takes away, so one goes there
 * only on a person's answer to the session's own question (AFK-7458), by
 * the check `place_item` makes: four were minted for one todo's demo each
 * on a Do's word alone.
 */
function journeyTools(sessionId: string, ownProductId?: string): HarnessTool[] {
  return [
    defTool(
      "add_journey",
      `Add a journey: something a person does end to end in a product, which many todos change and a deterministic test in the product's repo plays, its first role a person's. One todo's demo is never one, nor a scenario agents start, nor one that passes when a person does nothing: a todo's demo is a \`Journey:\` line in prose, driven by hand on a copy of the Do's branch, so mint none for it, whoever asks. It mints a ref from the counter todos share, and starts being built. The test for it is declared against that ref in the repo's .afk/journeys.yaml, and a todo that changes the journey gives the ref on the \`Journey:\` line of the criteria. A journey stays until a person retires it, so it is added only on a person's yes: put its title, roles and why to the user with ask_questions first, and pass that answer's answerId as \`answer\`; refused otherwise. ${
        ownProductId
          ? "On this session's product unless you name another with product_id."
          : "Name the product with product_id — `list_products` for the ids."
      } Returns the ref.`,
      {
        title: todoTitleSchema(false, JOURNEY_TITLE_HINT),
        roles: z.array(z.string()).min(1).describe(JOURNEY_ROLES_HINT),
        why: z.string().min(1).describe(JOURNEY_WHY_HINT),
        product_id: ownProductId
          ? z.string().min(1).optional().describe("The product — omit for this session's own.")
          : z.string().min(1).describe("The product."),
        answer: z.string().min(1).optional().describe("The answerId of a person's yes to your question naming this journey's title, roles and why"),
      },
      async ({ title, roles, why, product_id, answer }) => {
        const refused = answer?.trim() ? await personAnswerRefusal(sessionId, answer) : "no answer was passed";
        if (refused) throw new Error(`${refused}: add_journey adds a journey only on a person's answer to your question naming its title, roles and why`);
        const productId = product_id ?? ownProductId;
        if (!productId || !await getProduct(productId)) {
          throw new Error(`no product ${productId} — call list_products for the valid ids`);
        }
        await requireEdit(await callerFor(sessionId), await placeOf({ productId }), { what: `Added journey "${title}"` });
        return JSON.stringify({ ...journeyOut(await addJourney({ productId, title, roles, why, creatorSessionId: sessionId })), ...voiceOf([{ text: title }, { text: why }], "journey") });
      },
    ),
    defTool(
      "update_journey",
      "Reword the title, roles and/or why of a journey. Takes the ref or id; only the fields passed change, and roles replaces the whole list. No session writes the state or acceptances of a journey, here or anywhere.",
      {
        journey: z.string().min(1).describe("The journey's ref or id"),
        title: todoTitleSchema(true, JOURNEY_TITLE_HINT),
        roles: z.array(z.string()).min(1).optional().describe(JOURNEY_ROLES_HINT),
        why: z.string().min(1).optional().describe(JOURNEY_WHY_HINT),
      },
      async ({ journey, title, roles, why }) => {
        if (title === undefined && roles === undefined && why === undefined) {
          throw new Error("nothing to update: pass title, roles and/or why");
        }
        const found = await getJourney(normalizeRef(journey));
        if (!found) throw new Error(`no journey ${journey} — list_journeys lists a product's journeys`);
        await requireEdit(
          await callerFor(sessionId),
          await placeOf({ productId: found.productId }),
          { what: `Edited journey ${found.ref}` },
          found.creatorSessionId,
        );
        return JSON.stringify({
          ...journeyOut((await updateJourney(found.id, { title, roles, why }))!),
          ...voiceOf([{ text: title, before: found.title }, { text: why, before: found.why }], "journey"),
        });
      },
    ),
    defTool(
      "list_journeys",
      `A product's journeys, oldest first: each one's ref, title, roles, why and where it stands (being_built, complete or retired), and on a complete one \`steps\`, the titles its test on main gave its steps at its newest landed run, null until that test has run on main — for finding a journey's ref before you name it on a \`Journey:\` line or add one that already exists, and for finding the journeys whose steps walk a screen your plan changes. ${
        ownProductId ? "This session's product unless you name another with product_id." : "Name the product with product_id."
      }`,
      {
        product_id: ownProductId
          ? z.string().min(1).optional().describe("The product — omit for this session's own.")
          : z.string().min(1).describe("The product."),
      },
      async ({ product_id }) => {
        const productId = product_id ?? ownProductId;
        if (!productId || !await getProduct(productId)) {
          throw new Error(`no product ${productId} — call list_products for the valid ids`);
        }
        await requireRead(await callerFor(sessionId), await placeOf({ productId }), { what: `Listed journeys` });
        const journeys = await journeysOnProduct(productId);
        // A complete journey's steps, as its test on main named them, so a plan can see which screens it walks (AFK-3684).
        const steps = await completeJourneySteps(productId, journeys);
        return JSON.stringify({ journeys: journeys.map((j) => (steps.has(j.ref) ? { ...journeyOut(j), steps: steps.get(j.ref) } : journeyOut(j))) });
      },
    ),
  ];
}
