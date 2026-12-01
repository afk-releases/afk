import { BY_PLATFORM } from "./domain/todos";
import { pendingAmendmentFor } from "./store/bound/amendments";
import { answerOpenSlide, currentDeckForProduct, getSlide } from "./store/bound/decks";
import { getEpic } from "./store/bound/epics";
import { lastGoneInboxStay, rewriteInboxStayRow } from "./store/bound/inbox-pushes";
import { getProduct, getTodo } from "./store/bound/products";
import { addProposalMessage, answerProposal, getProposal, giveRejectWhy, setProposalEpic, unanswerAccept } from "./store/bound/proposals";
import { amendmentGate, settlePendingAmendment } from "./amendments";
import { countLine, voteOnGate, voteRefusal } from "./approvals";
import { tellOwnerOfAmendments } from "./sitting";
import { type Proposal, type ProposalAnswer } from "./domain/activity";
import { type Actor } from "./domain/jobs";
import { type PolicyAmendment } from "./domain/policy-amendments";
import { PROPOSAL_LABEL } from "./domain/sessions";
import { type Todo } from "./domain/todos";
import { proposalSettled } from "./inbox/proposals";
import { placeEpic, PlaceRefused, type EpicSpot } from "./place";
import { readOrders } from "./order-read";
import { epicKey } from "./order";
import { intoItsMilestone, listedSpot } from "./place-next";
import { keepForRole } from "./role-words";
import { log } from "./log";
import { architectProposalAnswerMessage, architectProposalMessageMessage, proposalAnswerMessage, proposalMessageMessage } from "./wakes";
import type { PlatformText } from "./platform-text";

/**
 * A proposal's person-only acts (AFK-1951, P2 of AFK-1909's plan): Accept,
 * Reject, Redirect and a message from its box. Each is written by a person's
 * press through a route no session's token reaches, then handed to the
 * product manager — the live one, or one woken for it — naming the proposal;
 * the architect's own proposals, a split or a merge (AFK-2434), to the
 * architect instead. Until AFK-1908 keys a role's sessions by their work, the product manager is
 * one live session per product (AFK-449), so that is where the words go.
 *
 * Who is told hears it once the person's reply is on its way (AFK-7883), as
 * an amendment's answer is (AFK-4710): telling can wake a role's session, a
 * wait on another session past the door's cut, so each act writes all it
 * writes, then hands back `tell`, which the route runs outside the request.
 */

type Answered =
  | { ok: true; proposal: Proposal; waiting?: undefined }
  /** An Accept recorded as one approval of its architecture, which waits on more (AFK-2432): nothing is answered yet. */
  | { ok: true; proposal: Proposal; waiting: string }
  | { ok: false; status: 403 | 404 | 409; error: string };

/**
 * What a press came to, and `tell`: the words it owes the sender, and the
 * architect for a carried change, said in turn. It never throws: a tell that
 * fails is logged. An untold Architecture answer is told again by the
 * amendment retry sweep, and the sender's words by the owed words sweep,
 * which holds them from inside the press (AFK-8419).
 */
export type ProposalActResult = Answered & { tell: () => Promise<void> };

/** Tells said in turn, each failure logged and passed over. */
type Tell = { what: string; say: () => Promise<void> };

function telling(tells: Tell[]): () => Promise<void> {
  return async () => {
    for (const t of tells) await t.say().catch((e) => log.error("proposals", `${t.what} wasn't told: ${(e as Error).message}`));
  };
}

function withTells(result: Answered, tells: Tell[]): ProposalActResult {
  return { ...result, tell: telling(tells) };
}

/** The architect's tell of an answered Architecture change, which the amendment retry sweep says again where it fails. */
function architectTell(proposal: Proposal): Tell {
  return { what: `the Architecture change on proposal ${proposal.id}, to the architect`, say: () => tellOwnerOfAmendments(proposal.productId, "architect") };
}

/**
 * Words to whoever sent the proposal: the product manager, or the architect
 * on its own proposals (AFK-2434). Saved as words its role owes (AFK-8419),
 * under a key of the act's own, inside the press; what comes back says them
 * after the reply, and the owed words sweep says them again where that
 * never arrives.
 */
async function keepForSender(
  proposal: Proposal,
  key: string,
  message: PlatformText,
  event: { type: "proposal_answered" | "proposal_message"; payload: Record<string, unknown> },
): Promise<() => Promise<void>> {
  const say = await keepForRole({ productId: proposal.productId, job: proposal.fromJob }, key, { message, event }, { wakeLabel: `${PROPOSAL_LABEL}: ${proposal.title}` });
  return async () => {
    await say();
  };
}

