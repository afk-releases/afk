import { z } from "zod";
import { recordHistoryQuery } from "../store/bound/history";
import { getProduct, listProducts } from "../store/bound/products";
import { recordAfkReadsElsewhere } from "../store/bound/reach";
import { getSession } from "../store/bound/sessions";
import { callerFor } from "../reach";
import { historyTarget, type HistoryRole, type HistoryTarget } from "../history/pools";
import { BYTES, ROW_CHARS, ROWS, TIMEOUT, runHistoryQuery } from "../history/query";
import { redactHistory } from "../history/redact";
import { historyReach, isPlatformProduct } from "../history/reach";
import { currentRules } from "../redaction-rules";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * `query_history` (AFK-652, under AFK-856's Ops policy amendment): a
 * session's one read-only SELECT on afk-pg's replica, run by afk's server as
 * one of two roles no session holds. It is served only on a session's own
 * surface, which knows the caller, never on the anonymous /api/mcp. Who gets
 * which role is `history/reach.ts`'s; what each role may read is
 * k8s/afk-pg/history-grants.sql's; the caps are `history/query.ts`'s.
 */

export interface HistoryDeps {
  target(role: HistoryRole): Promise<HistoryTarget> | null;
  record: typeof recordHistoryQuery;
}

const LIVE: HistoryDeps = { target: historyTarget, record: recordHistoryQuery };

export const QUERY_HISTORY_DESCRIPTION = `Run one read-only SELECT on the board's own Postgres, afk-pg's replica: sessions and their full transcripts (session_events), todos, documents and the rest of the store, raw: the record itself, not a summary of it. Product afk's sessions read every client's rows; an exploration or a role on any other product reads only what that product reaches — the products of the same client unless the client keeps them apart, and what another client's grant opens (their clients, products, epics, todos, todo_needs, sessions, session_events and documents) — and never product afk's sessions; product afk's calls are listed in every other client's log of afk's reads; a Do, a Chat or a pass on another product is refused. Never read: the push key, push subscriptions, or sessions.runner_token_hash, so name sessions' columns rather than SELECT * from it. In sessions, a session's job is mode (null on an exploration), its label is title, and the todo it is on is attach_id where altitude = 'todo'. Each call is one statement in a read-only transaction, stopped after ${TIMEOUT}, returning at most ${ROWS} rows and ${BYTES / 1024} KB, and each row cut at ${ROW_CHARS / 1024}K characters of JSON: \`cut\` shows when either cap was reached. So aggregate in SQL rather than paging rows out, and select the parts of a payload you need (payload->>'type', left(payload::text, 500)). Every call is recorded against this session. Rows come back with secrets taken out as afk's redaction rules now read them, each a typed placeholder such as [redacted: stripe test key …4f2a], and \`redacted\` counts them; a secret no rule matches, or one a statement reshapes, can still come back: never look for, repeat, copy or use a credential you read.`;

export function historyTools(opts: { productId: string; sessionId: string }, deps: HistoryDeps = LIVE): HarnessTool[] {
  return [
    defTool(
      "query_history",
      QUERY_HISTORY_DESCRIPTION,
      {
        sql: z.string().min(1).max(20_000).describe("One SELECT (or WITH … SELECT, VALUES, TABLE). A trailing ; is fine; a second statement is refused."),
      },
      async ({ sql }) => {
        const [session, product] = await Promise.all([getSession(opts.sessionId), getProduct(opts.productId)]);
        if (!session || !product) throw new Error("query_history: this session is not known to afk");
        const reach = historyReach({ job: session.job, productSlug: product.slug, clientId: product.clientId });
        if ("refused" in reach) throw new Error(reach.refused);
        const target = deps.target(reach.role);
        if (!target) {
          throw new Error(
            "query_history is not set up on this instance: it reads afk-pg's replica, and this afk was given no connection to it",
          );
        }
        const clientId = reach.role === "client" ? reach.clientId : null;
        const platformProductId =
          reach.role === "client" ? (await listProducts()).find(isPlatformProduct)?.id : undefined;
        // The scoped role reads what the session reaches (AFK-993): its own
        // product, its client's others unless they are kept apart, and what
        // a grant opens.
        const caller = reach.role === "client" ? await callerFor(opts.sessionId) : null;
        const reached =
          caller?.kind === "session" ? { products: [...caller.read], documents: [...caller.documents] } : {};
        const { connection, schema } = await target;
        try {
          const raw = await runHistoryQuery(connection, sql, {
            ...(clientId ? { clientId } : {}),
            ...(platformProductId ? { platformProductId } : {}),
            ...reached,
            ...(schema ? { schema } : {}),
          });
          const result = redactHistory(raw, await currentRules());
          await deps.record({
            sessionId: opts.sessionId,
            clientId,
            sql,
            rows: result.rows.length,
            ms: result.ms,
            cut: result.cut ?? null,
            error: null,
          });
          if (reach.role === "platform") await logBoardWide(opts.sessionId, product.clientId, sql);
          return JSON.stringify(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await deps.record({ sessionId: opts.sessionId, clientId, sql, rows: 0, ms: 0, cut: null, error: message });
          throw new Error(`query_history: ${message.replace(/^query_history: /, "")}`);
        }
      },
    ),
  ];
}

/**
 * afk's own query read the whole board, and which clients' rows it returned
 * is not known, so it goes in every other client's log (AFK-993), in one
 * statement (AFK-5991).
 */
async function logBoardWide(sessionId: string, ownClientId: string, sql: string): Promise<void> {
  await recordAfkReadsElsewhere({ sessionId, ownClientId, kind: "history", what: "Queried history, which can read every client", detail: sql });
}
