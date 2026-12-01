/* ---------- the demo deck (AFK-372's *The deck*, AFK-376) ---------- */

import { boardFormat } from "../board-calendar";
import type { DesignPin } from "./cards";
import type { Actor } from "./jobs";

/**
 * What a slide shows and how it behaves at a sitting. A journey was
 * recorded at rehearsal and the stage plays its clip (AFK-519), and since
 * AFK-1853 only a past deck has one, as it alone has a still; a past
 * deck's journey keeps the still its rehearsal took then; a past deck's
 * by_eye items were read off a still alone, and since AFK-1953 a by-eye check
 * is an Inbox item of its own, so nothing adds one; a proposal carries a canvas link and, once captured, a still of it
 * too; roadmap draws milestones rather than prose; note reports and asks
 * nothing — a kick-off's opening and closing slides are notes, as a past
 * deck's were, with its information slide (AFK-471, retired with the
 * recurring deck by AFK-1955). `hand` is
 * retired (AFK-471): it stays here, and in the CHECK, so past decks still
 * read, but nothing adds one any more — `ADDABLE_SLIDE_KINDS` is what
 * `add_slide` takes. An `amendment` (AFK-526) is one Ops policy amendment
 * the ops manager drafted, its exact edit as the body: the platform puts it
 * on the deck (`handAmendments`), never `add_slide`, and Accept writes it.
 * A `question` (AFK-528) was one stored question staged for the sitting,
 * answered there with the card's own options. Since AFK-1905 every stored
 * question is an Inbox card and nothing adds a question slide, so it stays,
 * like `hand`, only so past decks still read. A `still`
 * (AFK-537) shows a landed change where nothing moves — a todo whose criteria
 * name `Still:` rather than `Journey:` — as one screenshot assembly takes on
 * the demo tier; unlike a by-eye item it showed finished work rather than
 * asking the user to check by hand. Nothing adds either since AFK-1853: a
 * journey comes back as the product's own test and a still as an Inbox item
 * (AFK-1847), so both stay only so past decks still read.
 */
export const SLIDE_KINDS = ["journey", "by_eye", "proposal", "hand", "roadmap", "note", "amendment", "question", "still"] as const;
export type SlideKind = (typeof SLIDE_KINDS)[number];

/**
 * The kinds `add_slide` takes (AFK-471): every kind but `hand` and, since
 * AFK-1953, `by_eye`, which is an Inbox item the UX manager puts. A hand slide
 * asked the user to approve an ask only they could act on, which asks
 * nothing; the ask lives on its todo, in the Inbox (AFK-687). Since AFK-1853
 * neither `journey` nor `still` is addable: a deck rehearses, records and
 * screenshots nothing. Refused at the tool rather than only in the briefing,
 * because a guard written into the briefing of the agent it restrains is read
 * past (AFK-464).
 */
export const ADDABLE_SLIDE_KINDS = ["proposal", "roadmap", "note"] as const satisfies readonly SlideKind[];

/**
 * What `add_slide`'s input still takes, for a release (AFK-783's rule): every
 * addable kind and `by_eye`, which the tool refuses in words since AFK-1953,
 * so a session briefed by the release before is told why rather than meeting
 * a schema error. Since AFK-1955 a deck is only a kick-off, which still
 * builds with it. `journey` and `still`, refused the same way after
 * AFK-1853, left the input with AFK-3480.
 */
export const ADD_SLIDE_INPUT_KINDS = ["by_eye", "proposal", "roadmap", "note"] as const satisfies readonly SlideKind[];

/**
 * What the user did with a slide, written once as it is answered. `noted` is
 * a note slide's own terminal value: it has nothing to accept or reject, and
 * without a terminal value here a carry-forward would copy it into every
 * future deck unanswered, forever. Since AFK-409 the carry skips notes
 * outright, so what `noted` still decides is whether a deck counts as fully
 * answered, and so held. These are what `record_demo_outcome` and the
 * stage's controls may write.
 */
export const SLIDE_ANSWERS = ["accepted", "rejected", "redirected", "noted"] as const;
export type SlideAnswer = (typeof SLIDE_ANSWERS)[number];

