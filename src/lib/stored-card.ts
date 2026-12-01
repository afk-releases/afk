/**
 * A card raised in a turn the user did not start (AFK-891): a delivery the
 * Ops policy reserves to the user, a delivery target's write, a declared
 * tool's write or a call using its "ask" argument. Like a question (AFK-588) and a
 * command (AFK-890), it is stored as a card in the Inbox rather than holding
 * the session on its permission slot.
 *
 * An Accept does not run the act. It leaves a one-time acceptance that the
 * session's identical call spends when it is revived, so every check the
 * live card's yes is followed by — the delivery's target read again, the
 * run's, the target's or the entry's own re-read — still stands where it
 * stands, and the session reads exactly what the live call returns. A call
 * that no longer matches what was accepted is refused, and voids it. The
 * call holds the acceptance until its write, and spends it there (AFK-2452),
 * so one that ends before it leaves the acceptance for the identical call.
 *
 * In a module of its own with no imports, because `rest.ts` builds the
 * answer's words and is drawn in the browser too.
 */

/**
 * How a card waits on a person (AFK-7403): `parked` is told once it is on the
 * session's slot for a person to answer, rather than stored or taken from a
 * stored Accept, and `signal` drops it from the slot, neither a yes nor a no.
 */
export interface CardWait {
  signal?: AbortSignal;
  parked?: () => void;
}

/** What a card's park hands back: the user's verdict, or that it was stored and what the call returns meanwhile. */
export interface CardVerdict {
  approved: boolean;
  reason?: string;
  /** Stored as a card for a user not in the turn (AFK-891): the call returns this, and nothing was written. */
  stored?: string;
  /**
   * The Accept of a stored card this call took (AFK-2452), held for it until
   * it makes the write the Accept licensed. Absent on a live card's yes.
   */
  held?: HeldAccept;
  /**
   * Who said yes, where a person did: on a live card (AFK-2050), what a
   * signed document's acceptance records beside its date; on a stored card,
   * its answerer (AFK-9669), whom a delivery records beside `acceptedAt`.
   */
  by?: { id: string; name: string };
  /**
   * When the person accepted a stored card (AFK-3125): its answer's own time,
   * read from the store, which can be long before the call that takes it.
   * Absent on a live card's yes, which is given as the call waits.
   */
  acceptedAt?: string;
}

/**
 * A stored card's Accept, held by the call that took it (AFK-2452). It is
 * spent only in the transaction of the write it licensed, so a call that ends
 * before that write — refused, failed, or cut off by a restart — leaves it
 * for the identical call that follows. Each is a no-op once one has settled it.
 */
export interface HeldAccept {
  /** Spend it, and make the write, in one transaction: refused with nothing written where this server no longer holds it. */
  spendWith<T>(write: () => Promise<T>): Promise<T>;
  /** Spend it with nothing written: what was accepted has moved, and a fresh proposal needs a card of its own. */
  void(): Promise<void>;
  /** Put it back, unspent: nothing it licensed was written. Called once the call is done with it, whatever became of it. */
  release(): Promise<void>;
}

/**
 * Run `fn` with the Accept a verdict holds, if any, and put it back when `fn`
 * returns or throws without having spent or voided it (AFK-2452).
 */
export async function withHeld<T>(verdict: CardVerdict, fn: (spend: <W>(write: () => Promise<W>) => Promise<W>) => Promise<T>): Promise<T> {
  const held = verdict.held;
  try {
    return await fn(held ? (write) => held.spendWith(write) : (write) => write());
  } finally {
    await held?.release();
  }
}

/** The slot names the cards park under, as `transcript.ts` declares them; repeated here to keep this module import-free. */
const DELIVERY = "mcp__harness__delivery";
const DECLARED_TOOL = "mcp__harness__declared_tool";
const DRAFTED_TODO = "mcp__harness__drafted_todo";
const UPSTREAM_ISSUE = "mcp__harness__upstream_issue";
const REPO_GUARDS = "mcp__harness__repo_guards";

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const s = (v: unknown): string => (typeof v === "string" ? v : "");

/** A repo-guards card's changes as words: "public off, auto_push on, the toolchain moved here" (AFK-2003). */
export function guardsLine(changes: unknown): string {
  const list = Array.isArray(changes) ? changes.map(rec) : [];
  return list
    .map((c) => (s(c.guard) === "toolchain" ? (c.proposed ? "the toolchain, moved here" : "the toolchain, moved off") : `${s(c.guard)} ${c.proposed ? "on" : "off"}`))
    .join(", ");
}

