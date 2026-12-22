import { z } from "zod";
import { QUESTION_KINDS } from "../domain/sessions";
import { cappedText, titleText, TODO_TITLE_SAYS } from "./catalogue";
import { ASK_WALLS, NO_CLICK_OPS, isAskWall, linksAPage, type ClickOpsFacts } from "../walls";
import type { Seat } from "../session-channels";
import { defTool, type HarnessTool } from "../harness-tool";
import { withVoice } from "./voice";
import { withdrawQuestionsTools } from "./withdraw-questions";
import { DRAFT_BODY_MAX, HAND_TEXT_MAX, HEADER_MAX, OPTION_DESCRIPTION_MAX, OPTION_LABEL_MAX, QUESTION_MAX } from "./question-caps";
export * from "./question-caps";
import { validateDrafts } from "../ask-results";
import { TEAM_NAME_MAX, TEAM_PEOPLE_MAX, TEAM_PERSON_MAX, TEAM_PROPOSALS_MAX, TEAM_SOURCE_MAX } from "../domain/teams";
import type { AskQuestionSpec, AskQuestions, AskQuestionsInput, HandSpec, OriginAnswerItem, TeamSpec } from "../question-types";
export type { AskAnswer, AskOption, AskQuestionSpec, AskQuestions, AskQuestionsInput, AskResolution, DraftSpec, HandSpec, OriginAnswerItem, TeamSpec } from "../question-types";

/**
 * The pipelined question channel (AFK-102) — the tool half.
 *
 * `ask_questions` exists because grilling through `AskUserQuestion` pays a
 * model round-trip between every question, and 60% of those gaps do nothing
 * but re-emit the next one (measured across 140 grilling sessions: 70% of
 * answers take the recommended option when one is offered). The tool lets a
 * session send the question it is asking *plus* the next few, each premised
 * on the recommended answer to the one before, so the card can serve them
 * with no wait at all while the answers stream back per-question.
 *
 * The contract with the UI (the queue is `grill.ts`, held by the session):
 *
 *   - The call blocks like a permission does — same pending slot, same bell,
 *     same phone push — and resolves the moment the human gives ONE new
 *     answer, not when the batch is done. The rest of the batch stays on
 *     offer, broadcast to every viewer, until it is answered or the turn ends.
 *   - The session re-plans from the answers it got and calls again: the
 *     still-unanswered questions repeated VERBATIM (text is the join key for
 *     answers given while the call was in flight), extended by one more.
 *   - A non-recommended pick is a divergence: everything premised on the road
 *     not taken is flushed and reported back as `dropped`.
 *
 * Speculation stops at any question with no recommended option and at any
 * multiSelect — nothing can be premised on an answer the session cannot
 * predict — so those may only close a batch, never sit inside one.
 *
 * Nested field metadata does not survive the SDK's schema conversion (see
 * the note at `set_agenda`), so every cap, in `question-caps.ts`, is written
 * into the tool description (`askQuestionsTools`) as well as enforced here.
 *
 * Where the caps sit is measured, not copied (AFK-105). A cap only earns its
 * place if a session writing normally almost never lands on it: a model cannot
 * count characters, so a wall near the median of what it writes is a coin-toss
 * that costs a round trip and a worse answer. Across the 1038 question headers
 * and 1042 questions written to this tool and to `AskUserQuestion` on this
 * machine, p99 was 16 characters of header and 708 of question; 12 — inherited
 * from `AskUserQuestion`'s documented "max 12 chars", which that tool does not
 * actually enforce — rejected 11.9% of headers, and 500 rejected 2.3% of
 * questions. The numbers in `question-caps.ts` sit past p99 on both, so the
 * wall is a runaway guard rather than a terseness budget; keeping questions
 * short is the grilling skill's job, and it does it by asking rather than by
 * refusing.
 */

