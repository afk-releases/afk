import { calledByCommand } from "./call-via";
import type { AskAnswer, AskQuestionsInput, AskResolution } from "./question-types";
import { resetWords } from "./usage-limit";

/**
 * What the line's logic makes of an `ask_questions` call (AFK-102), below
 * the tool (AFK-8887): the rules a routed batch and a batch of drafts keep,
 * each `hand` question as it is queued, and every result the asking session
 * reads, from its answers to a stored card, a held batch, a forward or a
 * decline. `tools/questions.ts` owns the tool, its schema and the rules the
 * schema's shape can't carry.
 */

/**
 * A drafted loose end's rules (AFK-1162, settled with AFK-1161). It is a
 * loose end, so `loose_end`; nothing comes back to the Do for it, so never
 * `for_user` or `hand`, each of which asks for an answer the Do acts on; and the batch is drafts alone, since a question beside one would wait
 * for an answer while the drafts went on without the Do.
 */
export function validateDrafts(input: AskQuestionsInput): void {
  const drafted = input.questions.filter((q) => q.draft).length;
  if (drafted === 0) return;
  input.questions.forEach((q, i) => {
    const n = i + 1;
    if (!q.draft) return;
    if (!q.loose_end) {
      throw new Error(`question ${n} has a draft but is not marked loose_end — a draft is the todo a loose end would be. Mark it loose_end, or drop draft and ask it as a question about the work`);
    }
    if (q.for_user || q.hand) {
      throw new Error(`question ${n} has a draft beside ${q.for_user ? "for_user" : "hand"} — a drafted loose end is handed off and nothing comes back to you for it, so it needs nobody's consent. Ask that question on its own, without draft`);
    }
  });
  if (drafted < input.questions.length) {
    throw new Error(`this batch mixes drafted loose ends with questions that need an answer — a draft is handed off at once and nothing is premised on it. Send the drafts in a call of their own`);
  }
}

/**
 * Each `hand` question as it is queued (AFK-566): its kind ops, whatever
 * the asker left it, since a hand-over is always the ops manager's first.
 * The one-click "You drive, I'll sign in" reply it once carried went with
 * AFK-682: no session acts in a person's signed-in browser.
 */
export function handsAsOps(input: AskQuestionsInput): AskQuestionsInput {
  if (!input.questions.some((q) => q.hand)) return input;
  return { ...input, questions: input.questions.map((q) => (q.hand ? { ...q, kind: "ops" as const } : q)) };
}

/**
 * The order rule a routed session pays for (AFK-283). `routable` (`grill.ts`)
 * sends the todo's origin the queue from its head up to the first `for_user`
 * question, so everything behind one goes to the user whether it needed them
 * or not — silently, and with nothing in the result saying why.
 *
 * Refused rather than reordered: each question is premised on the recommended
 * answer to the one before, and a consent question is as often a real premise
 * as it is an afterthought. Only the session knows which, so only the session
 * can fix it.
 *
 * `[for_user, for_user]` passes — no question there is held back by one in
 * front of it — so the rule is "only other `for_user` questions may follow
 * one", not "it must come last".
 *
 * Kept apart from `validateAskQuestions` because it is conditional: a session
 * whose todo nobody filed routes nothing, and the order costs it nothing.
 * `LiveSession.askQuestions` calls it when it has an origin to route to.
 *
 * The second refusal is the same shape (AFK-296): `for_user` is the flag that
 * keeps a question from the origin, and `loose_end` says this one is the
 * origin's to own, so a card carrying both asks for the opposite of what it
 * says. It is not hypothetical — every loose-end card of 2026-09-18 was
 * marked `for_user` because "shall I file this?" reads as consent, which is
 * the whole of adr/0035's evidence. Refused rather than resolved one way,
 * because either guess is a card going somewhere the session did not mean.
 */