/** The proposal in one plain line, as a stored card's question and its answer line name it. */
export function proposalLine(tool: string, proposal: Record<string, unknown>): string {
  const p = proposal;
  // A drafted loose end (AFK-1162): its Accept files it, so the line says that.
  if (tool === DRAFTED_TODO) return `File ${JSON.stringify(s(p.title))} on ${s(p.product)}`;
  // An issue for another team's public tracker (AFK-2655): its Accept lets the identical add_todo file it.
  if (tool === UPSTREAM_ISSUE) return `File ${JSON.stringify(s(p.title))} in ${s(p.product)}'s public tracker`;
  if (tool === REPO_GUARDS) return `Loosen ${s(p.product)}'s ${s(p.repo)}: ${guardsLine(p.changes)}`;
  if (tool === DELIVERY) {
    if (p.kind === "delivery") return `Deliver ${s(p.version).slice(0, 7)} to ${s(p.target)} on ${s(p.product)}`;
    if (p.kind === "remote") {
      if (p.action === "remove") return `Clear ${s(p.product)}'s ${s(p.repo)} remote`;
      return `Make ${s(p.proposed)} the remote of ${s(p.product)}'s ${s(p.repo)}`;
    }
    if (p.kind === "release-branch") {
      if (p.action === "remove") return `Turn off releases into main for ${s(p.product)}'s ${s(p.repo)}`;
      return `Release ${s(p.product)}'s ${s(p.repo)} into main from ${s(p.proposed)}`;
    }
    // The words table of AFK-10411.
    if (p.kind === "pull-requests") {
      if (p.action === "remove") return `Land ${s(p.product)}'s ${s(p.repo)} straight onto main again`;
      if (p.action === "change") return `Change how afk merges the pull requests of ${s(p.product)}'s ${s(p.repo)}`;
      return `Land ${s(p.product)}'s ${s(p.repo)} through pull requests`;
    }
    if (p.kind === "push-branch") {
      if (p.action === "remove") return `Push ${s(p.product)}'s ${s(p.repo)} to main again`;
      return `Push ${s(p.product)}'s ${s(p.repo)} to ${s(p.proposed)} instead of main`;
    }
    // Several targets' places on one card (AFK-5506).
    if (p.kind === "places") return `Set the places of ${(Array.isArray(p.places) ? p.places : []).map((c) => s(rec(c).name)).join(", ")} on ${s(p.product)}`;
    // Several targets on one card (AFK-7228).
    if (p.kind === "targets") return `Change the delivery targets ${(Array.isArray(p.targets) ? p.targets : []).map((c) => s(rec(c).name)).join(", ")} on ${s(p.product)}`;
    // Several chains on one card (AFK-3125).
    if (p.kind === "chains") return `Change the delivery chains ${(Array.isArray(p.chains) ? p.chains : []).map((c) => s(rec(c).name)).join(", ")} on ${s(p.product)}`;
    // A chain's declaration (AFK-1327): its line said it was a target, as the live card's never did.
    if (p.kind === "chain") {
      if (p.action === "remove") return `Remove the delivery chain ${s(p.name)} from ${s(p.product)}`;
      if (p.action === "change") return `Change the delivery chain ${s(p.name)} on ${s(p.product)}`;
      return `Make ${s(p.name)} a delivery chain on ${s(p.product)}`;
    }
    if (p.action === "remove") return `Remove the delivery target ${s(p.name)} from ${s(p.product)}`;
    if (p.action === "change") return `Change the delivery target ${s(p.name)} on ${s(p.product)}`;
    return `Make ${s(p.name)} a delivery target on ${s(p.product)}`;
  }
  if (tool === DECLARED_TOOL) {
    if (p.kind === "call") return `Run ${s(p.tool)} on ${s(p.product)}'s ${s(p.step)}, with ${(Array.isArray(p.asks) ? p.asks : []).join(", ")}`;
    if (p.action === "remove") return `Remove the tool ${s(p.name)} from ${s(p.product)}`;
    if (p.action === "change") return `Change the tool ${s(p.name)} on ${s(p.product)}`;
    return `Declare the tool ${s(p.name)} on ${s(p.product)}`;
  }
  // A card with no line of its own reads a plain one, never another kind's.
  return s(p.product) ? `A change to ${s(p.product)}` : "A change";
}