export const askQuestionsSchema = {
  questions: z
    .array(
      z.object({
        question: cappedText("a question", QUESTION_MAX).trim().min(1),
        header: cappedText("a header", HEADER_MAX).trim().min(1).optional(),
        multiSelect: z.boolean().optional(),
        options: z
          .array(
            z.object({
              label: cappedText("an option label", OPTION_LABEL_MAX).trim().min(1),
              description: cappedText("an option description", OPTION_DESCRIPTION_MAX).optional(),
              recommended: z.boolean().optional(),
            }),
          )
          .min(2)
          .max(4),
        for_user: z.boolean().optional(),
        to: z.string().trim().min(1).max(200).optional(),
        loose_end: z.boolean().optional(),
        draft: z
          .object({
            // Guarded as a todo's title is, with no maxLength served (AFK-1353);
            // what it is for is in the tool's own description, since a nested
            // field's prose never reaches the agent.
            title: titleText().trim().min(1),
            body: z.string().max(DRAFT_BODY_MAX, `a draft's body is at most ${DRAFT_BODY_MAX} characters`).optional(),
            product_id: z.string().trim().min(1).max(200).optional(),
            tier: z.number().int().min(1).max(7).optional(),
          })
          .optional(),
        kind: z.enum(QUESTION_KINDS).optional(),
        product: z.string().trim().min(1).max(200).optional(),
        design: z.string().trim().min(1).max(400).optional(),
        image: z.string().trim().min(1).max(1024).optional(),
        canvas_url: z
          .string()
          .trim()
          .max(2048)
          .url()
          .refine((u) => /^https?:\/\//i.test(u), "canvas_url must be an http(s) link")
          .optional(),
        subject: z
          .object({
            ref: z.string().trim().min(1).max(40).optional(),
            paths: z.array(z.string().trim().min(1).max(400)).max(20).optional(),
            proposal: z.string().trim().min(1).max(200).optional(),
          })
          .optional(),
        // Loose here and checked in `validateHand`, so a missing field is
        // refused in the words `file_ask` uses rather than zod's.
        hand: z
          .object({
            wall: z.string().trim().optional(),
            why: cappedText("a hand's why", HAND_TEXT_MAX).trim().optional(),
            tried: cappedText("a hand's tried", HAND_TEXT_MAX).trim().optional(),
          })
          .optional(),
      }),
    )
    .min(1)
    .max(4)
    .optional()
    .describe("The question being asked now, then its speculative successors in premise order"),
  teams: z
    .array(
      strictly("a proposed team", {
        name: cappedText("a team's name", TEAM_NAME_MAX).trim().min(1),
        people: z
          .array(strictly("one of a team's people", { name: cappedText("a person's name", TEAM_PERSON_MAX).trim().min(1), role: cappedText("a person's role", TEAM_PERSON_MAX).optional() }))
          .max(TEAM_PEOPLE_MAX, `a team keeps at most ${TEAM_PEOPLE_MAX} people`),
        holder: z.string().trim().min(1).max(200).nullable().optional(),
        source: strictly("where you read a team", { where: cappedText("where you read it", TEAM_SOURCE_MAX).trim().min(1), doc_id: z.string().trim().min(1).max(200).optional() }),
      }),
    )
    .min(1)
    .max(TEAM_PROPOSALS_MAX, `one call proposes at most ${TEAM_PROPOSALS_MAX} teams: send the rest in another`)
    .optional()
    .describe("Teams to propose, in a call of their own, each for a person to add"),
  remaining_estimate: z
    .number()
    .int()
    .min(0)
    .max(20)
    .optional()
    .describe("How many more questions you expect AFTER this batch, happy path — 0 closes the count"),
};

/**
 * An object that refuses a key it doesn't name, saying which and why
 * (AFK-14771): a proposed team carries a team row's fields alone, so a
 * contact field such as an email or a phone is refused, never stripped.
 */
function strictly<T extends z.ZodRawShape>(what: string, shape: T) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `${what} takes only ${Object.keys(shape).join(", ")}, so ${issue.keys.join(", ")} is refused: afk keeps a team's people by name and role alone, and never contacts them`
        : undefined,
  });
}

/**
 * The cross-field rules zod's shape cannot carry: where a recommendation may
 * sit, and where speculation must stop. Enforced at the tool so a violating
 * batch is rejected with the rule spelled out rather than half-served.
 */
