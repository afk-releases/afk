import type { PgDb } from "./connection";
import { boardTimeZone } from "../board-calendar";
import type { AccountProvider } from "../domain/clients";
import { LIST_PRICE, pricingFor, type ModelPricing } from "../provider-pricing";
import { makeAccounts } from "./accounts";
import { prepareScanning } from "./connection";
import type { SpendLine } from "../spend-pricing";
import { sessionTodo, sessionVerifyKind, spendIdsOfTodo, spendTodos } from "./session-todo";
import { stampSpendHistory } from "./spend-history";
import { SUBJECT_EVENTS, turnSubject, turnTodos, type SubjectTodo, type TurnEvent } from "../turn-subject";
import { KIND_SPEND, VERIFY_KINDS } from "../verify-rounds";
import type { ClassifierCall, ModelUsage, ModelUsageBlob, ResearchSpend, SpendCut, SpendEntry, SpendKind, SpendRollup, SpendRow, SpendSource, SpendSpan, SpendTokens, TurnSpend } from "../domain/spend";
export type { ClassifierCall, ClassifierCost, ModelUsage, ModelUsageBlob, ResearchSpend, SpendCut, SpendEntry, SpendKind, SpendRollup, SpendRow, SpendSource, SpendSpan, SpendTokens, TurnSpend } from "../domain/spend";

/**
 * The spend ledger: one row for each thing that cost money, and the rollups
 * every surface reads off it (AFK-315, ADR 0039).
 *
 * **A row is a delta, and that is the whole point.** The CLI reports
 * `total_cost_usd` on every turn's `result`, and it is *cumulative for the
 * life of the CLI process* — 37.83 → 38.75 → 42.16 across one session's three
 * turns. Summing the field over the log therefore counts the first turn once
 * per turn that followed it: $21,103 against a true $8,868 on the board this
 * was written against. What a turn cost is the difference, and it is the
 * difference that is stored.
 *
 * `cum_usd` is kept beside it so the next delta is computable from the ledger
 * alone — no in-memory running total, nothing lost to an afk restart, and the
 * backfill and the live write are the same arithmetic over the same two
 * numbers.
 *
 * Kind — *todos*, *explorations*, *other* — is **derived at read time and
 * never stored** (`RESOLVED`). A session row is attributed through its
 * `sessions` row, so a todo that moves product moves its spend with it and
 * there is one source of truth for where work belongs.
 */

/** A span of one account's dollars (`accountSpendCosts`): `[from, to)`. */
export interface AccountSpendSpan {
  from: string;
  to: string;
  accountId: string;
}

/**
 * What to add up, and how to cut it.
 *
 * `from` is inclusive and `to` exclusive, both ISO instants, so a window
 * `[resets_at − 7 days, resets_at)` is expressed without a fencepost.
 * Everything else narrows. `by` is the grouping, and `[]` (or omitted) is the
 * grand total in one bucket.
 */
export interface SpendQuery {
  from?: string;
  to?: string;
  by?: SpendCut[];
  kind?: SpendKind;
  source?: SpendSource;
  productId?: string;
  todoId?: string;
  epicId?: string;
  sessionId?: string;
  /**
   * Only these sessions' rows (AFK-2961): what a list of sessions is priced
   * by, read by `spend`'s session index. Given empty, it is a read of no rows.
   */
  sessionIds?: string[];
  /**
   * One Claude account's rows (AFK-429): the rows stamped with it, plus
   * any unstamped row whose product's client runs on it now. See
   * `RESOLVED`.
   */
  accountId?: string;
}