/**
 * A person's Accept, Reject or Redirect on the newest version. Redirect needs
 * their words. `pressedBy` is the ref of the session whose proof's steps
 * answered as Proof session on a fixture board (AFK-9887): its sender is
 * told it as Proof session's, and the ref goes on the record alone.
 */
export async function answerProposalAsPerson(
  productId: string,
  id: string,
  answer: ProposalAnswer,
  note: string | null,
  by: Actor | null,
  pressedBy: string | null = null,
): Promise<ProposalActResult> {
  const tells: Tell[] = [];
  const result = await writeAnswer(productId, id, answer, note, by, tells, pressedBy);
  return withTells(result, tells);
}

/** The answer written, with the words it owes pushed onto `tells`. */
async function writeAnswer(
  productId: string,
  id: string,
  answer: ProposalAnswer,
  note: string | null,
  by: Actor | null,
  tells: Tell[],
  pressedBy: string | null,
): Promise<Answered> {
  const before = await getProposal(id);
  if (!before || before.productId !== productId) return { ok: false, status: 404, error: "no such proposal on this product" };
  const words = note?.trim() || null;
  const settled = "this proposal was already answered — it has been settled, or this version answered, since you opened it";
  if (before.state !== "open" || before.versions.at(-1)?.answer) return { ok: false, status: 409, error: settled };
  // The Architecture change it carries is answered through its own gate first (AFK-2432).
  const carried = before.architectureTrustTodoId && answer !== "redirected" ? await carriedChange(before) : null;
  let answered: Proposal | null;
  if (carried && answer === "accepted") {
    const accepted = await acceptArchitecture(before, carried, words, by, tells);
    if (!accepted.ok || accepted.waiting !== undefined) return accepted;
    answered = accepted.proposal;
  } else {
    if (carried && answer === "rejected") {
      const refused = await mayDecline(carried, by);
      if (refused) return refused;
    }
    answered = await answerProposal(id, answer, words, by);
    if (!answered) return { ok: false, status: 409, error: settled };
  }
  // Rejecting the proposal declines its only change of shape (AFK-2399's answer), which writes nothing.
  // The decline is voted only now the Reject has won, so one that lost a race to another answer leaves none (AFK-3502).
  if (carried?.amendment && answer === "rejected") await declineArchitecture(answered, carried, words, by, tells);
  await answerKickOffSlide(answered, answer, words, by);
  const answerWords = answered.fromJob === "architect" ? architectProposalAnswerMessage : proposalAnswerMessage;
  tells.push({
    what: `the ${answer} answer on proposal ${id}, to its ${answered.fromJob}`,
    say: await keepForSender(answered, `proposal_answered:${id}:v${before.version}`, answerWords({ id, title: answered.title, version: before.version }, answer, words, !!pressedBy), {
      type: "proposal_answered",
      payload: { proposalId: id, title: answered.title, version: before.version, outcome: answer, ...(words ? { note: words } : {}), ...(pressedBy ? { pressedBy } : {}) },
    }),
  });
  return { ok: true, proposal: answered };
}

/** The Architecture change a proposal carries, with its trust todo, where one still waits. */
interface Carried {
  trust: Todo;
  amendment: PolicyAmendment;
  productName: string | null;
}

async function carriedChange(proposal: Proposal): Promise<Carried | { trust: Todo | null; amendment: null }> {
  const trust = await getTodo(proposal.architectureTrustTodoId!);
  const amendment = trust ? await pendingAmendmentFor(trust.id) : null;
  if (!trust || !amendment) return { trust, amendment: null };
  return { trust, amendment, productName: (await getProduct(proposal.productId))?.name ?? null };
}

/**
 * The Architecture change a proposal carries, accepted with it in the same
 * press (AFK-2432): a vote on the change's own Policy approvers gate, so only
 * an approver's press writes it, and one short of its approvals is recorded
 * and leaves both waiting. Once the gate approves, the Accept claims the
 * proposal before it writes the architecture, so a Reject racing it finds the
 * proposal answered and declines nothing; where the write is then refused,
 * the claim is put back and the proposal waits again (AFK-4462). The
 * proposal, answered, where both are accepted; a result to hand back where
 * they aren't.
 */