export function validateAskQuestions(input: AskQuestionsInput): void {
  input.questions.forEach((q, i) => validateHand(q, i));
  validateAskee(input);
  validateDrafts(input);
  input.questions.forEach((q, i) => {
    // A drafted loose end premises nothing and is answered by nobody the Do
    // hears from (AFK-1162), so it never ends a chain.
    if (q.draft) return;
    const recs = q.options.filter((o) => o.recommended).length;
    if (recs > 1) {
      throw new Error(`question ${i + 1} flags ${recs} options recommended — at most one`);
    }
    if (q.multiSelect && recs > 0) {
      throw new Error(
        `question ${i + 1} is multiSelect with a recommended option — a recommended *set* is no premise, so multiSelect questions take no flag and only close a batch`,
      );
    }
    const terminal = recs === 0 || q.multiSelect;
    if (terminal && i < input.questions.length - 1) {
      throw new Error(
        `question ${i + 1} has ${q.multiSelect ? "multiSelect" : "no recommended option"} but is not last — nothing can be premised on its answer, so it may only close a batch`,
      );
    }
  });
}

/**
 * One batch asks one person, or nobody (AFK-13842): a chain is answered by
 * one person, live or stored as a whole, so every question names the same
 * person in `to`, or none does.
 */
function validateAskee(input: AskQuestionsInput): void {
  const first = input.questions[0].to ?? null;
  input.questions.forEach((q, i) => {
    const to = q.to ?? null;
    if (to?.toLowerCase() === first?.toLowerCase()) return;
    const theirs = to ? `names ${to}` : "names nobody";
    const head = first ? `question 1 names ${first}` : "question 1 names nobody";
    throw new Error(
      `question ${i + 1} ${theirs} in \`to\` and ${head}: one call asks one person, or nobody, since its chain is answered by one person. Ask each person in a call of their own`,
    );
  });
}

/**
 * A `hand` question's own rules (AFK-566). All three fields, as `file_ask`
 * refuses an ask without its working; never with `for_user` or a `kind`
 * other than ops, because a hand-over's route is the mark's and not the
 * session's to choose — either would let it skip the ops manager's
 * sourcing (settled with AFK-561, 8 Oct); never multiSelect, since the
 * reply is one pick; and room for the reply the platform appends.
 */
function validateHand(q: AskQuestionSpec, i: number): void {
  if (!q.hand) return;
  const n = i + 1;
  const h = q.hand as Partial<Record<keyof HandSpec, unknown>>;
  if (!isAskWall(h.wall)) {
    throw new Error(
      `question ${n}'s hand needs the wall that makes the act the user's — one of ${ASK_WALLS.join(", ")}. With none, it is not the user's: source it (the sourcing order) and drive it yourself`,
    );
  }
  const missing = (["why", "tried"] as const).filter((k) => typeof h[k] !== "string" || !(h[k] as string).trim());
  if (missing.length > 0) {
    throw new Error(
      `question ${n}'s hand is refused without ${missing.join(" and ")}: why the wall applies, and what you tried of the sourcing order's routes 1–3 — as file_ask refuses an ask without its working`,
    );
  }
  // No machine access is judged per act, whichever route carries it (AFK-7278).
  if (h.wall === "not_invited" && !linksAPage(h.tried as string)) {
    throw new Error(
      `question ${n}'s hand on wall not_invited needs tried to link, as an http(s) URL, the platform's API reference page you read for this act — as file_ask refuses such an ask without it: the wall stands only where that page shows no way to do the act, or one that only a credential an administrator makes can call`,
    );
  }
  if (q.for_user) {
    throw new Error(
      `question ${n} has both hand and for_user — afk routes a hand-over itself: to the ops manager first where this product has one, then to the user. Drop for_user`,
    );
  }
  if (q.kind && q.kind !== "ops") {
    throw new Error(`question ${n} has hand with kind ${q.kind} — a hand-over is always kind ops. Drop kind, or mark it ops`);
  }
}

/** The longest one-line derivation an origin may give with an answer. */
export const WHY_MAX = 300;

