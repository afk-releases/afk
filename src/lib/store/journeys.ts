import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { JOURNEY_STATES, journeyRoles as roles, journeyTitle as title, journeyWhy as why, recordingFixLine, type Journey, type JourneyState } from "../domain/journeys";
import type { Identity } from "./identity";
import { normalizeRef } from "../refs";
import type { Products } from "./products";

/** An open fix todo of the journey recorder's (AFK-7101), as its keeper reads it. */
export interface FixTodoRow {
  id: string;
  ref: string;
  body: string;
  criteria: string | null;
  createdAt: string;
}

interface FixRow {
  id: string;
  ref: string;
  body: string;
  acceptance: string | null;
  created_at: string | Date;
}

const toFixTodo = (r: FixRow): FixTodoRow => ({ id: r.id, ref: r.ref, body: r.body, criteria: r.acceptance, createdAt: iso(r.created_at) });

interface JourneyRow {
  id: string;
  ref: string;
  product_id: string;
  title: string;
  /** `to_json(roles)`'s text, which both drivers hand back alike. */
  roles: string;
  why: string;
  state: string;
  creator_session_id: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

/**
 * Every column, `roles` as JSON text. A `text[]` comes back from postgres.js
 * as Postgres's own array literal, since the store fetches no types, and from
 * PGlite as an array: JSON text reads alike on both.
 */
const SELECT = `SELECT id, ref, product_id, title, to_json(roles)::text AS roles, why, state, creator_session_id, created_at, updated_at FROM journeys`;

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

/**
 * Journeys (AFK-1850, epic AFK-1847): what a person does end to end, each with
 * a ref from the counter todos share.
 *
 * What is written here is what the session that files work wrote — title,
 * roles, why — and who added it, and a person's Retire (AFK-1856), the one
 * write of `state` here: the landing that switches a journey's test on is
 * AFK-1852's. `journey_acceptances` is a person's alone, through the board's
 * own route (AFK-1862, `journey-answers.ts`), so this module only reads it.
 */
export function makeJourneys(db: PgDb, identity: Identity, products: Pick<Products, "getProduct">) {
  function toJourney(r: JourneyRow): Journey {
    return {
      id: r.id,
      ref: r.ref,
      productId: r.product_id,
      title: r.title,
      roles: JSON.parse(r.roles) as string[],
      why: r.why,
      state: (JOURNEY_STATES as readonly string[]).includes(r.state) ? (r.state as JourneyState) : "being_built",
      creatorSessionId: r.creator_session_id,
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    };
  }

  /** A journey by id or ref, case-insensitive on the ref. */
  async function getJourney(idOrRef: string): Promise<Journey | null> {
    return db.cached(["journeys"], `journey:${idOrRef}`, async () => {
      const row = (await db.prepare(`${SELECT} WHERE id = ? OR ref = ?`).get(idOrRef, normalizeRef(idOrRef))) as JourneyRow | undefined;
      return row ? toJourney(row) : null;
    });
  }

  /** Several journeys by ref, keyed by the ref as stored. A ref no journey carries is absent. */
  async function journeysByRefs(refs: string[]): Promise<Map<string, Journey>> {
    const unique = [...new Set(refs)];
    if (unique.length === 0) return new Map();
    const rows = (await db
      .prepare(`${SELECT} WHERE ref IN (SELECT upper(trim(value)) FROM json_array_elements_text(?::json) AS value)`)
      .all(JSON.stringify(unique))) as JourneyRow[];
    return new Map(rows.map((r) => [r.ref, toJourney(r)]));
  }

  /** A product's journeys, oldest first, which is the order their refs were minted in. */
  async function journeysOnProduct(productId: string): Promise<Journey[]> {
    const rows = (await db
      .prepare(`${SELECT} WHERE product_id = ? ORDER BY created_at, ref`)
      .all(productId)) as JourneyRow[];
    return rows.map(toJourney);
  }

  /** The products with a complete journey, whose Journeys pages read git: what the read ahead reads (AFK-14385). */
  async function productsWithCompleteJourneys(): Promise<string[]> {
    const rows = (await db.prepare("SELECT DISTINCT product_id FROM journeys WHERE state = 'complete' ORDER BY product_id").all()) as { product_id: string }[];
    return rows.map((r) => r.product_id);
  }

  /** Add a journey on a product, minting its ref. It starts being built: its test is not on yet. */
  // Roles go as JSON and are unpacked in SQL: the Postgres driver sends a
  // JS array as a comma-joined string, which `text[]` refuses, where PGlite
  // takes the array itself.
  async function addJourney(input: {
    productId: string;
    title: string;
    roles: string[];
    why: string;
    creatorSessionId?: string | null;
  }): Promise<Journey> {
    const fields = { title: title(input.title), roles: roles(input.roles), why: why(input.why) };
    if (!(await products.getProduct(input.productId))) throw new Error(`no product ${input.productId}`);
    const id = randomUUID();
    const ref = await identity.allocateRef((await identity.prefixAt({ productId: input.productId })).prefix);
    await db.prepare(
      `INSERT INTO journeys (id, ref, product_id, title, roles, why, creator_session_id)
       VALUES (?, ?, ?, ?, ARRAY(SELECT json_array_elements_text(?::json)), ?, ?)`,
    ).run(id, ref, input.productId, fields.title, JSON.stringify(fields.roles), fields.why, input.creatorSessionId ?? null);
    return (await getJourney(id))!;
  }

  /**
   * Write a journey's title, roles and/or why. A field left undefined stays.
   * Nothing else about a journey is written here: not its state, and never
   * an acceptance. `updated_at` moves only where something differs.
   */
  async function updateJourney(
    idOrRef: string,
    patch: { title?: string; roles?: string[]; why?: string },
  ): Promise<Journey | null> {
    return db.transaction(async () => {
      const before = await getJourney(idOrRef);
      if (!before) return null;
      const next = {
        title: patch.title === undefined ? before.title : title(patch.title),
        roles: patch.roles === undefined ? before.roles : roles(patch.roles),
        why: patch.why === undefined ? before.why : why(patch.why),
      };
      if (next.title === before.title && next.why === before.why && next.roles.join("\n") === before.roles.join("\n")) {
        return before;
      }
      await db.prepare(
        `UPDATE journeys SET title = ?, roles = ARRAY(SELECT json_array_elements_text(?::json)), why = ?, updated_at = statement_timestamp() WHERE id = ?`,
      ).run(next.title, JSON.stringify(next.roles), next.why, before.id);
      return getJourney(before.id);
    })();
  }

  /**
   * A person's Retire (AFK-1856): the journey leaves the gates for good.
   * Nothing writes a retired journey back, so a second press changes
   * nothing and answers null, as a journey that isn't there does.
   */
  async function retireJourney(idOrRef: string): Promise<Journey | null> {
    const before = await getJourney(idOrRef);
    if (!before || before.state === "retired") return null;
    const changed = await db
      .prepare(`UPDATE journeys SET state = 'retired', updated_at = statement_timestamp() WHERE id = ? AND state <> 'retired'`)
      .run(before.id);
    if (changed.changes === 0) return null;
    return getJourney(before.id);
  }

  /**
   * A person's yes to a roadmap slide's journeys (AFK-12525): their Accept on
   * the stage, or their answer in words that `record_demo_outcome` cites.
   * Read from the slide as `add_slide` stored it, never from anything a
   * session sends after: each new journey is added, being built, created by
   * the session that added the slide, and each changed one rewritten; one
   * kept as it is is left alone. Each written records the slide and the yes:
   * the person, the cited event's seq for an answer in words (null for a
   * press) and when.
   *
   * Once: the slide's `journeys_added_at` is a conditional write in the same
   * transaction, and the journeys are written only where it changed the row,
   * so a press and an answer in words racing on one slide add them once, and
   * a second yes adds nothing. Nothing where the slide carries none. A
   * changed journey since retired, or no longer the product's, is left alone.
   */
  function addSlideJourneys(
    slideId: string,
    yes: { by: { id: string; name: string }; eventSeq: number | null },
  ): Promise<{ added: Journey[]; rewritten: Journey[] }> {
    return db.transaction(async () => {
      const claimed = (await db
        .prepare(
          `UPDATE demo_slides s SET journeys_added_at = statement_timestamp()
             FROM demo_decks d
            WHERE s.id = ? AND d.id = s.deck_id AND s.journeys IS NOT NULL AND s.journeys_added_at IS NULL
          RETURNING s.journeys, s.added_by_session_id, d.product_id`,
        )
        .get(slideId)) as { journeys: string; added_by_session_id: string | null; product_id: string } | undefined;
      if (!claimed) return { added: [], rewritten: [] };
      const out = await writeSlideJourneys(JSON.parse(claimed.journeys), claimed.product_id, claimed.added_by_session_id);
      const ids = [...out.added, ...out.rewritten].map((j) => j.id);
      if (ids.length > 0) {
        await db
          .prepare(
            `UPDATE journeys SET slide_id = ?, yes_person_id = ?, yes_person_name = ?, yes_event_seq = ?, yes_at = statement_timestamp()
              WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
          )
          .run(slideId, yes.by.id, yes.by.name, yes.eventSeq, JSON.stringify(ids));
      }
      return out;
    })();
  }

  /**
   * The journeys a milestone on What to place next brings, on a person's
   * Place in this order (AFK-12526): read from the item as the product
   * manager prepared it, and written by the same writer as a slide's, each
   * new one added by `creator`, the session that prepared it, and each
   * changed one rewritten. Each written records the item and the person's
   * yes. Once: the caller has already settled the item, so a second press
   * reaches none of this.
   */
  function addPlaceNextJourneys(
    { placeNextId, productId, creator }: { placeNextId: string; productId: string; creator: string | null },
    given: { ref?: string; title: string; roles: string[]; why: string; changed?: boolean }[],
    by: { id: string; name: string } | null,
  ): Promise<{ added: Journey[]; rewritten: Journey[] }> {
    return db.transaction(async () => {
      const out = await writeSlideJourneys(given, productId, creator);
      const ids = [...out.added, ...out.rewritten].map((j) => j.id);
      if (ids.length > 0) {
        await db
          .prepare(
            `UPDATE journeys SET place_next_id = ?, yes_person_id = ?, yes_person_name = ?, yes_event_seq = NULL, yes_at = statement_timestamp()
              WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
          )
          .run(placeNextId, by?.id ?? null, by?.name ?? null, JSON.stringify(ids));
      }
      return out;
    })();
  }

  /** A slide's journeys written: each new one added by `creator`, each changed one of the product, not retired, rewritten. */
  async function writeSlideJourneys(
    given: { ref?: string; title: string; roles: string[]; why: string; changed?: boolean }[],
    productId: string,
    creator: string | null,
  ): Promise<{ added: Journey[]; rewritten: Journey[] }> {
    const out = { added: [] as Journey[], rewritten: [] as Journey[] };
    for (const j of given) {
      const fields = { title: j.title, roles: j.roles, why: j.why };
      if (!j.ref) out.added.push(await addJourney({ productId, ...fields, creatorSessionId: creator }));
      const found = j.ref && j.changed ? await getJourney(j.ref) : null;
      if (found?.productId === productId && found.state !== "retired") out.rewritten.push((await updateJourney(found.id, fields))!);
    }
    return out;
  }

  /**
   * The journeys a person's yes added or rewrote on a product (AFK-12525),
   * newest first, for *Since you last answered*: those from a slide on the
   * product's newest deck, and any at or after `since`, the person's last
   * answer, which is the very yes that added them. Every one where `since`
   * is null. One statement, the newest deck read inside it.
   */
  async function journeysAddedOnYes(productId: string, since: string | null): Promise<{ ref: string; title: string; at: string }[]> {
    const rows = (await db
      .prepare(
        `SELECT j.ref, j.title, j.yes_at FROM journeys j
          WHERE j.product_id = @product AND j.yes_at IS NOT NULL
            AND (j.yes_at >= COALESCE(@since::timestamptz, '-infinity')
              OR j.slide_id IN (SELECT s.id FROM demo_slides s
                                 WHERE s.deck_id = (SELECT id FROM demo_decks WHERE product_id = @product
                                                     ORDER BY created_at DESC, rowid DESC LIMIT 1)))
          ORDER BY j.yes_at DESC, j.ref DESC`,
      )
      .all({ product: productId, since })) as { ref: string; title: string; yes_at: string | Date }[];
    return rows.map((r) => ({ ref: r.ref, title: r.title, at: iso(r.yes_at) }));
  }

  /** The journeys each of these slides' yes added or last rewrote (AFK-12525), by slide id, oldest first. */
  async function journeysOfSlides(slideIds: string[]): Promise<Map<string, { ref: string; title: string }[]>> {
    const out = new Map<string, { ref: string; title: string }[]>();
    if (slideIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT slide_id, ref, title FROM journeys
          WHERE slide_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY created_at, ref`,
      )
      .all(JSON.stringify(slideIds))) as { slide_id: string; ref: string; title: string }[];
    for (const r of rows) out.set(r.slide_id, [...(out.get(r.slide_id) ?? []), { ref: r.ref, title: r.title }]);
    return out;
  }

  /**
   * The todos on a product whose criteria, or their epic's where they have
   * none, name any of these refs (AFK-1856): what changed each journey and
   * what is changing it. A todo closed as won't do changed nothing, so it is
   * left out. The match is a `LIKE` on the refs, so the caller keeps only
   * those whose `Journey:` line names one (`journeysNamed`).
   */
  async function todosNamingJourneys(productId: string, refs: string[]): Promise<JourneyNamingRow[]> {
    if (refs.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT t.ref, t.title, t.state, t.closed_at, t.on_activity_at, coalesce(t.acceptance, e.acceptance) AS criteria
           FROM todos t LEFT JOIN epics e ON e.id = t.epic_id
          WHERE t.product_id = ? AND (t.outcome IS NULL OR t.outcome = 'done')
            AND coalesce(t.acceptance, e.acceptance) ILIKE ANY (ARRAY(SELECT '%' || value || '%' FROM json_array_elements_text(?::json) AS value))`,
      )
      .all(productId, JSON.stringify(refs))) as {
      ref: string;
      title: string;
      state: string;
      closed_at: string | Date | null;
      on_activity_at: string | Date | null;
      criteria: string;
    }[];
    return rows.map((r) => ({
      ref: r.ref,
      title: r.title,
      open: r.state === "open",
      closedAt: r.closed_at ? iso(r.closed_at) : null,
      onActivity: r.state === "open" && r.on_activity_at !== null,
      criteria: r.criteria,
    }));
  }