export function validateAskOrder(input: AskQuestionsInput): void {
  const both = input.questions.findIndex((q) => q.for_user && q.loose_end);
  if (both !== -1) {
    throw new Error(
      `question ${both + 1} is marked both loose_end and for_user — a loose end goes to the session that drew this todo, and for_user is the flag that stops a question reaching it. Drop for_user: "shall I file this?" is not consent to act, and the origin answering it is the point. Keep for_user and drop loose_end only if this is really a blocked action rather than a finding`,
    );
  }
  const first = input.questions.findIndex((q) => q.for_user);
  if (first === -1) return;
  const behind = input.questions.findIndex((q, i) => i > first && !q.for_user);
  if (behind === -1) return;
  throw new Error(
    `question ${first + 1} is marked for_user but question ${behind + 1} behind it is not — a for_user question never goes to the session that filed this todo, and every question behind it is held back with it, so only other for_user questions may follow it. Put it after the others, or send it alone first when the rest is premised on its answer; on a refill, resend it alone rather than extending past it`,
  );
}

/** The one drafted loose end still put to the user (AFK-1578): work beyond the Do's own product. */
const ANOTHER_PRODUCTS_DRAFT =
  "A draft naming another product is the exception: it goes to the user's Inbox as a card: Accept files it, and a Decline is written into your todo's body.";

/**
 * What a batch of drafted loose ends returns (AFK-1162): at once, with
 * nothing to wait on. `to` is who sees them next — the session that drew the
 * todo, by its ref, or null where nobody did and they were filed (AFK-1578) —
 * and the note says what becomes of each from there, so the Do can say it in
 * its closing body and close.
 */
export function formatHandedOff(drafts: { question: string; title: string }[], to: string | null): string {
  const them = drafts.length === 1 ? "it" : "them";
  const route = to
    ? `${to} sees ${them} first and settles ${them} after you close: where it says ${drafts.length === 1 ? "it already has" : "one already has"} a home, or takes ${drafts.length === 1 ? "it" : "one"} over, that is written into your todo's body as its answer; \`not mine\` files the draft as written, unplaced. ${ANOTHER_PRODUCTS_DRAFT}`
    : `${drafts.length === 1 ? "It is" : "Each is"} filed as written, unplaced, and its ref written into your todo's body. ${ANOTHER_PRODUCTS_DRAFT}`;
  return JSON.stringify({
    handedOff: drafts,
    to: to ?? "filed",
    note: `Handed off: nothing comes back to you for ${them}, and nothing here waits on ${them}. ${route} Say in your closing body which loose ends you handed off, and to whom, then close.`,
  });
}

/**
 * The tool result the session reads. Everything it needs to continue is in
 * the data; the `note` is steering for the state it is now in, because the
 * protocol lives in the grilling skill and a session that never read it still
 * has to do something sane with what comes back.
 *
 * A typed answer adds a line of its own, keyed off the flag rather than the
 * branch: typed text on a go/no-go or a multiSelect never diverges, and the
 * bare result it gets would otherwise carry no note at all (AFK-152).
 */
