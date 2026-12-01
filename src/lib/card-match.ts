/**
 * Which of a session's answered stored cards a call takes, and which it voids
 * (AFK-3074): the decision `takeStoredCard` acts on, apart so it is held as
 * guardrail code. An Accept lets through only the identical call, once; a
 * call about the same thing that no longer matches voids it; a call about
 * anything else leaves it standing, so a role carrying several deliveries at
 * once never spends the user's yes to one on another's call.
 *
 * It imports nothing but `sameProposal`, which compares and decides nothing.
 */
import { sameProposal } from "./stored-card";

/** The slot names the cards park under, as `transcript.ts` declares them; repeated here to keep this module self-contained. */
const DELIVERY = "mcp__harness__delivery";
const DECLARED_TOOL = "mcp__harness__declared_tool";
const REPO_GUARDS = "mcp__harness__repo_guards";
const UPSTREAM_ISSUE = "mcp__harness__upstream_issue";

const s = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * What a card is about, as a key: two proposals with the same key are about
 * the same thing, so one that differs from an accepted other has moved. Every
 * key starts with the proposal's kind, since kinds share a slot and a name —
 * a chain is often named as its target is, and a remote and a release branch
 * name the same repo. A shape not known here is about its slot, as every
 * card was before.
 */
export function cardSubject(tool: string, proposal: Record<string, unknown>): string {
  const p = proposal;
  const key = (...parts: unknown[]) => JSON.stringify(parts.map(s));
  if (tool === DELIVERY) {
    if (p.kind === "delivery") return key(p.kind, p.product, p.target);
    if (p.kind === "remote" || p.kind === "release-branch" || p.kind === "push-branch" || p.kind === "pull-requests") return key(p.kind, p.product, p.repo);
    if (p.kind === "chain" || p.kind === "target") return key(p.kind, p.product, p.name);
    return key(tool);
  }
  if (tool === REPO_GUARDS) return key(p.kind, p.product, p.repo);
  // An issue for a public tracker is about its title (AFK-6129), so a session's filing of another issue leaves an Accept for this one standing.
  if (tool === UPSTREAM_ISSUE && p.kind === "upstream-issue") return key(p.kind, p.product, p.title);
  if (tool === DECLARED_TOOL) {
    if (p.kind === "call") return key(p.kind, p.product, p.tool, p.step);
    if (p.kind === "declaration") return key(p.kind, p.product, p.name);
    return key(tool);
  }
  return key(tool);
}

/**
 * What an Accept of this card covers (AFK-2887): the part of a proposal two
 * cards must share to be the same call. A delivery's card is judged on what
 * the delivery writes and what it was judged on — kind, product, target,
 * version, change set and `what` — and never on `waiting`, the todos its
 * version lifts, read as the card is drawn and shown for information: a Do
 * that parks on the version, or a waiting todo that closes, between the card
 * and the Accept moves nothing the user said yes to. A tool's declaration is
 * judged on the spec it writes and `was`, the tool's row as the card was
 * drawn, and never on `current` and `proposed` (AFK-2704): those lines also
 * read each step's target, which has an Accept of its own, so a target that
 * moves leaves the declaration as accepted, while a row that moved does not.
 * A card drawn without `was` keeps its lines, so it is never taken by a call
 * that judges on less. Every other shape is covered whole, as every card was
 * before.
 */
export function cardTerms(tool: string, proposal: Record<string, unknown>): Record<string, unknown> {
  if (tool === DELIVERY && proposal.kind === "delivery") {
    const { waiting: _waiting, ...terms } = proposal;
    return terms;
  }
  if (tool === DECLARED_TOOL && proposal.kind === "declaration" && "was" in proposal) {
    const { current: _current, proposed: _proposed, ...terms } = proposal;
    return terms;
  }
  return proposal;
}

/** Whether two cards on `tool`'s slot are the same call, by `cardTerms`. */
export function sameCard(tool: string, a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return sameProposal(cardTerms(tool, a), cardTerms(tool, b));
}

/**
 * Of the answered cards a session holds, the one this call takes and the ones
 * it voids: `same` is the card proposing exactly this call; `void` is every
 * other card of the slot about the same thing, whose proposal this call no
 * longer matches. Cards about anything else are in neither, and stand.
 */
export function matchStoredCards<Q extends { card?: { tool: string; proposal: Record<string, unknown> } | null }>(
  answered: Q[],
  tool: string,
  proposal: Record<string, unknown>,
): { same: Q | undefined; void: Q[] } {
  const ofSlot = answered.filter((q) => q.card?.tool === tool);
  const same = ofSlot.find((q) => sameCard(tool, q.card!.proposal, proposal));
  if (same) return { same, void: [] };
  const subject = cardSubject(tool, proposal);
  return { same: undefined, void: ofSlot.filter((q) => cardSubject(tool, q.card!.proposal) === subject) };
}