  /**
   * The open fix todo afk's journey recorder keeps for each of these
   * journeys whose recording failed (AFK-1861): the one whose body carries
   * `recordingFixLine`, the oldest where several do. One statement
   * whatever the refs' number, and only the recorder's rows' bodies read:
   * its part, or a sessionless agent's row with none, filed before parts
   * were kept (AFK-5906).
   */
  async function recordingFixTodos(productId: string, refs: string[]): Promise<{ journeyRef: string; id: string; ref: string }[]> {
    if (refs.length === 0) return [];
    const lines = new Map(refs.map((ref) => [recordingFixLine(ref), ref]));
    // Ended by its newline, so AFK-353's line never finds AFK-3530's todo.
    const rows = (await db
      .prepare(
        `SELECT DISTINCT ON (j.value) j.value AS line, t.id, t.ref
           FROM json_array_elements_text(?::json) AS j(value)
           JOIN todos t ON t.product_id = ? AND t.state = 'open'
            AND (t.creator_part = 'journey_recorder' OR (t.creator_part IS NULL AND t.creator = 'agent' AND t.creator_session_id IS NULL))
            AND strpos(t.body || E'\\n', j.value || E'\\n') > 0
          ORDER BY j.value, t.created_at, t.id`,
      )
      .all(JSON.stringify([...lines.keys()]), productId)) as { line: string; id: string; ref: string }[];
    return rows.map((r) => ({ journeyRef: lines.get(r.line)!, id: r.id, ref: r.ref }));
  }

