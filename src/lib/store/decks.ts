import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { type DesignPin, designPinOf } from "../domain/cards";
import { demoCue, type DeckFeedback, type DemoCue, type DemoDeck, type ClipMark, type DemoSlide, type SlideAmendment, type SlideJourney, type SlideQuestion, type SlideKind, type SlideOutcome, type DeckSummary, SLIDE_OUTCOMES } from "../domain/demo-deck";
import { type Actor } from "../domain/jobs";

/**
 * The deck a kick-off is prepared and sat on (AFK-372's *The deck*,
 * AFK-376): `demo_decks` and `demo_slides`, migration 45; `carried_from_slide_id`,
 * migration 47 (AFK-380). `previousAssembledDeck` (AFK-378) reads the schema
 * as it stood — no migration of its own.
 *
 * A deck is inserted fresh for each kick-off (`createDeck`; for each demo
 * cadence until AFK-1955) and never replaced
 * or updated in place — decks persist as the record a later part's place
 * shows (held 23 Sep, twelve accepted, two redirected). `currentDeckForProduct`
 * is the most recently created one, which is what `add_slide` and the sitting
 * act on.
 *
 * **Carrying forward (AFK-380), until AFK-1955.** A recurring deck once
 * carried what its predecessor left unanswered, by kind: a note never
 * carried, since each assembly wrote its own opening, closing and return
 * notes, and a closing note belongs now to a past deck or a kick-off. Since
 * the recurring sitting retired, a deck is only a kick-off and `createDeck`
 * carries nothing into it; a past deck's `carried_from_slide_id` stays its
 * record.
 *
 * **The order (AFK-467).** Carried slides are copied in first and `addSlide`
 * appends, so a deck's own opening note once sat behind thirty-four of them.
 * `orderDeck` is how assembly sets the order it presents in: every slide,
 * once, rewritten in one transaction.
 *
 * **Concluding a sitting (AFK-380).** `held_at` is stamped the moment either
 * every slide in the deck has an outcome (`answerSlide`) or the user ends the
 * session by hand while it is current (`holdCurrentDeck`, called from
 * `session-manager.ts`'s `endByHand`) — attendance, not completion, per the
 * plan's *Sittings*: no acceptance signature on the roadmap. `hasHeldDeck`
 * is what the first-sitting guard on `place_epic` reads: whether *any* deck
 * on this product was ever held, never whether the current one is — a fresh
 * deck's `held_at` starts null on every cadence, so reading the current deck
 * alone would re-freeze readying at the start of each one.
 *
 * **The demo at the hour (AFK-382).** A cadence's deck knows its hour
 * (`due_at`) and the session assembling it (`assembly_session_id`), both
 * given to `createDeck`. That session's first rest settles it
 * (`settleAssemblyOnRest`): assembled where the rest was classified
 * finished with a slide on the deck, failed with a reason otherwise, and
 * left alone on a `waiting` rest (AFK-391); a session that died before
 * resting is failed by the sweep (`failAssembly`), and one left idle with
 * no verdict past a grace is settled by its slides
 * (`settleAssemblyBySlides`, AFK-391). The assembler can settle it first,
 * on its own word (`finishAssembly`, AFK-482). `announced_at` is the push, sent once. Replacing a
 * product manager session holds its deck only where it was attended
 * (`holdCurrentDeckIfAttended`).
 *
 * **The stage (AFK-379).** `listDecksForProduct` is the place's own read:
 * every deck ever assembled, newest first, for the past-decks record beside
 * whichever one `currentDeckForProduct` names as current. The user's own
 * place in it is `placeInSitting` (AFK-521).
 */

interface DeckRow {
  id: string;
  product_id: string;
  assembled_at: string | null;
  presenting_session_id: string | null;
  current_slide_id: string | null;
  held_at: string | null;
  created_at: string;
  due_at: string | null;
  assembly_session_id: string | null;
  assembly_failed_at: string | null;
  assembly_failed_reason: string | null;
  announced_at: string | null;
  joined_at: string | null;
  end_reached_at: string | null;
  passes_released_at: string | null;
}

interface SlideRow {
  id: string;
  deck_id: string;
  position: number;
  kind: SlideKind;
  title: string;
  line: string;
  canvas_url: string | null;
  design_id: string | null;
  design_version: number | null;
  design_board: string | null;
  steps: string | null;
  points: string | null;
  outcome: SlideOutcome | null;
  note: string | null;
  answered_at: string | null;
  answered_by_person_id: string | null;
  answered_by_person_name: string | null;
  created_at: string;
  carried_from_slide_id: string | null;
  clip_file: string | null;
  clip_duration_ms: number | null;
  clip_marks: string | null;
  clip_recorded_at: string | null;
  clip_deleted_at: string | null;
  asked_at: string | null;
  amendment_id: string | null;
  question_id: string | null;
  journeys: string | null;
  journeys_added_at: string | null;
}

function deckOf(r: DeckRow): DemoDeck {
  return {
    id: r.id,
    productId: r.product_id,
    assembledAt: r.assembled_at,
    presentingSessionId: r.presenting_session_id,
    currentSlideId: r.current_slide_id,
    heldAt: r.held_at,
    createdAt: r.created_at,
    dueAt: r.due_at,
    assemblySessionId: r.assembly_session_id,
    assemblyFailedAt: r.assembly_failed_at,
    assemblyFailedReason: r.assembly_failed_reason,
    announcedAt: r.announced_at,
    joinedAt: r.joined_at,
    endReachedAt: r.end_reached_at,
    passesReleasedAt: r.passes_released_at,
  };
}

function slideOfRow(
  r: SlideRow,
  amendment: SlideAmendment | null = null,
  question: SlideQuestion | null = null,
): DemoSlide {
  return {
    id: r.id,
    deckId: r.deck_id,
    position: r.position,
    kind: r.kind,
    title: r.title,
    line: r.line,
    canvasUrl: r.canvas_url,
    design: designPinOf(r.design_id, r.design_version, r.design_board),
    steps: r.steps ? (JSON.parse(r.steps) as string[]) : null,
    points: r.points ? (JSON.parse(r.points) as string[]) : null,
    outcome: r.outcome,
    note: r.note,
    answeredAt: r.answered_at,
    answeredBy: r.answered_by_person_id ? { id: r.answered_by_person_id, name: r.answered_by_person_name ?? "" } : null,
    createdAt: r.created_at,
    carriedFromSlideId: r.carried_from_slide_id,
    clip:
      r.clip_file && r.clip_recorded_at
        ? {
            durationMs: r.clip_duration_ms ?? 0,
            marks: r.clip_marks ? (JSON.parse(r.clip_marks) as ClipMark[]) : [],
            recordedAt: r.clip_recorded_at,
            deletedAt: r.clip_deleted_at,
          }
        : null,
    askedAt: r.asked_at,
    amendment,
    question,
    journeys: r.journeys ? (JSON.parse(r.journeys) as SlideJourney[]) : null,
    journeysAddedAt: r.journeys_added_at,
  };
}

/** A slide answered in a way only the user answers — what makes a deck attended (`deckAttended`). */
const ATTENDED_OUTCOME = "outcome IN ('accepted', 'rejected', 'redirected', 'answered')";

