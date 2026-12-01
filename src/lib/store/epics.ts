import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { EXPLORATION_LABEL_MAX, normalizeExplorationLabel } from "../exploration-pill";
import { countColours, isEpicColour, pickEpicColour, type EpicColour } from "../epic-colour";
import type { Epic, ListedTodo, Todo, TodoActor } from "../domain/todos";
import { BY_SET, byParam } from "./todo-history";
import type { Identity } from "./identity";
import type { Products } from "./products";
import type { Needs } from "./needs";

interface EpicRow {
  id: string;
  ref: string;
  product_id: string;
  title: string;
  label: string | null;
  colour: EpicColour;
  body: string | null;
  creator_session_id: string | null;
  created_at: string;
  updated_at: string;
  acceptance: string | null;
}

/** An epic as a filing session's briefing lists it (AFK-1317). */
export interface BriefedEpic {
  epic: Epic;
  /** A member is open, on any product. */
  open: boolean;
  /** When its newest-closed member closed, or null where none has. */
  lastClosedAt: string | null;
}

/** An epic with the todos in it, on whatever product each sits. */
export interface EpicWithMembers {
  epic: Epic;
  /** Open first newest filed first, then closed newest-closed first. */
  members: ListedTodo[];
}

/**
 * Epics (AFK-205, ADR 0025): a group of todos under one piece of intent.
 *
 * Nothing about an epic's lifecycle is stored. It is open while any member
 * is, which every reader counts off `members`; the yield is counted. What
 * is stored is what a human or an exploration wrote — title, label, body —
 * the colour it was given (AFK-617), and where it is homed, which is what
 * minted its ref. An epic is not started: its pane readies its members (AFK-256).
 *
 * Nothing here knows about the review of finished work either. That sweep is
 * keyed on the session that filed the todos, not on the epic, so its stamps
 * and its counts live in `reviews.ts` (AFK-305).
 *
 * Membership is `todos.epic_id`, written only through `setTodoEpic`. Nothing
 * here deletes an epic yet.
 */