/**
 * Whether a stored card puts exactly this evaluation to the user (AFK-2476):
 * a delivery of `version` to `target` with the change set it was evaluated
 * with, as `confirmDelivery` draws the card. A card left by an evaluation
 * superseded at the same version shows another change set, and is not it.
 */
export function cardsDelivery(card: { tool: string; proposal: Record<string, unknown> } | null, d: { target: string; version: string; changeText: string }): boolean {
  const p = card?.tool === DELIVERY ? card.proposal : null;
  return !!p && p.kind === "delivery" && p.target === d.target && p.version === d.version && p.changeSet === d.changeText;
}

/** The target a stored card proposes delivering to (AFK-4457), or null where it is no delivery's card. */
export function cardDeliveryTarget(card: { tool: string; proposal: Record<string, unknown> } | null): string | null {
  const p = card?.tool === DELIVERY ? card.proposal : null;
  return p && p.kind === "delivery" && typeof p.target === "string" ? p.target : null;
}

/** Key order made canonical, so a proposal read back from the store compares equal to the call that made it. */
export function sameProposal(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
        : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/**
 * What the call returns where its card was stored (AFK-891). `parks` is a
 * Do, which waits by parking; anyone else waits by ending its turn.
 */
export function formatCardStored(id: string, line: string, parks: boolean, away = false, nobody: string | null = null, command = false): string {
  // Stored from a turn the user started, once its live card sat open with
  // nobody watching (AFK-893): they stepped away, they did not decline.
  const lead = away
    ? `The user stepped away: this card ("${line}") sat open with nobody watching, so it now waits for them in their Inbox as a stored card rather than holding this session. They have not declined it, and nothing was written and nothing ran.`
    : command
      ? // A call through afk-tool (AFK-7504) can't hold a live card, whoever is here.
        `A call through afk-tool can't hold a live card, so this waits as a stored card ("${line}"): a person in this conversation answers it in this session's panel, and otherwise it waits in the user's Inbox. Nothing was written and nothing ran.`
      : `The user is not in this turn, so this waits for them in their Inbox as a stored card ("${line}") rather than holding this session. Nothing was written and nothing ran.`;
  const after = STORED_AFTER;
  return JSON.stringify({
    stored: true,
    id,
    // Its approver group has nobody in it (AFK-2912): said first, since nobody can answer until somebody joins.
    ...(nobody ? { nobody } : {}),
    note: parks
      ? `${lead} Carry on with whatever does not need it; then park with wait_for({ sitting: true }), and their answer revives you. A turn that ends without parking is parked for you. ${after}`
      : `${lead} Carry on with whatever does not need it, then end your turn; ${after.charAt(0).toLowerCase()}${after.slice(1)}`,
    withdraw: "If it is no longer wanted before they answer, take it back with withdraw_questions, naming this id.",
  });
}

/**
 * What an identical call returns while its card already waits for the user
 * (AFK-2784): stored by this session or an earlier one of its role, so no
 * second card is stored and the user is asked once.
 */
export function formatCardWaiting(id: string, line: string): string {
  return JSON.stringify({
    stored: true,
    id,
    note: `This exact call already waits for the user in their Inbox, on stored card ${id} ("${line}"), put by this session or an earlier session of this role. No second card was stored, and nothing was written and nothing ran. ${WAITING_AFTER}`,
  });
}

/** What a stored card's note says follows its answer: the session makes the identical call. */
const STORED_AFTER =
  "Their Accept or Decline reaches you as a message. After an Accept, make this same call again with exactly the same input: it goes through once, without a card, unless what it changes has moved since, when it is refused and you propose again.";

/** What follows the answer to a card of the role's that already waits. */
const WAITING_AFTER =
  "Their Accept or Decline reaches whichever session of this role hears it, as a message; after an Accept, that session makes this same call again with exactly the same input, and it goes through once without a card.";

/**
 * What follows the answer to a role's Delivery item (AFK-12333), in place of
 * either: afk's promotion tick makes the call on an Accept, so the role makes
 * no call unless it is told the Accept.
 */
const AFK_AFTER =
  "Their Decline reaches this role as a message. Once they accept, afk's promotion tick makes this same call itself, judged as the session that stored it, and nothing reaches this role where the delivery is delivered: list_deliveries shows it as afk's call. The Accept reaches a session of this role as a message only where afk leaves the call to it, saying to make this same call again with exactly the same input, or where the delivery ended otherwise, saying how.";

/** Whether a stored card is a Delivery item whose call afk's promotion tick makes once a person accepts it (AFK-11137). */
export function afkCallsOnAccept(tool: string, proposal: Record<string, unknown>): boolean {
  return tool === DELIVERY && proposal.kind === "delivery";
}

/**
 * A role's stored Delivery item's note (AFK-12333): afk's tick makes the call
 * on its Accept, so the note says what follows in `AFK_AFTER`'s words in place
 * of the identical call that follows any other card's answer.
 */
export function withAfkCall(stored: string): string {
  const parsed = JSON.parse(stored) as { note: string };
  // A role never parks, so its stored note ends on the lowered sentence (`formatCardStored`).
  const lower = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);
  return JSON.stringify({ ...parsed, note: parsed.note.replace(lower(STORED_AFTER), lower(AFK_AFTER)).replace(WAITING_AFTER, AFK_AFTER) });
}

