import { actorOf } from "./actor";
import { claimUntoldAmendments, unclaimAmendmentsTold } from "./store/bound/amendments";
import { addDeckFeedback, answerOpenSlide, answerSlide, currentDeckForProduct, getSlide, hasHeldDeck, holdCurrentDeck, listDeckFeedback, listSlidesForDeck, markSittingBriefed, placeInSitting, reachSittingEnd } from "./store/bound/decks";
import { getProduct, getTodo } from "./store/bound/products";
import { answerProposal, proposalOnSlide } from "./store/bound/proposals";
import { getSession } from "./store/bound/sessions";
import type { UserInput } from "./live-session-face";
import { roleWakes } from "./role-wakes";
import { liveRoles } from "./role-sessions";
import { liveSessions } from "./live-sessions";
import { livePresence } from "./live-presence";
import { type Proposal } from "./domain/activity";
import { type AmendedDocument } from "./domain/amendments";
import { type PolicyAmendment } from "./domain/policy-amendments";
import { withStamp, type ToldStamp } from "./told-stamp";
import { startedKickOffTitle, assemblyState, type DeckFeedback, type DemoDeck, type DemoSlide, type SlideAnswer } from "./domain/demo-deck";
import { type Actor } from "./domain/jobs";
import { AMENDMENTS_ANSWERED_LABEL, SITTING_LABEL } from "./domain/sessions";
import {
  amendmentsAnsweredTask,
  prefaced,
  securityAmendmentsAnsweredTask,
  sittingAnswerMessage,
  sittingEndMessage,
  sittingFeedbackMessage,
  sittingPreface,
  sittingUserWrites,
  type PlatformText,
} from "./wakes";
import { documentName, settleAmendmentAnswer } from "./amendments";
import { isProofSessionPerson } from "./proof-session";
import { addSlideJourneys } from "./store/bound/journeys";
import { carriesJourneys } from "./slide-journeys";
import { type Journey } from "./domain/journeys";
import { withdrawForKickOff } from "./place-next-withdraw";

/**
 * The self-serve sitting (AFK-521, adr/0051): the user moves through the
 * deck on the stage at their own pace, and the product manager answers
 * behind them.
 *
 * Every write here goes to the store first, whether or not a product
 * manager is live, and only then is it delivered: as a platform message to
 * the live product manager, or by waking one, attended, whose task is the
 * sitting's rules and every answer so far. Nothing here waits on a session,
 * so the stage never does either.
 *
 * The rules reach a session once. The deck's `presentingSessionId` names
 * the session already told the sitting is on; an input reaching any other —
 * a fresh wake, a revived session, or one woken for something else — carries
 * the rules and the answers so far ahead of it, and the deck then names it.
 * That is on the deck rather than held on the live session, so a restart (an
 * Install now at 06:00) or a product manager woken for a Do's question
 * mid-sitting still hears them.
 */

export type SittingRefusal =
  | "no-product"
  | "role-off"
  | "no-deck"
  | "no-slide"
  | "wrong-deck"
  | "already-answered"
  | "not-an-answer"
  | "not-last"
  | "still-asks";

export type SittingResult<T> = ({ ok: true } & T) | { ok: false; reason: SittingRefusal };

/** The slides the stage walks, in order: everything but what was held over for the next deck. */
async function walk(deckId: string): Promise<DemoSlide[]> {
  return (await listSlidesForDeck(deckId)).filter((s) => s.outcome !== "waiting");
}

/** A slide's number as the stage shows it ("Slide 3 of 10"), 1-based along the walk. */
async function slideNumber(deckId: string, slideId: string): Promise<number> {
  return (await walk(deckId)).findIndex((s) => s.id === slideId) + 1;
}

/** The last slide of the walk: finishing it, or answering it, is reaching the end (AFK-541). */
async function lastSlide(deckId: string): Promise<DemoSlide | null> {
  return (await walk(deckId)).filter((s) => s.outcome !== "withdrawn").at(-1) ?? null;
}

