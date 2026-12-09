/**
 * Where a session's questions go (AFK-1105): the route's whole ladder, as
 * one pure function. `LiveSession` gathers the facts, asks `nextHop` for the
 * next rung, runs it, and asks again with what fell — once for a batch's
 * first placement (`parkAsk`) and once for what its holder forwarded
 * (`forwardRouted`). A routing rule is a row here, and its test a row in
 * `route-policy.test.ts`, with no session, store or CLI behind it.
 *
 * The rungs, in order, as adr/0022 and its widenings set them:
 *
 * - **place** — a refill of what is held (AFK-555) or already out (AFK-339)
 *   hears so again; what a role (AFK-665) or the todo's origin (AFK-2831)
 *   sent on goes back to the Do, which asks it again `for_user`; a
 *   batch naming another product's role goes there, one hop (AFK-595);
 *   otherwise the go-ahead check, for the batch that lifts a Do's plan hold
 *   on the platform's own product and nothing a role owns (AFK-10942), whose
 *   pass-on climbs on from here as though it had not seen the batch; then
 *   the todo's origin (AFK-178), or for a role's batch the
 *   exploration that filed the todo it names as `subject` (AFK-8175) — skipped by a hand-over or a
 *   question marked ops where the ops manager is on (AFK-566, AFK-4681) — then a role (AFK-339), held for where
 *   it is on but unreachable (AFK-555), and never the role that filed the
 *   todo where that role sent the batch on while it was held (AFK-4718), and
 *   neither where a holder ended twice without settling the head (AFK-11024); then the store (AFK-528, AFK-588)
 *   and last the card.
 * - **forward** — a pure batch of loose ends gets the product manager's look
 *   (AFK-343), else is settled not mine (adr/0035); work questions get one
 *   role's look, only where the holder was not itself the hop (adr/0022's
 *   one hop past the origin) and never the role that just forwarded them
 *   (AFK-392); then, where the call is still parked, the send-back, the
 *   store and the card, as on placement. The send-back takes every work
 *   question that fell past the role's look, the origin's own forward
 *   included (AFK-2831), so only a loose end, a `hand` question and what
 *   the Do marked `for_user` reach the store or the card as written.
 *
 * Every reach — origin, role, loose end, another product — answers with one
 * `Reach`: reached, nobody to take it, or on but unreachable. Nothing here
 * throws.
 *
 * The seat is frozen when the spec is built (adr/0008's staleness, the one
 * `todoSpec` always had): a role switched on mid-session reaches the
 * session's next revival, not its current turn.
 */
import { type RoleJob } from "./domain/jobs";
import { QUESTION_KIND_ROLE, isQuestionKind, type QuestionKind } from "./domain/sessions";
import type { Origin } from "./grill";
import type { AskQuestionSpec } from "./question-types";

/**
 * Who is asking: a Do, an attended session above a todo (an exploration or a
 * pass), or a standing role by its job.
 */
export type Asker = "do" | "attended" | RoleJob;

/** What a session's route is, read once at spec build. */
export interface RouteSeat {
  asker: Asker;
  /** The roles switched on on the asker's product. */
  rolesOn: readonly RoleJob[];
  /** A Do whose todo was filed by a session: its questions go there first. */
  origin: boolean;
}

/** A seat with no route of its own: every question is the session's card, bar another product's. */
export const NO_SEAT: RouteSeat = { asker: "attended", rolesOn: [], origin: false };

/** What a reach came to (AFK-1105's one failure contract). */
export type Reach =
  /** `since` where a call asked again after a restart stays with who already held it (AFK-4499): when it went to them. */
  | { reached: Origin; since?: number }
  | { fell: "none" }
  | { fell: "unreachable"; job?: RoleJob };

export const reached = (origin: Origin, since?: number): Reach => ({ reached: origin, ...(since !== undefined ? { since } : {}) });
export const NOBODY: Reach = { fell: "none" };
export const unreachable = (job?: RoleJob): Reach => ({ fell: "unreachable", ...(job ? { job } : {}) });

/**
 * The transports a session's hops run on, as its spec carries them. None
 * decides where a batch goes; each answers with a `Reach`, and one that
 * throws is read as unreachable.
 */
