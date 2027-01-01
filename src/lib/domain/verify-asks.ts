/**
 * How a Do's ask for a Verify ended before its round (AFK-11277): one record
 * for each ask that reaches the gates `beforeTheRound` runs
 * (`src/lib/verify.ts`), which Metrics' Code health section counts.
 */

/** Each gate before a round, by the short name its refusal is recorded under. `criteria` is the criteria map's, which refused asks until AFK-15346, and whose records stay. */
export type VerifyGate =
  | "criteria"
  | "subject_length"
  | "subject_ref"
  | "subject_form"
  | "public_guard"
  | "documents_ahead"
  | "secrets"
  | "code_health"
  | "test_shape"
  | "test_times"
  | "doc_anchors"
  | "suite_reach"
  | "eval_cases"
  | "main_unread";

/**
 * How the ask ended: a round opened, the gates refused it, or, past every
 * gate, what kept a round from opening: a pass already on the change, a
 * round under way, a dispute or ruling naming no finding of the last round,
 * the cap on a finding unruled, or a ruling that doesn't hold.
 */
export type VerifyAskOutcome = "opened" | "refused" | "passed_already" | "live" | "unknown_finding" | "capped" | "ruling_refused";

/** The unexplained code-health findings that refused an ask, counted by kind as `unexplainedRefusal` counts them. */
export interface UnexplainedCounts {
  functions: number;
  files: number;
  duplicates: number;
}

/** One ask's record. */
export interface VerifyAsk {
  productId: string;
  todoId: string;
  repoName: string;
  headSha: string;
  outcome: VerifyAskOutcome;
  /** Each gate that refused it, in the order they ran; empty unless refused. */
  refusedBy: VerifyGate[];
  /** Set only where code health refused it. */
  unexplained: UnexplainedCounts | null;
  askedAt: string;
}

/** One recorded ask as Metrics counts it (AFK-11279): its product, when, and whether code health refused it. */
export interface VerifyAskMark {
  productId: string;
  askedAt: string;
  refusedForHealth: boolean;
}