/** The product's open deck for a sitting, or why there is none to act on. */
async function sittingDeck(productId: string): Promise<SittingResult<{ deck: DemoDeck }>> {
  const product = await getProduct(productId);
  if (!product) return { ok: false, reason: "no-product" };
  if (!product.rolesOn.includes("product_manager")) return { ok: false, reason: "role-off" };
  const deck = await currentDeckForProduct(productId);
  if (!deck) return { ok: false, reason: "no-deck" };
  return { ok: true, deck };
}

/** A stage answer to the product manager, numbered along the walk, naming the proposal a kick-off's proposal slide shows, the journeys a roadmap slide's Accept added (AFK-12525), and Proof session where it answered (AFK-9887). */
async function answerMessage(
  deckId: string,
  slide: DemoSlide,
  proposal: Proposal | null = null,
  proof = false,
  journeys: { added: Journey[]; rewritten: Journey[] } | null = null,
): Promise<PlatformText> {
  return sittingAnswerMessage(await slideNumber(deckId, slide.id), slide, proposal, proof, journeys);
}

async function endMessage(deckId: string, proof = false, placeNextAgain = false): Promise<PlatformText> {
  const slides = await walk(deckId);
  const open = slides.filter((s) => s.outcome === null && s.kind !== "note");
  return sittingEndMessage(slides.length, await Promise.all(open.map(async (s) => ({ n: await slideNumber(deckId, s.id), title: s.title }))), proof, placeNextAgain);
}

/**
 * The sitting's rules, and every answer and feedback line so far, ahead of
 * an input to a session that has not been told the sitting is on. `exclude`
 * is the input itself, already in the store, which follows the preface.
 * Where an earlier session was told, what it was handed is marked handled
 * (AFK-515's answer to this todo's grilling), so a fresh session searches
 * before it files and the same Accept line is not filed twice.
 */
async function preface(
  productId: string,
  deck: DemoDeck,
  exclude: { slideId?: string; feedbackId?: string } = {},
  /** Whether the input behind it is Proof session's (AFK-9887). */
  proofInput = false,
): Promise<PlatformText> {
  const answered = (await walk(deck.id)).filter(
    (s) => s.id !== exclude.slideId && s.outcome !== null && s.outcome !== "withdrawn",
  );
  const feedback = (await listDeckFeedback(deck.id)).filter((f: DeckFeedback) => f.id !== exclude.feedbackId);
  return sittingPreface(
    await hasHeldDeck(productId),
    // Proof session's answers named as its own (AFK-9887), by its record's identity.
    await Promise.all(answered.map(async (slide) => ({ n: await slideNumber(deck.id, slide.id), slide, proof: await isProofSessionPerson(slide.answeredBy?.id) }))),
    feedback.map((f) => f.line),
    !!deck.presentingSessionId,
    proofInput,
  );
}

/**
 * Hand one input to the product manager: to the live one, as a platform
 * message, with the preface where it has not been told the sitting is on;
 * or to a fresh one, woken attended with the preface and the input as its
 * task. Either way the deck then names that session as told.
 */
async function deliver(
  productId: string,
  deck: DemoDeck,
  text: PlatformText,
  event: { type: string; payload: Record<string, unknown> },
  exclude: { slideId?: string; feedbackId?: string } = {},
): Promise<string | null> {
  // Through the one door (AFK-2018): a product manager finishing hears it
  // once it has gone, from the one woken then.
  const told = await roleWakes.tell(
    { roleOf: { productId, job: "product_manager" } },
    async (live) => {
      // Read again for a live one: another input's wake may have briefed it.
      const at = live ? ((await currentDeckForProduct(productId)) ?? deck) : deck;
      const briefed = !!live && at.presentingSessionId === live.id;
      // Proof session's input (AFK-9887) is the one whose event carries the pressing ref.
      return { message: briefed ? text : prefaced(await preface(productId, at, exclude, !!event.payload.pressedBy), text), event };
    },
    {
      ifAway: "wake",
      wake: { label: SITTING_LABEL, title: startedKickOffTitle(deck), attended: true },
      settled: async (r) => {
        const heard = "told" in r ? r.told.id : "woke" in r ? r.woke : null;
        if (heard) await markSittingBriefed(deck.id, heard);
      },
    },
  );
  // Another input's wake bringing one up (AFK-654) is waited for by the door.
  return "told" in told ? told.told.id : "held" in told ? told.held.id : "woke" in told ? told.woke : null;
}