export function formatAskAnswers(
  input: AskQuestionsInput,
  resolution: AskResolution,
  /**
   * `parks` is a Do, which waits on a deferral by parking; an exploration
   * waits by ending (AFK-530).
   */
  /** `heldParks`: an asker whose held batch it parks on, a Do; one that never parks ends its turn (AFK-7627). */
  opts: { parks?: boolean; heldParks?: boolean } = {},
): string {
  if (resolution.held && resolution.held.length > 0) return formatAskHeld(resolution, opts.heldParks ?? true);
  if (resolution.sentBack && resolution.sentBack.length > 0) return formatAskSentBack(resolution);
  if (resolution.storeCheck) return formatAskStoreCheck(resolution);
  if (resolution.deferred && resolution.deferred.length > 0) {
    // A stored card (AFK-588; every asker's since AFK-1905).
    return formatAskDeferred(resolution, opts.parks ?? true);
  }
  const answered = new Set(resolution.answers.map((a) => a.question));
  const after = resolution.divergedAt
    ? input.questions.findIndex((q) => q.question === resolution.divergedAt)
    : -1;
  const rest = input.questions.filter((q, i) => !answered.has(q.question) && (after === -1 || i > after));
  const restTexts = rest.map((q) => q.question);
  const lead = answerNotes(resolution.answers).join(" ");
  const typed = lead || null;
  const note = (branch: string) => (typed ? `${typed} ${branch}` : branch);
  if (resolution.divergedAt) {
    return JSON.stringify({
      answers: resolution.answers,
      divergedAt: resolution.divergedAt,
      ...(restTexts.length > 0 ? { dropped: restTexts } : {}),
      note: note(
        "A non-recommended answer: everything premised on the recommended pick was discarded unseen. Re-plan from the answers as given and ask what actually follows them.",
      ),
    });
  }
  if (restTexts.length > 0) {
    return JSON.stringify({
      answers: resolution.answers,
      onScreen: restTexts,
      note: note(
        "These questions are still on the user's screen being answered. Call ask_questions again now: repeat them VERBATIM (unchanged text is how their answers reach you), extend the batch by what follows, and update remaining_estimate.",
      ),
    });
  }
  return JSON.stringify({ answers: resolution.answers, ...(typed ? { note: typed } : {}) });
}

/** Who gave an answer, as its note reads it: the person, a role, afk's go-ahead check, or the session that filed the todo. */
function answeredAs(a: AskAnswer): "person" | "role" | "check" | "filer" {
  if (!a.answeredBy) return "person";
  if (a.role) return "role";
  return a.check ? "check" : "filer";
}

/**
 * The notes a set of answers needs, in order: typed words, the filer's, afk's
 * go-ahead check's (AFK-10942), Proof session's, and each role's.
 */
function answerNotes(answers: AskAnswer[]): string[] {
  const notes: [boolean, string][] = [
    [answers.some((a) => a.typed), TYPED_NOTE],
    [answers.some((a) => answeredAs(a) === "filer"), ORIGIN_NOTE],
    [answers.some((a) => answeredAs(a) === "check"), CHECK_NOTE],
    [answers.some((a) => a.pressedBy), PROOF_SESSION_NOTE],
  ];
  return [...notes.filter(([due]) => due).map(([, note]) => note), ...roleNotes(answers)];
}

/**
 * Built on the line Claude Code's own `AskUserQuestion` switches to when an
 * answer is typed. The afk half is the order: sessions told only "re-plan"
 * folded their reply into the next card's wording, or never gave one.
 */
const TYPED_NOTE =
  "An answer marked typed is the user's own words — read it carefully: it may ask a question, request clarification or changes, or ask that you not proceed. Follow what it actually says, and if it asks or instructs, reply to it in prose BEFORE your next ask_questions call. That reply is required, not narration; folding it into the next question's wording does not count.";

/**
 * Said beside an answer the todo's origin gave (AFK-178). The session has to
 * know it is not the user's: it authorises nothing, and it can be reversed.
 * Where consent goes instead is the briefing's to say (AFK-439): the user's
 * on most products, the ops manager's first where that role is on.
 */
const ORIGIN_NOTE =
  "An answer marked answeredBy with no role came from the session that filed this todo, not from the user, and `why` is how it derived it. Work from it, but it authorises nothing: a question asking consent to act goes where your briefing sends it. The user may override it, and an override arrives as a message.";

/**
 * Said beside an answer afk's go-ahead check gave (AFK-10942): a short
 * session that answers a Do's plan go-ahead in place of its filer or a
 * role, as `roleNotes` explain a role's. Its terms are the build's, and its
 * yes is no consent.
 */
