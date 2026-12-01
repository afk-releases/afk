/**
 * The days two measures began, apart from `metrics-screen.ts` so the Metrics
 * page can say *not recorded* without bundling the store, whose imports pull
 * node's crypto into the browser (AFK-1245: its polyfill's feature test calls
 * `Function()`, which the board's CSP refuses).
 */

/**
 * The day rest events began. A week that ended before it has no waiting
 * time to show: *not recorded*, never zero. A constant because finding
 * `min(created_at)` of a type means a scan of `session_events` (ADR 0039).
 */
export const RESTS_RECORDED_FROM = new Date(2026, 8, 18);

/** The day question routing began (`origin_answered`), for the same reason. */
export const ROUTING_RECORDED_FROM = new Date(2026, 8, 15);

/**
 * The day `landings` and `check_runs` began: the lander's first landing
 * ended at 00:36 on 11 Oct 2026 (AFK-648). A window that ended before it has
 * no landing or check figure, so line speed says null, never zero (AFK-2372).
 */
export const LANDINGS_RECORDED_FROM = new Date(2026, 9, 11);