/**
 * Every outcome a slide may carry: an answer, or `withdrawn` (AFK-467) — the
 * presenter taking off a slide that no longer asks anything (an ask since
 * settled, a superseded roadmap, a journey that failed live), its reason in
 * `note`. Withdrawing is the presenter's act, never the user's answer, so
 * only `withdraw_slide` writes it. A withdrawn slide is settled: it never
 * carries, counts toward a deck being fully answered, and is neither a
 * rejection nor attendance.
 *
 * `waiting` (AFK-458) was assembly's: a slide that still asked something but
 * did not fit the hour its deck was sized to, held over with
 * `hold_over_slide`, which AFK-3480 removed. It stays on a past deck as the
 * record of what waited, off the stage's walk and count; it is settled for
 * that deck, so it counts toward the deck being fully answered, and is
 * neither a rejection nor attendance. Nothing carries it: since AFK-1955
 * `createDeck` carries nothing.
 *
 * `answered` (AFK-528) is a question slide's one answer: the user picked
 * from the Do's own options, or typed their own, and the pick is on its
 * deferred question, with `note` the words as the stage shows them. Only
 * the stage writes it, never `record_demo_outcome`, so it is not among the
 * answers above; it is attendance.
 */
export const SLIDE_OUTCOMES = [...SLIDE_ANSWERS, "withdrawn", "waiting", "answered"] as const;
export type SlideOutcome = (typeof SLIDE_OUTCOMES)[number];

/**
 * Backstops on a slide's text, never stated to the presenter (AFK-469): a cap
 * named in a briefing or a tool's description becomes the length it writes
 * to, so the writing rule (`FEW_WORDS_RULE`) describes the reader instead and
 * these only refuse what no reader could take. The slide tools check them as
 * refinements (`guardedText`), which publish no `maxLength` in the schema.
 * `SLIDE_POINTS_MAX` counts bullets and `SLIDE_POINT_MAX` bounds each one.
 */
export const SLIDE_TITLE_MAX = 60;
export const SLIDE_LINE_MAX = 200;
export const SLIDE_POINTS_MAX = 12;
export const SLIDE_POINT_MAX = 300;
/** A feedback line about the demo itself (AFK-410): a remark, not an essay. */
export const DEMO_FEEDBACK_MAX = 2000;

/**
 * One assembly's presentation (AFK-372's *The deck*): built at the cadence
 * sweep's wake and presented at the sitting that follows. Inserted fresh
 * every cadence and kept afterward as the record — a deck is never replaced
 * or deleted, only superseded by a newer one for the same product.
 */
export interface DemoDeck {
  id: string;
  productId: string;
  /** Set once assembly has finished building it; null while still assembling. */
  assembledAt: string | null;
  /**
   * The product manager session told this deck's sitting is on (AFK-521):
   * the one the sitting's inputs last reached with its rules. An input
   * reaching any other carries the rules and every answer so far ahead of
   * it. Null before the sitting's first input.
   */
  presentingSessionId: string | null;
  /**
   * The user's place in the sitting (AFK-521): the slide the stage is on,
   * written as they move. Null before Start demo, which places them on the
   * first unanswered slide.
   */
  currentSlideId: string | null;
  /** When the user first reached the end of the deck (AFK-521) — Finish, or answering its last slide (AFK-541) — which tells the product manager to close; null until then. */
  endReachedAt: string | null;
  /** When the sitting that presented this deck concluded. */
  heldAt: string | null;
  createdAt: string;
  /**
   * The demo hour this deck is for (AFK-382): the cadence's hour on its demo
   * day, the product's lead after assembly began (`demoAssemblyLeadMs`,
   * AFK-544), or later on a catch-up. Null for
   * Assemble now, which has no hour — its push goes the moment it settles,
   * and never says it was late.
   */
  dueAt: string | null;
  /** The product manager session assembling it — what that session's first finished rest settles (AFK-382). */
  assemblySessionId: string | null;
  /** When assembly failed, and why in a few words (AFK-382); null while assembling or once assembled. */
  assemblyFailedAt: string | null;
  assemblyFailedReason: string | null;
  /** When the push for this deck went out — ready, late or failed — so the tick sends it once (AFK-382). */
  announcedAt: string | null;
  /**
   * When the user stepped into this deck's preparation — messaged or
   * interrupted the session assembling it (AFK-448). A joined assembly is
   * attended: a rest asking the user something settles nothing, and the
   * manager may present what it has. Null while nobody has.
   */
  joinedAt: string | null;
  /**
   * When this deck stopped waiting on a pass still running (AFK-1261), shortly
   * before its hour. A past deck's record only: since AFK-1906 a deck neither
   * starts nor waits for a pass, so nothing sets it.
   */
  passesReleasedAt: string | null;
}