  /**
   * A staging step's open replay fix todos (AFK-7101), oldest first: the
   * journey recorder's whose body carries `stepLine` (`stagingFixLine`), or
   * a per-journey one from before AFK-7101, whose body names a journey's
   * replay and whose dated lines name the step (`on <target> at `).
   */
  async function replayFixTodos(productId: string, stepLine: string, legacyMark: string): Promise<FixTodoRow[]> {
    const rows = (await db
      .prepare(
        `SELECT id, ref, body, acceptance, created_at FROM todos
          WHERE product_id = ? AND state = 'open' AND creator_part = 'journey_recorder'
            AND (strpos(body || E'\\n', ? || E'\\n') > 0 OR (strpos(body, '- **Journey replay:** ') > 0 AND strpos(body, ?) > 0))
          ORDER BY created_at, id`,
      )
      .all(productId, stepLine, legacyMark)) as FixRow[];
    return rows.map(toFixTodo);
  }

  /**
   * A repo's open recording fix todo for main's recordings (AFK-7101), the
   * oldest where several are: the journey recorder's whose body carries
   * `repoLine` (`repoFixLine`), or one naming by `recordingFixLine` a
   * journey whose recordings run on that repo, as one from before AFK-7101
   * names its one journey.
   */
  async function repoRecordingFixTodo(productId: string, repoLine: string, repoName: string): Promise<FixTodoRow | null> {
    const row = (await db
      .prepare(
        `SELECT t.id, t.ref, t.body, t.acceptance, t.created_at FROM todos t
          WHERE t.product_id = ? AND t.state = 'open'
            AND (t.creator_part = 'journey_recorder' OR (t.creator_part IS NULL AND t.creator = 'agent' AND t.creator_session_id IS NULL))
            AND (strpos(t.body || E'\\n', ? || E'\\n') > 0
              OR EXISTS (SELECT 1 FROM journeys j
                          WHERE j.product_id = t.product_id AND strpos(t.body || E'\\n', ? || j.ref || E'\\n') > 0
                            AND EXISTS (SELECT 1 FROM journey_recordings r WHERE r.journey_id = j.id AND r.repo_name = ?)))
          ORDER BY t.created_at, t.id LIMIT 1`,
      )
      .get(productId, repoLine, recordingFixLine(""), repoName)) as FixRow | undefined;
    return row ? toFixTodo(row) : null;
  }