export const CHECK_NOTE =
  "An answer marked check came from afk's go-ahead check, a short session that read your todo, its criteria, the plans the session that filed it drew, the rules your plan's paths meet and afk's code at main, and answered your plan go-ahead in place of the session that filed this todo or a standing role — not from the user — and `why` is how it derived it. Build from it, terms included, but it authorises nothing: a question asking consent to act goes where your briefing sends it. The user may override it, and an override arrives as a message.";

/**
 * Said beside an answer Proof session gave (AFK-9601): a proof's steps
 * answered on a fixture board, so it is told as a session's answer is,
 * never as the user's, as the Security standard's *Staging, promotion and
 * rollback* holds it.
 */
export const PROOF_SESSION_NOTE =
  "An answer marked pressedBy came from Proof session, the fixture identity a proof's steps answer as on this staging board: the session named in pressedBy pressed it while taking a proof's steps, not the user. It is no person's word or consent, and authorises nothing beyond this fixture board's own records.";

/**
 * Said beside an answer a standing role gave (AFK-439). A role is routed as
 * an `Origin`, so until now its answer arrived under `ORIGIN_NOTE`, saying it
 * came from the exploration that filed the todo and authorised nothing —
 * which sessions believed, so a covered yes from the ops manager stopped
 * them as surely as a no (AFK-436 watched 4 of 4 do it). The ops manager's
 * half says what its yes is worth: the accepted Ops policy covers the act.
 */
function roleNotes(answers: AskAnswer[]): string[] {
  const own = answers.filter((a) => a.answeredBy && a.role && !a.product);
  const roles = [...new Set(own.map((a) => a.role!))];
  const notes: string[] = [];
  if (roles.length > 0) {
    notes.push(
      `An answer marked role came from this product's ${roles.join(" or ")}, a standing role answering for what it is accountable for — not from the user, and not from whoever filed this todo — and \`why\` is how it derived it. Work from it. The user may override it, and an override arrives as a message.`,
    );
    if (roles.includes("ops manager")) {
      notes.push(OPS_ANSWER_NOTE);
    }
  }
  if (answers.some((a) => a.answeredBy && a.role && a.product)) notes.push(FOREIGN_ROLE_NOTE);
  return notes;
}

/**
 * Said beside an answer another product's role gave (AFK-595). It answered
 * for its own product, under its own Ops policy, so nothing in it reaches
 * this product's classifier or licenses an act here — even an ops manager's
 * yes, which on its own product means its policy covers the act there.
 */
const FOREIGN_ROLE_NOTE =
  "An answer marked product came from that product's role, answering for its own product under its own Ops policy — not from the user, and not from anyone on this product — and `why` is how it derived it. Work from it, but it authorises nothing here: where it says that product will act, that role acts there itself, and a question about acting on this product still goes where your briefing sends it.";

/**
 * What a session hears when its questions were stored rather than carded
 * (AFK-528, AFK-588). The call returns at once: a Do may build what is not
 * premised on the answers before it parks, and a floor parks it if it ends
 * its turn without doing so. A session above a todo is told to end instead
 * (AFK-530). Every stored question is a card, a pass's and a design role's
 * included since AFK-1905 retired staging them as question slides (AFK-687).
 */
export function formatAskDeferred(resolution: AskResolution, parks = true): string {
  const note = resolution.steppedAway
    ? `${STEPPED_AWAY_LEAD} ${parks ? STEPPED_AWAY_PARK : STEPPED_AWAY_END}`
    : calledByCommand()
      ? `${COMMAND_STORED_LEAD} ${parks ? COMMAND_STORED_PARK : STEPPED_AWAY_END}`
      : parks
      ? STORED_PARK_NOTE
      : STORED_EXPLORATION_NOTE;
  return JSON.stringify({
    answers: resolution.answers,
    deferred: resolution.deferred,
    ...(resolution.dropped && resolution.dropped.length > 0 ? { dropped: resolution.dropped } : {}),
    ...(resolution.steppedAway ? { steppedAway: true } : {}),
    note,
  });
}