/**
 * Where a deck's assembly stands, for the place to show (AFK-382, AFK-372's
 * *The demo, ready at the hour*): still assembling; ready since the hour
 * (or since it finished, for Assemble now, which has no hour); ready but
 * late, having finished after the hour; failed, with the reason; or held,
 * the sitting having concluded. `since` is when "ready" became true for the
 * user — never before the hour, since a deck done at 11:40 for a 13:00 demo
 * is not shown as ready until 13:00 — so a place reading `since` in the
 * future says "ready at" rather than "ready since".
 */
export type AssemblyState =
  | { state: "assembling"; dueAt: string | null }
  | { state: "ready"; since: string }
  | { state: "late"; since: string; dueAt: string }
  | { state: "failed"; at: string; reason: string | null }
  | { state: "held"; at: string };

/** Read a deck's assembly state off its row — the one definition the place and the push both follow. */
export function assemblyState(deck: DemoDeck): AssemblyState {
  if (deck.heldAt) return { state: "held", at: deck.heldAt };
  if (deck.assemblyFailedAt) {
    return { state: "failed", at: deck.assemblyFailedAt, reason: deck.assemblyFailedReason };
  }
  // A deck no assembly built — one a sitting opened with nothing assembled,
  // before AFK-1955 took that away, or one from before this was recorded —
  // is presented as it is built, so it reads ready from the moment it exists.
  if (!deck.assembledAt && !deck.assemblySessionId) return { state: "ready", since: deck.createdAt };
  if (!deck.assembledAt) return { state: "assembling", dueAt: deck.dueAt };
  if (!deck.dueAt) return { state: "ready", since: deck.assembledAt };
  if (Date.parse(deck.assembledAt) > Date.parse(deck.dueAt)) {
    return { state: "late", since: deck.assembledAt, dueAt: deck.dueAt };
  }
  return { state: "ready", since: deck.dueAt };
}

/**
 * What the chrome says about a product's demo (AFK-446): a banner under the
 * product header on every tab, a Demo chip on its nav-rail row, a dot on the
 * phone's Clients tab — so a ready demo is found without the push. Derived
 * on every read, nothing stored.
 *
 * Only a deck a preparation built and put a slide on (AFK-444's answer): an
 * ad-hoc deck a sitting once opened reads ready from birth, and one left
 * empty would raise a banner nobody could clear. Since AFK-1955 the only
 * deck prepared is a kick-off, so this is a kick-off ready. Gone the moment a slide is
 * presented, which is the demo starting — not a live product manager, which
 * is live for loose ends and roadmap sittings too — and gone once held.
 */
export interface DemoCue {
  state: "ready" | "late";
  slides: number;
  /** When the preparation finished. */
  preparedAt: string;
  /** The demo hour it was prepared for; null for one prepared by hand. */
  dueAt: string | null;
}

export function demoCue(deck: DemoDeck, slides: number): DemoCue | null {
  if (!deck.assembledAt || slides === 0 || deck.currentSlideId) return null;
  const s = assemblyState(deck);
  if (s.state !== "ready" && s.state !== "late") return null;
  return { state: s.state, slides, preparedAt: deck.assembledAt, dueAt: deck.dueAt };
}

/**
 * Which of its five states the product manager page's Kick-off card is in
 * (AFK-445's Demo card, a kick-off's since AFK-1955), read off the current
 * deck and nothing else — never off whether a product manager is live,
 * which it is for loose ends and a Do's questions too.
 *
 * - `in_progress`: a slide has been placed on it and it is not held — a
 *   started kick-off the user left. Rejoin the kick-off.
 * - `preparing`: its preparation is unsettled. Watch it prepare.
 * - `failed`: its preparation failed. Prepare it again.
 * - `ready`: `demoCue`'s rule — prepared, a slide on it, nothing placed.
 *   Start the kick-off.
 * - `between`: no deck, a held one, or one that settled empty. Nothing is
 *   open, so Hold a kick-off may start one.
 */
