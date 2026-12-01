/* ---------- spend ---------- */

/**
 * The spend ledger's model (AFK-5216 moved it here from `store/spend.ts`, which
 * keeps the ledger): what a row of spend is and how the Spend screen cuts
 * it, so the readers below the store name it from the model.
 */

/**
 * What paid for a row: session turns, classifier calls, eval runs — the
 * CLI's own spend, and nothing else (AFK-925 took out AFK-347's GitHub
 * Actions, OVH and subscription sources; see `adr/0039`) — and a Kiro
 * seat's credits that its reading counted and no session of afk's
 * reported (`seat`, AFK-6742's reconciliation), under no session.
 */
export type SpendSource = "session" | "classifier" | "eval" | "seat";

/**
 * The columns the Spend screen splits by, derived from the row and never
 * written down.
 *
 * A codebase pass sits at product altitude and so counts as an
 * *exploration*: a pass is a session above the todos it files, which is what
 * that column means, and the user asked for three columns. Because kind is
 * derived, splitting it out later is a change to this one CASE and no
 * migration. A Do's Verify sits at product altitude too, but is spent on
 * the todo it verifies, so it counts as *todos* beside its Do (AFK-1748).
 */
export type SpendKind = "todos" | "explorations" | "other";

/** A dimension `rollupSpend` can group by. A closed set: see `CUTS`. */
export type SpendCut =
  | "day"
  | "kind"
  | "source"
  | "label"
  | "product"
  | "todo"
  | "epic"
  | "session"
  | "row"
  | "job";

/** The token counts on a row, all four of them, all per-turn deltas. */
export interface SpendTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/**
 * One model's slice of a `result`'s `modelUsage`. Cumulative per CLI process,
 * exactly as `total_cost_usd` is — `costUSD` here sums to it.
 */
export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
  /**
   * How the CLI priced it: `list` at the model's own list price, `unknown`
   * at the default model's rate because it couldn't place the ID (AFK-840).
   */
  costBasis?: string;
}

/** A `result`'s whole `modelUsage`, keyed by model id. */
export type ModelUsageBlob = Record<string, ModelUsage>;

/** A row of the ledger as anything reading it sees one. */
export interface SpendRow extends SpendTokens {
  id: number;
  at: string;
  source: SpendSource;
  sessionId: string | null;
  productId: string | null;
  todoId: string | null;
  label: string | null;
  /** The Claude account that paid for it (AFK-429). */
  accountId: string | null;
  costUsd: number;
  /** The share of `costUsd` the CLI priced at a guessed rate (AFK-840): counted, and shown apart. */
  guessedUsd: number;
}

/** What one rollup bucket says. Only the cuts asked for are present. */
export interface SpendRollup extends SpendTokens {
  day?: string;
  kind?: SpendKind;
  source?: SpendSource;
  label?: string | null;
  productId?: string | null;
  todoId?: string | null;
  epicId?: string | null;
  sessionId?: string | null;
  /** The ledger row's own id — the cut that gives one bucket per row (AFK-317). */
  rowId?: number;
  /** A standing role's job (AFK-345), or a Verify's by what it reviewed: `verify` a Do's change (AFK-1748), `verify_plan` a plan, `verify_range` a range (AFK-1894) — null for a row whose session is neither. */
  job?: string | null;
  /**
   * Dollars at the CLI's own list price, times the provider's premium where
   * it charges one (AFK-840): notional on a subscription, the bill on a paid
   * account; see the ADR.
   */
  costUsd: number;
  /** The share of `costUsd` priced at a guessed rate (AFK-840), counted in it and shown apart. */
  guessedUsd: number;
  /** How many ledger rows are in this bucket. */
  rows: number;
  /** How many distinct sessions. Off-session rows count none. */
  sessions: number;
}

/** A span of the ledger, on one account's rows where it names one (AFK-2126). */
export interface SpendSpan {
  from: string;
  to: string;
  accountId?: string;
}

/** What `recordSpend` needs to write a row that is not a session's turn. */
export interface SpendEntry extends Partial<SpendTokens> {
  source: SpendSource;
  /** When it was spent. Defaults to now. */
  at?: string;
  costUsd: number;
  /** The share of `costUsd` priced at a guessed rate (AFK-840). Zero when not said. */
  guessedUsd?: number;
  /** What it was — the classifier's name, the eval suite and its shape. */
  label?: string | null;
  sessionId?: string | null;
  todoId?: string | null;
  productId?: string | null;
  /**
   * The Claude account that paid for it (AFK-429), stamped when the row is
   * written because a client's account can change later.
   */
  accountId?: string | null;
}

/** What a turn's `result` carries that the ledger reads. */
export interface TurnSpend {
  sessionId: string;
  /** The `session_events.seq` of the stored `result`. Makes the write idempotent. */
  eventSeq: number;
  at?: string;
  /** `total_cost_usd`, cumulative for the CLI process. */
  cumUsd: number;
  /** `modelUsage`, cumulative the same way — the tokens come from its delta. */
  modelUsage?: ModelUsageBlob | null;
  /**
   * Which CLI process reported it: `messaging_socket_path` off the `init`
   * that opened the turn. Null where it is not known.
   */
  cliProcess?: string | null;
  label?: string | null;
  /** The account the session is running on (AFK-429). */
  accountId: string;
  /**
   * The `result`'s `origin`, where the CLI gave one: a peer's message names
   * its sender there, which is how a Do's message names the todo a
   * manager's turn served (AFK-1945).
   */
  origin?: unknown;
}

/**
 * What one classifier call reports about itself (AFK-319): the two figures
 * `todo-kind.ts` and `rest-verdict.ts` read off the `result` message they
 * already receive, and the model that earned them.
 *
 * Defined here rather than in either classifier, because both hand one back
 * and neither should have to import the other to say so.
 */
export interface ClassifierCost {
  /** The model it asked, as the alias handed to the CLI: `sonnet`, `haiku`. */
  model: string;
  /** `total_cost_usd` off the one `result`. */
  cumUsd: number;
  /** Its `modelUsage`, whole. */
  modelUsage?: ModelUsageBlob | null;
}

/** A research request's cost, charged to the session that asked (AFK-1007). */
export interface ResearchSpend extends ClassifierCost {
  sessionId: string;
  productId?: string | null;
  accountId: string;
  label: string;
  at?: string;
}

export interface ClassifierCall extends ClassifierCost {
  /** Which classifier, by its module's name: `todo-kind`, `rest-verdict`. */
  classifier: string;
  /**
   * The product the call was about — the todo's, or the product the session
   * whose turn ended is working. Null above every product (a client session),
   * and the only attribution a classifier row carries: see
   * `recordClassifierSpend`.
   */
  productId?: string | null;
  /** The account the call ran on: the client's account for the todo or session it served (AFK-429). */
  accountId: string;
  at?: string;
}