/**
 * What a Do hears when its questions were routed to a role that couldn't be
 * reached (AFK-555): they wait for that role, never for the user. A client's
 * Do read the user's pick on a question only the ops manager could answer
 * as the ops manager's word, so the note says plainly that nothing asked of
 * the role has been taken on.
 */
export function formatAskHeld(resolution: AskResolution, parks = true): string {
  const role = resolution.heldFor ?? "role";
  // An exploration, a pass or a role never parks (AFK-7627): it ends its
  // turn, and the answer reaches it as a message.
  const wait = parks
    ? `Carry on with whatever is not premised on their answers; then park with wait_for({ role: true }), and its answer revives you with it once a slot is free. A turn that ends without parking is parked for you.`
    : HELD_END;
  if (resolution.heldWindow) {
    return JSON.stringify({
      answers: resolution.answers,
      held: resolution.held,
      heldFor: role,
      ...(resolution.dropped && resolution.dropped.length > 0 ? { dropped: resolution.dropped } : {}),
      note: `These questions reached ${role}, but it ${resolution.heldWindow}: the usage window of its account is used up, so it could not take a turn on them. They are held for it, and you give your slot back — never put to the user, and not a forward: nothing has been answered or sent on. ${role} still has them, and is woken to answer them once the window resets. ${wait} Anything listed as dropped was premised on a held answer: ask it again once you have that answer.`,
    });
  }
  if (resolution.heldStale) {
    // Held at once for a call through afk-tool (AFK-7504), not after a while.
    const lead = calledByCommand()
      ? `These questions went to ${role}, and a call through afk-tool can't wait on its answer, so they are held for it and you give your slot back — never put to the user.`
      : `These questions have been with ${role} for a while with no answer yet, so they are held for it and you give your slot back — never put to the user, who may be the one ${role} is itself waiting on.`;
    return JSON.stringify({
      answers: resolution.answers,
      held: resolution.held,
      heldFor: role,
      ...(resolution.dropped && resolution.dropped.length > 0 ? { dropped: resolution.dropped } : {}),
      note: `${lead} ${role} still has them and answers them as it would; nothing has been answered for it. ${wait} Anything listed as dropped was premised on a held answer: ask it again once you have that answer.`,
    });
  }
  // Another product's role is named once, as that product's, and `it`
  // after (AFK-3605); this product's keeps its own name throughout.
  const across = resolution.heldForProduct;
  const whose = across ? `${across}'s ${role}` : `this product's ${role}`;
  const it = across ? "it" : `the ${role}`;
  const its = across ? "its" : `the ${role}'s`;
  const pool = resolution.heldPool;
  const why = pool
    ? `which can't start just now: every model account in its pool is held, so no session of it has them yet`
    : "which couldn't be reached just now";
  const after = pool
    ? `They are handed to ${it} once an account in its pool frees${pool.backAt ? `, at ${resetWords(pool.backAt)} at the earliest` : ""}.`
    : `The platform keeps trying to reach ${it}.`;
  return JSON.stringify({
    answers: resolution.answers,
    held: resolution.held,
    heldFor: role,
    ...(across ? { heldForProduct: across } : {}),
    ...(resolution.dropped && resolution.dropped.length > 0 ? { dropped: resolution.dropped } : {}),
    note: `These questions are for ${whose}, ${why}, so they are held for it — never put to the user. Nothing you asked of ${it} has been taken on: it has not answered, and no one has answered for it. Carry on with whatever is not premised on their answers; then park with wait_for({ role: true }), and ${its} answer revives you with it. A turn that ends without parking is parked for you. ${after} Anything listed as dropped was premised on a held answer: ask it again once you have that answer.`,
  });
}

/** How a session that never parks waits on what is held for a role (AFK-7627). */
const HELD_END =
  "Carry on with whatever is not premised on their answers, then end your turn, free to answer whatever reaches you next: whatever comes of them reaches this session as a message, reviving it if it has ended.";