/**
 * Start the kick-off, and Rejoin (AFK-380, AFK-521, AFK-1955): opens the
 * deck and wakes nobody. Only a kick-off open on this product is started:
 * since the recurring sitting retired nothing opens a deck of its own, so a
 * product with none, or whose last is held or failed, is refused, and Hold a
 * kick-off is how the next begins. A deck nobody has moved on yet places the user on its
 * first unanswered slide; one already under way keeps their place, which is
 * what Rejoin returns them to. A live product manager's transcript notes the
 * start, as Proof session's where its steps pressed (AFK-9887); the model is
 * sent nothing until the user's first input.
 */
export async function openSitting(productId: string, pressedBy: string | null = null): Promise<SittingResult<{ sessionId: string | null }>> {
  const product = await getProduct(productId);
  if (!product) return { ok: false, reason: "no-product" };
  if (!product.rolesOn.includes("product_manager")) return { ok: false, reason: "role-off" };
  const deck = await currentDeckForProduct(productId);
  if (!deck || deck.heldAt || (deck.assemblyFailedAt && !deck.joinedAt)) return { ok: false, reason: "no-deck" };
  if (!deck.currentSlideId) {
    const slides = await walk(deck.id);
    const first = slides.find((s) => s.outcome === null) ?? slides[0];
    if (first) await placeInSitting(deck.id, first.id);
  }
  const live = await liveRoles.liveProductManager(productId);
  await live?.noteSittingOpened(deck.id, pressedBy);
  return { ok: true, sessionId: live?.id ?? null };
}

/**
 * The sitting's last input (AFK-521, AFK-541): "the user has reached the
 * end", which starts the closing work — sent once, however often the user
 * steps back and finishes again. A held deck still reaches it (AFK-598):
 * answering the last open slide holds the deck before its end is reached,
 * so a guard on the hold left that answer, and Finish after it, doing
 * nothing. Read afresh, since an answer delivered just before may have
 * briefed a session. An open What to place next is withdrawn and asked for
 * again, for the close to prepare (AFK-12526).
 */
async function reachEnd(productId: string, deckId: string, pressedBy: string | null): Promise<void> {
  const deck = await currentDeckForProduct(productId);
  if (!deck || deck.id !== deckId || !await reachSittingEnd(deckId)) return;
  // The kick-off wins over a What to place next prepared before it (AFK-12526): the close prepares it again.
  const again = await withdrawForKickOff(productId);
  await deliver(productId, deck, await endMessage(deckId, !!pressedBy, again), { type: "sitting_end", payload: { deck: deckId, ...(pressedBy ? { pressedBy } : {}), ...(again ? { placeNextAgain: true } : {}) } });
}

/**
 * The user moved to a slide (AFK-521): their place, written first. A note
 * they moved past is recorded noted and needs no turn. Arriving at the last
 * slide is not the end (AFK-541): that is Finish, or the last slide's answer.
 */
export async function moveInSitting(productId: string, slideId: string): Promise<SittingResult<{ deck: DemoDeck }>> {
  const at = await sittingDeck(productId);
  if (!at.ok) return at;
  const slide = await getSlide(slideId);
  if (!slide) return { ok: false, reason: "no-slide" };
  if (slide.deckId !== at.deck.id || slide.outcome === "waiting") return { ok: false, reason: "wrong-deck" };
  const { deck } = await placeInSitting(at.deck.id, slideId);
  return { ok: true, deck };
}