export function makeDecks(db: PgDb) {
  // An amendment slide's edit and trust todo (AFK-526), and a question
  // slide's question (AFK-528), are read beside the slides (`slidesOf`), so
  // every read of one — the stage, read_deck, an answer — shows what Accept
  // writes, and a Do's question names its todo, an exploration's or a
  // pass's (AFK-530) its own session.
  type QuestionJoined = {
    id: string;
    question: string;
    header: string | null;
    multi_select: number;
    options: string;
    forwarded_by: string | null;
    why: string | null;
    todo_id: string | null;
    ref: string;
    title: string;
  };
  type AmendmentJoined = { id: string; old_string: string; new_string: string; replace_all: number; ref: string; title: string };
  const toSlideQuestion = (q: QuestionJoined): SlideQuestion => ({
    id: q.id,
    asker: q.todo_id === null ? "session" : "do",
    ref: q.ref,
    title: q.title,
    question: q.question,
    header: q.header,
    multiSelect: q.multi_select === 1,
    options: JSON.parse(q.options) as SlideQuestion["options"],
    forwardedBy: q.forwarded_by,
    why: q.why,
  });
  const toSlideAmendment = (a: AmendmentJoined) => ({
    id: a.id,
    trustRef: a.ref,
    trustTitle: a.title,
    oldString: a.old_string,
    newString: a.new_string,
    replaceAll: a.replace_all === 1,
  });
  const slideOf = async (r: SlideRow): Promise<DemoSlide> => (await slidesOf([r]))[0];
  /**
   * Slides with their questions and amendments, each kind read in one
   * statement for the lot (AFK-721) rather than one per slide.
   */
  const slidesOf = async (rows: SlideRow[]): Promise<DemoSlide[]> => {
    const qIds = rows.flatMap((r) => (r.question_id ? [r.question_id] : []));
    const aIds = rows.flatMap((r) => (!r.question_id && r.amendment_id ? [r.amendment_id] : []));
    const [questions, amendments] = await Promise.all([
      qIds.length === 0
        ? []
        : ((await db
            .prepare(
              `SELECT q.*, COALESCE(t.ref, s.ref, '') AS ref, COALESCE(t.title, s.title, '') AS title
                 FROM deferred_questions q
                 LEFT JOIN todos t ON t.id = q.todo_id
                 LEFT JOIN sessions s ON s.id = q.session_id
                WHERE q.id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
            )
            .all(JSON.stringify(qIds))) as QuestionJoined[]),
      aIds.length === 0
        ? []
        : ((await db
            .prepare(
              `SELECT a.id, a.old_string, a.new_string, a.replace_all, t.ref, t.title
                 FROM policy_amendments a JOIN todos t ON t.id = a.trust_todo_id
                WHERE a.id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
            )
            .all(JSON.stringify(aIds))) as AmendmentJoined[]),
    ]);
    const question = new Map(questions.map((q) => [q.id, toSlideQuestion(q)]));
    const amendment = new Map(amendments.map((a) => [a.id, toSlideAmendment(a)]));
    return rows.map((r) =>
      r.question_id
        ? slideOfRow(r, null, question.get(r.question_id) ?? null)
        : r.amendment_id
          ? slideOfRow(r, amendment.get(r.amendment_id) ?? null)
          : slideOfRow(r),
    );
  };
  const getDeckStmt = db.prepare("SELECT * FROM demo_decks WHERE id = ?");
  const getSlideStmt = db.prepare("SELECT * FROM demo_slides WHERE id = ?");
  // `rowid DESC` breaks a tie `created_at` cannot: two decks for the same
  // product can share a millisecond, and rowid, an identity column
  // (`baseline.ts`), is monotonic per insert — the same reasoning `measures.ts`
  // gives for ordering by `session_events.seq` rather than a timestamp.
  const currentDeckStmt = db.prepare(
    "SELECT * FROM demo_decks WHERE product_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
  );
  const listDecksStmt = db.prepare(
    "SELECT * FROM demo_decks WHERE product_id = ? ORDER BY created_at DESC, rowid DESC",
  );
  const nextPositionStmt = db.prepare(
    "SELECT COALESCE(MAX(position), -1) + 1 AS n FROM demo_slides WHERE deck_id = ?",
  );
  const insertSlideStmt = db.prepare(
    `INSERT INTO demo_slides (id, deck_id, position, kind, title, line, canvas_url, design_id, design_version, design_board, steps, points, carried_from_slide_id, amendment_id, question_id, journeys, added_by_session_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const answerSlideStmt = db.prepare(
    `UPDATE demo_slides SET outcome = ?, note = ?, answered_by_person_id = ?, answered_by_person_name = ?, answered_at = statement_timestamp()
      WHERE id = ?`,
  );
  // The stage's answer (AFK-654): only a slide nobody has answered yet.
  const answerOpenSlideStmt = db.prepare(
    `UPDATE demo_slides SET outcome = ?, note = ?, answered_by_person_id = ?, answered_by_person_name = ?, answered_at = statement_timestamp()
      WHERE id = ? AND outcome IS NULL`,
  );
  const placeStmt = db.prepare("UPDATE demo_decks SET current_slide_id = ? WHERE id = ?");
  const briefedStmt = db.prepare("UPDATE demo_decks SET presenting_session_id = ? WHERE id = ?");
  const endReachedStmt = db.prepare(
    "UPDATE demo_decks SET end_reached_at = statement_timestamp() WHERE id = ? AND end_reached_at IS NULL",
  );
  const askedStmt = db.prepare("UPDATE demo_slides SET asked_at = ? WHERE id = ?");
  const clearAskedStmt = db.prepare("UPDATE demo_slides SET asked_at = NULL WHERE deck_id = ?");
  const editSlideStmt = db.prepare(
    "UPDATE demo_slides SET title = ?, line = ?, canvas_url = ?, design_id = ?, design_version = ?, design_board = ?, steps = ?, points = ? WHERE id = ?",
  );
  // Every slide's position from its index in a JSON array, in one statement
  // (AFK-727): `@sign` -1 parks them clear of the deck's positions first,
  // since the deck's (deck_id, position) is unique row by row.
  const setPositionsStmt = db.prepare(
    `UPDATE demo_slides s SET position = CASE WHEN @sign::int < 0 THEN -o.i::int ELSE o.i::int - 1 END
       FROM json_array_elements_text(@ids::json) WITH ORDINALITY AS o(id, i)
      WHERE s.id = o.id`,
  );
  const unansweredCountStmt = db.prepare(
    "SELECT COUNT(*) AS n FROM demo_slides WHERE deck_id = ? AND outcome IS NULL",
  );
  const holdDeckStmt = db.prepare(
    "UPDATE demo_decks SET held_at = statement_timestamp() WHERE id = ? AND held_at IS NULL",
  );
  const hasHeldDeckStmt = db.prepare(
    "SELECT 1 FROM demo_decks WHERE product_id = ? AND held_at IS NOT NULL LIMIT 1",
  );
  const previousAssembledDeckStmt = db.prepare(
    `SELECT * FROM demo_decks
      WHERE product_id = ? AND id != ?
        AND EXISTS (SELECT 1 FROM demo_slides WHERE deck_id = demo_decks.id)
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const assetsForSlideStmt = db.prepare(
    "SELECT name, media_type, size, bytes FROM assets WHERE slide_id = ?",
  );
  const insertAssetStmt = db.prepare(
    `INSERT INTO assets (id, todo_id, doc_id, slide_id, name, media_type, size, bytes)
     VALUES (?, NULL, NULL, ?, ?, ?, ?, ?)`,
  );

  const recordClipStmt = db.prepare(
    `UPDATE demo_slides SET clip_file = ?, clip_duration_ms = ?, clip_marks = ?,
        clip_recorded_at = statement_timestamp(), clip_deleted_at = NULL
      WHERE id = ?`,
  );
  // A held deck's clips go 30 days after it was held; a deck nobody sat,
  // 30 days after the deck that replaced it was created — a later insert,
  // by rowid, as `currentDeckStmt` breaks its ties. The current deck, never
  // held, has no replacement, so it is never swept (AFK-518).
  const clipsDueStmt = db.prepare(
    `SELECT s.id AS slide_id, s.deck_id, s.clip_file FROM demo_slides s
       JOIN demo_decks d ON d.id = s.deck_id
      WHERE s.clip_file IS NOT NULL AND s.clip_deleted_at IS NULL
        AND (d.held_at < @cutoff
          OR (d.held_at IS NULL AND EXISTS (
                SELECT 1 FROM demo_decks n
                 WHERE n.product_id = d.product_id AND n.rowid > d.rowid
                   AND n.created_at < @cutoff)))`,
  );
  const clipDeletedStmt = db.prepare(
    "UPDATE demo_slides SET clip_deleted_at = statement_timestamp() WHERE id = ? AND clip_deleted_at IS NULL",
  );

  async function getDeck(id: string): Promise<DemoDeck | null> {
    const row = (await getDeckStmt.get(id)) as DeckRow | undefined;
    return row ? deckOf(row) : null;
  }

  async function getSlide(id: string): Promise<DemoSlide | null> {
    const row = (await getSlideStmt.get(id)) as SlideRow | undefined;
    return row ? await slideOf(row) : null;
  }

  /** The deck `add_slide` and the sitting act on: the most recently inserted one. */
  async function currentDeckForProduct(productId: string): Promise<DemoDeck | null> {
    const row = (await currentDeckStmt.get(productId)) as DeckRow | undefined;
    return row ? deckOf(row) : null;
  }

  /**
   * Every deck this product has ever assembled, newest first — the stage's
   * own read (AFK-379's *Past decks*): the place shows these as the record,
   * with counts (held 23 Sep, twelve accepted, two redirected, one carried),
   * everything but the first row being "past" relative to whichever deck
   * `currentDeckForProduct` names as current.
   */
  async function listDecksForProduct(productId: string): Promise<DemoDeck[]> {
    const rows = (await listDecksStmt.all(productId)) as DeckRow[];
    return rows.map(deckOf);
  }

  /**
   * Insert a fresh, empty deck: a kick-off's (AFK-1955), the only deck made
   * since the recurring sitting retired. Nothing is carried into it: a deck
   * before it was a recurring one, whose unanswered slides asked about work
   * the kick-off redraws from the goals (AFK-380 carried them from cadence to
   * cadence until then).
   */
  function createDeck(
    productId: string,
    assembly: { dueAt?: string | null; sessionId?: string | null } = {},
  ): Promise<DemoDeck> {
    return db.transaction(async () => {
      const id = randomUUID();
      await db.prepare(
        "INSERT INTO demo_decks (id, product_id, due_at, assembly_session_id) VALUES (?, ?, ?, ?)",
      ).run(id, productId, assembly.dueAt ?? null, assembly.sessionId ?? null);
      return (await getDeck(id))!;
    })();
  }

  /** Every slide of a deck, in presentation order. */
  async function listSlidesForDeck(deckId: string): Promise<DemoSlide[]> {
    const rows = (await db
      .prepare("SELECT * FROM demo_slides WHERE deck_id = ? ORDER BY position")
      .all(deckId)) as SlideRow[];
    return slidesOf(rows);
  }

  /**
   * Every deck a product has held or assembled, newest first, each counted
   * as the past-decks record shows it (AFK-724): slides by outcome, and how
   * many were carried, in one grouped read rather than every deck's slides.
   */
  async function deckSummariesFor(productId: string): Promise<DeckSummary[]> {
    const rows = (await db
      .prepare(
        `SELECT d.id, d.held_at, d.created_at, s.outcome,
                COUNT(s.id) AS n, COUNT(s.carried_from_slide_id) AS carried
           FROM demo_decks d LEFT JOIN demo_slides s ON s.deck_id = d.id
          WHERE d.product_id = ?
          GROUP BY d.id, d.held_at, d.created_at, d.rowid, s.outcome
          ORDER BY d.created_at DESC, d.rowid DESC`,
      )
      .all(productId)) as {
      id: string;
      held_at: string | null;
      created_at: string;
      outcome: SlideOutcome | null;
      n: number | string;
      carried: number | string;
    }[];
    const out = new Map<string, DeckSummary>();
    for (const r of rows) {
      let deck = out.get(r.id);
      if (!deck) {
        deck = {
          id: r.id,
          heldAt: r.held_at,
          createdAt: r.created_at,
          slideCount: 0,
          counts: Object.fromEntries(SLIDE_OUTCOMES.map((o) => [o, 0])) as DeckSummary["counts"],
          carriedCount: 0,
        };
        out.set(r.id, deck);
      }
      deck.slideCount += Number(r.n);
      deck.carriedCount += Number(r.carried);
      if (r.outcome) deck.counts[r.outcome] += Number(r.n);
    }
    return [...out.values()];
  }

  /**
   * Append one slide to a deck, at the next position. `carriedFromSlideId`
   * is `createDeck`'s own — set only when this slide is a carried copy, in
   * which case its origin's still (if any) is duplicated onto it too, so
   * the origin keeps its own asset row rather than losing it to a moved FK.
   * Not a still slide's (AFK-537): its picture is retaken on the new deck's
   * build, as a journey's clip is re-recorded, and `finish_assembly` refuses
   * until it is.
   */
  function addSlide(
    deckId: string,
    input: {
      kind: SlideKind;
      title: string;
      line: string;
      canvasUrl?: string | null;
      /** The design it shows, pinned (AFK-848). */
      design?: DesignPin | null;
      steps?: string[] | null;
      points?: string[] | null;
      carriedFromSlideId?: string | null;
      /** An amendment slide's amendment (AFK-526): `handAmendments`' own, and a carried copy's. */
      amendmentId?: string | null;
      /** A question slide's deferred question (AFK-528): a past deck's record since AFK-1905, which put no more on a deck. */
      questionId?: string | null;
      /** A roadmap slide's journeys (AFK-12525), none where empty. */
      journeys?: SlideJourney[] | null;
      /** The product manager session adding it (AFK-12525), whose journeys a person's yes adds. */
      sessionId?: string | null;
    },
  ): Promise<DemoSlide> {
    // A roadmap slide's journeys and the session adding it (AFK-12525), worked out before the transaction.
    const journeys = input.journeys?.length ? JSON.stringify(input.journeys) : null;
    const sessionId = input.sessionId ?? null;
    return db.transaction(async function insertSlide() {
      const id = randomUUID();
      const { n: position } = (await nextPositionStmt.get(deckId)) as { n: number };
      await insertSlideStmt.run(
        id,
        deckId,
        position,
        input.kind,
        input.title,
        input.line,
        input.canvasUrl ?? null,
        input.design?.id ?? null,
        input.design?.version ?? null,
        input.design?.board ?? null,
        input.steps ? JSON.stringify(input.steps) : null,
        input.points && input.points.length > 0 ? JSON.stringify(input.points) : null,
        input.carriedFromSlideId ?? null,
        input.amendmentId ?? null,
        input.questionId ?? null,
        journeys,
        sessionId,
      );
      if (input.carriedFromSlideId && input.kind !== "still") {
        const assets = (await assetsForSlideStmt.all(input.carriedFromSlideId)) as {
          name: string;
          media_type: string;
          size: number;
          bytes: Buffer;
        }[];
        for (const a of assets) {
          await insertAssetStmt.run(randomUUID(), id, a.name, a.media_type, a.size, a.bytes);
        }
      }
      return (await getSlide(id))!;
    })();
  }

  /**
   * Put the user on a slide of the sitting (AFK-521, adr/0051): the stage's
   * own arrows and slide strip write the deck's `current_slide_id`, which is
   * the user's place — Rejoin returns to it, and the demo cue clears on it.
   * There is no presenter, so forward is uncapped.
   *
   * Leaving a `note` slide still unanswered records it `noted` (AFK-379,
   * AFK-371's correction on it): a note has nothing to accept or reject, so
   * moving past it is the only answer it ever gets, and without this a note
   * left unanswered would carry forward into every future deck, forever.
   * Returns the note noted, if any, so the caller can tell the product
   * manager. Refused on a slide held over for the next deck, which is not
   * part of this sitting, and on one not on this deck.
   */
  function placeInSitting(deckId: string, slideId: string): Promise<{ deck: DemoDeck; noted: DemoSlide | null }> {
    return db.transaction(async () => {
      const slide = await getSlide(slideId);
      if (!slide || slide.deckId !== deckId) {
        throw new Error(`no slide ${slideId} on this deck`);
      }
      if (slide.outcome === "waiting") {
        throw new Error("this slide is held over for the next deck — it is not part of this sitting");
      }
      const deck = (await getDeck(deckId))!;
      let noted: DemoSlide | null = null;
      if (deck.currentSlideId && deck.currentSlideId !== slideId) {
        const leaving = await getSlide(deck.currentSlideId);
        if (leaving?.kind === "note" && leaving.outcome === null) {
          noted = await answerSlide(leaving.id, "noted", null);
        }
      }
      await placeStmt.run(slideId, deckId);
      return { deck: (await getDeck(deckId))!, noted };
    })();
  }

  /**
   * Record which product manager session has been told this sitting is on
   * (AFK-521): `presenting_session_id`, written on the first input it is
   * handed. An input reaching any other session carries the sitting's rules
   * and every answer so far ahead of it (`sitting.ts`), so the mark is what
   * keeps a restart, a revive or a session woken for something else from
   * missing them.
   */
  async function markSittingBriefed(deckId: string, sessionId: string): Promise<void> {
    await briefedStmt.run(sessionId, deckId);
  }

  /**
   * Stamp the user's first reaching the end of the deck (AFK-521) — Finish,
   * or answering its last slide (AFK-541): true the first time, so "the user
   * has reached the end" — and the closing work it starts — reaches the
   * product manager once, however often the user steps back and finishes
   * again.
   */
  async function reachSittingEnd(deckId: string): Promise<boolean> {
    return (await endReachedStmt.run(deckId)).changes > 0;
  }

  /**
   * `ask_about_slide`'s store half (AFK-521): mark that the product manager
   * asked the user about this slide in the conversation, or, `settled`,
   * clear it. The stage shows the bar and the chip dot while it stands.
   * Holding the deck clears every mark standing then (`holdDeck`), but a
   * held deck that is still current takes a new one: a wordless Reject on
   * its last open slide holds it before the question is asked.
   */
  async function markSlideAsked(deckId: string, slideId: string, settled: boolean): Promise<DemoSlide> {
    const slide = await getSlide(slideId);
    if (!slide || slide.deckId !== deckId) {
      throw new Error(`no slide ${slideId} on this deck`);
    }
    await askedStmt.run(settled ? null : new Date().toISOString(), slideId);
    return (await getSlide(slideId))!;
  }

  /** Stamp a deck held, clearing the follow-up marks standing on it (AFK-521). */
  function holdDeck(deckId: string): Promise<void> {
    return db.transaction(async () => {
      if ((await holdDeckStmt.run(deckId)).changes > 0) await clearAskedStmt.run(deckId);
    })();
  }

  /**
   * Correct a slide already written — `edit_slide`'s store half (AFK-411),
   * for a slip found after the fact, like an opening slide that counted five
   * journeys when there were six. Only the fields given change; `steps` of
   * `[]` clears them. Refused on a slide not on this deck — a past deck is
   * the record, and an unanswered slide from one lives on as its carried
   * copy, which is the one to fix — and on a slide the user answered, since
   * that answer was given to what it said then. `noted` is not the user
   * answering but the user moving past a note (`placeInSitting`), and the
   * count on an opening note is usually noticed after moving on, so a noted
   * note stays correctable — the same line `holdCurrentDeckIfAttended` draws
   * for attendance. No refusal while the deck is
   * being assembled: editing is not answering, and assembly is where the
   * slip is cheapest to fix.
   *
   * The stage redraws on the write, like any other (adr/0032).
   */
  function editSlide(
    deckId: string,
    slideId: string,
    patch: { title?: string; line?: string; canvasUrl?: string; design?: DesignPin; steps?: string[]; points?: string[] },
  ): Promise<DemoSlide> {
    return db.transaction(async () => {
      const slide = await getSlide(slideId);
      if (!slide || slide.deckId !== deckId) {
        throw new Error(`no slide ${slideId} on this deck`);
      }
      if (slide.outcome === "withdrawn") {
        throw new Error("this slide was withdrawn — its record stands as it was taken off");
      }
      if (slide.outcome !== null && slide.outcome !== "noted" && slide.outcome !== "waiting") {
        throw new Error(`the user already answered this slide (${slide.outcome}) — its record stands as it was shown`);
      }
      const steps = patch.steps === undefined ? slide.steps : patch.steps.length > 0 ? patch.steps : null;
      const points = patch.points === undefined ? slide.points : patch.points.length > 0 ? patch.points : null;
      await db.transaction(async () => {
        await editSlideStmt.run(
          patch.title ?? slide.title,
          patch.line ?? slide.line,
          patch.canvasUrl ?? slide.canvasUrl,
          (patch.design ?? slide.design)?.id ?? null,
          (patch.design ?? slide.design)?.version ?? null,
          (patch.design ?? slide.design)?.board ?? null,
          steps ? JSON.stringify(steps) : null,
          points ? JSON.stringify(points) : null,
          slideId,
        );
      })();
      return (await getSlide(slideId))!;
    })();
  }

  /**
   * Write a slide's outcome as it is answered — shared by `record_demo_outcome`
   * and, later, the stage's own controls. Concludes the sitting (AFK-380):
   * once this was the deck's last unanswered slide, its `held_at` is
   * stamped — the other of the two "a sitting was held" triggers, beside
   * `holdCurrentDeck`.
   */
  function answerSlide(slideId: string, outcome: SlideOutcome, note: string | null, by: Actor | null = null): Promise<DemoSlide> {
    return db.transaction(async () => {
      const slide = await getSlide(slideId);
      if (!slide) throw new Error(`no slide ${slideId}`);
      await answerSlideStmt.run(outcome, note, by?.id ?? null, by?.name ?? null, slideId);
      const { n: remaining } = (await unansweredCountStmt.get(slide.deckId)) as { n: number };
      if (remaining === 0) await holdDeck(slide.deckId);
      return (await getSlide(slideId))!;
    })();
  }

  /**
   * The stage's answer (AFK-654): `answerSlide`, written only where the
   * slide has no outcome yet, in one conditional statement. Null, with
   * nothing written, where it already has one — the product manager's
   * `record_demo_outcome` or a second press got there first — so an
   * amendment accepted is never overwritten by a reject, nor settled twice.
   * `also` runs in the same transaction once the answer is written, so what
   * a yes adds (a roadmap slide's journeys, AFK-12525) is written with it or
   * not at all.
   */
  function answerOpenSlide(
    slideId: string,
    outcome: SlideOutcome,
    note: string | null,
    by: Actor | null = null,
    also?: (answered: DemoSlide) => Promise<void>,
  ): Promise<DemoSlide | null> {
    return db.transaction(async () => {
      const slide = await getSlide(slideId);
      if (!slide) throw new Error(`no slide ${slideId}`);
      if ((await answerOpenSlideStmt.run(outcome, note, by?.id ?? null, by?.name ?? null, slideId)).changes === 0) return null;
      const { n: remaining } = (await unansweredCountStmt.get(slide.deckId)) as { n: number };
      if (remaining === 0) await holdDeck(slide.deckId);
      const answered = (await getSlide(slideId))!;
      await also?.(answered);
      return also ? (await getSlide(slideId))! : answered;
    })();
  }

  /**
   * Take a slide off this deck because it no longer asks anything —
   * `withdraw_slide`'s store half (AFK-467): an ask since settled, a
   * superseded roadmap, a journey that failed live, a slide the user says to
   * skip. Writes `withdrawn` with the reason as its note, so the stage and
   * the record say why. Refused on a slide not on this deck and on one
   * already settled — answered, noted or withdrawn — whose record stands.
   *
   * A withdrawn slide is settled, so where it was the last unanswered one
   * the sitting has concluded the way `answerSlide`'s does — but only where
   * the user sat it (`deckAttended`): withdrawing is the presenter's act,
   * and an assembly clearing carried slides off a deck nobody has seen yet
   * must not hold it.
   */
  function withdrawSlide(deckId: string, slideId: string, reason: string): Promise<DemoSlide> {
    return db.transaction(async () => {
      const slide = await getSlide(slideId);
      if (!slide || slide.deckId !== deckId) {
        throw new Error(`no slide ${slideId} on this deck`);
      }
      if (slide.outcome !== null) {
        throw new Error(`this slide is already settled (${slide.outcome}) — its record stands`);
      }
      await answerSlideStmt.run("withdrawn", reason, null, null, slideId);
      const { n: remaining } = (await unansweredCountStmt.get(deckId)) as { n: number };
      if (remaining === 0 && (await deckAttended(deckId))) await holdDeck(deckId);
      return (await getSlide(slideId))!;
    })();
  }

  /**
   * Set a deck's presentation order — `order_deck`'s store half (AFK-467).
   * `slideIds` is every slide on the deck, each once, in the order the
   * stage walks them; anything missing, extra or repeated is refused by
   * name, so the order is a deliberate whole and a slide added late cannot
   * sit wherever it fell. Refused on a held deck, which is the record.
   *
   * Two steps, because `(deck_id, position)` is unique: every slide moves
   * to a negative position first, then to its place, in one transaction so
   * no reader sees the deck half-ordered.
   */
  function orderDeck(deckId: string, slideIds: string[]): Promise<DemoSlide[]> {
    return db.transaction(async () => {
      const deck = await getDeck(deckId);
      if (!deck) throw new Error(`no deck ${deckId}`);
      if (deck.heldAt) throw new Error("this deck has been held, and its order is the record of what that sitting was shown");
      const onDeck = (await listSlidesForDeck(deckId)).map((s) => s.id);
      const given = new Set(slideIds);
      const repeated = slideIds.filter((id, i) => slideIds.indexOf(id) !== i);
      const extra = slideIds.filter((id) => !onDeck.includes(id));
      const missing = onDeck.filter((id) => !given.has(id));
      const faults = [
        repeated.length > 0 && `given more than once: ${[...new Set(repeated)].join(", ")}`,
        extra.length > 0 && `not on this deck: ${extra.join(", ")}`,
        missing.length > 0 && `missing: ${missing.join(", ")}`,
      ].filter(Boolean);
      if (faults.length > 0) {
        throw new Error(`order_deck takes every slide on this deck exactly once — ${faults.join("; ")}`);
      }
      await setPositionsStmt.run({ sign: -1, ids: JSON.stringify(slideIds) });
      await setPositionsStmt.run({ sign: 1, ids: JSON.stringify(slideIds) });
      return listSlidesForDeck(deckId);
    })();
  }

  /**
   * Stamp a product's current deck as held, if it is not already — the
   * "ended by hand" half of concluding a sitting (AFK-380), called from
   * `session-manager.ts`'s `endByHand` when the session ending is a
   * product manager's. A no-op where the product has no current deck, or
   * where it is already held: idempotent, since ending an already-ended
   * session is not an error.
   */
  async function holdCurrentDeck(productId: string): Promise<void> {
    const deck = await currentDeckForProduct(productId);
    if (deck) await holdDeck(deck.id);
  }

  /**
   * Whether *any* deck on this product has ever been held — the first-sitting
   * guard's own read (AFK-380). Never the current deck alone: a fresh deck's
   * `held_at` starts null every cadence, so that reading would re-freeze
   * readying at the start of each one rather than gating only the first.
   */
  async function hasHeldDeck(productId: string): Promise<boolean> {
    return (await hasHeldDeckStmt.get(productId)) !== undefined;
  }

  /**
   * The most recent deck this product assembled before `excludingDeckId`
   * that actually has a slide on it — assembly's own cutoff for "since the
   * last demo" (AFK-378). Reaches past a deck an earlier assembly left
   * empty (a session that died before adding anything), since there is
   * nothing on it to cut off against and skipping it would otherwise drop
   * that whole window from what the user ever sees. Null for a product's
   * first assembly with anything to show.
   *
   * Deliberately the previous *assembled* deck, not the last *held* sitting:
   * `createDeck`'s own carry-forward already copies an earlier deck's
   * unanswered slides onto the fresh one, so a cutoff at the last held
   * sitting would have assembly re-derive what a carried slide already
   * shows. `created_at` stands in for "when that cadence happened" — nothing
   * writes `assembled_at` yet.
   */
  async function previousAssembledDeck(productId: string, excludingDeckId: string): Promise<DemoDeck | null> {
    const row = (await previousAssembledDeckStmt.get(productId, excludingDeckId)) as DeckRow | undefined;
    return row ? deckOf(row) : null;
  }

  const unsettledForSessionStmt = db.prepare(
    `SELECT * FROM demo_decks
      WHERE assembly_session_id = ? AND assembled_at IS NULL AND assembly_failed_at IS NULL
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const awaitingCompactStmt = db.prepare(
    `SELECT * FROM demo_decks
      WHERE assembly_session_id = ? AND assembled_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM session_events
          WHERE session_id = ? AND type = 'assembly_compacted' AND payload #>> '{deck}' = demo_decks.id)
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  // What a deck has to present: a slide held over for the next deck
  // (AFK-458) is on its record but not in its sitting.
  const slideCountStmt = db.prepare(
    "SELECT COUNT(*) AS n FROM demo_slides WHERE deck_id = ? AND outcome IS DISTINCT FROM 'waiting'",
  );
  const assembledStmt = db.prepare(
    `UPDATE demo_decks SET assembled_at = statement_timestamp()
      WHERE id = ? AND assembled_at IS NULL AND assembly_failed_at IS NULL`,
  );
  const failedStmt = db.prepare(
    `UPDATE demo_decks SET assembly_failed_at = statement_timestamp(), assembly_failed_reason = ?
      WHERE id = ? AND assembled_at IS NULL AND assembly_failed_at IS NULL`,
  );
  // One statement, so a person's message waits its turn behind no other
  // transaction (AFK-8224). The pick is the newest unsettled deck, read once;
  // the settled and joined tests sit on the row updated, which Postgres reads
  // again once a settle holding it commits, so a settled deck is never stamped.
  const joinedStmt = db.prepare(
    `UPDATE demo_decks SET joined_at = statement_timestamp()
      WHERE id = (SELECT id FROM demo_decks
                   WHERE assembly_session_id = ? AND assembled_at IS NULL AND assembly_failed_at IS NULL
                   ORDER BY created_at DESC, rowid DESC LIMIT 1)
        AND joined_at IS NULL AND assembled_at IS NULL AND assembly_failed_at IS NULL
      RETURNING *`,
  );
  // A failing write for a deck nobody has stepped into: a join that lands
  // between the caller's read and this write keeps the deck unsettled, as
  // the transaction lock once kept it (AFK-8224).
  const failedUnjoinedStmt = db.prepare(
    `UPDATE demo_decks SET assembly_failed_at = statement_timestamp(), assembly_failed_reason = ?
      WHERE id = ? AND assembled_at IS NULL AND assembly_failed_at IS NULL AND joined_at IS NULL`,
  );
  const announcedStmt = db.prepare(
    "UPDATE demo_decks SET announced_at = statement_timestamp() WHERE id = ? AND announced_at IS NULL",
  );
  const attendedStmt = db.prepare(
    `SELECT 1 FROM demo_slides WHERE deck_id = ? AND ${ATTENDED_OUTCOME} LIMIT 1`,
  );
  const roadmapReachedStmt = db.prepare(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM demo_decks
      WHERE product_id = ? AND (held_at IS NOT NULL
        OR (end_reached_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM demo_slides WHERE deck_id = demo_decks.id AND ${ATTENDED_OUTCOME}))))
      OR EXISTS (SELECT 1 FROM place_nexts WHERE product_id = ? AND state = 'placed')`,
  );
  const hasSatDeckStmt = db.prepare(
    `SELECT 1 FROM demo_decks
      WHERE product_id = ? AND (held_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM demo_slides WHERE deck_id = demo_decks.id AND ${ATTENDED_OUTCOME}))
      LIMIT 1`,
  );
  const lastUserAnswerStmt = db.prepare(
    `SELECT GREATEST(
       (SELECT MAX(s.answered_at) FROM demo_slides s JOIN demo_decks d ON d.id = s.deck_id
         WHERE d.product_id = ? AND s.outcome IN ('accepted', 'rejected', 'redirected')),
       (SELECT MAX(v.answered_at) FROM proposal_versions v JOIN proposals p ON p.id = v.proposal_id
         WHERE p.product_id = ?),
       (SELECT MAX(p.settled_at) FROM proposals p
         WHERE p.product_id = ? AND (p.settled_by_person_id IS NOT NULL OR p.settled_by_person_name IS NOT NULL)),
       (SELECT MAX(m.created_at) FROM proposal_messages m JOIN proposals p ON p.id = m.proposal_id
         WHERE p.product_id = ? AND m.from_kind = 'person'),
       (SELECT MAX(n.settled_at) FROM place_nexts n WHERE n.product_id = ? AND n.state = 'placed'),
       (SELECT MAX((r.value ->> 'at')::timestamptz) FROM place_nexts n, jsonb_array_elements(n.redirects::jsonb) r
         WHERE n.product_id = ?),
       -- From the product manager's own sessions (idx_sessions_attach), then
       -- their questions by session (idx_deferred_questions_session): never
       -- the product's whole question history, which every Do adds to.
       (SELECT MAX(q.answered_at) FROM sessions x JOIN deferred_questions q ON q.session_id = x.id
         WHERE x.altitude = 'product' AND x.attach_id = ? AND x.mode = 'product_manager')
     ) AS at`,
  );
  /**
   * Why a preparation that rested short of finished failed, in plain words
   * (AFK-445): the Demo card shows it after "Couldn't be prepared", and the
   * push prints it, so it names the product manager and never the assembly.
   */
  function stoppedShortReason(verdict: string): string {
    if (verdict === "needs_you") return "the product manager stopped to ask something, and nobody was there to answer";
    if (verdict === "stalled") return "the product manager got stuck and stopped";
    return "the product manager stopped before the deck was ready";
  }

  /**
   * Settle the assembly this session is building, on its rest (AFK-382):
   * assembled where the rest was classified `finished` and the deck has a
   * slide, failed otherwise — a rest classified `needs_you` or `stalled` on
   * a half-built deck must not be pushed as ready, and nor may a finished
   * one that added nothing. Only the first settling rest counts: once
   * settled, later rests (the sitting's own) find nothing here to settle.
   * Null where this session is assembling nothing.
   *
   * A `waiting` rest settles nothing (AFK-391): it is the verdict a session
   * gets while a background task of its own will wake it — a headless
   * rehearsal, say — so the assembly is still working, and failing it there
   * would leave the deck failed with the slides it goes on to add. The
   * deck stays unsettled and the next rest decides.
   */
  async function settleAssemblyOnRest(sessionId: string, verdict: string): Promise<DemoDeck | null> {
    if (verdict === "waiting") return null;
    return db.transaction(async () => {
      const row = (await unsettledForSessionStmt.get(sessionId)) as DeckRow | undefined;
      if (!row) return null;
      // A preparation the user has stepped into is attended (AFK-448): a rest
      // asking them something, or stuck in front of them, is a turn in a
      // conversation they are having, not an assembly that stopped short.
      // Only `finished` settles it on a rest; the sweep's quiet grace and the
      // session ending settle it otherwise.
      if (row.joined_at && verdict !== "finished") return null;
      const { n } = (await slideCountStmt.get(row.id)) as { n: number };
      if (verdict === "finished" && n > 0) await assembledStmt.run(row.id);
      else if (verdict === "finished") await failedStmt.run("the product manager finished without adding a slide", row.id);
      // A join takes no lock (AFK-8224), so one can land after the read above:
      // the deck it stamped stays unsettled, and this rest settles nothing.
      else if ((await failedUnjoinedStmt.run(stoppedShortReason(verdict), row.id)).changes === 0) return null;
      return getDeck(row.id);
    })();
  }

  /**
   * Settle the assembly this session is building as assembled, on its own
   * word (AFK-482): the product manager's `finish_assembly`, called once the
   * deck is built and ordered. Whether a deck is ready is a fact the
   * assembler knows, so it is not left to the rest classifier, whose rubric
   * reads a sign-off listing asks for the sitting as `needs_you` — which is
   * how a client product's finished 1 Oct deck failed. Joined or not, the
   * deck settles the same. Refused, settling nothing, where this session
   * has no unsettled deck or the deck has no presentable slide; the rest
   * and the sweep still settle a deck the tool never reaches. It refused a
   * journey with no clip (AFK-519) and a still with no picture (AFK-537)
   * until AFK-1853 stopped decks rehearsing either, so a deck open when that
   * installed still finishes.
   */
  function finishAssembly(sessionId: string): Promise<DemoDeck> {
    return db.transaction(async () => {
      const row = (await unsettledForSessionStmt.get(sessionId)) as DeckRow | undefined;
      if (!row) throw new Error("this session is assembling no deck that is still unsettled");
      const { n } = (await slideCountStmt.get(row.id)) as { n: number };
      if (n === 0) throw new Error("this deck has no slide to present yet");
      await assembledStmt.run(row.id);
      return (await getDeck(row.id))!;
    })();
  }

  /**
   * The deck this session assembled that its product manager has not yet been
   * compacted for (AFK-482): settled assembled by `finish_assembly`, whose
   * `/compact` waits for the sign-off's rest rather than queueing mid-turn,
   * where its verdict would land while compacting and be dropped. Read off
   * the session's own `assembly_compacted` event, so it compacts once per
   * deck however many rests follow. Null where there is none.
   */
  async function assembledAwaitingCompact(sessionId: string): Promise<DemoDeck | null> {
    const row = (await awaitingCompactStmt.get(sessionId, sessionId)) as DeckRow | undefined;
    return row ? deckOf(row) : null;
  }

  /**
   * Settle an assembly by what is on its deck, with no verdict to go on —
   * the sweep's, for a session left idle past its grace with no rest
   * verdict ever landing (AFK-391): assembled if it has a slide, failed if
   * it has none. No-op once settled.
   */
  function settleAssemblyBySlides(deckId: string): Promise<DemoDeck | null> {
    return db.transaction(async () => {
      const { n } = (await slideCountStmt.get(deckId)) as { n: number };
      if (n > 0) await assembledStmt.run(deckId);
      else await failedStmt.run("the product manager went quiet without adding a slide", deckId);
      return getDeck(deckId);
    })();
  }

  /**
   * The user stepped into the preparation this session is building
   * (AFK-448) — messaged or interrupted it. Stamps the unsettled deck it is
   * assembling as joined and returns it, only the first time: null where
   * this session is assembling nothing, or the deck was already joined, so
   * the caller posts its join line once. One statement and no transaction
   * (AFK-8224): every message a person sends passes here.
   */
  async function joinAssembly(sessionId: string): Promise<DemoDeck | null> {
    const row = (await joinedStmt.get(sessionId)) as DeckRow | undefined;
    return row ? deckOf(row) : null;
  }

  /**
   * Fail an assembly that has not settled and nobody has joined — the
   * sweep's, for a session gone before it rested (AFK-382), and an ended
   * session's. No-op once settled, or once joined: both callers read the
   * deck unjoined first, and a join since leaves it to the sweep, which
   * settles a joined deck by its slides (AFK-8224).
   */
  async function failAssembly(deckId: string, reason: string): Promise<DemoDeck | null> {
    await failedUnjoinedStmt.run(reason, deckId);
    return getDeck(deckId);
  }

  /** The product's demo cue for the chrome (AFK-446): its current deck read by `demoCue`. */
  async function demoCueForProduct(productId: string): Promise<DemoCue | null> {
    const deck = await currentDeckForProduct(productId);
    if (!deck) return null;
    const { n } = (await slideCountStmt.get(deck.id)) as { n: number };
    return demoCue(deck, n);
  }

  /**
   * `demoCueForProduct` for many products in one statement (AFK-721): each
   * product's current deck, with its slide count, through a LATERAL seek.
   * A product with no cue is absent.
   */
  async function demoCuesFor(productIds: string[]): Promise<Map<string, DemoCue>> {
    const out = new Map<string, DemoCue>();
    if (productIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT d.*,
                (SELECT COUNT(*) FROM demo_slides s WHERE s.deck_id = d.id AND s.outcome IS DISTINCT FROM 'waiting') AS slide_count
           FROM json_array_elements_text(?::json) AS ids(value)
           CROSS JOIN LATERAL (
             SELECT * FROM demo_decks WHERE product_id = ids.value ORDER BY created_at DESC, rowid DESC LIMIT 1
           ) d`,
      )
      .all(JSON.stringify([...new Set(productIds)]))) as (DeckRow & { slide_count: number })[];
    for (const row of rows) {
      const cue = demoCue(deckOf(row), row.slide_count);
      if (cue) out.set(row.product_id, cue);
    }
    return out;
  }

  /** Stamp that a deck's push went out; false where it already had (AFK-382). */
  async function markDeckAnnounced(deckId: string): Promise<boolean> {
    return (await announcedStmt.run(deckId)).changes > 0;
  }

  /**
   * Hold a product's current deck as a replacement ends its session, but
   * only where the sitting was attended (AFK-382, AFK-371's answer): a slide
   * answered accepted, rejected or redirected means the user was there, so
   * the sitting counts as held and the first-sitting gate opens. A deck
   * only noted, or not answered at all, stays unheld — a demo nobody
   * attended, which the next assembly catches up on.
   */
  function holdCurrentDeckIfAttended(productId: string): Promise<void> {
    return db.transaction(async () => {
      const deck = await currentDeckForProduct(productId);
      if (deck && (await deckAttended(deck.id))) await holdDeck(deck.id);
    })();
  }

  /**
   * Whether the user sat this deck: a slide on it answered accepted,
   * rejected or redirected (AFK-382). A note's `noted` is not attendance —
   * passing a note is the presenter's act. The one reading of "attended",
   * shared by `holdCurrentDeckIfAttended` and `assemblyTaskFor` (AFK-473),
   * which must agree: an attended sitting left open is held by the very wake
   * that asks whether it was missed.
   */
  async function deckAttended(deckId: string): Promise<boolean> {
    return (await attendedStmt.get(deckId)) !== undefined;
  }

  /**
   * Whether the user has ever sat a demo on this product: a deck held, or
   * one attended and not yet held (AFK-473). `hasHeldDeck`'s question asked
   * before the hold — `assemblyTaskFor` reads it before the wake whose
   * replacement holds an attended deck, so an attended first sitting left
   * open would otherwise be served its roadmap again.
   */
  async function hasSatDeck(productId: string): Promise<boolean> {
    return (await hasSatDeckStmt.get(productId)) !== undefined;
  }

  /**
   * Whether the roadmap has reached the user on this product — what
   * `place_epic`'s first-sitting gate asks (AFK-380, AFK-532): a deck held,
   * or one the user has reached the end of (`end_reached_at`, AFK-521) and
   * attended. The self-serve sitting stamps the end while slides can still be
   * open, so the hold alone came too late for the closing work's readying.
   * Any deck, never the current one alone, for `hasHeldDeck`'s reason: once
   * true, it stays true. Since AFK-1952, a What to place next a person
   * placed from counts too: it showed them the Roadmap as drawn.
   */
  async function roadmapReachedUser(productId: string): Promise<boolean> {
    return (await roadmapReachedStmt.get(productId, productId)) !== undefined;
  }

  const insertFeedbackStmt = db.prepare("INSERT INTO demo_deck_feedback (id, deck_id, line) VALUES (?, ?, ?)");
  const feedbackForDeckStmt = db.prepare(
    "SELECT * FROM demo_deck_feedback WHERE deck_id = ? ORDER BY created_at, rowid",
  );

  /**
   * Record a line the user gave about the demo itself rather than any slide
   * (AFK-410) — the stage's feedback control's store half. Several per
   * sitting, in the order given.
   */
  async function addDeckFeedback(deckId: string, line: string): Promise<DeckFeedback> {
    const id = randomUUID();
    await insertFeedbackStmt.run(id, deckId, line);
    return (await listDeckFeedback(deckId)).find((f) => f.id === id)!;
  }

  /** Every feedback line on a deck, oldest first (AFK-410). */
  async function listDeckFeedback(deckId: string): Promise<DeckFeedback[]> {
    const rows = (await feedbackForDeckStmt.all(deckId)) as { id: string; deck_id: string; line: string; created_at: string }[];
    return rows.map((r) => ({ id: r.id, deckId: r.deck_id, line: r.line, createdAt: r.created_at }));
  }

  /**
   * When the user last answered this product's product manager (AFK-381,
   * AFK-1955): the latest of a slide they answered on any deck (accepted,
   * rejected or redirected), a press on one of its Inbox items (a proposal
   * answered or settled, a message in its box, What to place next placed or
   * redirected), and an answer to one of its stored questions. The place's
   * *Since you last answered* cuts here, not at `held_at`, because a deck
   * replaced part-answered is stamped held at the replacement, later than
   * anyone actually sat; and `noted` is only the presenter advancing, no
   * evidence anyone was there. Null where the user has never answered it.
   */
  async function lastUserAnswerAt(productId: string): Promise<string | null> {
    const row = (await lastUserAnswerStmt.get(productId, productId, productId, productId, productId, productId, productId)) as { at: string | null };
    return row.at;
  }

  /**
   * Record a journey slide's clip (AFK-518), written once the file is in
   * place: `attach_recording`'s store half until AFK-1853 stopped decks
   * recording, and now what the clip route's and the retention sweep's tests
   * write, since past decks still hold clips. Replaces whatever clip the slide had,
   * and clears a deletion stamp with it. Refused on a slide that is not a
   * journey, one not on this deck, and a held deck — a held deck is the
   * record of what its sitting was shown.
   */
  function recordSlideClip(
    deckId: string,
    slideId: string,
    clip: { file: string; durationMs: number; marks: ClipMark[] },
  ): Promise<DemoSlide> {
    return db.transaction(async () => {
      await assertClipTarget(deckId, slideId);
      await recordClipStmt.run(clip.file, Math.round(clip.durationMs), JSON.stringify(clip.marks), slideId);
      return (await getSlide(slideId))!;
    })();
  }

  /**
   * Whether a clip may be attached to this slide now (AFK-518), thrown as a
   * sentence: `recordSlideClip`'s guard.
   */
  async function assertClipTarget(deckId: string, slideId: string): Promise<DemoSlide> {
    const deck = await getDeck(deckId);
    if (!deck) throw new Error(`no deck ${deckId}`);
    const slide = await getSlide(slideId);
    if (!slide || slide.deckId !== deckId) throw new Error(`no slide ${slideId} on this deck`);
    if (slide.kind !== "journey") {
      throw new Error(`slide ${slideId} is a ${slide.kind} slide, not a journey — only a journey is recorded`);
    }
    if (deck.heldAt) {
      throw new Error("this deck has been held, and its clips are the record of what that sitting was shown");
    }
    return slide;
  }

  /** The clip file a slide names, and its deck, while it is kept — the Range route's read. */
  async function slideClipFile(slideId: string): Promise<{ deckId: string; file: string } | null> {
    const row = (await getSlideStmt.get(slideId)) as SlideRow | undefined;
    if (!row?.clip_file || row.clip_deleted_at) return null;
    return { deckId: row.deck_id, file: row.clip_file };
  }

  /** Every kept clip whose retention ran out before `cutoff` (ISO) — the retention sweep's read. */
  async function clipsDueForRetention(cutoff: string): Promise<{ slideId: string; deckId: string; file: string }[]> {
    const rows = (await clipsDueStmt.all({ cutoff })) as { slide_id: string; deck_id: string; clip_file: string }[];
    return rows.map((r) => ({ slideId: r.slide_id, deckId: r.deck_id, file: r.clip_file }));
  }

  /** Stamp a slide's clip deleted: its file is gone, its length and marks stay. */
  async function markClipDeleted(slideId: string): Promise<void> {
    await clipDeletedStmt.run(slideId);
  }

  return {
    demoCuesFor,
    recordSlideClip,
    slideClipFile,
    clipsDueForRetention,
    markClipDeleted,
    lastUserAnswerAt,
    getDeck,
    getSlide,
    currentDeckForProduct,
    listDecksForProduct,
    createDeck,
    listSlidesForDeck,
    deckSummariesFor,
    addSlide,
    placeInSitting,
    markSittingBriefed,
    reachSittingEnd,
    markSlideAsked,
    editSlide,
    answerSlide,
    answerOpenSlide,
    withdrawSlide,
    orderDeck,
    holdCurrentDeck,
    hasHeldDeck,
    previousAssembledDeck,
    settleAssemblyOnRest,
    finishAssembly,
    assembledAwaitingCompact,
    settleAssemblyBySlides,
    joinAssembly,
    failAssembly,
    markDeckAnnounced,
    demoCueForProduct,
    holdCurrentDeckIfAttended,
    deckAttended,
    hasSatDeck,
    roadmapReachedUser,
    addDeckFeedback,
    listDeckFeedback,
  };
}

export type Decks = ReturnType<typeof makeDecks>;