/** A stored card's answer as the session reads it (AFK-891), in the words the live card's verdict would have given it. */
export function formatCardAnswer(accepted: boolean, reason: string | null): string {
  return JSON.stringify({
    approved: accepted,
    ...(reason ? { reason } : {}),
    note: accepted
      ? "The user accepted it on its card. Nothing has been written yet: make the same call again with exactly the same input, and it goes through once without a card. If what it changes has moved since, that call is refused, and you propose again."
      : "The user declined. Nothing was written.",
  });
}

/**
 * A stored Delivery item's Accept whose delivery ended otherwise than
 * delivered (AFK-12333), as its role reads it: what afk's call did, or what
 * became of the evaluation with no call made, so it reads the delivery
 * rather than calls again.
 */
export function formatAfkCallAnswer(line: string): string {
  return JSON.stringify({
    approved: true,
    note: `The user accepted it on its card, and ${line}. Read the delivery with list_deliveries before you call again: a fresh proposal goes on a card of its own.`,
  });
}

/** Why the identical call found an acceptance it no longer matches (AFK-891): nothing runs, and the acceptance is spent. */
export const CARD_MOVED =
  "the user accepted a card for this, but what this call would write is not what they accepted: what it changes has moved since, or the call differs. Nothing was written, and that acceptance is spent. Read it as it stands and propose again; the new proposal goes on a card of its own.";

/** Why an identical call found the Accept another call holds (AFK-2452): nothing runs, and that call's outcome is the one to read. */
export const CARD_HELD =
  "the user accepted a card for this, and another call with exactly this input holds that acceptance right now, so this call ran nothing and stored no new card. Read what that call did (list_deliveries, list_tools, or the call's own result) before calling again.";

/** Why a held Accept's write was refused (AFK-2452): a takeover put it back while this server held it. */
export const CARD_CLAIM_LOST =
  "the acceptance this call held was put back while it ran, because another afk server took over, so nothing was written. Make the same call again: the acceptance is still there for it.";

/** A delivery card's kind word, by the proposal's `kind` (AFK-3533); a target's where it names none of these. */
const DELIVERY_KINDS: Readonly<Record<string, string>> = {
  delivery: "Delivery",
  chain: "Delivery chain",
  chains: "Delivery chains",
  targets: "Delivery targets",
  places: "Places",
  remote: "Repo remote",
  "release-branch": "Release branch",
  "push-branch": "Push branch",
  "pull-requests": "Pull requests",
};

/**
 * What a stored card is (AFK-891): the one word the Inbox pane's head and the
 * card's own badge both draw (AFK-3533), so the two can't name it apart.
 */
export function cardKind(tool: string, proposal: Record<string, unknown>): string {
  if (tool === DELIVERY) return DELIVERY_KINDS[s(proposal.kind)] ?? "Delivery target";
  if (tool === DECLARED_TOOL) return proposal.kind === "call" ? "Tool call" : "Tool";
  if (tool === DRAFTED_TODO) return "Loose end";
  if (tool === UPSTREAM_ISSUE) return "Public issue";
  if (tool === REPO_GUARDS) return "Repo guards";
  // A kind added without a word of its own reads a plain one, never another kind's.
  return "Change";
}