/**
 * Finish, on the stage's last slide (AFK-541): where that slide asks
 * nothing — a note, or a slide already answered — the user says they are
 * done. A note still open is recorded noted, as moving past one would, and
 * the end is reached. Refused anywhere but the last slide, and on a last
 * slide still asking something, whose answer is what finishes it.
 */
export async function finishSitting(
  productId: string,
  slideId: string,
  /** The ref of the session whose proof's steps pressed as Proof session (AFK-9887), for the record and never the telling. */
  pressedBy: string | null = null,
): Promise<SittingResult<{ deck: DemoDeck }>> {
  const at = await sittingDeck(productId);
  if (!at.ok) return at;
  const slide = await getSlide(slideId);
  if (!slide) return { ok: false, reason: "no-slide" };
  if (slide.deckId !== at.deck.id || slide.outcome === "waiting") return { ok: false, reason: "wrong-deck" };
  if ((await lastSlide(at.deck.id))?.id !== slideId) return { ok: false, reason: "not-last" };
  if (slide.outcome === null && slide.kind !== "note") return { ok: false, reason: "still-asks" };
  if (slide.outcome === null) await answerSlide(slideId, "noted", null);
  await reachEnd(productId, at.deck.id, pressedBy);
  return { ok: true, deck: (await currentDeckForProduct(productId))! };
}

/**
 * An answer on the stage (AFK-379, AFK-521): written to the store first,
 * then delivered. Refused on a slide already answered — a second surface
 * pressing a card that has moved on is answering nothing — and on one off
 * the current deck.
 */
export async function answerInSitting(
  productId: string,
  slideId: string,
  outcome: SlideAnswer,
  note: string | null,
  /** Who answered, as the sign-in gate saw them (AFK-651). */
  person: string | null = null,
  /** The ref of the session whose proof's steps answered as Proof session (AFK-9887), for the record and never the telling. */
  pressedBy: string | null = null,
): Promise<SittingResult<{ slide: DemoSlide }>> {
  const at = await sittingDeck(productId);
  if (!at.ok) return at;
  const slide = await getSlide(slideId);
  if (!slide) return { ok: false, reason: "no-slide" };
  if (slide.deckId !== at.deck.id) return { ok: false, reason: "wrong-deck" };
  if (slide.outcome !== null) return { ok: false, reason: "already-answered" };
  if (slide.kind === "amendment" && outcome === "noted") return { ok: false, reason: "not-an-answer" };
  // A question slide asks nothing now (AFK-1905): its question is an Inbox
  // card, and a past deck's slide is that sitting's record.
  if (slide.kind === "question") return { ok: false, reason: "not-an-answer" };
  // Written only where nobody has answered it meanwhile (AFK-654): the read
  // above is store round trips old, and the product manager's
  // `record_demo_outcome`, or a second press, may have answered since. An
  // amendment slide is settled and delivered by whoever wrote its answer.
  const by = await actorOf(person);
  const yes = journeysOnAccept(slide, outcome, by);
  const answered = await answerOpenSlide(slideId, outcome, note, by, yes.also);
  if (!answered) return { ok: false, reason: "already-answered" };
  // A kick-off's proposal slide (AFK-1955) shows a proposal record, which
  // the answer settles too, as its Inbox item's press would. One carrying an
  // Architecture change (AFK-2432) is answered only in the Inbox, where Accept
  // votes on that change's own gate, so the stage leaves its record open.
  const shown = slide.kind === "proposal" && outcome !== "noted" ? await proposalOnSlide(slideId) : null;
  const proposal = shown && !shown.architectureTrustTodoId ? shown : null;
  if (proposal && outcome !== "noted") await answerProposal(proposal.id, outcome, note, by);
  if (slide.kind === "amendment" && outcome !== "noted") {
    await settleAmendmentAnswer(answered, outcome, note, by);
    await tellOpsOfAmendments(productId);
    await tellSecurityLeadOfAmendments(productId);
    await tellTechLeadOfAmendments(productId);
    await tellDeliveryLeadOfAmendments(productId);
  }
  await deliver(
    productId,
    at.deck,
    await answerMessage(at.deck.id, answered, proposal, !!pressedBy, yes.journeys),
    {
      type: "slide_answered",
      payload: {
        slide: slideId,
        n: await slideNumber(at.deck.id, slideId),
        outcome,
        note,
        ...(person ? { person } : {}),
        ...(by ? { byPerson: by } : {}),
        ...(pressedBy ? { pressedBy } : {}),
      },
    },
    { slideId },
  );
  if ((await lastSlide(at.deck.id))?.id === slideId) await reachEnd(productId, at.deck.id, pressedBy);
  return { ok: true, slide: answered };
}