/** A rollup of no rows: what a span with nothing in it totals. */
function emptyRollup(): SpendRollup {
  return { costUsd: 0, guessedUsd: 0, rows: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
}

/** That, plus who asked and what about — the whole of a classifier row. */

/** What separates a classifier label's two halves. See `classifierLabel`. */
const LABEL_SEP = " · ";

/**
 * What a classifier row's `label` says, and the only place the string is
 * made.
 *
 * **The model is in it because the model is what sets the price.** A tier
 * change should split the Other tab's line rather than blend two rates into
 * one average nobody can unpick afterwards, and a label is the only place a
 * classifier row records which model ran: the ledger has no column for it and
 * these calls leave no other trace.
 *
 * Raw aliases, not prettied — `todo-kind · sonnet` is what `CLASSIFIER_MODEL`
 * and `REST_MODEL` actually hand the CLI. Presentation is the Spend screen's,
 * and `readClassifierLabel` is how it gets the two halves back without
 * splitting a string on a middle dot itself (AFK-317).
 */
export function classifierLabel(classifier: string, model: string): string {
  return `${classifier}${LABEL_SEP}${model}`;
}

/**
 * The two halves back out of one.
 *
 * **Ask it about a row whose `source` is `classifier`**, which is the only
 * kind of row this wrote a label for. It splits on the first separator and
 * does not pretend to more: hand it an eval's label and it will answer, since
 * nothing about `afk-do · 6 cases × 2 arms` says it was not written here.
 * Null is for a label with no separator at all.
 */
export function readClassifierLabel(
  label: string | null,
): { classifier: string; model: string } | null {
  const at = label?.indexOf(LABEL_SEP) ?? -1;
  if (!label || at < 0) return null;
  return { classifier: label.slice(0, at), model: label.slice(at + LABEL_SEP.length) };
}

/**
 * Each cut's column in `RESOLVED`, and the only place a `by` term becomes
 * SQL. A closed record keyed by the union, so a new cut fails to compile
 * until it is given a column, and nothing a caller passes is interpolated.
 */
const CUTS = {
  day: "day",
  kind: "kind",
  source: "source",
  label: "label",
  product: "product_id",
  todo: "todo_id",
  epic: "epic_id",
  session: "session_id",
  row: "row_id",
  job: "job",
} as const satisfies Record<SpendCut, string>;

/** The property each cut lands on in a `SpendRollup`. */
export const CUT_KEYS = {
  day: "day",
  kind: "kind",
  source: "source",
  label: "label",
  product: "productId",
  todo: "todoId",
  epic: "epicId",
  session: "sessionId",
  row: "rowId",
  job: "job",
} as const satisfies Record<SpendCut, keyof SpendRollup>;

/**
 * Every ledger row with its attribution worked out: the kind it counts
 * towards, the product, todo and epic it belongs to, and the local day it
 * falls on. A CTE rather than a view, so changing how attribution works is
 * an edit here and not a migration on a table nobody can drop.
 *
 * **Explicit columns win over derived ones.** `product_id` is written only
 * on rows that are not a session's turn — an eval run posts it with its
 * `todo_id` (AFK-320) — so the COALESCE reads "what the row said, else where
 * its todo or its session sits". The todos come through `spendTodos`, the
 * one seam (AFK-1945): a manager's turn stamped with the todo it served, or
 * shared between several, which makes one line per todo here at its share
 * of the row's figures; otherwise the session's own todo.
 *
 * **The account is the stamped one, else the product's client's, else the
 * default** (AFK-429). A row is always stamped when written; one that
 * somehow is not follows its product's client as that client stands now.
 *
 * Days are the **installation's days** (`boardTimeZone`, AFK-2761): `at AT
 * TIME ZONE @tz`, with that zone bound as `@tz` (connections run in UTC),
 * applies the offset in force on each date, so the BST change falls in the
 * right place, which a fixed offset would not.
 *
 * **Filters reach the ledger on its own columns** (AFK-722). `prefilter` is
 * applied to `spend` itself, before any attribution is worked out, so a read
 * of one todo, one week or one account is an index range rather than the
 * whole ledger resolved and then filtered: see `filtersFor`.
 */
function resolved(prefilter: string[] = []): string {
  return `
  WITH attributed AS (
    SELECT
      sp.id                                AS row_id,
      sp.account_id                        AS stamped_account_id,
      sp.at                                AS at,
      to_char(sp.at AT TIME ZONE @tz, 'YYYY-MM-DD') AS day,
      sp.source                            AS source,
      sp.label                             AS label,
      sp.cost_usd * st.share               AS cost_usd,
      sp.guessed_usd * st.share            AS guessed_usd,
      sp.input_tokens * st.share           AS input_tokens,
      sp.output_tokens * st.share          AS output_tokens,
      sp.cache_read_tokens * st.share      AS cache_read_tokens,
      sp.cache_creation_tokens * st.share  AS cache_creation_tokens,
      sp.session_id                        AS session_id,
      CASE
        WHEN sp.source <> 'session'                   THEN 'other'
        WHEN st.todo_id IS NOT NULL                   THEN 'todos'
        ELSE 'explorations'
      END                                  AS kind,
      -- A standing role's job (AFK-345, RoleJob in domain/jobs.ts) — the same
      -- strings sessions.mode holds for a role session — and a Verify's,
      -- by what it reviewed (AFK-1894), read from its kind (AFK-2008,
      -- KIND_SPEND): 'verify' a Do's change (AFK-1748), which spends on a
      -- todo, 'verify_plan' an exploration's draft (AFK-1750) and
      -- 'verify_range' a release's range (AFK-1749), which spend on none.
      -- And afk's go-ahead check's (AFK-10942), charged to a Do's todo, and a conversation reader's (AFK-14297).
      -- Nothing else the column can carry, so listing them here is safe.
      CASE
        WHEN ss.mode IN ('product_manager', 'ux_manager', 'tech_lead', 'ops_manager', 'security_lead', 'delivery_lead', 'architect', 'go_ahead', 'conversation')
        THEN ss.mode
        ELSE CASE ${sessionVerifyKind("ss")} ${VERIFY_KINDS.map((k) => `WHEN '${k}' THEN '${KIND_SPEND[k].job}'`).join(" ")} END
      END                                  AS job,
      st.todo_id                           AS todo_id,
      t.epic_id                            AS epic_id,
      COALESCE(
        sp.product_id,
        t.product_id,
        CASE WHEN ss.altitude = 'product' THEN ss.attach_id END
      )                                    AS product_id
    FROM spend sp
    LEFT JOIN sessions ss ON ss.id = sp.session_id
    -- The todos the row is spent on, each with its share (AFK-1945): a
    -- manager's turn's, stamped, else the session's own, or a Verify's
    -- (AFK-1748). A row shared by several todos is one row per todo here.
    CROSS JOIN LATERAL ${spendTodos("sp", "ss")} st
    LEFT JOIN todos t
      ON t.id = st.todo_id
    ${prefilter.length ? `WHERE ${prefilter.join(" AND ")}` : ""}
  ),
  resolved AS (
    SELECT a.*,
           -- A row with no stamp is its product's pool's first account,
           -- else its client's, else All clients' (AFK-2754).
           COALESCE(
             a.stamped_account_id,
             (SELECT m.account_id FROM account_pool_members m
               WHERE m.product_id = a.product_id ORDER BY m.seq LIMIT 1),
             (SELECT m.account_id FROM products p JOIN account_pool_members m ON m.client_id = p.client_id
               WHERE p.id = a.product_id ORDER BY m.seq LIMIT 1),
             (SELECT m.account_id FROM account_pool_members m
               WHERE m.client_id IS NULL AND m.product_id IS NULL ORDER BY m.seq LIMIT 1)
           )                               AS account_id
      FROM attributed a
  )
`;
}

/** What `filtersFor` makes of a query. */
interface Filters {
  /** On `spend`'s own columns and its session's: every row the query could want, by index. */
  prefilter: string[];
  /** On the resolved columns: exactly the rows it does want. */
  where: string[];
  params: Record<string, unknown>;
}

/**
 * A query's filters, twice over (AFK-722). Time, source and session are
 * stored columns and filter exactly. A todo or an epic is the row's own
 * `todo_id`, its shares, or else its session's todo, which `spend`'s and
 * `spend_shares`'s indexes reach as ids, and then exactly on the resolved
 * line, since a shared row resolves to one line per todo. A product and an
 * account are derived through a COALESCE nothing can index, so `prefilter`
 * keeps every row that could resolve to them and `where` keeps the ones
 * that do; `kind` is derived and filters only after.
 */
function filtersFor(query: Omit<SpendQuery, "by">): Filters {
  const prefilter: string[] = [];
  const where: string[] = [];
  const params: Record<string, unknown> = { tz: boardTimeZone() };
  if (query.from) (prefilter.push("sp.at >= @from"), (params.from = query.from));
  if (query.to) (prefilter.push("sp.at < @to"), (params.to = query.to));
  if (query.source) (prefilter.push("sp.source = @source"), (params.source = query.source));
  if (query.sessionId)
    (prefilter.push("sp.session_id = @sessionId"), (params.sessionId = query.sessionId));
  if (query.sessionIds) {
    prefilter.push("sp.session_id = ANY(ARRAY(SELECT json_array_elements_text(@sessionIds::json)))");
    params.sessionIds = JSON.stringify(query.sessionIds);
  }
  if (query.todoId) {
    params.todoId = query.todoId;
    prefilter.push(`sp.id IN ${spendIdsOfTodo("@todoId")}`);
    // A row shared by several todos resolves to one line per todo.
    where.push("todo_id = @todoId");
  }
  if (query.epicId) {
    params.epicId = query.epicId;
    prefilter.push(`sp.id IN (
      SELECT id FROM spend WHERE todo_id IN (SELECT id FROM todos WHERE epic_id = @epicId)
      UNION SELECT sh.spend_id FROM spend_shares sh JOIN todos st ON st.id = sh.todo_id WHERE st.epic_id = @epicId
      UNION SELECT id FROM spend WHERE session_id IN
        (SELECT s.id FROM sessions s JOIN todos et ON et.id = s.attach_id
          WHERE s.altitude = 'todo' AND et.epic_id = @epicId
         UNION SELECT v.session_id FROM verifications v JOIN todos vt ON vt.id = v.todo_id
          WHERE vt.epic_id = @epicId AND v.session_id IS NOT NULL))`);
    where.push("epic_id = @epicId");
  }
  if (query.productId) {
    params.productId = query.productId;
    // A product is decided in `resolved()`, so `prefilter` keeps a superset
    // of its rows, by one of two rules, and `where` keeps exactly the rows
    // on the product. A list of sessions already bounds the rows, by
    // `idx_spend_session` (AFK-2961), so it adds neither. A window's start
    // bounds them by `idx_spend_at` (AFK-3224): each row in it is tested on its own
    // columns and its session's, whose todo comes from `sessionTodo`, and
    // only rows that could resolve to the product go on to be resolved. A
    // stamp on another product drops the row outright, since the stamp is
    // what the row resolves to. That reads every product's rows in the
    // window, so a long window over a small product reads more than the
    // product's set would. read_spend (AFK-10241) reads a product over up
    // to 31 days (`MAX_WINDOW_DAYS` in `tools/spend.ts`), and the Spend
    // screen over its account's window, a week or a calendar month.
    // Only a read with no start takes the set, built from the product's
    // whole history.
    const todos = "(SELECT id FROM todos WHERE product_id = @productId)";
    const shares = "SELECT sh.spend_id FROM spend_shares sh JOIN todos st ON st.id = sh.todo_id WHERE st.product_id = @productId";
    if (query.sessionIds) {
      // The sessions bound it.
    } else if (query.from) {
      prefilter.push(`(sp.product_id = @productId OR (sp.product_id IS NULL AND (
        (ss.altitude = 'product' AND ss.attach_id = @productId)
        OR COALESCE(sp.todo_id, ${sessionTodo("ss")}) IN ${todos}
        OR sp.id IN (${shares}))))`);
    } else {
      prefilter.push(`sp.id IN (
      SELECT id FROM spend WHERE product_id = @productId
      UNION SELECT id FROM spend WHERE todo_id IN ${todos}
      UNION ${shares}
      UNION SELECT id FROM spend WHERE session_id IN
        (SELECT id FROM sessions WHERE altitude = 'product' AND attach_id = @productId
         UNION SELECT s.id FROM sessions s JOIN todos pt ON pt.id = s.attach_id
          WHERE s.altitude = 'todo' AND pt.product_id = @productId))`);
    }
    where.push("product_id = @productId");
  }
  if (query.accountId) {
    params.accountId = query.accountId;
    // An unstamped row follows its product's client (`RESOLVED`).
    prefilter.push("(sp.account_id = @accountId OR sp.account_id IS NULL)");
    where.push("account_id = @accountId");
  }
  if (query.kind) (where.push("kind = @kind"), (params.kind = query.kind));
  return { prefilter, where, params };
}

/**
 * Is this result the first one of a new CLI process — the moment the
 * cumulative figures restart from zero?
 *
 * **Two triggers, and both earn their place.** The CLI names its process in
 * every `init` it emits: `messaging_socket_path` is `/tmp/cc-socks/<pid>.sock`,
 * and it is on all 2,200 inits in the log back to the first event stored. A
 * change of it is the boundary. A fallen `cum` is the second trigger and the
 * fallback where the key is unknown on either side — one result in the log
 * has no `init` before it at all, and pids are reused across sessions.
 *
 * The second trigger is not merely insurance. The SDK documents a third way
 * the running total restarts: **a mid-session `/clear` resets it**, inside
 * one process and so under an unchanged key. Only the fallen `cum` sees that
 * one.
 *
 * Measured over the board's 2,169 results on 2026-09-19: the key finds 199
 * boundaries against the fallen-cum rule's 167, and `cum` never once falls
 * *within* one key, so the two never contradict. The 32 extra are revives
 * whose first turn cost more than the dead process's whole run — for those
 * the fallen-cum rule charges a difference instead of the lot, losing ~$100
 * over the log.
 *
 * **A changed key is not a fresh counter when the new one carries the old**
 * (AFK-396). A process that `--resume`s a conversation can pick up the dead
 * one's running total: its first `result` reports `total_cost_usd` and
 * `modelUsage` continuing from where the last one stopped. Booking that
 * whole charged the demo of 23 Sep $205 for about $72 of work, and ~$270
 * across the ledger. `carriesCounter` is the exception to the key trigger;
 * see it for the signature and what it costs.
 */
export function startsNewProcess(
  previous: {
    cumUsd: number;
    cliProcess: string | null;
    modelUsage?: ModelUsageBlob | null;
  } | null,
  current: { cumUsd: number; cliProcess: string | null; modelUsage?: ModelUsageBlob | null },
): boolean {
  if (!previous) return true;
  if (current.cumUsd < previous.cumUsd) return true;
  const keyChanged =
    previous.cliProcess !== null &&
    current.cliProcess !== null &&
    previous.cliProcess !== current.cliProcess;
  return keyChanged && !carriesCounter(previous.modelUsage, current.modelUsage);
}

/** The five figures of a model's block that only ever grow within one counter. */
const CARRIED_FIGURES = [
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "costUSD",
] as const satisfies readonly (keyof ModelUsage)[];

/**
 * Does this `modelUsage` continue the previous one's counter — every model
 * the previous blob names present here, with none of its five figures below
 * where it was?
 *
 * Only asked across a changed key whose `cum` did not fall (`startsNewProcess`
 * settles a fallen one first). There the evidence is unmistakable when it is
 * there: a revive of a client's Do carried an Opus block of exactly 57,928 output
 * tokens at $5.6731566, byte-identical, through four later processes that ran
 * only Fable, while the Fable block grew across them (cache reads 29.7M →
 * 32.0M → 35.7M → 39.6M). A counter that truly restarted at zero has no
 * business holding a model it never ran.
 *
 * **Why the signature and not "the cum rose".** Of the 298 process boundaries
 * on the ledger when this was written, 226 fell (fresh, certainly), 9 carried
 * a byte-identical block and 22 more carried every figure up — the 31 this
 * rule makes continuations — and 41 rose *without* the signature. Those 41
 * are the case `startsNewProcess` was written for, a fresh revive whose first
 * turn outspent the whole dead process, and they stay fresh.
 *
 * **What it can get wrong, and why that is the smaller error.** A genuinely
 * fresh process whose first result happens to dominate every figure of the
 * dead one's — one model, first turn larger than the whole previous run on
 * all five counts — is charged a difference instead of the lot: an
 * undercount bounded by the dead process's own run. Missing a carry-over
 * instead charges the conversation's *entire* history again, every revive.
 * One is a slice; the other compounds. And a blob-less side (no `modelUsage`
 * on either result) is never a continuation, so the rule changes nothing
 * where it has no evidence.
 */
export function carriesCounter(
  previous: ModelUsageBlob | null | undefined,
  current: ModelUsageBlob | null | undefined,
): boolean {
  const models = Object.entries(previous ?? {});
  if (!models.length || !current) return false;
  return models.every(([model, before]) => {
    const now = current[model];
    return !!now && CARRIED_FIGURES.every((f) => (now[f] ?? 0) >= (before[f] ?? 0));
  });
}

/** What the last charged turn left, which the next one is measured against. */
interface Charged {
  cumUsd: number;
  cliProcess: string | null;
  modelUsage: ModelUsageBlob | null;
}

/**
 * The delta rule, whole: what one result costs and the tokens it used, given
 * the last turn charged. The one arithmetic the live write, the backfill and
 * the repair all apply, so none of them can drift from the others.
 */
export function chargeTurn(
  previous: Charged | null,
  current: Charged,
  pricing: ModelPricing = LIST_PRICE,
): { costUsd: number; guessedUsd: number } & SpendTokens {
  const fresh = startsNewProcess(previous, current);
  const before = fresh ? null : previous!.modelUsage;
  const { premium, guessed } = modelCharges(current.modelUsage, before, pricing);
  const costUsd = (fresh ? current.cumUsd : current.cumUsd - previous!.cumUsd) + premium;
  return {
    costUsd,
    guessedUsd: Math.max(0, Math.min(guessed, costUsd)),
    ...tokenDelta(current.modelUsage, before),
  };
}

/**
 * What one turn's models add to the CLI's own delta (AFK-840): each model's
 * share of the turn, from its cumulative `costUSD` less the last turn's, is
 * the dollars it cost. `premium` is what the account's provider charges over
 * that (`ModelPricing`: Bedrock's regional profiles, 10%), and `guessed` is
 * the share, premium included, that the CLI priced at a guessed rate
 * (`costBasis: 'unknown'`). A model new in this turn counts whole, as in
 * `tokenDelta`.
 */
export function modelCharges(
  current: ModelUsageBlob | null | undefined,
  previous: ModelUsageBlob | null | undefined,
  pricing: ModelPricing,
): { premium: number; guessed: number } {
  let premium = 0;
  let guessed = 0;
  for (const [model, now] of Object.entries(current ?? {})) {
    const cost = gain(now.costUSD, previous?.[model]?.costUSD);
    const multiplier = pricing(model);
    premium += cost * (multiplier - 1);
    if (now.costBasis === "unknown") guessed += cost * multiplier;
  }
  return { premium, guessed };
}

/**
 * The tokens one turn used: this result's cumulative `modelUsage` less the
 * last one's, per model, summed.
 *
 * **Not `usage`.** The `usage` object on a result is per-turn and needs no
 * arithmetic, which makes it the obvious choice and the wrong one: it counts
 * the main thread only. Against `modelUsage` it falls short on 59 turns of
 * the log — 42 of them with `subagent_stats.spawned > 0` — by 26.6M tokens in
 * all. `modelUsage` is also where the dollars come from (`costUSD` sums to
 * `total_cost_usd`), so taking both from it is what makes a row's tokens and
 * its cost describe the same work.
 *
 * A model absent from `previous` counts whole: it is new in this turn. A
 * count that went backwards is floored at zero rather than subtracted, which
 * cannot happen within a process and would be noise if it did.
 */
export function tokenDelta(
  current: ModelUsageBlob | null | undefined,
  previous: ModelUsageBlob | null | undefined,
): SpendTokens {
  const total: SpendTokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
  for (const [model, now] of Object.entries(current ?? {})) {
    const before = previous?.[model];
    total.inputTokens += gain(now.inputTokens, before?.inputTokens);
    total.outputTokens += gain(now.outputTokens, before?.outputTokens);
    total.cacheReadTokens += gain(now.cacheReadInputTokens, before?.cacheReadInputTokens);
    total.cacheCreationTokens += gain(
      now.cacheCreationInputTokens,
      before?.cacheCreationInputTokens,
    );
  }
  return total;
}

const gain = (now: number | undefined, before: number | undefined) =>
  Math.max(0, (now ?? 0) - (before ?? 0));

/** A row of `spend` as Postgres hands it back. */
interface LedgerRow {
  id: number;
  at: string;
  source: SpendSource;
  session_id: string | null;
  product_id: string | null;
  todo_id: string | null;
  label: string | null;
  account_id: string | null;
  cost_usd: number;
  guessed_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

const toRow = (r: LedgerRow): SpendRow => ({
  id: r.id,
  at: r.at,
  source: r.source,
  sessionId: r.session_id,
  productId: r.product_id,
  todoId: r.todo_id,
  label: r.label,
  accountId: r.account_id,
  costUsd: r.cost_usd,
  guessedUsd: r.guessed_usd ?? 0,
  inputTokens: r.input_tokens,
  outputTokens: r.output_tokens,
  cacheReadTokens: r.cache_read_tokens,
  cacheCreationTokens: r.cache_creation_tokens,
});

/**
 * Who hears that the ledger moved (AFK-722): the store's kept rates of closed
 * windows, which a row written into one of them unsettles.
 */
export interface LedgerWatch {
  spentAt(at: string): void;
  forgetAll(): void;
}

export function makeSpend(db: PgDb, watch?: LedgerWatch) {
  const written = (row: SpendRow): SpendRow => (watch?.spentAt(row.at), row);
  // How the account's provider prices a turn (AFK-840): Bedrock's regional
  // profiles carry a premium over the CLI's dollars, every other provider is
  // at list.
  const accounts = makeAccounts(db);
  const pricingOf = async (accountId: string | null | undefined): Promise<ModelPricing> =>
    accountId ? pricingFor((await accounts.getAccount(accountId))?.provider) : LIST_PRICE;
  // `RETURNING *` hands back the row as written, so a charge is one round
  // trip and not two (AFK-726): reading it back by id was a second
  // statement for figures this one already had. A conflict returns nothing,
  // which is how a turn already on the ledger reads as
  // "nothing new".
  const insert = db.prepare(`
    INSERT INTO spend (
      at, source, session_id, product_id, todo_id, label, account_id,
      cost_usd, guessed_usd, cum_usd, cli_process,
      input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
      cum_model_usage, event_seq
    ) VALUES (
      @at, @source, @session_id, @product_id, @todo_id, @label, @account_id,
      @cost_usd, @guessed_usd, @cum_usd, @cli_process,
      @input_tokens, @output_tokens, @cache_read_tokens, @cache_creation_tokens,
      @cum_model_usage, @event_seq
    )
    ON CONFLICT DO NOTHING
    RETURNING *
  `);

  /**
   * The last turn this session charged, which is what the next delta is
   * measured against.
   *
   * `source = 'session'` matters: an eval run posts a row naming the session
   * that started it (AFK-320), and taking that for the previous turn would
   * measure the next turn's cost against an eval's dollars.
   */
  const lastTurn = db.prepare(`
    SELECT cum_usd, cli_process, cum_model_usage, event_seq
      FROM spend
     WHERE session_id = ? AND source = 'session' AND event_seq IS NOT NULL
     ORDER BY event_seq DESC
     LIMIT 1
  `);

  // Whose a session is, for its turns' subjects (AFK-1945): its client, and
  // whether it has a todo of its own, whose turns are never stamped.
  const sessionOwner = db.prepare(`
    SELECT ${sessionTodo("s")} AS todo_id,
           CASE WHEN s.altitude = 'client' THEN s.attach_id ELSE p.client_id END AS client_id
      FROM sessions s LEFT JOIN products p ON s.altitude = 'product' AND p.id = s.attach_id
     WHERE s.id = ?
  `);
  // The events a turn's subject is read from, logged between the session's
  // last charged turn and this one: a seek on `(session_id, seq)`, with
  // `(type || '')` keeping the planner off `idx_events_type_at`, as
  // `sessionTurns` does.
  const turnEvents = db.prepare(`
    SELECT type, payload FROM session_events
     WHERE session_id = @session AND seq > @after AND seq < @seq
       AND (type || '') IN (SELECT json_array_elements_text(@types::json))
     ORDER BY seq
  `);
  const todosOfRefs = db.prepare(`
    SELECT t.ref, t.id, p.client_id AS "clientId" FROM todos t JOIN products p ON p.id = t.product_id
     WHERE t.ref IN (SELECT json_array_elements_text(@refs::json))
  `);
  const insertShares = db.prepare(`
    INSERT INTO spend_shares (spend_id, todo_id, share)
    SELECT @id, v, 1.0 / json_array_length(@ids::json) FROM json_array_elements_text(@ids::json) AS v
    ON CONFLICT DO NOTHING
  `);

  /**
   * The todos a session's turn served (AFK-1945), from the events logged
   * since its last charged turn (`after`) up to its `result` (`seq`), and
   * that result's `origin`: `turnSubject` over them, resolved on the
   * session's client. Empty for a session with a todo of its own.
   */
  async function turnTodosOf(sessionId: string, after: number, seq: number, origin: unknown): Promise<string[]> {
    const owner = (await sessionOwner.get(sessionId)) as { todo_id: string | null; client_id: string | null } | undefined;
    if (!owner || owner.todo_id !== null) return [];
    const events = (await turnEvents.all({ session: sessionId, after, seq, types: JSON.stringify(SUBJECT_EVENTS) })) as TurnEvent[];
    const refs = turnSubject(events, origin);
    if (refs.length === 0) return [];
    const todos = (await todosOfRefs.all({ refs: JSON.stringify(refs) })) as ({ ref: string } & SubjectTodo)[];
    return turnTodos(refs, new Map(todos.map((t) => [t.ref, t])), owner.client_id);
  }

  /** Stamp a row with the todos its turn served: one on the row, several as shares. */
  async function stamp(rowId: number, todos: readonly string[]): Promise<void> {
    if (todos.length > 1) await insertShares.run({ id: rowId, ids: JSON.stringify(todos) });
  }

  /**
   * Charge one turn to its session.
   *
   * Returns the row written, or null when the turn moved nothing — a result
   * whose cumulative figure is where the last one left it costs nothing, and
   * a ledger of zeroes is a ledger nobody can read. Skipping is safe because
   * the next delta is measured against `cum_usd`, and a zero-delta result's
   * `cum_usd` is by definition the one already stored.
   *
   * Idempotent through `event_seq`: the same stored `result` cannot be
   * charged twice, which is what lets the backfill run beside the live write.
   *
   * One transaction: the delta is measured against the last row, so two
   * turns of one session charged at once must not both read the same one.
   * The pump hands a session's results over one at a time, but it is not the
   * only writer of a session's turns: `backfillSessionSpend`, run as a
   * server adopts a runner, charges the same session's missed turns while
   * its pump may already be charging new ones, and either one reading the
   * last row before the other's insert lands would measure against a turn
   * that is no longer the last. The lock is what keeps the two apart, so it
   * stays even though the re-read it once also covered has gone.
   */
  async function recordTurnSpend(turn: TurnSpend): Promise<SpendRow | null> {
    return db.transaction(async () => recordTurnSpendNow(turn))();
  }

  async function recordTurnSpendNow(turn: TurnSpend): Promise<SpendRow | null> {
    const previous = (await lastTurn.get(turn.sessionId)) as
      | { cum_usd: number; cli_process: string | null; cum_model_usage: string | null; event_seq: number }
      | undefined;
    const { costUsd, ...tokens } = chargeTurn(
      previous
        ? {
            cumUsd: previous.cum_usd,
            cliProcess: previous.cli_process,
            modelUsage: parseBlob(previous.cum_model_usage),
          }
        : null,
      { cumUsd: turn.cumUsd, cliProcess: turn.cliProcess ?? null, modelUsage: turn.modelUsage ?? null },
      await pricingOf(turn.accountId),
    );
    if (!(costUsd > 0)) return null;
    // What the turn served, stamped as the row is written (AFK-1945).
    const todos = await turnTodosOf(turn.sessionId, Number(previous?.event_seq ?? 0), turn.eventSeq, turn.origin);
    const row = (await insert.get({
      at: turn.at ?? new Date().toISOString(),
      source: "session",
      session_id: turn.sessionId,
      product_id: null,
      todo_id: todos.length === 1 ? todos[0] : null,
      label: turn.label ?? null,
      account_id: turn.accountId,
      cost_usd: costUsd,
      guessed_usd: tokens.guessedUsd,
      cum_usd: turn.cumUsd,
      cli_process: turn.cliProcess ?? null,
      input_tokens: tokens.inputTokens,
      output_tokens: tokens.outputTokens,
      cache_read_tokens: tokens.cacheReadTokens,
      cache_creation_tokens: tokens.cacheCreationTokens,
      cum_model_usage: turn.modelUsage ? JSON.stringify(turn.modelUsage) : null,
      event_seq: turn.eventSeq,
    })) as LedgerRow | undefined;
    if (!row) return null;
    await stamp(Number(row.id), todos);
    return written(toRow(row));
  }

  /**
   * The `result`s and `init`s one session logged after a seq, in order: what
   * `backfillSessionSpend` charges, and the CLI process each result ran in.
   *
   * A seek on `idx_events_session`, `(session_id, seq)`, and nothing wider:
   * `(type || '')` keeps the planner off `idx_events_type_at`, where an
   * `sdk` seek walks nearly the whole table (ADR 0048). Which payloads are
   * results or inits is asked of the rows that seek finds, in the outer
   * query, so only those come back over the wire.
   */
  const sessionTurns = db.prepare(`
    SELECT seq, at, proc, cum, model_usage, origin FROM (
      SELECT seq, created_at AS at,
             CASE WHEN payload ->> 'subtype' = 'init'
                  THEN payload ->> 'messaging_socket_path' END AS proc,
             CASE WHEN payload ->> 'type' = 'result'
                  THEN (payload ->> 'total_cost_usd')::double precision END AS cum,
             CASE WHEN payload ->> 'type' = 'result'
                  THEN payload ->> 'modelUsage' END AS model_usage,
             CASE WHEN payload ->> 'type' = 'result'
                  THEN payload -> 'origin' END AS origin
        FROM session_events
       WHERE session_id = ? AND seq > ? AND (type || '') = 'sdk'
    ) e
     WHERE e.proc IS NOT NULL OR e.cum IS NOT NULL
     ORDER BY seq
  `);

  /** Several turns' rows in one statement, each handing back its `at`. */
  const insertTurns = db.prepare(`
    INSERT INTO spend (
      at, source, session_id, todo_id, label, account_id, cost_usd, guessed_usd, cum_usd, cli_process,
      input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
      cum_model_usage, event_seq
    )
    SELECT r.at, 'session', r."sessionId", r."todoId", NULL, r."accountId", r."costUsd", COALESCE(r."guessedUsd", 0), r."cumUsd", r."cliProcess",
           r."inputTokens", r."outputTokens", r."cacheReadTokens", r."cacheCreationTokens",
           r."cumModelUsage", r."eventSeq"
      FROM json_to_recordset(?::json) AS r(
        at timestamptz, "sessionId" text, "todoId" text, "accountId" text, "costUsd" float8, "guessedUsd" float8, "cumUsd" float8, "cliProcess" text,
        "inputTokens" bigint, "outputTokens" bigint, "cacheReadTokens" bigint, "cacheCreationTokens" bigint,
        "cumModelUsage" text, "eventSeq" bigint
      )
    ON CONFLICT DO NOTHING
    RETURNING id, at, event_seq
  `);

  /**
   * Charge one session's turns that the ledger has not seen, from its own
   * log, and return how many rows were new: what a server adopting a runner
   * runs, for the turns that finished while no server was listening.
   *
   * `backfillSpend`'s arithmetic over one session's tail instead of the whole
   * log. It picks up where the ledger stops — after the newest `event_seq`
   * the session already has, measured against that row — so it reads only
   * what is missing, through `(session_id, seq)`, where the whole-log form
   * walks 4.4M rows from a script. The process in effect at that row is the
   * one it recorded, so a result before the next `init` is still known to
   * run in it, exactly as the whole-log form's carried `init` says.
   *
   * Idempotent through `event_seq`, like every other writer of turns, and
   * inside the transaction for the reason `recordTurnSpend` gives: the pump
   * of the session being adopted may be charging its newest turn meanwhile.
   */
  async function backfillSessionSpend(sessionId: string, spawnAccountId?: string): Promise<number> {
    // The account the adopting server says the process was spawned on
    // (AFK-1133), else resolved before the lock, being a read that nothing
    // here changes. As in `backfillSpend`, the log never recorded it.
    const accountId = spawnAccountId ?? (await makeAccounts(db).accountOfSessionRecord(sessionId)).id;
    const pricing = await pricingOf(accountId);
    const ats = await db.transaction(async () => {
      const last = (await lastTurn.get(sessionId)) as
        | { cum_usd: number; cli_process: string | null; cum_model_usage: string | null; event_seq: number }
        | undefined;
      let previous: Charged | null = last
        ? { cumUsd: last.cum_usd, cliProcess: last.cli_process, modelUsage: parseBlob(last.cum_model_usage) }
        : null;
      let proc = last?.cli_process ?? null;
      const rows: (BackfilledRow & { accountId: string; todoId: string | null })[] = [];
      const shared = new Map<number, string[]>();
      // Each turn's subject is read from the events since the turn charged
      // before it, as the live write reads it (AFK-1945).
      let after = Number(last?.event_seq ?? 0);
      const logged = (await sessionTurns.all(sessionId, last?.event_seq ?? 0)) as {
        seq: number;
        at: string;
        proc: string | null;
        cum: number | null;
        model_usage: string | null;
        origin: unknown;
      }[];
      for (const e of logged) {
        if (e.cum === null) {
          proc = e.proc;
          continue;
        }
        const current = { cumUsd: e.cum, cliProcess: proc, modelUsage: parseBlob(e.model_usage) };
        const { costUsd, ...tokens } = chargeTurn(previous, current, pricing);
        // `previous` does not advance over a result that charged nothing,
        // as in `backfilledRows`.
        if (!(costUsd > 0)) continue;
        const todos = await turnTodosOf(sessionId, after, Number(e.seq), e.origin);
        after = Number(e.seq);
        if (todos.length > 1) shared.set(Number(e.seq), todos);
        rows.push({
          eventSeq: e.seq,
          sessionId,
          todoId: todos.length === 1 ? todos[0] : null,
          accountId,
          at: e.at,
          costUsd,
          cumUsd: e.cum,
          cliProcess: proc,
          cumModelUsage: e.model_usage,
          ...tokens,
        });
        previous = current;
      }
      if (rows.length === 0) return [];
      const inserted = (await insertTurns.all(JSON.stringify(rows))) as { id: number; at: string; event_seq: number }[];
      for (const r of inserted) await stamp(Number(r.id), shared.get(Number(r.event_seq)) ?? []);
      return inserted;
    })();
    for (const { at } of ats) watch?.spentAt(at);
    return ats.length;
  }

  /**
   * Charge something that is not a session's turn: a classifier call
   * (AFK-319), an eval run (AFK-320).
   *
   * Each of those is its own CLI process reporting once, so the figure it
   * hands over *is* the delta and there is nothing cumulative to carry —
   * `cum_usd` and `cli_process` stay null, and nothing measures a later row
   * against this one.
   *
   * `source` is what makes a row *other*, never `session_id`: an eval a
   * todo's session started names that session, and still belongs in the Other
   * column while counting towards that todo's total.
   */
  async function recordSpend(entry: SpendEntry): Promise<SpendRow | null> {
    if (!(entry.costUsd > 0)) return null;
    const row = (await insert.get({
      at: entry.at ?? new Date().toISOString(),
      source: entry.source,
      session_id: entry.sessionId ?? null,
      product_id: entry.productId ?? null,
      todo_id: entry.todoId ?? null,
      label: entry.label ?? null,
      account_id: entry.accountId ?? null,
      cost_usd: entry.costUsd,
      guessed_usd: entry.guessedUsd ?? 0,
      cum_usd: null,
      cli_process: null,
      input_tokens: entry.inputTokens ?? 0,
      output_tokens: entry.outputTokens ?? 0,
      cache_read_tokens: entry.cacheReadTokens ?? 0,
      cache_creation_tokens: entry.cacheCreationTokens ?? 0,
      cum_model_usage: null,
      event_seq: null,
    })) as LedgerRow | undefined;
    if (!row) return null;
    return written(toRow(row));
  }

  /**
   * Many rows that are not a session's turn at once (AFK-3082), each as
   * `recordSpend` writes it, in statements of `BACKFILL_CHUNK` rows: how
   * the route budgets' unit puts a week of the board's spend on a board
   * without a round trip a row. A row naming `shares` is written alone and
   * shared between those todos in equal parts, as a manager's turn that
   * served several is (AFK-1945). Rows costing nothing are left out, as
   * `recordSpend` leaves them. Returns how many were written.
   */
  const insertRows = db.prepare(`
    INSERT INTO spend (
      at, source, session_id, product_id, todo_id, label, account_id, cost_usd, guessed_usd,
      input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens
    )
    SELECT r.at, r.source, r."sessionId", r."productId", r."todoId", r.label, r."accountId", r."costUsd", COALESCE(r."guessedUsd", 0),
           COALESCE(r."inputTokens", 0), COALESCE(r."outputTokens", 0), COALESCE(r."cacheReadTokens", 0), COALESCE(r."cacheCreationTokens", 0)
      FROM json_to_recordset(?::json) AS r(
        at timestamptz, source text, "sessionId" text, "productId" text, "todoId" text, label text, "accountId" text, "costUsd" float8, "guessedUsd" float8,
        "inputTokens" bigint, "outputTokens" bigint, "cacheReadTokens" bigint, "cacheCreationTokens" bigint
      )
  `);
  async function importSpend(entries: readonly (SpendEntry & { shares?: readonly string[] })[]): Promise<number> {
    const rows = entries.filter((e) => e.costUsd > 0);
    let n = 0;
    for (const e of rows.filter((r) => r.shares?.length)) {
      const row = await recordSpend(e);
      if (row && e.shares!.length > 1) await insertShares.run({ id: row.id, ids: JSON.stringify(e.shares) });
      n += row ? 1 : 0;
    }
    const plain = rows.filter((r) => !r.shares?.length).map(({ shares: _, ...r }) => ({ ...r, at: r.at ?? new Date().toISOString() }));
    for (const chunk of chunksOf(plain, BACKFILL_CHUNK)) {
      n += (await insertRows.run(JSON.stringify(chunk))).changes;
      for (const r of chunk) watch?.spentAt(r.at);
    }
    return n;
  }

  /**
   * Charge one classifier call — a todo being given a kind, a turn-end being
   * asked why it stopped (AFK-319).
   *
   * **The arithmetic is `recordTurnSpend`'s, collapsed by a fact about these
   * calls.** Each is a bare `query()` that spawns a CLI, answers once and
   * exits, so the process reports exactly one `result`: its cumulative
   * `total_cost_usd` *is* the whole delta, and its cumulative `modelUsage`
   * *is* the whole token count. Nothing is measured against a row before it,
   * which is why `cum_usd` and `cli_process` stay null on these rows and why
   * this cannot drift out of step with a live write the way a session's
   * running total can.
   *
   * Tokens from `modelUsage` and never from `usage`, for the reason
   * `tokenDelta` gives: it is where the dollars come from, so it is what
   * makes a row's tokens and its cost describe the same work. Here the two
   * fields should agree — one turn, no tools, no subagents — and taking the
   * one the rest of the ledger takes means there is no second rule to keep
   * true if they ever stop agreeing.
   *
   * **`product_id` and nothing else.** No `todo_id`, because a classifier
   * call is overhead of the platform rather than a cost of the todo it
   * happened to be reading — and no `session_id` either, which is the same
   * decision rather than a second one: `RESOLVED` derives a `todo_id` from
   * any row naming a todo-altitude session, so a rest verdict carrying the
   * session whose turn it judged would land in that todo's total by the back
   * door. The session is resolved to its product by the caller and then
   * dropped. What is lost is provenance the Spend screen does not draw:
   * *other* aggregates by `label`, which is per classifier and per model.
   */
  async function recordClassifierSpend(call: ClassifierCall): Promise<SpendRow | null> {
    return recordSpend({
      source: "classifier",
      at: call.at,
      productId: call.productId ?? null,
      accountId: call.accountId,
      label: classifierLabel(call.classifier, call.model),
      // One process reporting once, so the whole figure is the delta;
      // priced by the account's provider as a turn is (AFK-840).
      ...chargeTurn(
        null,
        { cumUsd: call.cumUsd, cliProcess: null, modelUsage: call.modelUsage ?? null },
        await pricingOf(call.accountId),
      ),
    });
  }

  /**
   * What a session's research cost (AFK-1007): the research session's turn
   * and afk's judge of the request, each charged to the session that asked,
   * as its own spend. `source` 'session' with no `event_seq`, so the
   * session's own turns are still measured against its own last turn, and
   * the cost lands in its todo's total. Priced by the account's provider.
   */
  async function recordResearchSpend(call: ResearchSpend): Promise<SpendRow | null> {
    return recordSpend({
      source: "session",
      at: call.at,
      sessionId: call.sessionId,
      productId: call.productId ?? null,
      accountId: call.accountId,
      label: call.label,
      ...chargeTurn(
        null,
        { cumUsd: call.cumUsd, cliProcess: null, modelUsage: call.modelUsage ?? null },
        await pricingOf(call.accountId),
      ),
    });
  }

  /**
   * Add the ledger up, cut however the caller asks.
   *
   * One read rather than a function per cut, because the cuts multiply: the
   * Spend screen wants day×kind and product×kind, the panes want one todo,
   * one epic or one session, and AFK-316 wants any of those inside a single
   * limit window. Every one of them is this query with a different `by` and a
   * different range.
   *
   * Rows the cut cannot place come back under a null key rather than being
   * dropped — grouping by todo puts every exploration in one null bucket —
   * so a rollup always sums to the total over the same range. Narrow with
   * `kind` where that is not what you want.
   *
   * Ordered dearest first, except that a cut including `day` leads with the
   * day ascending, because that one is always read as a series; a tie on
   * cost falls to the cuts in the order `by` names them.
   */
  async function rollupSpend(query: SpendQuery = {}): Promise<SpendRollup[]> {
    const by = query.by ?? [];
    const group = by.map((cut) => CUTS[cut]);
    const { prefilter, where, params } = filtersFor(query);
    // A tie on cost is broken by the cuts, so the order is the same whatever plan read the rows.
    const order = [...(by.includes("day") ? ["day ASC"] : []), "cost_usd DESC", ...group];
    const rows = (await db
      .prepare(
        `${resolved(prefilter)}
         SELECT ${group.length ? `${group.join(", ")},` : ""}
                SUM(cost_usd)                    AS cost_usd,
                SUM(guessed_usd)                 AS guessed_usd,
                COUNT(DISTINCT row_id)           AS rows_,
                COUNT(DISTINCT session_id)       AS sessions_,
                SUM(input_tokens)                AS input_tokens,
                SUM(output_tokens)               AS output_tokens,
                SUM(cache_read_tokens)           AS cache_read_tokens,
                SUM(cache_creation_tokens)       AS cache_creation_tokens
           FROM resolved
          ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ${group.length ? `GROUP BY ${group.join(", ")}` : ""}
          ORDER BY ${order.join(", ")}`,
      )
      .all(params)) as Record<string, unknown>[];
    // A grand total over nothing at all is one bucket of zero, not no bucket:
    // every caller asking "what did this todo cost?" wants a figure back.
    if (!group.length && rows.length === 1 && rows[0].rows_ === 0) rows[0].cost_usd = 0;
    return rows.map(
      (r) =>
        ({
          // The cuts the caller asked for, and only those: a rollup by day
          // carries no `todoId` at all rather than a null one.
          ...Object.fromEntries(by.map((cut) => [CUT_KEYS[cut], r[CUTS[cut]]])),
          costUsd: (r.cost_usd as number) ?? 0,
          guessedUsd: (r.guessed_usd as number) ?? 0,
          rows: r.rows_ as number,
          sessions: r.sessions_ as number,
          inputTokens: (r.input_tokens as number) ?? 0,
          outputTokens: (r.output_tokens as number) ?? 0,
          cacheReadTokens: (r.cache_read_tokens as number) ?? 0,
          cacheCreationTokens: (r.cache_creation_tokens as number) ?? 0,
        }) as SpendRollup,
    );
  }

  /** The same, as one figure — what a todo, an epic or a window came to. */
  async function spendTotal(query: Omit<SpendQuery, "by"> = {}): Promise<SpendRollup> {
    return (await rollupSpend({ ...query, by: [] }))[0];
  }

  /**
   * The rows themselves, dearest first — for the Other tab, which lists what
   * each eval run and each classifier cost rather than a total.
   */
  /**
   * The accounts with spend at a scope in a window (AFK-2757's Spend
   * switcher at a level), in one statement over the window's resolved rows,
   * so a row is the scope's as every Spend figure attributes it: on one of
   * `productIds`, or, with `clientId`, a row with no product on that
   * client's own client-wide sessions (AFK-914).
   */
  async function accountsSpentAt(query: { from: string; to: string; productIds: string[]; clientId?: string | null }): Promise<string[]> {
    const rows = (await db
      .prepare(
        `${resolved(["sp.at >= @from", "sp.at < @to"])}
         SELECT DISTINCT account_id FROM resolved
          WHERE account_id IS NOT NULL
            AND (product_id = ANY(ARRAY(SELECT json_array_elements_text(@products::json)))
                 OR (@client::text IS NOT NULL AND product_id IS NULL AND session_id IN (
                       SELECT id FROM sessions WHERE altitude = 'client' AND attach_id = @client::text)))`,
      )
      .all({ tz: boardTimeZone(), from: query.from, to: query.to, products: JSON.stringify(query.productIds), client: query.clientId ?? null })) as {
      account_id: string;
    }[];
    return rows.map((r) => r.account_id);
  }

  async function listSpend(query: SpendQuery = {}, limit = 200): Promise<SpendRow[]> {
    const where: string[] = [];
    const params: Record<string, unknown> = { limit };
    if (query.from) (where.push("sp.at >= @from"), (params.from = query.from));
    if (query.to) (where.push("sp.at < @to"), (params.to = query.to));
    if (query.source) (where.push("sp.source = @source"), (params.source = query.source));
    if (query.sessionId)
      (where.push("sp.session_id = @sessionId"), (params.sessionId = query.sessionId));
    if (query.todoId) (where.push("sp.todo_id = @todoId"), (params.todoId = query.todoId));
    if (query.productId)
      (where.push("sp.product_id = @productId"), (params.productId = query.productId));
    // The stamped account only. What this lists is eval runs, and they are always stamped.
    if (query.accountId)
      (where.push("sp.account_id = @accountId"), (params.accountId = query.accountId));
    return (
      (await db
        .prepare(
          `SELECT sp.* FROM spend sp
           ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
           ORDER BY sp.cost_usd DESC LIMIT @limit`,
        )
        .all(params)) as LedgerRow[]
    ).map(toRow);
  }

  /**
   * When the first row of what `query` asks about was spent — null where
   * nothing was. The floor a whole-lifetime figure is asked over (AFK-318),
   * scoped since AFK-722 to the todo, epic, session or account in question
   * rather than the whole ledger's first row.
   */
  async function firstSpendAt(query: Omit<SpendQuery, "by" | "from" | "to"> = {}): Promise<string | null> {
    const { prefilter, where, params } = filtersFor(query);
    const row = (await db
      .prepare(
        // Ordered and limited rather than MIN: walked off `idx_spend_at`, it
        // stops at the first row that is the query's, however long the ledger.
        `${resolved(prefilter)} SELECT at FROM resolved ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at LIMIT 1`,
      )
      .get(params)) as { at: string } | undefined;
    return row?.at ?? null;
  }

  /**
   * The accounts among `accountIds` with any row of the ledger, each with
   * when its first was spent: `firstSpendAt` for every account in one
   * statement (AFK-2126), each still walked off `idx_spend_at` to its first.
   */
  async function firstSpendAtOf(accountIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(accountIds)];
    if (ids.length === 0) return new Map();
    const params: Record<string, unknown> = { tz: boardTimeZone() };
    const parts = ids.map((id, i) => {
      params[`a${i}`] = id;
      return `(${resolved([`(sp.account_id = @a${i} OR sp.account_id IS NULL)`])} SELECT account_id, at FROM resolved WHERE account_id = @a${i} ORDER BY at LIMIT 1)`;
    });
    const rows = (await db.prepare(parts.join(" UNION ALL ")).all(params)) as { account_id: string; at: string }[];
    return new Map(rows.map((r) => [r.account_id, r.at]));
  }

  /**
   * Every row `query` asks about, its attribution worked out, oldest first —
   * what the share rule prices row by row (AFK-722), so one read answers
   * every cut of one range.
   */
  async function spendLines(query: Omit<SpendQuery, "by"> = {}): Promise<SpendLine[]> {
    const { prefilter, where, params } = filtersFor(query);
    const rows = (await db
      .prepare(
        `${resolved(prefilter)}
         SELECT row_id, at, day, kind, source, label, product_id, todo_id, epic_id, session_id, job,
                account_id, cost_usd, guessed_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens
           FROM resolved
          ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY at, row_id, todo_id`,
      )
      .all(params)) as Record<string, unknown>[];
    return rows.map((r) => ({
      rowId: Number(r.row_id),
      at: r.at as string,
      day: r.day as string,
      kind: r.kind as SpendKind,
      source: r.source as SpendSource,
      label: (r.label as string | null) ?? null,
      productId: (r.product_id as string | null) ?? null,
      todoId: (r.todo_id as string | null) ?? null,
      epicId: (r.epic_id as string | null) ?? null,
      sessionId: (r.session_id as string | null) ?? null,
      job: (r.job as string | null) ?? null,
      accountId: r.account_id as string,
      costUsd: r.cost_usd as number,
      guessedUsd: Number(r.guessed_usd ?? 0),
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      cacheCreationTokens: Number(r.cache_creation_tokens ?? 0),
    }));
  }

  /**
   * `spendTotal` over each of `spans` at once, in their order — one statement
   * however many spans (AFK-722). `query` narrows every span alike; its own
   * `from` and `to` are ignored. A span naming an account counts that
   * account's rows alone, as `query.accountId` would (AFK-2126), so every
   * account's windows are summed in the one statement.
   */
  async function spendTotals(spans: SpendSpan[], query: Omit<SpendQuery, "by" | "from" | "to"> = {}): Promise<SpendRollup[]> {
    return (await rollupSpendIn(spans, [], query)).map((buckets) => buckets[0] ?? emptyRollup());
  }

  /**
   * Each span's dollars on its account, in their order, in one statement
   * however many spans (AFK-11001): what `spendTotals` gives as `costUsd`
   * for spans that each name an account, without its tokens, rows and
   * sessions. A row stamped with an account is that account's whole, its
   * shares summing to one, so only an unstamped row is carried through
   * `RESOLVED`'s shares and sessions to find its account. The gauges read
   * a week of every account's rows on each computed look of `/api/status`,
   * and carrying all of them through `RESOLVED` took 150 to 920 ms on a
   * hub's replica where this takes 50 to 70.
   */
  async function accountSpendCosts(spans: AccountSpendSpan[]): Promise<number[]> {
    if (spans.length === 0) return [];
    const lo = spans.reduce((m, s) => (s.from < m ? s.from : m), spans[0].from);
    const hi = spans.reduce((m, s) => (s.to > m ? s.to : m), spans[0].to);
    const rows = (await db
      .prepare(
        `${resolved(["sp.account_id IS NULL", "sp.at >= @lo", "sp.at < @hi"])},
         costed AS (
           SELECT sp.account_id, sp.at, sp.cost_usd FROM spend sp
            WHERE sp.account_id = ANY(ARRAY(SELECT json_array_elements_text(@accounts::json))) AND sp.at >= @lo AND sp.at < @hi
           UNION ALL
           SELECT r.account_id, r.at, r.cost_usd FROM resolved r
         )
         SELECT w.k AS k, SUM(c.cost_usd) AS cost_usd
           FROM json_to_recordset(@spans::json) AS w(k int, f timestamptz, t timestamptz, a text)
           JOIN costed c ON c.at >= w.f AND c.at < w.t AND c.account_id = w.a
          GROUP BY w.k`,
      )
      .all({
        tz: boardTimeZone(),
        lo,
        hi,
        accounts: JSON.stringify([...new Set(spans.map((s) => s.accountId))]),
        spans: JSON.stringify(spans.map((s, k) => ({ k, f: s.from, t: s.to, a: s.accountId }))),
      })) as { k: number; cost_usd: number | string | null }[];
    const out = spans.map(() => 0);
    for (const r of rows) out[Number(r.k)] = Number(r.cost_usd ?? 0);
    return out;
  }

  /**
   * `rollupSpend` by `by` over each of `spans` at once, each span's buckets
   * in its own place, dearest first: one statement however many spans and
   * accounts (AFK-2126). What Overview's minute cuts every account's weeks by.
   */
  async function rollupSpendIn(
    spans: SpendSpan[],
    by: SpendCut[],
    query: Omit<SpendQuery, "by" | "from" | "to"> = {},
  ): Promise<SpendRollup[][]> {
    if (spans.length === 0) return [];
    const { prefilter, where, params } = filtersFor(query);
    const lo = spans.reduce((m, s) => (s.from < m ? s.from : m), spans[0].from);
    const hi = spans.reduce((m, s) => (s.to > m ? s.to : m), spans[0].to);
    const accounts = spans.every((s) => s.accountId) ? [...new Set(spans.map((s) => s.accountId!))] : null;
    // An unstamped row follows its product's client (`RESOLVED`), as `filtersFor`'s account does.
    const byAccount = accounts ? ["(sp.account_id = ANY(ARRAY(SELECT json_array_elements_text(@accounts::json))) OR sp.account_id IS NULL)"] : [];
    const group = by.map((cut) => `r.${CUTS[cut]}`);
    const rows = (await db
      .prepare(
        `${resolved([...prefilter, ...byAccount, "sp.at >= @lo", "sp.at < @hi"])}
         SELECT w.k AS k,
                ${group.map((g, i) => `${g} AS c${i},`).join(" ")}
                SUM(r.cost_usd)                  AS cost_usd,
                SUM(r.guessed_usd)               AS guessed_usd,
                COUNT(DISTINCT r.row_id)         AS rows_,
                COUNT(DISTINCT r.session_id)     AS sessions_,
                SUM(r.input_tokens)              AS input_tokens,
                SUM(r.output_tokens)             AS output_tokens,
                SUM(r.cache_read_tokens)         AS cache_read_tokens,
                SUM(r.cache_creation_tokens)     AS cache_creation_tokens
           FROM json_to_recordset(@spans::json) AS w(k int, f timestamptz, t timestamptz, a text)
           JOIN resolved r ON r.at >= w.f AND r.at < w.t AND (w.a IS NULL OR r.account_id = w.a)
          ${where.length ? `WHERE ${where.map((w) => `r.${w}`).join(" AND ")}` : ""}
          GROUP BY w.k${group.length ? `, ${group.join(", ")}` : ""}
          ORDER BY w.k, cost_usd DESC`,
      )
      .all({
        ...params,
        lo,
        hi,
        accounts: JSON.stringify(accounts ?? []),
        spans: JSON.stringify(spans.map((s, k) => ({ k, f: s.from, t: s.to, a: s.accountId ?? null }))),
      })) as Record<string, unknown>[];
    const out: SpendRollup[][] = spans.map(() => []);
    for (const r of rows) {
      out[Number(r.k)].push({
        ...Object.fromEntries(by.map((cut, i) => [CUT_KEYS[cut], r[`c${i}`]])),
        costUsd: (r.cost_usd as number) ?? 0,
        guessedUsd: Number(r.guessed_usd ?? 0),
        rows: Number(r.rows_ ?? 0),
        sessions: Number(r.sessions_ ?? 0),
        inputTokens: Number(r.input_tokens ?? 0),
        outputTokens: Number(r.output_tokens ?? 0),
        cacheReadTokens: Number(r.cache_read_tokens ?? 0),
        cacheCreationTokens: Number(r.cache_creation_tokens ?? 0),
      } as SpendRollup);
    }
    return out;
  }

  return {
    recordTurnSpend,
    backfillSessionSpend,
    recordSpend,
    importSpend,
    recordClassifierSpend,
    recordResearchSpend,
    rollupSpend,
    spendTotal,
    listSpend,
    firstSpendAt,
    firstSpendAtOf,
    accountsSpentAt,
    spendLines,
    spendTotals,
    accountSpendCosts,
    rollupSpendIn,
    /**
     * Re-derive the session ledger from this store's own event log. The
     * migration and the script call the free function with a bare handle;
     * this is the same thing for anything that already holds a store.
     */
    backfillSpendFromLog: async () => {
      const n = await backfillSpend(db);
      watch?.forgetAll();
      return n;
    },
  };
}

export type Spend = ReturnType<typeof makeSpend>;

function parseBlob(json: string | null): ModelUsageBlob | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as ModelUsageBlob;
  } catch {
    return null;
  }
}