export const answerQuestionsSchema = {
  todo: z
    .string()
    .trim()
    .min(1)
    .describe("The ref the message names: the todo whose Do session asked, or the asking session's own ref where a role or a session on another product asked"),
  answers: z
    .array(
      z.object({
        // Said in the tool's own description too, where the model will
        // actually read it: a nested field's metadata does not survive the
        // SDK's schema conversion (AFK-271).
        question: z
          .string()
          .trim()
          .min(1)
          .describe("The question, verbatim from the message: its `question` text or its shorter `header`"),
        labels: z.array(z.string().trim().min(1)).optional(),
        other: z.string().trim().min(1).optional(),
        forward: z.boolean().optional(),
        mine: z.boolean().optional(),
        epic: z.string().trim().min(1).nullable().optional(),
        kind: z.enum(QUESTION_KINDS).optional(),
        why: cappedText("a why", WHY_MAX).trim().min(1),
      }),
    )
    .min(1)
    .max(4)
    .describe("One per question in the message, in its order"),
};

/**
 * Each item answers or forwards, and says which only once.
 *
 * `mine` is a third way of answering (AFK-296), so it satisfies the second
 * rule and collides with the first. It collides with words of its own too:
 * taking a finding over IS the answer, and `why` is where the reasoning goes
 * — an item carrying both would record two answers to one question and leave
 * the count to pick.
 */
export function validateOriginAnswers(items: OriginAnswerItem[]): void {
  items.forEach((item, i) => {
    const words = (item.labels?.length ?? 0) > 0 || !!item.other;
    const answers = words || !!item.mine;
    if (item.forward && answers) {
      throw new Error(`answer ${i + 1} both answers and forwards — do one`);
    }
    if (item.mine && words) {
      throw new Error(
        `answer ${i + 1} is marked mine and also answers in words — taking the finding over is the answer, so put your reasoning in \`why\` and leave \`labels\` and \`other\` out`,
      );
    }
    if (!item.forward && !answers) {
      throw new Error(`answer ${i + 1} neither answers nor forwards — give labels, other, mine, or forward: true`);
    }
    const forwardOnly = forwardOnlyRefusal(item);
    if (forwardOnly) throw new Error(`answer ${i + 1} ${forwardOnly}`);
  });
}

/**
 * What an item may carry only on a forward, named where an answer carries
 * it, or null: a drafted loose end's `epic` (AFK-1337), and whose call a
 * forward is, its `kind` (AFK-13476), since an answer sends nothing on.
 */
function forwardOnlyRefusal(item: OriginAnswerItem): string | null {
  if (item.forward) return null;
  if (item.epic !== undefined) {
    return "names an epic without forwarding — `epic` goes only with `forward: true` on a drafted loose end, since an answer or mine files nothing; a finding your epic needs, you take (`mine: true`) and file into it yourself";
  }
  if (item.kind !== undefined) return "names a kind without forwarding — `kind` goes only with `forward: true`, naming the role whose call the question is";
  return null;
}

/**
 * `ask_questions`, and its undo. Gated on the channel: no session behind the
 * surface, no channel to a human, no tool. The caps live in this description
 * because nested field metadata does not survive the SDK's conversion (see
 * the note above `set_agenda`, in `agenda.ts`).
 */
export function askQuestionsTools({ productId, sessionId, todoId, clickOps }: Seat, ask: AskQuestions): HarnessTool[] {
  return [
    askQuestionsTool(ask, clickOps, sessionProposes(sessionId)),
    // Its undo (AFK-743): what ask_questions stored, taken back once
    // the conversation settles it some other way.
    ...withdrawQuestionsTools(productId, sessionId, todoId),
  ];
}

/**
 * What `ask_questions` says of handing an act over, as the Click ops switch
 * read at spawn has it (AFK-10228): with click ops on and a platform on
 * afk's list, No machine access and Kept for a named person ask the person
 * only for their approval and sign-in on a click op.
 */