/**
 * A person's Accept of a roadmap slide adds the journeys it carries, in the
 * answer's own transaction (AFK-12525): a person as `by`, on the stage's
 * person-only route (AFK-12520), or nothing is added. `journeys` is what
 * the answer added, once written, or null on a slide carrying none.
 */
function journeysOnAccept(slide: DemoSlide, outcome: SlideAnswer, by: Actor | null) {
  const yes: { journeys: { added: Journey[]; rewritten: Journey[] } | null; also?: (s: DemoSlide) => Promise<void> } = {
    journeys: carriesJourneys(slide) ? { added: [], rewritten: [] } : null,
  };
  const person = outcome === "accepted" ? by : null;
  if (person && yes.journeys) yes.also = async (s) => { yes.journeys = await addSlideJourneys(s.id, { by: person, eventSeq: null }); };
  return yes;
}

/** Feedback about the demo itself (AFK-410): recorded on the deck, then delivered like an answer. */
export async function feedbackInSitting(productId: string, line: string): Promise<SittingResult<{ feedback: DeckFeedback }>> {
  const at = await sittingDeck(productId);
  if (!at.ok) return at;
  const feedback = await addDeckFeedback(at.deck.id, line);
  await deliver(productId, at.deck, sittingFeedbackMessage(line), { type: "demo_feedback", payload: { deck: at.deck.id, line } }, {
    feedbackId: feedback.id,
  });
  return { ok: true, feedback };
}

/** What sends words to a live session as the message route does: `sessionRevives.resume`, handed in by the route, which loads the revives. */
export type ResumeSession = (sessionId: string, input: UserInput) => Promise<unknown>;

/**
 * Words typed to the product manager with none live (AFK-521): the stage's
 * own message box, which wakes one with the rules ahead of them. Where one
 * has woken meanwhile, they reach it as the message route would deliver
 * them, through `resume`. Proof session's words on a fixture board
 * (AFK-9887) reach a live one as a peer's message, never a person's, and
 * wake one named as its own; `pressedBy` is for the record alone.
 */
export async function messageInSitting(
  productId: string,
  text: string,
  speaker: Actor | null,
  resume: ResumeSession,
  pressedBy: string | null = null,
): Promise<SittingResult<{ sessionId: string | null }>> {
  const at = await sittingDeck(productId);
  if (!at.ok) return at;
  const live = await liveRoles.liveProductManager(productId);
  if (live && pressedBy) {
    await briefBeforeMessage(live.id, true);
    await live.receiveProofSessionMessage(text, pressedBy);
    return { ok: true, sessionId: live.id };
  }
  if (live) {
    await briefBeforeMessage(live.id);
    await resume(live.id, { text, attachments: [], speaker });
    await livePresence.userJoined(live.id);
    return { ok: true, sessionId: live.id };
  }
  const sessionId = await deliver(productId, at.deck, sittingUserWrites(text, !!pressedBy), {
    type: "sitting_message",
    payload: { deck: at.deck.id, ...(pressedBy ? { pressedBy } : {}) },
  });
  return { ok: true, sessionId };
}