/** One turn as the log remembers it, before the delta rule is applied. */
interface LoggedTurn {
  seq: number;
  session_id: string;
  at: string;
  cum: number;
  model_usage: string | null;
  cli_process: string | null;
}

/**
 * Every `result` in the event log, in order, each carrying the CLI process
 * that reported it.
 *
 * The prefilter is `LIKE` on two substrings that appear nowhere else, because
 * **key order in a stored payload varies** — `"type":"result"` is the last
 * key of some messages and not a prefix of any — so a prefix match finds
 * nothing and a JSON-path scan over 4.4M rows is what the `LIKE` is there to
 * avoid. `messaging_socket_path` is what names the process, and it is on
 * every `init` ever stored.
 *
 * It walks the whole table by design, so it is prepared past the scan guard
 * (`prepareScanning`, ADR 0048) and runs only from a script, never in the
 * server. A read and nothing else, so it can be run against a copy — or against the
 * live board opened read-only — to check the ledger without writing a row.
 */
export async function loggedTurns(db: PgDb): Promise<LoggedTurn[]> {
  return (await prepareScanning(
    db,
      `WITH candidate AS (
         SELECT seq, session_id, created_at, payload
           FROM session_events
          WHERE type = 'sdk'
            AND (payload::text LIKE '%total_cost_usd%'
                 OR payload::text LIKE '%messaging_socket_path%')
       ),
       marked AS (
         SELECT seq, session_id, created_at,
                CASE WHEN payload ->> 'subtype' = 'init'
                     THEN payload ->> 'messaging_socket_path' END AS proc,
                CASE WHEN payload ->> 'type' = 'result'
                     THEN (payload ->> 'total_cost_usd')::double precision END AS cum,
                CASE WHEN payload ->> 'type' = 'result'
                     THEN payload ->> 'modelUsage' END AS model_usage
           FROM candidate
       ),
       carried AS (
         SELECT seq, session_id, created_at, proc, cum, model_usage,
                MAX(CASE WHEN proc IS NOT NULL THEN seq END) OVER (
                  PARTITION BY session_id ORDER BY seq
                  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS proc_seq
           FROM marked
       )
       SELECT c.seq        AS seq,
              c.session_id AS session_id,
              c.created_at AS at,
              c.cum        AS cum,
              c.model_usage AS model_usage,
              p.proc       AS cli_process
         FROM carried c
         LEFT JOIN marked p ON p.seq = c.proc_seq
        WHERE c.cum IS NOT NULL
        ORDER BY c.session_id, c.seq`,
    )
    .all()) as LoggedTurn[];
}