function handOverWords(clickOps: ClickOpsFacts): string {
  if (!clickOps.on || clickOps.platforms.length === 0) {
    return "Only a wall makes an act the user's, and then ask in the question for only the narrow thing the wall allows — a credential they make or grant, a dashboard act, a check, a physical act, as steps they follow in their own browser, terminal or hand — never the task behind it, and never a sign-in for you: no session acts in a person's signed-in browser. On a product with an ops manager it goes there first, past whoever filed your todo, which sources the act, answers, files the ask or forwards it to the user.";
  }
  return "Only a wall makes an act need a person, and then ask in the question for only the narrow thing the wall allows — at No machine access and Kept for a named person their approval and sign-in on a click op, which afk's driver then does; at An identity check and Physical a check or a physical act, as steps in their own hand — never the task behind it, and never a sign-in for you: a session acts in a person's signed-in browser only as a click op's driver. On a product with an ops manager it goes there first, past whoever filed your todo, which sources the act, answers, files a click op or an ask, or forwards it to the user.";
}

/** Whether an answer is the hand-back before storing, `formatAskStoreCheck`'s, whose batch nobody has read yet. */
function handedBack(answer: string): boolean {
  try {
    const parsed: unknown = JSON.parse(answer);
    return !!parsed && typeof parsed === "object" && "notStoredYet" in parsed;
  } catch {
    return false;
  }
}

/** How a session's `teams` are proposed (AFK-14771): stored for a person to add, as `proposeTeams` stores them. */
export type ProposeTeams = (teams: TeamSpec[]) => Promise<string>;

/** `proposeTeams` for the session behind a surface. */
export function sessionProposes(sessionId: string): ProposeTeams {
  return async (teams) => (await import("../team-proposals")).proposeTeams(sessionId, teams);
}

/**
 * What a `teams` call does (AFK-14771): propose them, alone in their call,
 * as drafted loose ends go, since nothing is premised on a proposal and the
 * call returns at once.
 */
async function proposed(input: { questions?: unknown; teams?: TeamSpec[] }, propose: ProposeTeams | undefined): Promise<string> {
  if (input.questions) {
    throw new Error("this call carries both questions and teams: propose teams in a call of their own, as drafted loose ends go, since nothing waits on a proposal, and ask the questions in another. Nothing was stored");
  }
  if (!propose) throw new Error("this session proposes no teams: it works for no client. Nothing was stored");
  return await propose(input.teams!);
}

/**
 * `ask_questions` alone, for a surface with no product (AFK-2019): a
 * client's exploration, whose questions are stored at its client where its
 * person isn't in its turn (AFK-8606), and which takes them back with
 * `withdrawQuestionsTools` keyed on that client.
 */