export type KickOffCardState =
  | { state: "in_progress" }
  | { state: "preparing"; dueAt: string | null }
  | { state: "failed"; at: string; reason: string | null }
  | { state: "ready"; cue: DemoCue }
  | { state: "between" };

export function kickOffCardState(deck: DemoDeck | null, slides: number): KickOffCardState {
  if (!deck || deck.heldAt) return { state: "between" };
  if (deck.currentSlideId || deck.presentingSessionId) return { state: "in_progress" };
  const s = assemblyState(deck);
  if (s.state === "assembling") return { state: "preparing", dueAt: s.dueAt };
  if (s.state === "failed") return { state: "failed", at: s.at, reason: s.reason };
  const cue = demoCue(deck, slides);
  return cue ? { state: "ready", cue } : { state: "between" };
}

/**
 * Whether a product manager session holds the product's open kick-off
 * (AFK-12512): it prepares or presents the current deck while the Kick-off
 * card reads preparing, ready or in progress. Only that session opens beside
 * the stage; every other product manager session, a past kick-off's
 * included, opens as any role's does.
 */
export function holdsOpenKickOff(deck: DemoDeck | null, slides: number, sessionId: string): boolean {
  if (!deck) return false;
  const holder = deck.assemblySessionId === sessionId || deck.presentingSessionId === sessionId;
  return holder && isOpenKickOff(kickOffCardState(deck, slides).state);
}

/** Whether a Kick-off card state is an open kick-off's: preparing, ready or under way, so neither held nor failed. */
export function isOpenKickOff(state: KickOffCardState["state"]): boolean {
  return OPEN_KICK_OFF.has(state);
}

const OPEN_KICK_OFF: ReadonlySet<KickOffCardState["state"]> = new Set(["preparing", "ready", "in_progress"]);

/**
 * One slide (AFK-372's *The deck*): a headline, one line, its points, one
 * visual, one outcome — structured rows rather than prose, because code
 * reads them (the stage draws them, the outcome controls write to them, the
 * measure counts them).
 */
export interface DemoSlide {
  id: string;
  deckId: string;
  /** Order within the deck, 0-based. */
  position: number;
  kind: SlideKind;
  title: string;
  line: string;
  /** A proposal's design canvas link, alongside its captured still: an old slide's, from before afk held designs (AFK-848). */
  canvasUrl: string | null;
  /** The afk design it shows, pinned when it was added (AFK-848): its board's still is the slide's picture. */
  design: DesignPin | null;
  /** A journey's rehearsed script, or a by-eye check's setup, driven or followed at the sitting; null otherwise. */
  steps: string[] | null;
  /**
   * The bullets under the line (AFK-469): what the user is looking at, what
   * changed and why it matters, each term explained the first time the deck
   * uses it. On a note they are its items. Null where the slide has none.
   */
  points: string[] | null;
  outcome: SlideOutcome | null;
  /** The user's note on accepting, rejecting or redirecting it. */
  note: string | null;
  answeredAt: string | null;
  /** The person who answered it on the stage, and their name then (AFK-1036); null for the product manager's record or a withdrawal. */
  answeredBy: Actor | null;
  createdAt: string;
  /** The slide this one was carried forward from, unanswered in an earlier deck (AFK-380); null for one built fresh. */
  carriedFromSlideId: string | null;
  /**
   * A journey slide's recorded clip (AFK-518, adr/0050), composed at
   * rehearsal by `attach_recording` until AFK-1853 stopped decks recording;
   * null where none was. Never carried.
   */
  clip: SlideClip | null;
  /**
   * When the product manager asked the user about this slide in the
   * conversation (`ask_about_slide`, AFK-521): the stage shows a bar and a
   * dot on its chip until it is settled. Null when nothing is asked.
   */
  askedAt: string | null;
  /**
   * An amendment slide's amendment (AFK-526): the exact edit of the Ops
   * policy that Accept writes, and the trust todo it closes. Null on every
   * other kind, and on one whose amendment has gone.
   */
  amendment: SlideAmendment | null;
  /**
   * A question slide's question (AFK-528): what the Do asked, its options,
   * and why the role that had it first sent it on. Null on every other kind.
   */
  question: SlideQuestion | null;
  /**
   * A roadmap slide's journeys (AFK-12525): what its milestone brings, as
   * `add_slide` stored them. A person's yes adds the new ones and rewrites
   * the changed ones (`addSlideJourneys`). Null where it carries none.
   */
  journeys: SlideJourney[] | null;
  /** When a person's yes added this slide's journeys, once (AFK-12525); null until then. */
  journeysAddedAt: string | null;
}