export interface RouteReach {
  /** The todo's filer (AFK-178): a Do's whose todo has one. */
  origin?: (questions: AskQuestionSpec[], passedOn?: PassedOn) => Promise<Reach>;
  /** A role on the asker's product, by the job the policy chose. */
  role?: (job: RoleJob, questions: AskQuestionSpec[], passedOn?: PassedOn) => Promise<Reach>;
  /** The product manager's look at a Do's loose ends (AFK-343). */
  looseEnd?: (findings: AskQuestionSpec[]) => Promise<Reach>;
  /** Another product's role (AFK-595). */
  across?: (questions: AskQuestionSpec[], target: AcrossTarget) => Promise<Reach>;
  /** An unmarked head's kind (`question-kind.ts`, a CLI spawn), or null where it could not say. */
  classify?: (head: AskQuestionSpec) => Promise<QuestionKind | null>;
  /**
   * The go-ahead check (AFK-10942): a session of its own started on the
   * batch that lifts a Do's plan hold, wired only on the platform's own
   * product. Unreachable where it could not start, and the next rung goes on.
   */
  goAhead?: (questions: AskQuestionSpec[]) => Promise<Reach>;
  /** The role job a session holds on the asker's product, if any: who has already looked (AFK-392). */
  jobOf?: (sessionId: string) => Promise<RoleJob | null>;
  /**
   * The role job of a Do's todo's filer that sent some of these on while
   * they were held for it (AFK-4718), or null: asked again, they go past it.
   */
  passedBy?: (questions: AskQuestionSpec[]) => Promise<RoleJob | null>;
  /**
   * Whose call the todo's filer said each question it sent on is
   * (AFK-13476), by question, from a forward held for it or made before an
   * adoption: asked again, the role rung reads that kind over the Do's mark.
   */
  forwardedKinds?: () => Promise<Map<string, QuestionKind>>;
  /**
   * Whether a Do's head names a document `job` owns on its product, a
   * policy or a role document, where the todo's filer isn't that role
   * (AFK-7439); a role's, a document the asking role owns (AFK-8175).
   */
  ownDoc?: (head: AskQuestionSpec, job: RoleJob) => Promise<boolean>;
  /**
   * A role's batch whose head names, as `subject`, a todo an exploration
   * filed on its product, with no question naming another (AFK-8175):
   * whether that exploration would hear it as its filer. `origin` reaches it.
   */
  subjectFiled?: (questions: AskQuestionSpec[]) => Promise<boolean>;
  /**
   * Who has ended twice without settling a Do's head (AFK-11024), as the
   * card names them, or null: asked again, it goes past the origin and the
   * role rungs to the user.
   */
  unanswered?: (questions: AskQuestionSpec[]) => Promise<string | null>;
}

/**
 * What the go-ahead check said of a batch it passed on (AFK-10942), which
 * its next holder reads with it: its reading, or that it stalled.
 */
export type PassedOn = { reading: string } | { stalled: true };

/** The head of the batch a rung would route, as the policy reads it. */
export interface RouteHead {
  /** Its `kind`, where it carries a valid one. */
  kind: QuestionKind | null;
  hand: boolean;
  /** It names a product (`resolveAcross` found it to be the asker's own, or none). */
  product: boolean;
}

/** A question as the policy reads it, or null where there is none. */
export function headOf(q: { question?: unknown; kind?: unknown; hand?: unknown; command?: unknown; product?: unknown } | undefined): RouteHead | null {
  if (!q) return null;
  // A routed command (AFK-7220) takes the hand question's route.
  return { kind: isQuestionKind(q.kind) ? q.kind : null, hand: !!q.hand || !!q.command, product: !!q.product };
}

/**
 * What the go-ahead rung reads of a whole batch (AFK-10942), not its head
 * alone: one question a role owns anywhere in it keeps it from the check.
 */
export interface GoAheadBatch {
  /** Each question's marked kind, in order, or null where it carries none. */
  kinds: (QuestionKind | null)[];
  /** Any question is a loose end or a hand-over (a routed command included). */
  aside: boolean;
}

/**
 * The kinds whose question the go-ahead check never takes (AFK-10942,
 * Decided 19 of AFK-10876's plan): consent and exposure, and the product's
 * shape, are a role's call whatever the plan says.
 */
export const GO_AHEAD_PASSES: readonly QuestionKind[] = ["ops", "security", "architecture"];