export function makeEpics(
  db: PgDb,
  identity: Identity,
  products: Pick<Products, "getProduct" | "getTodo" | "todosInEpics">,
  needs: Pick<Needs, "addNeedsWhereNoLoop">,
) {
  function toEpic(r: EpicRow): Epic {
    return {
      id: r.id,
      ref: r.ref,
      productId: r.product_id,
      title: r.title,
      label: r.label,
      colour: r.colour,
      body: r.body,
      creatorSessionId: r.creator_session_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      acceptance: r.acceptance,
    };
  }

  /** An epic by id or ref, case-insensitive on the ref. */
  async function getEpic(idOrRef: string): Promise<Epic | null> {
    // Cached as `getTodo` is (AFK-721): an epic's pill and pane read it per member.
    return db.cached(["epics"], `epic:${idOrRef}`, async () => {
      const row = await identity.lookup<EpicRow>("epics", idOrRef);
      return row ? toEpic(row) : null;
    });
  }

  /** Several epics by id, keyed by id — what a list of todos needs to name theirs. */
  async function epicsByIds(ids: string[]): Promise<Map<string, Epic>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = (await db
      .prepare("SELECT * FROM epics WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
      .all(JSON.stringify(unique))) as EpicRow[];
    return new Map(rows.map((r) => [r.id, toEpic(r)]));
  }

  /** Several epics by ref, keyed by the ref as stored (AFK-1835). A ref no epic carries is absent. */
  async function epicsByRefs(refs: string[]): Promise<Map<string, Epic>> {
    const unique = [...new Set(refs)];
    if (unique.length === 0) return new Map();
    const rows = (await db
      .prepare("SELECT * FROM epics WHERE ref IN (SELECT upper(trim(value)) FROM json_array_elements_text(?::json) AS value)")
      .all(JSON.stringify(unique))) as EpicRow[];
    return new Map(rows.map((r) => [r.ref, toEpic(r)]));
  }

  function title(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error("an epic needs a title");
    return trimmed;
  }

  function label(raw: string | null | undefined): string | null {
    const normalized = raw == null ? null : normalizeExplorationLabel(raw);
    if (normalized && normalized.length > EXPLORATION_LABEL_MAX) {
      throw new Error(
        `a label is at most ${EXPLORATION_LABEL_MAX} characters — one to three words, got ${normalized.length}`,
      );
    }
    return normalized;
  }

  function colour(raw: string): EpicColour {
    if (!isEpicColour(raw)) throw new Error(`no epic colour ${JSON.stringify(raw)}`);
    return raw;
  }

  /**
   * The colours live epics wear — homed on `productId`, and on every product.
   * A live epic is one with an open member, on whatever product it sits.
   */
  async function liveColourCounts(productId: string) {
    const rows = (await db
      .prepare(
        `SELECT e.product_id, e.colour FROM epics e
          WHERE EXISTS (SELECT 1 FROM todos t WHERE t.epic_id = e.id AND t.state = 'open')`,
      )
      .all()) as { product_id: string; colour: EpicColour }[];
    return {
      product: countColours(rows.filter((r) => r.product_id === productId).map((r) => r.colour)),
      all: countColours(rows.map((r) => r.colour)),
    };
  }

  /**
   * The live epics homed on a product, oldest first — what the recolour
   * swatches name as already wearing a colour.
   */
  async function liveEpicsOn(productId: string): Promise<Epic[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM epics e
          WHERE e.product_id = ?
            AND EXISTS (SELECT 1 FROM todos t WHERE t.epic_id = e.id AND t.state = 'open')
          ORDER BY e.created_at, e.rowid`,
      )
      .all(productId)) as EpicRow[];
    return rows.map(toEpic);
  }

  /** Empty means none, so a cleared body reads as absent rather than blank. */
  function body(raw: string | null | undefined): string | null {
    return raw == null || raw.trim() === "" ? null : raw;
  }

  /**
   * Make an epic homed on `productId`, its ref minted on that product's
   * prefix from the counter its todos and explorations share, in the colour
   * `pickEpicColour` gives it — no caller chooses one (AFK-617).
   *
   * `updated_at` is named with the very expression the default uses, so the
   * two are equal to the millisecond until the first edit — the idiom a todo
   * uses for "never edited".
   */
  async function createEpic(input: {
    productId: string;
    title: string;
    label?: string | null;
    body?: string | null;
    creatorSessionId?: string | null;
  }): Promise<Epic> {
    // One transaction: the colour is picked off the live epics' colours, and
    // two epics made at once would otherwise both pick the same free one.
    return db.transaction(async () => {
      if (!(await products.getProduct(input.productId))) throw new Error(`no product ${input.productId}`);
      const id = randomUUID();
      const ref = await identity.allocateRef((await identity.prefixAt({ productId: input.productId })).prefix);
      const picked = pickEpicColour(await liveColourCounts(input.productId));
      await db.prepare(
        `INSERT INTO epics (id, ref, product_id, title, label, colour, body, creator_session_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, statement_timestamp())`,
      ).run(
        id,
        ref,
        input.productId,
        title(input.title),
        label(input.label),
        picked,
        body(input.body),
        input.creatorSessionId ?? null,
      );
      return (await getEpic(id))!;
    })();
  }

  /**
   * Write an epic's words, and its colour where a person picked one. A field
   * left undefined stays; null clears a label or a body. A colour off the
   * ring is refused. `updated_at` moves only when something actually differs.
   */
  async function updateEpic(
    idOrRef: string,
    patch: { title?: string; label?: string | null; body?: string | null; colour?: string },
  ): Promise<Epic | null> {
    // One transaction: what differs is decided against the row as read.
    return db.transaction(async () => {
      const before = await getEpic(idOrRef);
      if (!before) return null;
      const next = {
        title: patch.title === undefined ? before.title : title(patch.title),
        label: patch.label === undefined ? before.label : label(patch.label),
        body: patch.body === undefined ? before.body : body(patch.body),
        colour: patch.colour === undefined ? before.colour : colour(patch.colour),
      };
      if (
        next.title === before.title &&
        next.label === before.label &&
        next.body === before.body &&
        next.colour === before.colour
      ) {
        return before;
      }
      await db.prepare(
        `UPDATE epics SET title = ?, label = ?, body = ?, colour = ?,
                updated_at = statement_timestamp()
          WHERE id = ?`,
      ).run(next.title, next.label, next.body, next.colour, before.id);
      return getEpic(before.id);
    })();
  }

  /**
   * Write what done looks like for every member of this epic with none of
   * its own (AFK-375) — the product manager's own call, through
   * `set_acceptance`. Trimmed empty reads as cleared, the same idiom `body`
   * above uses. Does not move `updated_at`: not the epic's own words.
   */
  async function setEpicAcceptance(idOrRef: string, text: string): Promise<Epic | null> {
    // The read sits inside the transaction: whether members are re-asked is
    // decided against the acceptance it replaces.
    return db.transaction(async () => {
      const before = await getEpic(idOrRef);
      if (!before) return null;
      const trimmed = text.trim();
      const next = trimmed === "" ? null : trimmed;
      // A member with no criteria of its own reads the epic's, so a rewrite
      // re-asks its readiness check (AFK-527), as its own rewrite would.
      // The members first: a member closing meanwhile holds the epic's row
      // under a share lock while it counts its journeys (AFK-3788), so taking
      // the epic first and a closing member second would deadlock with it.
      if (next !== before.acceptance) {
        await db.prepare(
          `UPDATE todos SET readiness_checked_at = NULL, readiness_woken_at = NULL
            WHERE epic_id = ? AND acceptance IS NULL AND state = 'open'`,
        ).run(before.id);
        // And ends their deferrals (AFK-1677), as their own rewrite would.
        await db.prepare(
          `DELETE FROM readiness_deferrals
            WHERE todo_id IN (SELECT id FROM todos WHERE epic_id = ? AND acceptance IS NULL AND state = 'open')`,
        ).run(before.id);
      }
      await db.prepare("UPDATE epics SET acceptance = ? WHERE id = ?").run(next, before.id);
      return getEpic(before.id);
    })();
  }

  /**
   * Put a todo in an epic, or take it out with null. A todo is in at most
   * one, so joining a second leaves the first. Membership is not the todo's
   * text, so `updated_at` does not move. Refuses a ref that names nothing,
   * and says so when it names the wrong kind of thing.
   *
   * An open todo joining an epic that an open milestone on its product
   * holds becomes that milestone's need, added by `by` (AFK-12521), unless
   * the need would close a loop, when the join stands without it. Leaving
   * the epic keeps the need.
   */
  async function setTodoEpic(by: TodoActor | null, todoIdOrRef: string, epicIdOrRef: string | null): Promise<Todo> {
    const todo = await products.getTodo(todoIdOrRef);
    if (!todo) throw new Error(`no todo ${todoIdOrRef}`);
    let epicId: string | null = null;
    if (epicIdOrRef !== null) {
      const epic = await getEpic(epicIdOrRef);
      if (!epic) {
        throw new Error(
          (await products.getTodo(epicIdOrRef))
            ? `${epicIdOrRef} is a todo, not an epic`
            : `no epic ${epicIdOrRef}`,
        );
      }
      epicId = epic.id;
    }
    await db.prepare(`UPDATE todos SET epic_id = ? WHERE id = ? AND ${BY_SET}`).run(epicId, todo.id, byParam(by));
    if (epicId !== null && todo.state === "open") await joinHoldingMilestone(by, todo, epicId);
    return (await products.getTodo(todo.id))!;
  }

  /** A todo joining an epic becomes the need of the open milestone on its product that holds the epic, where one does (AFK-12521). */
  async function joinHoldingMilestone(by: TodoActor | null, todo: Todo, epicId: string): Promise<void> {
    const holder = (await db
      .prepare(
        `SELECT m.id FROM epics e JOIN todos m ON m.id = e.milestone_id
          WHERE e.id = ? AND m.state = 'open' AND m.milestone_at IS NOT NULL AND m.product_id = ? AND m.id <> ?`,
      )
      .get(epicId, todo.productId, todo.id)) as { id: string } | undefined;
    if (holder) await needs.addNeedsWhereNoLoop(by, holder.id, [todo.id]);
  }

  /**
   * Record that a milestone holds an epic (AFK-12521), as Plan's *Into a
   * milestone*, an exploration's `place_item` and the product manager's
   * `place_epic` with `into` put it there: an epic is in one milestone at
   * most, so a second moves it. The needs each put added stay as they are.
   */
  async function setEpicMilestone(epicId: string, milestoneId: string): Promise<void> {
    await db.prepare("UPDATE epics SET milestone_id = ? WHERE id = ?").run(milestoneId, epicId);
  }

  /** The milestone an epic was last put into, by its todo id, or null (AFK-12521). */
  async function milestoneOfEpic(epicId: string): Promise<string | null> {
    const row = (await db.prepare("SELECT milestone_id FROM epics WHERE id = ?").get(epicId)) as { milestone_id: string | null } | undefined;
    return row?.milestone_id ?? null;
  }

  /**
   * Every epic a product's pane could draw: those homed on it, and those
   * homed elsewhere with a member on it. Oldest first. Without their members
   * (AFK-724): the board counts them by aggregate, and an epic's pane reads
   * its own.
   */
  async function epicsOnProduct(productId: string): Promise<Epic[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM epics
          WHERE product_id = ?
             OR id IN (SELECT epic_id FROM todos WHERE product_id = ? AND epic_id IS NOT NULL)
          ORDER BY created_at, rowid`,
      )
      .all(productId, productId)) as EpicRow[];
    return rows.map(toEpic);
  }

  /**
   * The epics a session that files could join (AFK-1317): those homed on the
   * product or with a member on it, that are open — a member open, on any
   * product — or whose last member closed after `since`. Oldest first. An
   * epic with no members yet is neither, so it is left out.
   */
  async function epicsForBriefing(productId: string, since: string): Promise<BriefedEpic[]> {
    const rows = (await db
      .prepare(
        `SELECT e.*,
                EXISTS (SELECT 1 FROM todos t WHERE t.epic_id = e.id AND t.state = 'open') AS has_open,
                (SELECT MAX(t.closed_at) FROM todos t WHERE t.epic_id = e.id) AS last_closed_at
           FROM epics e
          WHERE (e.product_id = ?
             OR e.id IN (SELECT epic_id FROM todos WHERE product_id = ? AND epic_id IS NOT NULL))
            AND EXISTS (SELECT 1 FROM todos t WHERE t.epic_id = e.id)
          ORDER BY e.created_at, e.rowid`,
      )
      .all(productId, productId)) as (EpicRow & { has_open: boolean | number; last_closed_at: string | Date | null })[];
    const after = new Date(since).getTime();
    return rows.flatMap((r) => {
      const open = !!r.has_open;
      const lastClosedAt = r.last_closed_at == null ? null : new Date(r.last_closed_at).toISOString();
      if (!open && (lastClosedAt === null || new Date(lastClosedAt).getTime() <= after)) return [];
      return [{ epic: toEpic(r), open, lastClosedAt }];
    });
  }

  /** `epicsOnProduct`, each with all its members, wherever they sit. */
  async function listEpicsForProduct(productId: string): Promise<EpicWithMembers[]> {
    return withMembers(await epicsOnProduct(productId));
  }

  /**
   * Session id → the epics that session created, oldest first, in one query
   * for a page of explorations (AFK-206) — their yield, beside the todos
   * they filed. A session that created none is absent.
   */
  async function epicsCreatedBy(sessionIds: string[]): Promise<Record<string, Epic[]>> {
    const out: Record<string, Epic[]> = {};
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT * FROM epics
          WHERE creator_session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY created_at, rowid`,
      )
      .all(JSON.stringify(sessionIds))) as EpicRow[];
    for (const row of rows) (out[row.creator_session_id!] ??= []).push(toEpic(row));
    return out;
  }

  /**
   * The epics a product's standing role made, with their members, oldest
   * first — `created_at` after `since` where one is given (AFK-496). Keyed on
   * the job rather than a session because a role is a fresh session per
   * wake, so "the epics you made" spans every one of them. The role's
   * sessions are product-altitude rows attached to this product; the epic
   * may be homed elsewhere.
   */
  async function epicsMadeByRole(productId: string, job: string, since: string | null): Promise<EpicWithMembers[]> {
    const rows = (await db
      .prepare(
        `SELECT e.* FROM epics e
           JOIN sessions s ON s.id = e.creator_session_id
          WHERE s.altitude = 'product' AND s.attach_id = ? AND s.mode = ?
            AND (?::timestamptz IS NULL OR e.created_at > ?)
          ORDER BY e.created_at, e.rowid`,
      )
      .all(productId, job, since, since)) as EpicRow[];
    return withMembers(rows.map(toEpic));
  }

  /** One epic with its members, or null. */
  async function getEpicWithMembers(idOrRef: string): Promise<EpicWithMembers | null> {
    const epic = await getEpic(idOrRef);
    return epic ? (await withMembers([epic]))[0] : null;
  }

  async function withMembers(epics: Epic[]): Promise<EpicWithMembers[]> {
    const members = await products.todosInEpics(epics.map((e) => e.id));
    return epics.map((epic) => ({ epic, members: members[epic.id] ?? [] }));
  }

  return {
    getEpic,
    epicsByIds,
    epicsByRefs,
    createEpic,
    updateEpic,
    setEpicAcceptance,
    setTodoEpic,
    setEpicMilestone,
    milestoneOfEpic,
    listEpicsForProduct,
    epicsOnProduct,
    epicsForBriefing,
    liveEpicsOn,
    epicsCreatedBy,
    epicsMadeByRole,
    getEpicWithMembers,
  };
}

export type Epics = ReturnType<typeof makeEpics>;