/** One ledger row as the backfill computes it, before it is inserted. */
export interface BackfilledRow extends SpendTokens {
  eventSeq: number;
  sessionId: string;
  at: string;
  costUsd: number;
  /** The share of `costUsd` priced at a guessed rate (AFK-840). */
  guessedUsd: number;
  cumUsd: number;
  cliProcess: string | null;
  cumModelUsage: string | null;
}

/**
 * Re-derive the whole session ledger from the event log — the same delta rule
 * `recordTurnSpend` applies, run over the log instead of over the table.
 *
 * Pure: it writes nothing, so it can be pointed at a read-only handle on the
 * live board to check what the ledger *should* say.
 *
 * **`previous` does not advance over a result that produced no row**, because
 * `recordTurnSpend` cannot either — it reads the last row of the table, and a
 * skipped result left none. Making the two agree here is what keeps a re-run
 * of the backfill from disagreeing with what the live write already stored,
 * and it is the right answer as well as the matching one: the SDK's own
 * documentation says a crash or startup-error result "may carry zeroed
 * values", so a zero that the process's own counter never saw must not be
 * allowed to become the figure the next turn is measured from.
 */
export async function backfilledRows(
  db: PgDb,
  pricingOf: (sessionId: string) => Promise<ModelPricing> = async () => LIST_PRICE,
): Promise<BackfilledRow[]> {
  const out: BackfilledRow[] = [];
  let session: string | null = null;
  let previous: Charged | null = null;
  for (const turn of await loggedTurns(db)) {
    if (turn.session_id !== session) {
      session = turn.session_id;
      previous = null;
    }
    const current = {
      cumUsd: turn.cum,
      cliProcess: turn.cli_process,
      modelUsage: parseBlob(turn.model_usage),
    };
    // Priced as the live write prices it, by the session's account (AFK-840).
    const { costUsd, ...tokens } = chargeTurn(previous, current, await pricingOf(turn.session_id));
    if (!(costUsd > 0)) continue;
    out.push({
      eventSeq: turn.seq,
      sessionId: turn.session_id,
      at: turn.at,
      costUsd,
      cumUsd: turn.cum,
      cliProcess: turn.cli_process,
      cumModelUsage: turn.model_usage,
      ...tokens,
    });
    previous = current;
  }
  return out;
}