  /**
   * The journey recorder's oldest open todo on a product whose body carries
   * `line`, ended by its newline: afk's own todo for one of its recorder's
   * faults (`faultLine`, AFK-5912).
   */
  async function recorderTodoByLine(productId: string, line: string): Promise<FixTodoRow | null> {
    const row = (await db
      .prepare(
        `SELECT id, ref, body, acceptance, created_at FROM todos
          WHERE product_id = ? AND state = 'open' AND creator_part = 'journey_recorder'
            AND strpos(body || E'\\n', ? || E'\\n') > 0
          ORDER BY created_at, id LIMIT 1`,
      )
      .get(productId, line)) as FixRow | undefined;
    return row ? toFixTodo(row) : null;
  }

  /**
   * Every product's open recording fix todos whose body names a journey's
   * recording (`recordingFixLine`) and doesn't yet carry `mark`, oldest
   * first, with the product each is on: what the platform's line on afk's
   * faults is still owed on (AFK-5912).
   */
  async function recordingFixesUnmarked(mark: string): Promise<(FixTodoRow & { productId: string })[]> {
    const rows = (await db
      .prepare(
        `SELECT id, ref, body, acceptance, created_at, product_id FROM todos
          WHERE state = 'open'
            AND (creator_part = 'journey_recorder' OR (creator_part IS NULL AND creator = 'agent' AND creator_session_id IS NULL))
            AND strpos(body, ?) > 0 AND strpos(body, ?) = 0
          ORDER BY created_at, id`,
      )
      .all(recordingFixLine(""), mark)) as (FixRow & { product_id: string })[];
    return rows.map((r) => ({ ...toFixTodo(r), productId: r.product_id }));
  }

