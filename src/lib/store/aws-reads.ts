import type { PgDb } from "./connection";

/**
 * AWS's spend reader's record (AFK-10846): one row for each request the
 * hub's server makes to AWS for an `aws_spend` call, never a credential or
 * AWS's answer. A request's row is written before it is sent, with no
 * status, and its status once AWS answers, so a request in flight or never
 * answered still counts against a cap.
 */
export interface AwsRequest {
  at: string;
  sessionId: string;
  productId: string;
  read: "budget" | "month" | "scope";
  month: string | null;
  operation: string;
  costCents: number;
}

/** A cap on one operation's requests: at most `most` of them since `since`. */
export interface AwsRequestCap {
  since: string;
  most: number;
}

/** What starting a request answers: its row's id, or the count that refused it. */
export type AwsRequestStart = { id: string } | { refused: number };

export function makeAwsReads(db: PgDb) {
  return {
    /**
     * Write `r`'s row before it is sent, and answer its id; under `cap`,
     * only while fewer than `cap.most` rows of its operation stand since
     * `cap.since`, else write nothing and answer that count. The count and
     * the write hold one lock on the operation, so two requests started
     * together can't both take the last place.
     */
    async startAwsRequest(r: AwsRequest, cap: AwsRequestCap | null): Promise<AwsRequestStart> {
      return db.transaction(async () => {
        if (cap) {
          await db.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get(`afk:aws-reads:${r.operation}`);
          const { n } = (await db
            .prepare("SELECT count(*)::int AS n FROM aws_reads WHERE operation = ? AND at >= ?::timestamptz")
            .get(r.operation, cap.since)) as { n: number };
          if (Number(n) >= cap.most) return { refused: Number(n) };
        }
        const row = (await db
          .prepare(
            `INSERT INTO aws_reads (at, session_id, product_id, read, month, operation, status, cost_cents)
             VALUES (@at::timestamptz, @sessionId, @productId, @read, @month, @operation, NULL, @costCents)
             RETURNING id::text AS id`,
          )
          .get({ ...r })) as { id: string };
        return { id: row.id };
      })();
    },

    /** AWS's HTTP status for the request whose row is `id`. */
    async endAwsRequest(id: string, status: number): Promise<void> {
      await db.prepare("UPDATE aws_reads SET status = ? WHERE id = ?::bigint").run(status, id);
    },
  };
}