async function acceptArchitecture(
  proposal: Proposal,
  carried: Awaited<ReturnType<typeof carriedChange>>,
  words: string | null,
  by: Actor | null,
  tells: Tell[],
): Promise<Answered> {
  if (!carried.amendment) {
    return {
      ok: false,
      status: 409,
      error: `its architecture change${carried.trust ? `, ${carried.trust.ref},` : ""} is no longer waiting for an answer, so it can't be accepted with it — ask the product manager about it below`,
    };
  }
  const { trust, amendment, productName } = carried;
  const verdict = await voteOnGate(amendmentGate(amendment, productName, trust), by, "approve", { kind: "acceptance" });
  if (verdict.kind === "refused") return { ok: false, status: 403, error: `Its architecture is a change to a signed document: ${verdict.reason}` };
  if (verdict.kind === "waiting") return { ok: true, proposal, waiting: countLine(verdict.state) };
  if (verdict.kind === "declined") return { ok: false, status: 409, error: "its architecture change was declined since you opened it" };
  // Answered since it was read, as by a Reject in another tab: write nothing.
  const claimed = await answerProposal(proposal.id, "accepted", words, by);
  if (!claimed) return { ok: false, status: 409, error: "this proposal was answered since you opened it" };
  let written: Awaited<ReturnType<typeof settlePendingAmendment>>;
  try {
    written = await settlePendingAmendment(amendment.id, "accepted", null, by);
  } catch (e) {
    await unanswerAccept(proposal.id, claimed.version);
    throw e;
  }
  if (!written) {
    await unanswerAccept(proposal.id, claimed.version);
    return { ok: false, status: 409, error: "its architecture change was answered since you opened it" };
  }
  tells.push(architectTell(proposal));
  if (written.outcome === "refused") {
    await unanswerAccept(proposal.id, claimed.version);
    return {
      ok: false,
      status: 409,
      error: `Its architecture wasn't written: ${written.note ?? "the Architecture moved since it was drafted"}. The architect is told and redraws it, and the proposal waits for that.`,
    };
  }
  return { ok: true, proposal: claimed };
}

/** "Its proposal, "Guest ordering", was rejected: not this year": the decline's words. */
function rejectedWords(proposal: Proposal, words: string | null): string {
  return `Its proposal, "${proposal.title}", was rejected${words ? `: ${words}` : "."}`;
}

/**
 * Whether a Reject may decline the Architecture change the proposal carries,
 * on the change's own gate, as its own item's Decline… votes, so only who
 * may answer the change declines it: checked before the proposal is
 * answered, and voted once it is. Null where the proposal may be rejected.
 */
async function mayDecline(carried: Awaited<ReturnType<typeof carriedChange>>, by: Actor | null): Promise<Answered | null> {
  if (!carried.amendment) return null;
  const reason = await voteRefusal(amendmentGate(carried.amendment, carried.productName, carried.trust), by);
  return reason ? { ok: false, status: 403, error: `Its architecture is a change to a signed document: ${reason}` } : null;
}

/**
 * A rejected proposal's Architecture change: the Reject's decline recorded
 * on the change's gate, so the decision is on the record, then the change
 * declined with it and told to the architect, which closes its trust todo.
 */
async function declineArchitecture(proposal: Proposal, carried: Carried, words: string | null, by: Actor | null, tells: Tell[]): Promise<void> {
  const { trust, amendment, productName } = carried;
  await voteOnGate(amendmentGate(amendment, productName, trust), by, "decline", { kind: "acceptance", note: rejectedWords(proposal, words) });
  if (await settlePendingAmendment(amendment.id, "rejected", rejectedWords(proposal, words), by)) tells.push(architectTell(proposal));
}

/**
 * Where an open kick-off shows this proposal on the stage (AFK-1955), the
 * Inbox's answer is written on its slide too, so the stage does not ask it
 * again. A slide on a past deck is that sitting's record, and is left alone.
 */
async function answerKickOffSlide(proposal: Proposal, answer: ProposalAnswer, note: string | null, by: Actor | null): Promise<void> {
  if (!proposal.slideId) return;
  const [slide, deck] = await Promise.all([getSlide(proposal.slideId), currentDeckForProduct(proposal.productId)]);
  if (!slide || !deck || slide.deckId !== deck.id || deck.heldAt || slide.outcome !== null) return;
  await answerOpenSlide(slide.id, answer, note, by);
}

