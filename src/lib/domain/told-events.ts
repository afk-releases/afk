/**
 * The event types a told-once teller's words are said under (AFK-5650),
 * which the lost-tells sweep reads: in the model (AFK-8887), so
 * `findings.ts`, which the store loads, names them without reaching above
 * itself. `told-stamp.ts` reads them and re-exports them.
 */

/**
 * The event types a role's saved words are said under (`tellRole`, AFK-5661):
 * each rides a `role-words` stamp, so each is one of {@link TOLD_EVENTS}.
 */
export const ROLE_WORDS_EVENTS = [
  "ask_sent_back",
  "ask_declined",
  "ask_handed_back",
  "by_eye_set_up",
  "by_eye_accepted",
  "by_eye_redirected",
  "journey_redirected",
  "still_redirected",
  "likelihood_amendment",
  "asked_for_amendment",
  "architect_kickoff",
  "architect_drift",
  "architect_lane",
  "architect_merge",
  "architect_redraw",
  "range_review_lapsed_again",
  "range_review_failed",
  "range_review_fixed",
  "replay_slow",
  "release_runs_lost",
  "working_agreement_draft",
  "proposal_answered",
  "proposal_message",
  "hold_due",
  "hold_lapsed",
  "client_egress_written",
  "landings_sweep",
] as const;

export type RoleWordsEvent = (typeof ROLE_WORDS_EVENTS)[number];

/**
 * Every event type a teller's stamp rides on (AFK-5650): the lost-tells
 * sweep reads each from idx_events_type_at, so a teller's words are typed
 * to one of these, and a teller that stamps under a new type adds it here.
 */
export const TOLD_EVENTS = [
  "ops_wake",
  "starter_wave",
  "record_drift",
  "unchecked_merge",
  "queue_method",
  "checkout_refused",
  "scheduled_check_failed",
  "route_conditions",
  "board_outgrown",
  "stall_spells",
  "held_wakes",
  "landing_slower",
  "a11y_check",
  "browser_breaks",
  "contract_release",
  "replay_round_held",
  "ask_checks_due",
  "delivery_lead_wake",
  "egress_suggestions",
  "guardrail_task",
  "platform_declared",
  "delivery_verdict_task",
  "delivery_verdict_settled",
  "ops_reference_wake",
  "peer_message_saved",
  "amendments_answered",
  "disk_filling",
  "explorations_handed_on",
  "proof_spend_near_limit",
  "soak_build_unrun",
  "soak_setup_unrun",
  "afk_promotion_stuck",
  "soak_build_alone",
  ...ROLE_WORDS_EVENTS,
] as const;

export type ToldEvent = (typeof TOLD_EVENTS)[number];