/**
 * What a session hears when a role or its todo's origin sent its questions
 * on. AFK-619's ops consent reached the user's card exactly as written for
 * the ops manager — "afk has no accepted Ops policy yet, so this needs the
 * user's yes" — and the user read it as being asked to answer as the ops
 * manager (AFK-665). An exploration's forward did the same (AFK-2831): a Do
 * had asked its origin "does his approval cover the code, or does this need
 * his word?", and the user was asked, in the third person, whether he needs
 * to be asked. So the forward comes back here, as a held question's forward
 * already did (AFK-555), and the Do writes the user's card itself. A role is
 * named as what it calls itself, an origin by its ref.
 */
export function formatAskSentBack(resolution: AskResolution): string {
  const sent = resolution.sentBack ?? [];
  const names = [...new Set(sent.map((q) => (q.role ? `the ${q.role}` : q.by)))].join(" or ");
  return JSON.stringify({
    answers: resolution.answers,
    sentOn: sent,
    ...(resolution.dropped && resolution.dropped.length > 0 ? { dropped: resolution.dropped } : {}),
    note: `${names[0].toUpperCase()}${names.slice(1)} sent these on rather than settle them, so they are the user's now. They were written for ${names}, so they are not put to the user as they stand: ask each again now with ask_questions, marked \`for_user\`, in words for the user. Ask the decision or the act itself, never whether the user needs to be asked: for a decision, what it is about and the choice it makes; for consent, the exact command and what it touches. Name ${names} as who sent it on, and give the user its why, and any recommendation it made, in your own words: the why was written to you, so never quote it. Read the answer as the user's: it reaches the classifier as their own words, so where it gives consent their yes authorises the command it names. Where that ask is deferred or stored, park as the note in that result tells you. Anything listed as dropped was premised on these: ask it again once you have their answers.`,
  });
}

/**
 * What a session hears when its batch was about to be stored for the user
 * and was handed back first (AFK-1574). AFK-1232's read of the Inbox's first
 * week found questions already answered by an open ask, a fix already on
 * main or the todo's own criteria, and others overtaken and left standing;
 * the asker had what it needed to see so, and asked anyway. So the checks
 * are named, what the store can say comes with them, and nothing has been
 * stored until the same batch comes back.
 */
export function formatAskStoreCheck(resolution: AskResolution): string {
  const check = resolution.storeCheck!;
  return JSON.stringify({
    answers: resolution.answers,
    notStoredYet: check.questions,
    openAsks: check.asks,
    waitingInInbox: check.stored,
    ...(check.storedMore > 0 ? { waitingNotShown: check.storedMore } : {}),
    namedTodos: check.named,
    ...(resolution.dropped && resolution.dropped.length > 0 ? { dropped: resolution.dropped } : {}),
    note: STORE_CHECK_NOTE,
  });
}

export const STORE_CHECK_NOTE =
  "Nobody here settled these, so they would go to the user's Inbox — but nothing has been stored yet. Before they reach the user, check each still applies: the open asks (one may already be the act you are asking for), the questions already waiting (yours marked `yours`; one may already ask it), the todos it names, in their current state (one may be closed, or already record the decision), your todo's criteria, and the current state — main, the run, what is installed — where the question rests on it. Read what you need to (read_todo, the code). Then: where a question still applies, call ask_questions again with exactly this batch, and it is stored; where one no longer does, drop it and act on what you found, and send what is left, reworded if it must be — a changed batch is checked once more. Anything listed as dropped was premised on these: ask it again once you have their answers.";

/**
 * A card raised in a turn the user did not start (AFK-588) is stored rather
 * than holding the session, and the user answers it in the Inbox (AFK-685),
 * on every product since AFK-687. A Do parks on it and gives its slot back.
 */
