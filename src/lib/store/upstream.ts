import { randomUUID } from "node:crypto";
import type { IssueReply } from "../domain/todos";
import type { PgDb } from "./connection";

/**
 * What afk writes into the tools of an unmanaged product's team, as the store
 * keeps it (AFK-2655): how many linked todos stand against the Working
 * agreement's caps, the agreement's paused state, and the wiki pages afk
 * made, the only ones it may update. A linked todo itself is a todo whose
 * hold is `issue` (`fileHold`). The replies on its issue are kept for the
 * todo pane and for telling each once (AFK-2656).
 */

/** A page afk made in a team's wiki. */
export interface WikiPageRow {
  id: string;
  productId: string;
  tool: string;
  place: string;
  pageId: string;
  url: string;
  parent: string;
  title: string;
  createdBySession: string | null;
  createdAt: string;
  updatedAt: string;
}

type Raw = {
  id: string;
  product_id: string;
  tool: string;
  place: string;
  page_id: string;
  url: string;
  parent: string;
  title: string;
  created_by_session: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

function toPage(r: Raw): WikiPageRow {
  return {
    id: r.id,
    productId: r.product_id,
    tool: r.tool,
    place: r.place,
    pageId: r.page_id,
    url: r.url,
    parent: r.parent,
    title: r.title,
    createdBySession: r.created_by_session,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export function makeUpstream(db: PgDb) {
  /**
   * What the agreement's caps count on a product: its linked todos still
   * open, and those filed since `since` (the last seven days), whatever
   * became of them. A claim still being filed counts; one the tracker
   * refused, closed with no issue, doesn't.
   */
  async function linkedIssueCounts(productId: string, since: string): Promise<{ open: number; since: number }> {
    const row = (await db
      .prepare(
        `SELECT count(*) FILTER (WHERE state = 'open') AS open, count(*) FILTER (WHERE created_at >= ?::timestamptz) AS since
           FROM todos WHERE product_id = ? AND hold = 'issue' AND (issue IS NOT NULL OR state = 'open')`,
      )
      .get(since, productId)) as { open: string | number; since: string | number };
    return { open: Number(row.open), since: Number(row.since) };
  }

  /**
   * What afk has asked of each product's team, as both Overviews count it
   * (AFK-2658, AFK-2661): its linked todos still open, and of those, the
   * ones with no reply, whose issue afk followed up once (`nudgedAt`) and
   * the team hasn't answered since. A product with none is absent.
   */
  async function askedOfTeamCounts(productIds: string[]): Promise<Map<string, { open: number; noReply: number }>> {
    const out = new Map<string, { open: number; noReply: number }>();
    if (productIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT t.product_id,
                count(*) AS open,
                count(*) FILTER (
                  WHERE t.issue->>'nudgedAt' IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM issue_replies r WHERE r.todo_id = t.id AND NOT r.by_afk AND r.at > (t.issue->>'nudgedAt')::timestamptz)
                ) AS no_reply
           FROM todos t
          WHERE t.product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            AND t.hold = 'issue' AND t.state = 'open' AND t.issue IS NOT NULL
          GROUP BY t.product_id`,
      )
      .all(JSON.stringify([...new Set(productIds)]))) as { product_id: string; open: string | number; no_reply: string | number }[];
    for (const r of rows) out.set(r.product_id, { open: Number(r.open), noReply: Number(r.no_reply) });
    return out;
  }

  /**
   * Lock the product's row for the rest of the transaction, so filings on it
   * take their claims one at a time: each re-counts the caps behind the one
   * before (AFK-2655).
   */
  async function lockProductForFiling(productId: string): Promise<void> {
    await db.prepare(`SELECT id FROM products WHERE id = ? FOR UPDATE`).get(productId);
  }

  /** When the team paused the agreement, or null while it isn't paused. */
  async function agreementPausedAt(productId: string): Promise<string | null> {
    const row = (await db.prepare(`SELECT agreement_paused_at FROM products WHERE id = ?`).get(productId)) as { agreement_paused_at: string | Date | null } | undefined;
    return row?.agreement_paused_at ? iso(row.agreement_paused_at) : null;
  }

  /**
   * Pause the agreement at `at`, or lift the pause with null (the issue
   * sweep's, AFK-2656). Whether this call moved it: only a pause that wasn't
   * standing, or a lift of one that was, so of two callers at once exactly
   * one tells the owners.
   */
  async function setAgreementPaused(productId: string, at: string | null): Promise<boolean> {
    const row = await db
      .prepare(`UPDATE products SET agreement_paused_at = ?::timestamptz WHERE id = ? AND (agreement_paused_at IS NULL) = (?::timestamptz IS NOT NULL) RETURNING id`)
      .get(at, productId, at);
    return row !== undefined;
  }

  /** The page afk made with this title in this wiki, or null. */
  async function wikiPageByTitle(productId: string, tool: string, place: string, title: string): Promise<WikiPageRow | null> {
    const row = (await db.prepare(`SELECT * FROM wiki_pages WHERE product_id = ? AND tool = ? AND place = ? AND title = ?`).get(productId, tool, place, title)) as Raw | undefined;
    return row ? toPage(row) : null;
  }

  /** Record a page afk made, or stamp one it updated. */
  async function putWikiPage(page: Omit<WikiPageRow, "createdAt" | "updatedAt">): Promise<WikiPageRow> {
    const row = (await db
      .prepare(
        `INSERT INTO wiki_pages (id, product_id, tool, place, page_id, url, parent, title, created_by_session)
         VALUES (@id, @productId, @tool, @place, @pageId, @url, @parent, @title, @createdBySession)
         ON CONFLICT (product_id, tool, place, title) DO UPDATE SET page_id = EXCLUDED.page_id, url = EXCLUDED.url, parent = EXCLUDED.parent, updated_at = statement_timestamp()
         RETURNING *`,
      )
      .get(page)) as Raw;
    return toPage(row);
  }

  /**
   * Keep these replies on a linked todo's issue, and hand back those not
   * kept before: a reply is one author's at one moment, so one the sweep
   * reads again is no new reply, and is told only once (AFK-2656).
   */
  async function addIssueReplies(todoId: string, replies: readonly IssueReply[]): Promise<IssueReply[]> {
    const added: IssueReply[] = [];
    for (const r of replies) {
      const row = (await db
        .prepare(
          `INSERT INTO issue_replies (id, todo_id, author, body, at, by_afk, for_ref) VALUES (?, ?, ?, ?, ?::timestamptz, ?, ?)
           ON CONFLICT (todo_id, at, author) DO NOTHING RETURNING id`,
        )
        .get(randomUUID(), todoId, r.author, r.body, r.at, r.byAfk, r.forRef)) as { id: string } | undefined;
      if (row) added.push(r);
    }
    return added;
  }

  /** The replies on each of these linked todos' issues, oldest first, the newest `limit` of each. */
  async function issueRepliesFor(todoIds: string[], limit = 20): Promise<Map<string, IssueReply[]>> {
    const out = new Map<string, IssueReply[]>();
    if (todoIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT todo_id, author, body, at, by_afk, for_ref FROM (
           SELECT *, row_number() OVER (PARTITION BY todo_id ORDER BY at DESC) AS n FROM issue_replies
            WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
         ) r WHERE n <= ? ORDER BY at`,
      )
      .all(JSON.stringify(todoIds), limit)) as { todo_id: string; author: string; body: string; at: string | Date; by_afk: boolean; for_ref: string | null }[];
    for (const r of rows) {
      const list = out.get(r.todo_id) ?? [];
      list.push({ author: r.author, body: r.body, at: iso(r.at), byAfk: r.by_afk === true, forRef: r.for_ref });
      out.set(r.todo_id, list);
    }
    return out;
  }

  /** When the team last replied on a linked todo's issue, or null where it never has. */
  async function lastTeamReplyAt(todoId: string): Promise<string | null> {
    const row = (await db.prepare(`SELECT max(at) AS at FROM issue_replies WHERE todo_id = ? AND NOT by_afk`).get(todoId)) as { at: string | Date | null } | undefined;
    return row?.at ? iso(row.at) : null;
  }

  return { addIssueReplies, askedOfTeamCounts, issueRepliesFor, lastTeamReplyAt, linkedIssueCounts, lockProductForFiling, agreementPausedAt, setAgreementPaused, wikiPageByTitle, putWikiPage };
}