  /**
   * The open todos on Activity whose criteria, or their epic's, may name any
   * of these refs (AFK-5906): those that may hold a journey's waiting
   * recording, which `recordingHolders` keeps to the ones holding work off
   * main (AFK-14355). Only open rows on Activity
   * are read, so the caller keeps those whose `Journey:` line names one
   * (`journeysNamed`), as `todosNamingJourneys`' callers do.
   */
  async function onActivityNaming(productId: string, refs: string[]): Promise<{ ref: string; criteria: string }[]> {
    if (refs.length === 0) return [];
    return (await db
      .prepare(
        `SELECT t.ref, coalesce(t.acceptance, e.acceptance) AS criteria
           FROM todos t LEFT JOIN epics e ON e.id = t.epic_id
          WHERE t.product_id = ? AND t.state = 'open' AND t.on_activity_at IS NOT NULL
            AND coalesce(t.acceptance, e.acceptance) ILIKE ANY (ARRAY(SELECT '%' || value || '%' FROM json_array_elements_text(?::json) AS value))
          ORDER BY t.ref`,
      )
      .all(productId, JSON.stringify(refs))) as { ref: string; criteria: string }[];
  }

  /**
   * What a version opened shows of the todos it carries (AFK-6186), as one
   * hash: each todo's title, kind and criteria, its epic's criteria, and
   * the product's journeys those criteria name. It moves with any of them,
   * and with no other todo, epic or journey.
   */
  async function carriedStamp(productId: string, refs: readonly string[]): Promise<string> {
    const r = (await db
      .prepare(
        `WITH t AS (
           SELECT t.ref, t.title, t.kind, coalesce(t.acceptance, e.acceptance) AS criteria
             FROM todos t LEFT JOIN epics e ON e.id = t.epic_id
            WHERE t.ref IN (SELECT value FROM json_array_elements_text(?::json) AS value)
         )
         SELECT md5(coalesce((SELECT string_agg(concat_ws(':', ref, title, kind, criteria), ',' ORDER BY ref) FROM t), '')
           || coalesce((SELECT string_agg(concat_ws(':', j.ref, j.title), ',' ORDER BY j.ref) FROM journeys j
                         WHERE j.product_id = ? AND EXISTS (SELECT 1 FROM t WHERE position(j.ref IN t.criteria) > 0)), '')) AS stamp`,
      )
      .get(JSON.stringify([...new Set(refs.map(normalizeRef))]), productId)) as { stamp: string };
    return r.stamp;
  }

