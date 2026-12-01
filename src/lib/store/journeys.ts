import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { JOURNEY_ROLE_MAX, JOURNEY_ROLES_MAX, JOURNEY_STATES, JOURNEY_WHY_MAX, recordingFixLine, type Journey, type JourneyState } from "../domain/journeys";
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
   * of these refs (AFK-5906): what holds a journey's waiting recording, as
   * the recordings sweep's `inFlight` reads it. Only open rows on Activity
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

  return { getJourney, journeysByRefs, journeysOnProduct, addJourney, updateJourney, retireJourney, todosNamingJourneys, onActivityNaming, recordingFixTodos, replayFixTodos, repoRecordingFixTodo, recorderTodoByLine, recordingFixesUnmarked, criteriaOfTodos, carriedStamp, acceptancesOf, carriedAcceptancesOf };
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

function title(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("a journey needs a title");
  return trimmed;
}

function why(raw: string): string {
  const line = raw.trim().replace(/\s+/g, " ");
  if (!line) throw new Error("a journey needs one line on why it matters");
  if (line.length > JOURNEY_WHY_MAX) throw new Error(`a journey's why is one line, at most ${JOURNEY_WHY_MAX} characters — got ${line.length}`);
  return line;
}

/**
 * Its roles, by short name, in the order given: trimmed, and a name given
 * twice in any case kept once. At least one, since every journey is done by
 * somebody (the plan's decision 22).
 */
export function roles(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of raw) {
    const name = r.trim().replace(/\s+/g, " ");
    if (!name) continue;
    if (name.length > JOURNEY_ROLE_MAX) {
      throw new Error(`a role is a short name such as Manager or Guest, at most ${JOURNEY_ROLE_MAX} characters — "${name}" is ${name.length}`);
    }
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  if (out.length === 0) throw new Error("a journey names at least one role, such as Manager or Guest");
  if (out.length > JOURNEY_ROLES_MAX) throw new Error(`a journey names at most ${JOURNEY_ROLES_MAX} roles`);
  return out;
}