/** What `goAheadBatch` reads of a question. */
type BatchQuestion = { kind?: unknown; hand?: unknown; command?: unknown; loose_end?: unknown };

/** A batch as the go-ahead rung reads it. */
export function goAheadBatch(questions: readonly BatchQuestion[]): GoAheadBatch {
  return {
    kinds: questions.map((q) => (isQuestionKind(q.kind) ? q.kind : null)),
    aside: questions.some((q) => !!q.loose_end || !!q.hand || !!q.command),
  };
}

/** Another product's role a batch names (AFK-595). */
export interface AcrossTarget {
  productId: string;
  job: RoleJob;
}

export interface RouteFacts {
  seat: RouteSeat;
  leg: "place" | "forward";
  /** Place: the head is already held for someone (AFK-555, AFK-589). */
  held?: boolean;
  /** Place: the head is already out with the route it was given (AFK-339). */
  rejoin?: boolean;
  /**
   * The queue's head is what a role (AFK-665) or the todo's origin
   * (AFK-2831) sent on: written for whoever sent it, so it goes back to the
   * Do. On the forward leg it is read only after the role rung has fallen,
   * so a forward a role can take still gets that role's look first.
   */
  sentBack: boolean;
  /**
   * The batch a rung would route — place: what `routable()` gives; forward:
   * the work questions the holder forwarded — or null where there is none.
   */
  head: RouteHead | null;
  /** Place: the role on another product the batch names. */
  across?: AcrossTarget | null;
  /**
   * Place: the batch lifts a Do's plan hold, on a product whose go-ahead
   * check is wired (AFK-10942), as the rung reads it. Absent for every
   * other batch, and for one the check has passed on.
   */
  goAhead?: GoAheadBatch;
  /**
   * Place: each question's kind once the classifier has been asked of every
   * unmarked one in the batch (AFK-10942), in order: absent until then, a
   * marked question's own kind, null where it could not say.
   */
  classifiedAll?: (QuestionKind | null)[];
  /**
   * Place: a Do's head is marked with a kind whose role is on, and names a
   * document that role owns, which its filer doesn't (AFK-7439). It goes to
   * that role first: a Verification standard edit marked so reached the ops
   * manager that filed the todo, which only forwarded it.
   */
  ownDoc?: boolean;
  /**
   * Place: a role's batch is about a todo an exploration filed, which it
   * names as `subject` (AFK-8175): it goes to that exploration first, as a
   * Do's goes to its filer, past the same skips.
   */
  subjectFiled?: boolean;
  /**
   * An unmarked head's kind once the classifier has been asked: absent until
   * then, null where it could not say.
   */
  classified?: QuestionKind | null;
  /**
   * Place: a Do's head was routed twice to a holder that ended both times
   * without settling it (AFK-11024): the origin and role rungs pass it by,
   * and it falls to the store or the card.
   */
  unanswered?: boolean;
  /** Forward: the holder was reached by the hop, not as the origin. */
  hopped?: boolean;
  /**
   * Forward: the role job the forwarding session holds on this product, if
   * any. Place: the job of the role that filed the todo and sent the batch
   * on while it was held for it (AFK-4718), asked again now. Either way the
   * role rung never goes back to it.
   */
  forwarderJob?: RoleJob | null;
  /** Forward: the loose ends in what was forwarded. */
  findings?: "none" | "pure" | "mixed";
  /** Forward: the call is still parked on the route. */
  parked?: boolean;
}

/** A rung tried that did not end the ladder. */
export interface Fell {
  to: Hop["to"];
  unreachable?: boolean;
  job?: RoleJob;
}

export type Hop =
  | { to: "held" }
  | { to: "rejoin" }
  | { to: "sendBack" }
  | { to: "across"; target: AcrossTarget }
  | { to: "origin" }
  | { to: "classify" }
  | { to: "classifyAll" }
  | { to: "goAhead" }
  | { to: "role"; job: RoleJob }
  | { to: "hold"; job: RoleJob }
  | { to: "opsUnreached" }
  | { to: "looseEnd" }
  | { to: "settle" }
  | { to: "store" }
  | { to: "card" }
  | { to: "done" };