const STORED_PARK_NOTE =
  "No role here settled these, and the user is not in this turn, so they go to the user's Inbox as a stored card rather than blocking this session. Carry on with whatever is not premised on their answers; then park with wait_for({ sitting: true }), and the user's answer revives you with it. A turn that ends without parking is parked for you. Anything listed as dropped was premised on a stored answer: ask it again once you have that answer.";

/**
 * A live card stored once the user walked away from it (AFK-893): open past
 * `ROUTE_PARK_MS` with nobody watching. Said plainly, since a session that
 * read it as a decline would re-plan around an answer nobody gave.
 */
export const STEPPED_AWAY_LEAD =
  "The user stepped away: these questions sat on their card with nobody watching, so they are now a stored card in the user's Inbox rather than blocking this session. They have not declined them, and nothing has been answered.";
const STEPPED_AWAY_PARK =
  "Carry on with whatever is not premised on their answers; then park with wait_for({ sitting: true }), and the user's answer revives you with it. A turn that ends without parking is parked for you. Anything listed as dropped was premised on a stored answer: ask it again once you have that answer.";
const STEPPED_AWAY_END =
  "Carry on with whatever is not premised on their answers, then end your turn, free to answer whatever reaches you next; the user's answer reaches you as a message, reviving this session if it has ended. Anything listed as dropped was premised on a stored answer: ask it again once you have that answer.";

/**
 * What a call through `afk-tool` hears once its questions are stored
 * (AFK-7504): a shell call can't hold a live card, so they are stored even
 * while the person is here, who answers them in the session's panel.
 */
const COMMAND_STORED_LEAD =
  "A call through afk-tool can't hold a live card, so nobody here settled these and they wait as a stored card: a person in this conversation answers it in this session's panel, and otherwise it waits in the user's Inbox. Nothing has been answered yet.";
const COMMAND_STORED_PARK =
  "Carry on with whatever is not premised on their answers; then park with wait_for({ sitting: true }), and the answer revives you with it. Anything listed as dropped was premised on a stored answer: ask it again once you have that answer.";

/** The stored card's note for a session above a todo (AFK-588): it waits by ending its turn. */
const STORED_EXPLORATION_NOTE =
  "The user is not in this turn, so these are now a stored card in their Inbox rather than blocking this session. A loose end you took needs exactly this card, so this session need not stay open for it. Carry on with whatever is not premised on their answers, then end your turn, free to answer whatever reaches you next; the user's answer reaches you as a message, reviving this session if it has ended. Anything listed as dropped was premised on a stored answer: ask it again once you have that answer.";

const OPS_ANSWER_NOTE =
  "The ops manager's yes to a question asking consent to act means the accepted Ops policy covers it: proceed. Where its answer names an ask, a wall stands: wait_for that todo, and you are revived once it closes.";

/**
 * What a forwarded loose end reaches the Do as (AFK-311) — adr/0035's third
 * move, in the same voice `MINE_NOW` (`origin-settle.ts`) speaks in.
 *
 * The origin is the speaker on both: "mine now" is it saying the finding is
 * its, and this is it saying the finding is not. The answer is recorded
 * `answeredBy` the origin, which is what "not yours" — the phrase the Do's own
 * card offered — would read backwards against.
 *
 * It says nothing about whether the origin judged the finding at all: the
 * backstop hands the Do this too, because the move it has to make is the same
 * one either way, and the `why` beside it is what says no judgement was made.
 * `origin_forwarded`'s `backstop` flag is the matchable difference, and the
 * counts already read it.
 */
export const NOT_MINE = "not mine";

/** The user declined the questions and is replying in their own words. */
export function formatAskDeclined(reason: string): string {
  if (reason) {
    return JSON.stringify({
      declined: true,
      message: reason,
      note: "The user turned the questions down with this instead — work it in and re-plan.",
    });
  }
  return JSON.stringify({
    declined: true,
    note: "The user is answering in their own words. End your turn now; their message arrives next.",
  });
}