export function askQuestionsTool(ask: AskQuestions, clickOps: ClickOpsFacts = NO_CLICK_OPS, propose?: ProposeTeams): HarnessTool {
  /** What this surface has already warned of, by text. */
  const warned = new Set<string>();
  return defTool(
      "ask_questions",
      `Put questions to the user through afk's question card, which routes each to whoever is accountable for it, or to the user's Inbox when nobody is watching. Send the question you are asking NOW plus up to 3 speculative successors, each premised on the recommended answer to the one before, so the card can show them with zero wait while the answers stream back to you one at a time. Flag exactly one option per question \`recommended: true\` — the premise the questions after it build on. The call returns as soon as the user gives one new answer: on the recommended pick you get the answer and \`onScreen\` (the questions still being answered — call again IMMEDIATELY, repeating them VERBATIM since unchanged text is how their answers reach you, extended with what follows); on any other pick you get \`divergedAt\` and everything premised on the road not taken is dropped unseen — re-plan from the answers as given. A question with no recommended option (a go/no-go) or with \`multiSelect\` can premise nothing, so it may only END a batch, never sit inside one, and multiSelect questions take no recommended flag at all. On a todo a session filed — an exploration, or a Do or Chat that found the work, whether or not its own todo is still open — questions go to that session first, and it may answer them for the user, and on one a Verify filed, which answers nothing, they go to the tech lead in its place where it is on; mark \`for_user: true\` on one only the user may answer, such as consent to act — though where this product has an ops manager, consent goes to it first as \`kind: ops\`, and your briefing lists what stays the user's. A question nobody here settles — \`for_user\` included — reaches the user as a card where they are in this conversation, and otherwise goes to their Inbox as a stored card. Where a question is for one person, name them in \`to\` as the briefing's Who's who gives their name, someone who steers here: it reaches them as a card while they are in your turn and otherwise their Inbox, and they may answer it without owning your work, as your work's owner always may; a name nobody who steers here goes by is refused. Left out, a question asked while people are in your turn may be answered by any of them, and one stored goes to your work's owner. Every question in one call names the same person, or none: ask each person in a call of their own. Before it is stored the call hands the batch back once, unstored, with the product's open asks, the questions already waiting and the todos it names: check it still applies, then send exactly that batch again to store it — a changed batch is checked once more. Stored, the call returns \`deferred\` at once, and a Do parks with \`wait_for\` \`{ sitting: true }\` until they answer. Once the conversation settles a stored question some other way, take it back at once with \`withdraw_questions\`, so the card leaves their Inbox rather than looking still unanswered. Write each question for someone arriving cold, who may read the card hours later in their Inbox with nothing else of this conversation: say in the question what it is about, what its terms mean and why you are asking now, and put the ask last. A command or value the person must copy goes in the question as a fenced code block, or in your own text, and never in an option's label or description: an option is a button, so a click on its text picks it and none of the text can be selected. Where the question's ${QUESTION_MAX} characters can't hold it, place it with \`request_command\`, or write it in your own text and point to it. A question's \`header\` is the subject line the Inbox row shows; leave your own ref out of both, since the row already shows you as sender. \`for_user\` also stops the batch: nothing behind a for_user question reaches that session either, so only other for_user questions may follow it — put it after the others, send it alone first when the rest is premised on its answer, and on a refill resend it alone rather than extending past it. A batch that breaks this is refused. Mark \`loose_end: true\` on a card carrying a loose end rather than a question about the work — something you found out about the code that this todo never set out to change, even where it bears on your work and the card asks whether to fold it in — so that what the route produces can be counted; a finding reaches the user only once that session has answered it \`not mine\`, and then on a card of your own marked \`for_user\`; a card marked both \`loose_end\` and \`for_user\` is refused, since \`for_user\` is the flag that stops a question reaching the very session a loose end is meant for. A Do's loose end that only asks whether to file a todo includes \`draft\` — \`{ title, body, product_id?, tier? }\`, the todo it would be, with no epic, since found work goes to upkeep, and \`tier\` the finding's tier under the Balance standard, as \`add_todo\` takes it, and a title written as the headline of a row on Plan, ${TODO_TITLE_SAYS} — and is never waited on: a batch of drafts, and nothing else, returns at once, handed off, and the platform passes each on, to the session that drew your todo first where one did, and into the user's Inbox as a card whose Accept files the draft as written. Not offered where the product manager is on. To propose a team outside afk that your client's work waits on and afk doesn't know, pass \`teams\` in a call of its own, with no \`questions\`: at most ${TEAM_PROPOSALS_MAX}, each \`{ name, people: [{ name, role }], holder, source: { where, doc_id? } }\` — its people by name and role alone, never an email, a phone or another way to reach them, since afk never contacts them; \`holder\` someone with a role at the client or at one of its products, by name as Who's who gives it, or null for nobody; and \`source\` where you read the team, naming the document's id where that is a document of the client or of one of its products. A proposal names no product: tying one to a team stays an Admin's act. Each is stored at once as a New team item in the Inbox of your work's owner where they steer at the client, or else of the client's Admins, and the call returns without waiting; while you are at work you are told whether a person added it, as proposed or changed, or didn't. Never add a team yourself. On a product with standing roles, mark \`kind\` on a question so it reaches whoever is accountable for it rather than the user: \`product\` (scope, priority, the draw gate), \`ux\` (how a screen looks and behaves, wording, layout), \`verification\` (what proves it, how the code is organised), \`ops\` (a command, an environment, timing, blast radius), \`security\` (secrets, exposure of data, dependencies, auth) or \`architecture\` (the product's shape: what it runs, what it talks to, where each part runs). Left unmarked it still gets there, guessed by a classifier that can be wrong — except from a standing role, where only a \`kind\` naming another role that is on goes to that role, and an unmarked question stays yours. From a standing role, a question whose \`subject\` names a todo an exploration filed goes to that exploration first, as a Do's goes to its filer, unless it is marked ops while the ops manager is on, hands an act over, or names a document your role owns; what the exploration forwards goes on by its \`kind\`. Put questions about a todo to its filer in a call of their own, as you ask each other role in a call of its own, since a batch naming another \`subject\` routes as though none did. To ask a role on another product, name that product in \`product\` (its id or exact name, from list_products) beside \`kind\` on the first question: the batch goes straight to that product's role, past whoever filed your todo, and its answer comes back here as a routed answer does; what it forwards reaches your user by your own product's rule. It answers for its own product under its own Ops policy, and authorises nothing on yours. A routed question is read by an agent, not shown as a card, so where the context would outgrow the cap, point at a todo by ref — read_todo reaches it wherever it was filed — rather than carrying the context in the question. A question about something the user should see includes \`design\` — an afk design's id, or a \`design:\` link (design:<id>@<n> pins version n, #<board file> names a board), pinned as the call arrives to the version then current and the first board unless you name one: the card shows that board's still with Open design, which opens that version. It may also carry \`image\`, an absolute path to a PNG, JPG, GIF or WebP on this machine, as add_asset takes, linked beneath the question. \`canvas_url\`, an http(s) link, is for a canvas afk does not store. A question that hands the user an act includes \`hand: { wall, why, tried }\` — \`wall\` one of ${ASK_WALLS.join(", ")}, \`why\` the fact that makes it that wall, \`tried\` what you found of the sourcing order's routes 1–3 — and is refused without all three, on wall not_invited without an http(s) link in \`tried\` to the API reference page read for the act, with \`for_user\`, or with a \`kind\` other than ops. ${handOverWords(clickOps)} A pass, the tech lead, the UX manager and the product manager, on a product whose product manager is on, name each question's \`subject\` whenever the user is not in their turn — \`{ ref, paths, proposal }\`: the todo or epic of this product it concerns, and/or the repo paths it is about (on a product with several repos, each starting with the repo directory), or \`proposal\`: a proposal's id, or the id of the design it will be proposed from — since afk withdraws the Inbox card once that todo closes, a path changes on main or that proposal is settled; a batch from them without one is refused. \`remaining_estimate\` is how many more questions you expect AFTER this batch assuming recommended answers — the card shows the user "question 3 of ~9" from it, so keep it honest and send 0 when the batch is your last. Caps: 1-4 questions of at most ${QUESTION_MAX} characters, header at most ${HEADER_MAX} characters, 2-4 options each of label at most ${OPTION_LABEL_MAX} and description at most ${OPTION_DESCRIPTION_MAX}. Send this call alone, never in parallel with another blocking tool.`,
      askQuestionsSchema,
      async (input) => {
        const asked = input as { questions?: unknown; teams?: TeamSpec[] };
        if (asked.teams) return await proposed(asked, propose);
        if (!asked.questions) throw new Error("name the questions to ask, or the teams to propose in `teams`");
        validateAskQuestions(input as AskQuestionsInput);
        const answer = await ask(input as AskQuestionsInput);
        // Warned once a text (AFK-6489): a refill repeats its questions word for word, which is how answers reach the asker.
        // The hand-back before storing is the exception (AFK-10442): nothing is stored, so a reworded text is new, and warned in its turn.
        const fresh = (input as AskQuestionsInput).questions
          .flatMap((q) => [q.header, q.question, ...q.options.flatMap((o) => [o.label, o.description]), q.draft?.title, q.draft?.body])
          .filter((text): text is string => !!text && !warned.has(text));
        fresh.forEach((text) => warned.add(text));
        return withVoice(answer, fresh.map((text) => ({ text })), handedBack(answer) ? "unstored" : "question");
      },
    );
}