/**
 * Fill the ledger from the log, and return how many rows were new.
 *
 * Idempotent through `event_seq UNIQUE`: a turn already charged — by the live
 * write, or by an earlier run of this — is ignored rather than doubled. That
 * is what makes the same function the migration *and* the repair
 * (`npm run spend:backfill`), because a live write lost to a crash is
 * recovered simply by running it again.
 *
 * The scan is deliberately outside any write: reading 4.4M rows takes several
 * seconds, and a repair run beside a live afk must not hold the write lock
 * for them. The insert goes in chunks of `BACKFILL_CHUNK` rows, each one
 * statement and so atomic on its own (AFK-727): a row per statement under
 * the lock held every other write for the length of the backfill, and a
 * chunk lost to a crash is recovered by running it again.
 */
export async function backfillSpend(db: PgDb): Promise<number> {
  // A recovered turn is priced by the account its session resolves to now
  // (AFK-840), as it is stamped with it below.
  const priceOf = accountResolver(db);
  const providers = makeAccounts(db);
  const rows = await backfilledRows(db, async (sessionId) =>
    pricingFor((await providers.getAccount(await priceOf(sessionId)))?.provider),
  );
  const insert = db.prepare(`
    INSERT INTO spend (
      at, source, session_id, label, account_id, cost_usd, guessed_usd, cum_usd, cli_process,
      input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
      cum_model_usage, event_seq
    )
    SELECT r.at, 'session', r."sessionId", NULL, r."accountId", r."costUsd", COALESCE(r."guessedUsd", 0), r."cumUsd", r."cliProcess",
           r."inputTokens", r."outputTokens", r."cacheReadTokens", r."cacheCreationTokens",
           r."cumModelUsage", r."eventSeq"
      FROM json_to_recordset(?::json) AS r(
        at timestamptz, "sessionId" text, "accountId" text, "costUsd" float8, "guessedUsd" float8, "cumUsd" float8, "cliProcess" text,
        "inputTokens" bigint, "outputTokens" bigint, "cacheReadTokens" bigint, "cacheCreationTokens" bigint,
        "cumModelUsage" text, "eventSeq" bigint
      )
    ON CONFLICT DO NOTHING
  `);
  // A recovered turn goes to the account its session resolves to now
  // (AFK-429). That is the best the log can say, since it never recorded
  // the account. Before a second account existed, that was always the
  // default.
  const accountOf = accountResolver(db);
  let written = 0;
  for (const chunk of chunksOf(rows, BACKFILL_CHUNK)) {
    const owned = [];
    for (const row of chunk) owned.push({ ...row, accountId: await accountOf(row.sessionId) });
    written += (await insert.run(JSON.stringify(owned))).changes;
  }
  // Stamped as the live write stamps them (AFK-1945), once they are rows.
  await stampSpendHistory(await db.driver);
  return written;
}