/**
 * Whether a deck is in its sitting, for words typed into the conversation:
 * not held, not still being prepared, and either started — the user has a
 * place on it — or empty, which is Start with nothing prepared, today's way
 * to talk to the product manager between demos.
 */
async function sittingOpen(deck: DemoDeck): Promise<boolean> {
  if (deck.heldAt || assemblyState(deck).state === "assembling") return false;
  return deck.currentSlideId !== null || (await listSlidesForDeck(deck.id)).length === 0;
}

/**
 * Before words typed into a product manager's conversation reach it (the
 * message route): where a sitting is open on its product and this session
 * has not been told, hand it the rules and the answers so far first, as a
 * platform message, and mark it told. A no-op for every other session, and
 * for one not live — a revived session resumes its own history, and a
 * sitting's stage never offers the conversation of one that is not live.
 */
export async function briefBeforeMessage(sessionId: string, proofInput = false): Promise<void> {
  const row = await getSession(sessionId);
  if (row?.job !== "product_manager" || row.altitude !== "product") return;
  const deck = await currentDeckForProduct(row.attachId);
  if (!deck || !await sittingOpen(deck) || deck.presentingSessionId === sessionId) return;
  const live = liveSessions.get(sessionId);
  if (!live) return;
  await live.sendPlatformMessage(await preface(row.attachId, deck, {}, proofInput), { type: "sitting_briefed", payload: { deck: deck.id } });
  await markSittingBriefed(deck.id, sessionId);
}

/**
 * End with no product manager live (AFK-521): holds the deck, as ending the
 * product manager's session by hand does (`endByHand`).
 */
export async function endSitting(productId: string): Promise<SittingResult<{ deck: DemoDeck }>> {
  const at = await sittingDeck(productId);
  if (!at.ok) return at;
  await holdCurrentDeck(productId);
  return { ok: true, deck: (await currentDeckForProduct(productId))! };
}

/**
 * Hand the ops manager every amendment the user has answered that it has
 * not yet heard of (AFK-526): as a platform message to the live one, or by
 * waking one, unattended. Stamped told as they are claimed, and untold
 * again where it never gets them, so a wake refused — the role off —
 * leaves them for the next answer or for the amendment retry sweep
 * (`amendment-retry-sweep.ts`), which calls this again.
 *
 * Never into a session finishing (AFK-2018), whose stream has closed: it
 * runs again once that session has gone, and wakes another.
 */
/**
 * Hand the Security lead every answer to its amendments of the Security
 * standard it hasn't heard (AFK-1004), as `tellOpsOfAmendments` hands the
 * ops manager its own: an accepted one is written, and it closes the trust
 * todo; a declined or redirected one it redrafts with draft_amendment, or
 * closes as won't do. Never into a session finishing, and untold again
 * where it never gets them.
 */
export async function tellSecurityLeadOfAmendments(productId: string): Promise<void> {
  await tellRoleOfAmendments(productId, "security_lead");
}

/** The tech lead's answers to its Quality register amendments (AFK-2051), told as the Security lead's are. */
export async function tellTechLeadOfAmendments(productId: string): Promise<void> {
  await tellRoleOfAmendments(productId, "tech_lead");
}

/** The Delivery lead's answers to its Balance standard amendments (AFK-2421), told as the Security lead's are. */
export async function tellDeliveryLeadOfAmendments(productId: string): Promise<void> {
  await tellRoleOfAmendments(productId, "delivery_lead");
}

/** Every answered amendment the role whose document it edits has not heard, `whose` decides: the ops manager's own go by `tellOpsOfAmendments`. */
export async function tellOwnerOfAmendments(productId: string, whose: AmendedDocument): Promise<void> {
  if (whose === "ops_manager") await tellOpsOfAmendments(productId);
  else await tellRoleOfAmendments(productId, whose);
}