  /**
   * The criteria each of these todos is held to, by ref (AFK-3754): its own,
   * or its epic's where it has none; null where it has neither. A ref no
   * todo has is left out. One statement whatever their number, on any
   * product, since a landed commit's `Afk-Todo` trailer can name any todo.
   */
  async function criteriaOfTodos(refs: readonly string[]): Promise<Map<string, string | null>> {
    if (refs.length === 0) return new Map();
    const rows = (await db
      .prepare(
        `SELECT t.ref, coalesce(t.acceptance, e.acceptance) AS criteria
           FROM todos t LEFT JOIN epics e ON e.id = t.epic_id
          WHERE t.ref IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
      )
      .all(JSON.stringify([...new Set(refs.map(normalizeRef))]))) as { ref: string; criteria: string | null }[];
    return new Map(rows.map((r) => [r.ref, r.criteria]));
  }

  /**
   * People's acceptances of these journeys as recorded on main, newest first,
   * with who made each. An Accept of a todo's recording before it lands
   * (AFK-5505) is that todo's, and isn't here until part 2 of AFK-5244's
   * plan counts it through the landing.
   */
  async function acceptancesOf(journeyIds: string[]): Promise<JourneyAcceptanceRow[]> {
    if (journeyIds.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT a.journey_id, a.version, a.recording, a.accepted_at, a.person_id, p.name AS person_name
           FROM journey_acceptances a LEFT JOIN people p ON p.id = a.person_id
          WHERE a.journey_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            AND NOT EXISTS (SELECT 1 FROM journey_recordings r WHERE r.id = a.recording AND r.todo_id IS NOT NULL)
          ORDER BY a.accepted_at DESC`,
      )
      .all(JSON.stringify(journeyIds))) as {
      journey_id: string;
      version: string;
      recording: string | null;
      accepted_at: string | Date;
      person_id: string;
      person_name: string | null;
    }[];
    return rows.map((r) => ({
      journeyId: r.journey_id,
      version: r.version,
      recording: r.recording,
      at: iso(r.accepted_at),
      personId: r.person_id,
      personName: r.person_name,
    }));
  }