/** How many rows a backfill or repair writes per statement (AFK-727). */
export const BACKFILL_CHUNK = 500;

/** `items` in runs of `size`, in order. */
export function chunksOf<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** One session row the repair would change: its new figures, or its removal. */
export interface SpendRepair extends SpendTokens {
  id: number;
  sessionId: string;
  eventSeq: number;
  /** What it was charged. */
  wasUsd: number;
  /** What the rule charges it now. Zero means the row goes. */
  costUsd: number;
}

/**
 * Re-charge every session row the ledger already holds under today's delta
 * rule, and return the ones that come out different (AFK-396).
 *
 * The ledger carries everything the rule reads — `cum_usd`, `cli_process`
 * and `cum_model_usage` on every session row — so a row's charge can be
 * recomputed from the row before it, by `event_seq`, without the 4.4M-row
 * event log. A row the rule already agreed with comes out the same and is
 * not returned, which is what makes the repair idempotent and what leaves
 * every fresh start alone.
 *
 * A row whose charge comes out at zero or less is one the live write never
 * would have stored, so it is removed rather than zeroed; and, as in
 * `backfilledRows`, `previous` does not advance over it. Nothing measured
 * against it changes by that, since its figures equal the row before.
 *
 * Pure, like `backfilledRows`: `repairCarriedSpend` writes what this finds.
 */