/**
 * The stamp on a tell of answered amendments (AFK-8435): every row the claim
 * took, not only those its words list, at the time the claim wrote, so the
 * boot and lost-tells sweeps put back a tell the woken role never heard and
 * the amendment retry sweep tells it again.
 */
function amendmentsTold(document: AmendedDocument, untold: PolicyAmendment[]): ToldStamp {
  return { kind: "amendments", document, ids: untold.map((a) => a.id), at: untold[0].toldAt! };
}

/** A notice's Undo as its keeper is told it: the person's reason and name, or null where nobody undid it. */
function undoneOf(a: PolicyAmendment): { note: string; by: string | null } | null {
  return a.notice?.undone ? { note: a.notice.undone.note, by: a.notice.undone.by?.name || null } : null;
}

/** The door's undo of a claim, guarded as the sweeps' is, so it never clears a later claim of the same rows. */
async function untellAmendments(untold: PolicyAmendment[]): Promise<void> {
  if (untold.length > 0) await unclaimAmendmentsTold(untold.map((a) => a.id), untold[0].toldAt!);
}

async function tellRoleOfAmendments(productId: string, role: Exclude<AmendedDocument, "ops_manager">): Promise<void> {
  const document = documentName(role);
  let untold: Awaited<ReturnType<typeof claimUntoldAmendments>> = [];
  await roleWakes.tell(
    { roleOf: { productId, job: role } },
    async () => {
      untold = await claimUntoldAmendments(productId, role);
      if (untold.length === 0) return null;
      const answered = (await Promise.all(untold.map(async (a) => {
        const trust = await getTodo(a.trustTodoId);
        // A notice a person undid (AFK-7227) is told with their reason, never as the Accept it never had.
        const undone = undoneOf(a);
        return trust && a.outcome ? [{ trustRef: trust.ref, trustTitle: trust.title, outcome: a.outcome, note: a.note, by: a.answeredBy?.name || null, ...(undone ? { undone } : {}) }] : [];
      }))).flat();
      return {
        message: securityAmendmentsAnsweredTask(answered, document),
        event: withStamp(
          "amendments_answered",
          { amendments: answered.map((a) => ({ trust: a.trustRef, outcome: a.outcome })) },
          amendmentsTold(role, untold),
        ),
      };
    },
    {
      key: `${role}-amendments`,
      ifAway: "wake",
      wake: { label: `${document} amendments answered`, attended: false },
      untell: () => untellAmendments(untold),
    },
  );
}

export async function tellOpsOfAmendments(productId: string): Promise<void> {
  // Claimed told as they are said, never before the door knows they go
  // somewhere (AFK-654): two answers landing at once would each list the
  // same untold amendments and tell them twice.
  let untold: Awaited<ReturnType<typeof claimUntoldAmendments>> = [];
  await roleWakes.tell(
    { roleOf: { productId, job: "ops_manager" } },
    async () => {
      untold = await claimUntoldAmendments(productId);
      if (untold.length === 0) return null;
      const answered = (await Promise.all(untold.map(async (a) => {
        const trust = await getTodo(a.trustTodoId);
        // A notice a person undid (AFK-13648) is told with their reason, never as the Accept it never had.
        const undone = undoneOf(a);
        return trust && a.outcome ? [{ trustRef: trust.ref, trustTitle: trust.title, outcome: a.outcome, note: a.note, by: a.answeredBy?.name || null, ...(undone ? { undone } : {}) }] : [];
      }))).flat();
      return {
        message: amendmentsAnsweredTask(answered),
        event: withStamp(
          "amendments_answered",
          { amendments: answered.map((a) => ({ trust: a.trustRef, outcome: a.outcome })) },
          amendmentsTold("ops_manager", untold),
        ),
      };
    },
    {
      key: "amendments",
      ifAway: "wake",
      wake: { label: AMENDMENTS_ANSWERED_LABEL, attended: false },
      untell: () => untellAmendments(untold),
    },
  );
}