  /**
   * Accepts of a todo's recordings that a landing carried (AFK-5509), each
   * read as an acceptance of main at the commit that landed it, and as of
   * when it landed: `acceptancesOf` leaves every todo's out. Newest landing
   * first.
   */
  async function carriedAcceptancesOf(journeyIds: string[]): Promise<JourneyAcceptanceRow[]> {
    if (journeyIds.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT a.journey_id, r.landed_sha AS version, a.recording, r.landed_at AS accepted_at, a.person_id, p.name AS person_name
           FROM journey_acceptances a JOIN journey_recordings r ON r.id = a.recording LEFT JOIN people p ON p.id = a.person_id
          WHERE a.journey_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            AND r.todo_id IS NOT NULL AND r.landed_sha IS NOT NULL
          ORDER BY r.landed_at DESC`,
      )
      .all(JSON.stringify(journeyIds))) as { journey_id: string; version: string; recording: string; accepted_at: string | Date; person_id: string; person_name: string | null }[];
    return rows.map((r) => ({ journeyId: r.journey_id, version: r.version, recording: r.recording, at: iso(r.accepted_at), personId: r.person_id, personName: r.person_name }));
  }

  return { getJourney, journeysByRefs, journeysOnProduct, productsWithCompleteJourneys, addJourney, updateJourney, retireJourney, addSlideJourneys, addPlaceNextJourneys, journeysAddedOnYes, journeysOfSlides, todosNamingJourneys, onActivityNaming, recordingFixTodos, replayFixTodos, repoRecordingFixTodo, recorderTodoByLine, recordingFixesUnmarked, criteriaOfTodos, carriedStamp, acceptancesOf, carriedAcceptancesOf };
}

export type Journeys = ReturnType<typeof makeJourneys>;

/** A todo whose criteria may name a journey, as `todosNamingJourneys` reads it. */
export interface JourneyNamingRow {
  ref: string;
  title: string;
  open: boolean;
  closedAt: string | null;
  /** Open and on Activity: being built, verified or landed now. */
  onActivity: boolean;
  /** Its criteria, or its epic's where it has none. */
  criteria: string;
}

/** A person's acceptance of a journey, as the Journeys pages read it. */
export interface JourneyAcceptanceRow {
  journeyId: string;
  version: string;
  recording: string | null;
  at: string;
  personId: string;
  personName: string | null;
}