export async function carriedRepairs(db: PgDb): Promise<SpendRepair[]> {
  const rows = (await db
    .prepare(
      `SELECT s.id, s.session_id, s.event_seq, s.cost_usd, s.cum_usd, s.cli_process, s.cum_model_usage,
              s.input_tokens, s.output_tokens, s.cache_read_tokens, s.cache_creation_tokens,
              a.provider
         FROM spend s
         LEFT JOIN accounts a ON a.id = s.account_id
        WHERE s.source = 'session' AND s.event_seq IS NOT NULL AND s.session_id IS NOT NULL
        ORDER BY s.session_id, s.event_seq`,
    )
    .all()) as (LedgerRow & {
    event_seq: number;
    session_id: string;
    cum_usd: number;
    cli_process: string | null;
    cum_model_usage: string | null;
    provider: AccountProvider | null;
  })[];
  const out: SpendRepair[] = [];
  let session: string | null = null;
  let previous: Charged | null = null;
  for (const row of rows) {
    if (row.session_id !== session) {
      session = row.session_id;
      previous = null;
    }
    const current = {
      cumUsd: row.cum_usd,
      cliProcess: row.cli_process,
      modelUsage: parseBlob(row.cum_model_usage),
    };
    // Priced as the live write priced it, by the row's account (AFK-840).
    const charged = chargeTurn(previous, current, pricingFor(row.provider));
    const costUsd = charged.costUsd > 0 ? charged.costUsd : 0;
    const changed =
      costUsd !== row.cost_usd ||
      charged.inputTokens !== row.input_tokens ||
      charged.outputTokens !== row.output_tokens ||
      charged.cacheReadTokens !== row.cache_read_tokens ||
      charged.cacheCreationTokens !== row.cache_creation_tokens;
    if (changed) {
      out.push({
        ...charged,
        id: row.id,
        sessionId: row.session_id,
        eventSeq: row.event_seq,
        wasUsd: row.cost_usd,
        costUsd,
      });
    }
    if (costUsd > 0) previous = current;
  }
  return out;
}