/** A person's message from the box, which asks without redirecting; Proof session's, with `pressedBy`, is told as its own (AFK-9887). */
export async function messageProposalAsPerson(productId: string, id: string, body: string, by: Actor | null, pressedBy: string | null = null): Promise<ProposalActResult> {
  const before = await getProposal(id);
  if (!before || before.productId !== productId) return withTells({ ok: false, status: 404, error: "no such proposal on this product" }, []);
  const added = await addProposalMessage(id, "person", body, { person: by });
  // Words after a wordless Reject are its why, which settles the question.
  const why = await giveRejectWhy(id, body);
  const messageWords = before.fromJob === "architect" ? architectProposalMessageMessage : proposalMessageMessage;
  const tell: Tell = {
    what: `a message on proposal ${id}, to its ${before.fromJob}`,
    say: await keepForSender(before, `proposal_message:${added?.id ?? id}`, messageWords({ id, title: before.title, version: before.version }, body, why, !!pressedBy), {
      type: "proposal_message",
      payload: { proposalId: id, title: before.title, version: before.version, body, ...(pressedBy ? { pressedBy } : {}) },
    }),
  };
  return withTells({ ok: true, proposal: (await getProposal(id))! }, [tell]);
}

/**
 * Where an accepted proposal's epic goes (Decided 6) where no What to place
 * next lists it (`listedSpot` reads one that does, AFK-1952): just ahead of
 * the epic now at its position, or the end where it has none or the order is
 * shorter than that.
 */
async function spotFor(productId: string, position: number | null): Promise<EpicSpot> {
  if (!position) return "end";
  const rows = (await readOrders()).byProduct.get(productId)?.rows ?? [];
  const placed = rows.filter((r) => r.state === "placed");
  const at = placed[position - 1];
  return at ? { before: at.key } : "end";
}

/**
 * History's row for an accepted proposal, which was written as it left Needs
 * you at the press, before its epic existed: said again now that it is filed
 * (AFK-3318). A proposal still in Needs you has no ended stay yet, and says
 * so itself as it leaves.
 */
async function restateHistory(proposal: Proposal): Promise<void> {
  const stay = await lastGoneInboxStay(`proposal:${proposal.id}`);
  if (!stay?.row) return;
  await rewriteInboxStayRow(stay.id, JSON.stringify({ ...stay.row, settled: proposalSettled(proposal) }));
}

/** An accepted proposal's epic placed: into the milestone its listing names (AFK-12526), or as a row of its own. */
async function placeAccepted(productId: string, epicId: string, spot: EpicSpot, milestoneId: string | null): Promise<{ placed: boolean; moved: boolean; needs: string[] }> {
  if (!milestoneId) return await placeEpic(BY_PLATFORM, productId, epicId, spot, "the user accepted its proposal");
  await intoItsMilestone(productId, epicId, milestoneId, spot);
  return { placed: true, moved: false, needs: [] };
}

/**
 * The product manager's record of the epic an accepted proposal's build was
 * filed as, and its placing on the strength of the person's Accept, which is
 * the decision the deck's gate stood in for (AFK-1909's answer). It places
 * with `placeEpic`, so needs come along and an iced epic is refused, and the
 * row reads as the product manager's placing, so a person's drags keep
 * precedence. Where the What to place next listing it names a Plan
 * milestone, the epic goes into that milestone instead (AFK-12526).
 */
export async function recordProposalEpic(
  proposal: Proposal,
  epicRef: string,
): Promise<{ epic: string; placed: boolean; at: "end" | "before"; needs: string[] }> {
  if (proposal.state !== "accepted") throw new Error(`proposal ${proposal.id} is ${proposal.state}, not accepted: only an accepted proposal's build is filed as an epic`);
  const epic = await getEpic(epicRef);
  if (!epic) throw new Error(`no epic ${epicRef}`);
  if (proposal.epicId && proposal.epicId !== epic.id) throw new Error(`proposal ${proposal.id} already led to another epic`);
  await setProposalEpic(proposal.id, epic.id);
  await restateHistory({ ...proposal, epicId: epic.id });
  // Where a What to place next listed it, among its listed neighbours (AFK-1952), and into the milestone its row names (AFK-12526); else its position.
  const listed = (await listedSpot(proposal.productId, proposal.id)) ?? { spot: await spotFor(proposal.productId, proposal.placePosition), milestoneId: null };
  const spot = listed.spot;
  if (typeof spot === "object" && spot.before === epicKey(epic.id)) return { epic: epic.ref, placed: false, at: "before", needs: [] };
  try {
    const result = await placeAccepted(proposal.productId, epic.id, spot, listed.milestoneId);
    return { epic: epic.ref, placed: result.placed || result.moved, at: spot === "end" ? "end" : "before", needs: result.needs };
  } catch (e) {
    throw new Error(e instanceof PlaceRefused ? `${epic.ref} is recorded on the proposal but can't be placed: ${e.message}` : String(e));
  }
}
