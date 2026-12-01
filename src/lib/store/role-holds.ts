import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import { roleWordsOf, type RoleRow, type RoleWords } from "./do-messages";

/**
 * A standing role's stored holds (AFK-11121): a line the role owes at an
 * event afk records, kept until the stored-holds sweep (`role-holds.ts`)
 * tells the role at that event, or tells it the hold lapsed. Each is told
 * once: `fireRoleHold` marks it told and saves its words for the role in
 * one transaction, and from there they are a role's saved words
 * (`role-words.ts`), told again only where their wake never came up.
 */

/** What a hold waits for: one of the events afk already records. */
export type RoleHoldEvent =
  | { kind: "closes"; todo: string }
  | { kind: "lands"; todo: string }
  | { kind: "ask_closes"; todo: string }
  | { kind: "delivery"; target: string; repo: string; commit: string }
  | { kind: "date"; day: string }
  | { kind: "question"; todo: string };

export type RoleHoldKind = RoleHoldEvent["kind"];

export interface RoleHold {
  id: string;
  productId: string;
  job: string;
  line: string;
  event: RoleHoldEvent;
  /** The day past which a hold whose event never came lapses, or null. */
  cut: string | null;
  storedBy: string | null;
  createdAt: string;
  toldAt: string | null;
  toldAs: "due" | "lapsed" | null;
}

interface Row {
  id: string;
  product_id: string;
  job: string;
  line: string;
  event: RoleHoldKind;
  todo_ref: string | null;
  target: string | null;
  repo: string | null;
  commit_sha: string | null;
  day: string | null;
  cut: string | null;
  stored_by: string | null;
  created_at: string | Date;
  told_at: string | Date | null;
  told_as: "due" | "lapsed" | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());

function eventOf(r: Row): RoleHoldEvent {
  if (r.event === "delivery") return { kind: "delivery", target: r.target!, repo: r.repo!, commit: r.commit_sha! };
  if (r.event === "date") return { kind: "date", day: r.day! };
  return { kind: r.event, todo: r.todo_ref! };
}

const holdOf = (r: Row): RoleHold => ({
  id: r.id,
  productId: r.product_id,
  job: r.job,
  line: r.line,
  event: eventOf(r),
  cut: r.cut,
  storedBy: r.stored_by,
  createdAt: iso(r.created_at)!,
  toldAt: iso(r.told_at),
  toldAs: r.told_as,
});

/** The words a told hold saves for its role, as `saveRoleWords` takes them. */
export type HoldWords = Pick<RoleWords, "key" | "message" | "event" | "wakeLabel">;

export function makeRoleHolds(db: PgDb) {
  return {
    /** Store a hold for a product's role. */
    async storeRoleHold(h: { productId: string; job: string; line: string; event: RoleHoldEvent; cut: string | null; storedBy: string | null }): Promise<RoleHold> {
      const e = h.event;
      const row = (await db
        .prepare(
          `INSERT INTO role_holds (id, product_id, job, line, event, todo_ref, target, repo, commit_sha, day, cut, stored_by)
           VALUES (@id, @productId, @job, @line, @event, @todo, @target, @repo, @commit, @day, @cut, @storedBy) RETURNING *`,
        )
        .get({
          id: randomUUID(),
          productId: h.productId,
          job: h.job,
          line: h.line,
          event: e.kind,
          todo: "todo" in e ? e.todo : null,
          target: e.kind === "delivery" ? e.target : null,
          repo: e.kind === "delivery" ? e.repo : null,
          commit: e.kind === "delivery" ? e.commit : null,
          day: e.kind === "date" ? e.day : null,
          cut: h.cut,
          storedBy: h.storedBy,
        })) as Row;
      return holdOf(row);
    },

    /** A role's holds not yet told, oldest first; or every role's, for the sweep. */
    async openRoleHolds(of?: { productId: string; job: string }): Promise<RoleHold[]> {
      const rows = of
        ? await db.prepare("SELECT * FROM role_holds WHERE told_at IS NULL AND product_id = ? AND job = ? ORDER BY created_at, seq").all(of.productId, of.job)
        : await db.prepare("SELECT * FROM role_holds WHERE told_at IS NULL ORDER BY created_at, seq").all();
      return (rows as Row[]).map(holdOf);
    },

    /** One hold, told or not. */
    async getRoleHold(id: string): Promise<RoleHold | null> {
      const row = (await db.prepare("SELECT * FROM role_holds WHERE id = ?").get(id)) as Row | undefined;
      return row ? holdOf(row) : null;
    },

    /** Drop a role's hold not yet told: whether one went. */
    async dropRoleHold(id: string, of: { productId: string; job: string }): Promise<boolean> {
      const { changes } = await db.prepare("DELETE FROM role_holds WHERE id = ? AND product_id = ? AND job = ? AND told_at IS NULL").run(id, of.productId, of.job);
      return changes > 0;
    },

    /**
     * Tell a hold once: mark it told as `as` and save `words` for its role,
     * in one transaction, so a crash between leaves neither. The words saved,
     * or null where the hold was already told or dropped. Words already
     * owed under the same key stand.
     */
    async fireRoleHold(id: string, as: "due" | "lapsed", words: HoldWords): Promise<RoleWords | null> {
      return await db.transaction(async () => {
        const hold = (await db
          .prepare("UPDATE role_holds SET told_at = statement_timestamp(), told_as = ? WHERE id = ? AND told_at IS NULL RETURNING *")
          .get(as, id)) as Row | undefined;
        if (!hold) return null;
        const saved = (await db
          .prepare(
            `INSERT INTO do_messages (id, product_id, job, key, message, event, wake_label)
             VALUES (@id, @productId, @job, @key, @message, @event, @wakeLabel)
             ON CONFLICT (product_id, job, key) WHERE product_id IS NOT NULL DO NOTHING
             RETURNING *`,
          )
          .get({ id: randomUUID(), productId: hold.product_id, job: hold.job, key: words.key, message: words.message, event: JSON.stringify(words.event), wakeLabel: words.wakeLabel })) as RoleRow | undefined;
        return saved ? roleWordsOf(saved) : null;
      })();
    },

    /**
     * Mark a role's question holds told, as `due`: those whose todo is
     * `todo`, put in front of that todo's Do's questions to the role. The
     * holds marked, oldest first.
     */
    async claimQuestionHolds(of: { productId: string; job: string }, todo: string): Promise<RoleHold[]> {
      const rows = (await db
        .prepare(
          `WITH claimed AS (
             UPDATE role_holds SET told_at = statement_timestamp(), told_as = 'due'
              WHERE told_at IS NULL AND event = 'question' AND product_id = ? AND job = ? AND todo_ref = ?
              RETURNING *)
           SELECT * FROM claimed ORDER BY created_at, seq`,
        )
        .all(of.productId, of.job, todo)) as Row[];
      return rows.map(holdOf);
    },

    /** Undo `claimQuestionHolds` for these holds: the questions never reached the role. */
    async unclaimQuestionHolds(ids: readonly string[]): Promise<void> {
      if (ids.length === 0) return;
      await db.prepare("UPDATE role_holds SET told_at = NULL, told_as = NULL WHERE id IN (SELECT value FROM json_array_elements_text(?::json))").run(JSON.stringify(ids));
    },
  };
}

export type RoleHolds = ReturnType<typeof makeRoleHolds>;