/**
 * The next rung for these facts, given what has already been tried and
 * fell. A reached rung ends the ladder, so it is never in `tried`.
 */
export function nextHop(facts: RouteFacts, tried: readonly Fell[] = []): Hop {
  const did = (to: Hop["to"]) => tried.some((t) => t.to === to);
  const { seat, head } = facts;
  if (facts.leg === "place") {
    if (facts.held) return { to: "held" };
    if (facts.rejoin) return { to: "rejoin" };
    if (facts.sentBack && !did("sendBack")) return { to: "sendBack" };
    if (head && !facts.unanswered) {
      if (facts.across) {
        if (!did("across")) return { to: "across", target: facts.across };
      } else {
        const onward = goAheadRung(facts, tried) ?? originRung(facts, head, tried) ?? roleRung(facts, tried);
        if (onward) return onward;
      }
    }
  } else {
    if (facts.findings === "pure" && looseEndsReach(seat) && facts.forwarderJob !== "product_manager" && !did("looseEnd")) {
      return { to: "looseEnd" };
    }
    if (facts.findings && facts.findings !== "none" && !did("settle")) return { to: "settle" };
    if (head && !facts.hopped) {
      const role = roleRung(facts, tried);
      if (role) return role;
    }
    if (!facts.parked) return { to: "done" };
    if (facts.sentBack && !did("sendBack")) return { to: "sendBack" };
  }
  if (!did("store")) return { to: "store" };
  return { to: "card" };
}

/**
 * The go-ahead rung (AFK-10942): the check takes the batch that lifts a Do's
 * plan hold where nothing in it is a role's — never past `opsFirst` or a
 * document a role owns, never a loose end or a hand-over, and never a
 * question marked, or classified where it is unmarked, with a kind in
 * `GO_AHEAD_PASSES`. Every unmarked question is classified first, the head
 * not alone. Null where it takes nothing, and once tried.
 */
function goAheadRung(facts: RouteFacts, tried: readonly Fell[]): Hop | null {
  if (!checkMayTake(facts, tried)) return null;
  const kinds = batchKinds(facts.goAhead!, facts.classifiedAll);
  if (!kinds) return { to: "classifyAll" };
  return kinds.some(ownedByRole) ? null : { to: "goAhead" };
}

/** Whether the go-ahead check may take this Do's batch at all: the one that lifts the plan hold, not tried yet, nothing in it set aside, not the ops manager's first or a role's own document. */
function checkMayTake(facts: RouteFacts, tried: readonly Fell[]): boolean {
  const { seat, head, goAhead } = facts;
  const passes = [!goAhead, !head, seat.asker !== "do", tried.some((t) => t.to === "goAhead"), goAhead?.aside, facts.ownDoc, head ? opsFirst(seat, head) : false];
  return !passes.some(Boolean);
}

/** The kinds the rung reads: the marks where one already keeps the batch from the check or every question carries one, else the classifier's for every question, undefined until asked. */
function batchKinds(batch: GoAheadBatch, classified: (QuestionKind | null)[] | undefined): (QuestionKind | null)[] | undefined {
  if (batch.kinds.some(ownedByRole) || batch.kinds.every(Boolean)) return batch.kinds;
  return classified;
}

/** A kind whose question is a role's call, never the go-ahead check's. */
const ownedByRole = (kind: QuestionKind | null): boolean => !!kind && GO_AHEAD_PASSES.includes(kind);

/**
 * The origin rung: the todo's filer for a Do's batch (AFK-178), or for a
 * role's the exploration that filed the todo it names (AFK-8175), past a
 * hand-over or a question marked ops where the ops manager is on and a
 * document a role owns. Null where it takes nothing, and once tried.
 */
function originRung(facts: RouteFacts, head: RouteHead, tried: readonly Fell[]): Hop | null {
  const { seat } = facts;
  const passes = [!(seat.origin || filedSubject(facts)), opsFirst(seat, head), facts.ownDoc, tried.some((t) => t.to === "origin")];
  return passes.some(Boolean) ? null : { to: "origin" };
}

/** A role's batch about a todo an exploration filed, which that exploration hears first (AFK-8175). */
const filedSubject = (facts: RouteFacts): boolean => isRoleAsker(facts.seat.asker) && !!facts.subjectFiled;