/**
 * One journey a roadmap slide brings (AFK-12525): a new one, with no `ref`,
 * or an existing one of the product by `ref`, whose title, roles and why are
 * as the slide would leave them, and `changed` where that differs from the
 * journey as it stood when the slide was added.
 */
export interface SlideJourney {
  ref?: string;
  title: string;
  roles: string[];
  why: string;
  changed?: boolean;
}

/** A slide's kind as the stage names it to a person (AFK-12525): a roadmap slide is a milestone's. */
export function slideKindName(kind: SlideKind): string {
  return kind === "roadmap" ? "milestone" : kind;
}

/** How a slide's journey is marked on the stage (AFK-12525): new, changed, or kept as it is. */
export function slideJourneyMark(j: SlideJourney): "new" | "changed" | null {
  if (!j.ref) return "new";
  return j.changed ? "changed" : null;
}

/**
 * A roadmap slide's place among the deck's milestones (AFK-12525): the
 * stage's eyebrow, *Milestone {n} of {m}*, in the deck's order. A milestone
 * is counted once however often it was redrawn: a redirected slide is left
 * out of the count, and its redraw, which the product manager orders just
 * after it, takes its number, as the redirected slide itself still shows.
 * A withdrawn slide is left out. Null on any other kind of slide.
 */
export function milestoneNumber(slides: readonly Pick<DemoSlide, "id" | "kind" | "outcome">[], slideId: string): { n: number; of: number } | null {
  const roadmap = slides.filter((s) => s.kind === "roadmap" && s.outcome !== "withdrawn");
  const at = roadmap.findIndex((s) => s.id === slideId);
  if (at === -1) return null;
  const counts = (s: Pick<DemoSlide, "outcome">) => s.outcome !== "redirected";
  const n = roadmap.slice(0, at).filter(counts).length + 1;
  // A redirected last milestone not yet redrawn still counts itself.
  return { n, of: Math.max(n, roadmap.filter(counts).length) };
}

/**
 * What a question slide shows (AFK-528): the question as its card had it,
 * and who is waiting on it — a Do, named by the todo it holds up, or an
 * origin with no todo (AFK-530: an exploration or a pass), named by its own
 * ref and title.
 */
export interface SlideQuestion {
  id: string;
  asker: "do" | "session";
  ref: string;
  title: string;
  question: string;
  header: string | null;
  multiSelect: boolean;
  options: { label: string; description?: string; recommended?: boolean }[];
  /** Who sent it on to the user, and why — the role's forward line — where one did. */
  forwardedBy: string | null;
  why: string | null;
}