/**
 * Write what `carriedRepairs` finds: migration 49 on every store, and
 * `npm run spend:backfill -- <db> --repair --execute` by hand. Returns the
 * repairs applied, so a caller can say what moved.
 */
export async function repairCarriedSpend(db: PgDb): Promise<SpendRepair[]> {
  const repairs = await carriedRepairs(db);
  // In chunks, each its own transaction (AFK-727): its re-charges and its
  // removals land together, and no chunk holds the lock for the whole run.
  const update = db.prepare(`
    UPDATE spend s
       SET cost_usd = r."costUsd", input_tokens = r."inputTokens", output_tokens = r."outputTokens",
           cache_read_tokens = r."cacheReadTokens", cache_creation_tokens = r."cacheCreationTokens"
      FROM json_to_recordset(?::json) AS r(
        id bigint, "costUsd" float8, "inputTokens" bigint, "outputTokens" bigint,
        "cacheReadTokens" bigint, "cacheCreationTokens" bigint
      )
     WHERE s.id = r.id
  `);
  const remove = db.prepare("DELETE FROM spend WHERE id IN (SELECT json_array_elements_text(?::json)::bigint)");
  for (const chunk of chunksOf(repairs, BACKFILL_CHUNK)) {
    const charged = chunk
      .filter((r) => r.costUsd > 0)
      .map(({ id, costUsd, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }) =>
        ({ id, costUsd, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }));
    const gone = chunk.filter((r) => r.costUsd <= 0).map((r) => r.id);
    await db.transaction(async () => {
      if (charged.length > 0) await update.run(JSON.stringify(charged));
      if (gone.length > 0) await remove.run(JSON.stringify(gone));
    })();
  }
  return repairs;
}

/**
 * The account a session was spawned on, else the first of its pool
 * (`accountOfSessionRecord`, AFK-2754), remembered per session for the
 * length of one backfill. Shared by this ledger's backfill and `limit_readings`'.
 */
export function accountResolver(db: PgDb): (sessionId: string) => Promise<string> {
  const accounts = makeAccounts(db);
  const seen = new Map<string, string>();
  return async (sessionId) => {
    let id = seen.get(sessionId);
    if (!id) seen.set(sessionId, (id = (await accounts.accountOfSessionRecord(sessionId)).id));
    return id;
  };
}