/**
 * Whether a head is the ops manager's before its todo's filer: a
 * hand-over (AFK-566), or any question marked ops (AFK-4681), since only the
 * ops manager's yes means the Ops policy covers an act, and a filer that
 * held it only sent it on — or, a Do on a closed todo, sat on it.
 */
function opsFirst(seat: RouteSeat, head: RouteHead): boolean {
  return (head.hand || head.kind === "ops") && seat.rolesOn.includes("ops_manager");
}

/**
 * The role rung: which role the batch goes to, the classifier where a Do's
 * head is unmarked, the hold where the role is on but unreachable, and the
 * card's "couldn't be reached" where nothing could hold it (AFK-824). Null
 * once the rung has nothing more to try.
 */
function roleRung(facts: RouteFacts, tried: readonly Fell[]): Hop | null {
  const { seat } = facts;
  const fell = tried.find((t) => t.to === "role");
  if (fell) {
    if (!fell.unreachable || !fell.job) return null;
    // A Do waits for a role that is on (AFK-555): its options are moves only
    // the role can make.
    if (seat.asker === "do" && !tried.some((t) => t.to === "hold")) return { to: "hold", job: fell.job };
    // Nothing held it: an exploration's or a pass's card, or a Do's whose
    // hold could not be written, says the ops manager couldn't be reached.
    // A role's own falls to its rule for the user as it stands.
    if (fell.job === "ops_manager" && !isRoleAsker(seat.asker) && !tried.some((t) => t.to === "opsUnreached")) {
      return { to: "opsUnreached" };
    }
    return null;
  }
  if (!roleReach(seat)) return null;
  const job = roleFor(facts);
  if (job === undefined) return { to: "classify" };
  // Never back to who forwarded (AFK-392): it has had its look.
  if (!job || job === facts.forwarderJob) return null;
  return { to: "role", job };
}

/** Whether this seat has a role rung at all. */
export function roleReach(seat: RouteSeat): boolean {
  if (seat.asker === "do") return seat.rolesOn.length > 0;
  if (seat.asker === "attended") return seat.rolesOn.length > 0;
  return true;
}

/** Whether a Do's loose ends get the product manager's look (AFK-343). */
export function looseEndsReach(seat: RouteSeat): boolean {
  return seat.asker === "do" && seat.rolesOn.includes("product_manager");
}

/**
 * Whether this seat's batches route anywhere past the asker — the question
 * `askQuestions` asks before it judges a batch's order (AFK-283). Another
 * product's role is asked of the batch itself.
 */
export function routes(seat: RouteSeat): boolean {
  return seat.origin || roleReach(seat);
}

/**
 * The role a batch's head goes to: the job, null where nobody on the
 * asker's product takes it, or undefined where a Do's unmarked head has yet
 * to be classified — the classifier is a CLI spawn, so it is asked only
 * once the ladder reaches this rung.
 */
export function roleFor(facts: Pick<RouteFacts, "seat" | "head" | "classified">): RoleJob | null | undefined {
  const { seat, head } = facts;
  if (!head) return null;
  if (seat.asker === "do") {
    // The Do's mark wins; unmarked, the classifier says; a failed
    // classification, or a kind whose role is off, goes to the product
    // manager, which forwards what is not its own (grilled 2026-09-22).
    const kind = head.kind ?? facts.classified;
    if (kind === undefined) return undefined;
    const wanted = kind ? QUESTION_KIND_ROLE[kind] : "product_manager";
    if (seat.rolesOn.includes(wanted)) return wanted;
    return seat.rolesOn.includes("product_manager") ? "product_manager" : null;
  }
  if (seat.asker === "attended") return attendedRouteJob(seat.rolesOn, head);
  return roleRouteJob(seat.rolesOn, seat.asker, head);
}

/**
 * The role a role session's own batch goes to on its product (AFK-595), or
 * null where it stays the asker's: the head's `kind` names a role that is on
 * and is not the asker's own. An unmarked head is never classified, so a
 * role's own cards are unchanged, and a head naming another product is
 * `resolveAcross`'s.
 */
export function roleRouteJob(
  rolesOn: readonly RoleJob[],
  job: RoleJob,
  head: Pick<RouteHead, "kind" | "product"> | undefined,
): RoleJob | null {
  if (!head || head.product || !head.kind) return null;
  const wanted = QUESTION_KIND_ROLE[head.kind];
  return wanted !== job && rolesOn.includes(wanted) ? wanted : null;
}