/** What an amendment slide shows and Accept writes (AFK-526): the edit word for word, and its trust todo. */
export interface SlideAmendment {
  id: string;
  trustRef: string;
  trustTitle: string;
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

/**
 * One step's place in a clip (AFK-518): `step` is 1-based into the slide's
 * steps, `offsetMs` where that step begins in the composed clip, after the
 * dead time was cut.
 */
export interface ClipMark {
  step: number;
  offsetMs: number;
  /** Changed or added since the recording last accepted (AFK-1862): a peach tick. */
  changed?: boolean;
}

/**
 * What a journey slide records of its clip (AFK-518). The file itself is
 * `AFK_HOME/clips/<deck id>/<slide id>.mp4` (`clipPath`); the slide names
 * it in `clip_file`, which stays in the store. `deletedAt` is when the retention sweep removed the file, 30
 * days after its deck was held (`CLIP_RETENTION_MS`); the length and marks
 * stay as the record.
 */
export interface SlideClip {
  durationMs: number;
  marks: ClipMark[];
  recordedAt: string;
  deletedAt: string | null;
}

/**
 * How long a deck's clips are kept once it is held, or, for a deck nobody
 * sat, once the next deck replaced it (AFK-518, decided in AFK-515).
 */
export const CLIP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A slide as the stage reads it (AFK-379): a `DemoSlide` plus its still's
 * asset id, where one exists (`assets.slideId`) — the same `assetHref`/`<img>`
 * idiom every other still in the app already renders through, rather than
 * the bytes themselves.
 */
export interface StageSlide extends DemoSlide {
  stillAssetId: string | null;
  /** Its design's board has a still (AFK-848), which counts as the slide's picture. */
  designStill: boolean;
  /**
   * The deck a carried slide came from, as the stage marks it while a deck
   * is being prepared (AFK-447): when that deck was for — its hour, or when
   * it was created, for a Prepare now deck with none. Null for a slide built
   * fresh, or one whose origin is gone.
   */
  carriedFrom: { at: string } | null;
  /**
   * Where the stage plays this slide's clip from (AFK-518): the Range route,
   * `/api/slides/<id>/clip`, with the recording time as a version so a
   * replaced clip is never served from a cache. Null where the slide has no
   * clip, or the retention sweep deleted it — `clip.deletedAt` says which.
   */
  clipUrl: string | null;
}

/**
 * The deck currently open on a product, as the stage renders it: every slide
 * it presents, in order. A slide held over for the next deck (`waiting`,
 * AFK-458) is on the deck's record but not in its sitting, so it is left out
 * of `slides` and counted in `waiting` instead — what End says will carry
 * adds it back.
 */
export interface StageDeck extends DemoDeck {
  slides: StageSlide[];
  waiting: number;
}

/**
 * One earlier deck, as the place's past-decks record shows it (AFK-379's
 * *Past decks*: "held 23 Sep, twelve accepted, two redirected, one
 * carried") — counted rather than carried in full, since nothing today
 * re-opens a concluded deck's own slides.
 */
export interface DeckSummary {
  id: string;
  heldAt: string | null;
  createdAt: string;
  slideCount: number;
  counts: Record<SlideOutcome, number>;
  carriedCount: number;
}

/**
 * A line the user gave at a sitting about the demo itself rather than any
 * slide (AFK-410): the stage's feedback control writes it, and it reaches
 * the presenter as a message.
 */
export interface DeckFeedback {
  id: string;
  deckId: string;
  line: string;
  createdAt: string;
}

/**
 * The stage's one read (`GET /api/products/[id]/decks`, AFK-379): the deck
 * presenting now, if this cadence has assembled one, beside the record of
 * every deck this product has held before it, newest first.
 */
export interface StagePayload {
  current: StageDeck | null;
  /**
   * The product manager live on this product (AFK-521), whose transcript the
   * stage shows beside the deck; null with none live, when the first input
   * of the sitting wakes one.
   */
  managerSessionId: string | null;
  /** What the user said about the current deck's demo itself, oldest first (AFK-410); empty with no current deck. */
  feedback: DeckFeedback[];
  past: DeckSummary[];
  /**
   * Whether this product has held a kick-off, or a sitting before them
   * (`hasSatDeck`, AFK-1955): the product manager page's Kick-off card shows
   * until it has, and Hold a kick-off after.
   */
  kickOffHeld: boolean;
  /**
   * How far ahead of the demo hour an assembly started (AFK-544), retired
   * with the demo cadence (AFK-1955): always the old two-hour floor, unread,
   * kept so a tab still running the release before does no sum with a
   * missing number.
   */
  assemblyLeadMs: number;
}

/** The kick-off wake's label (AFK-1955): its preparation and its sitting are titled by it. */
export const KICK_OFF_LABEL = "Kick-off";

/**
 * A kick-off's preparation, titled by its deck's day (AFK-1955, as AFK-455
 * titled a demo by its hour): "Preparing the 29 Oct kick-off".
 */
export function preparingKickOffTitle(deck: Pick<DemoDeck, "createdAt">): string {
  return `Preparing the ${boardFormat(deck.createdAt, "d MMM")} kick-off`;
}

/** A started kick-off's title: "The 29 Oct kick-off", by the day its deck was made. */
export function startedKickOffTitle(deck: Pick<DemoDeck, "createdAt">): string {
  return `The ${boardFormat(deck.createdAt, "d MMM")} kick-off`;
}