/**
 * The role an exploration's or a pass's own batch goes to, or null where it
 * stays the user's: the head's `kind` names a role that is on. Consent to
 * act went first (AFK-824) — a `hand` question is marked ops on arrival —
 * and AFK-3126 widened it to every kind, since the epic a todo joins, the
 * draw gate and what a role's standard covers were reaching the user as the
 * exploration's own cards. Its direction talk with the person it is talking
 * to stays unmarked, so an unmarked head is never classified.
 */
export function attendedRouteJob(rolesOn: readonly RoleJob[], head: Pick<RouteHead, "kind" | "product"> | undefined): RoleJob | null {
  if (!head || head.product || !head.kind) return null;
  const wanted = QUESTION_KIND_ROLE[head.kind];
  return rolesOn.includes(wanted) ? wanted : null;
}

/** Whether the asker is a standing role, by its job. */
export function isRoleAsker(asker: Asker): asker is RoleJob {
  return asker !== "do" && asker !== "attended";
}

/**
 * Whether `text` names one of `docs` (AFK-7439): by its title, whole and
 * case-insensitively, or by its id, whole or by the eight characters that
 * open it, as a `doc:` link or a "doc 1a2b3c4d" in prose does. A title of
 * fewer than six characters is too common a word to count.
 */
export function namesADoc(text: string, docs: readonly { id: string; title: string }[]): boolean {
  const lower = text.toLowerCase();
  return docs.some((d) => {
    const title = d.title.trim().toLowerCase();
    if (title.length >= 6 && lower.includes(title)) return true;
    const id = d.id.toLowerCase();
    return lower.includes(id) || new RegExp(`(^|[^0-9a-f])${id.slice(0, 8)}($|[^0-9a-f])`).test(lower);
  });
}

/**
 * Whose call an origin said each forwarded question is (AFK-13476), by
 * question: the kind on its forward, which the role rung reads over the
 * Do's own mark.
 */
export function forwardKinds(named: readonly { question: string; kind?: QuestionKind }[] | undefined): Map<string, QuestionKind> {
  return new Map((named ?? []).flatMap((n) => (n.kind ? [[n.question, n.kind] as const] : [])));
}

/** Specs with the kind each was given (AFK-13476), the rest as they are. */
export function withKinds<Q extends { question: string; kind?: unknown }>(specs: readonly Q[], kinds: ReadonlyMap<string, QuestionKind>): Q[] {
  return specs.map((q) => (kinds.has(q.question) ? { ...q, kind: kinds.get(q.question)! } : q));
}

/** A forward's kind as its item carries it, or nothing (AFK-13476). */
export const kindOf = (f: { kind?: QuestionKind }): { kind?: QuestionKind } => (f.kind ? { kind: f.kind } : {});

/** The `kinds` an `origin_forwarded` event records (AFK-13476), or nothing where none was named. */
export const kindsPayload = (kinds: ReadonlyMap<string, QuestionKind>): { kinds?: Record<string, QuestionKind> } =>
  kinds.size > 0 ? { kinds: Object.fromEntries(kinds) } : {};

/**
 * The forwarded questions whose named kind gets no look from its role
 * (AFK-13476): the role rung goes to one role for the whole batch, by its
 * head, and to none where the holder was itself the hop, the role is off
 * or is the one forwarding. These go on as any forward does.
 */
export function kindsUnheard(
  facts: RouteFacts,
  specs: readonly { question: string }[],
  kinds: ReadonlyMap<string, QuestionKind>,
): string[] {
  if (kinds.size === 0) return [];
  const job = facts.head && !facts.hopped && roleReach(facts.seat) ? roleFor(facts) : null;
  const looks = job && job !== facts.forwarderJob ? job : null;
  return specs.filter((q) => kinds.has(q.question) && QUESTION_KIND_ROLE[kinds.get(q.question)!] !== looks).map((q) => q.question);
}

/** What `answer_questions` says of a forward's kind that no role heard (AFK-13476). */
export const KIND_UNHEARD =
  "the role the kind names gets no look at these: it is off, it is you, or a role past you already had the one look a forward gets, so they went on to the user as any forward does";
