/**
 * The Quality register's `targets:` line as `quality-targets.ts` reads it,
 * declared below it so the words that name a target take the type without
 * reaching above themselves (AFK-5216).
 */

/**
 * The numbers a product's Quality register signs for its routes (AFK-1752):
 * one `targets:` line beneath the register's table, read from the accepted
 * register only, so a gate holds exactly what the user signed and a
 * rewording of a row's prose never moves a number.
 *
 * ```
 * targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1% of a route's requests in a day
 * ```
 *
 * - **Q1**, page speed: a GET's p95, in `ms` or `s`.
 * - **Q2**, responsiveness: any other method's p95, in `ms` or `s`.
 * - **Q5**, errors: the share of a route's requests that may fail with a
 *   5xx, as a percentage.
 *
 * The route check and the `targets` chain gate both read through here, so
 * *Worth a look*'s rows and the gate judge by one source.
 */

export type TargetQuality = "Q1" | "Q2" | "Q5";

/** Q1 and Q2 in ms at p95, Q5 as a share of requests (0.001 is 0.1%). */
export type QualityTargets = Record<TargetQuality, number>;

export type TargetsReading =
  | { ok: true; targets: QualityTargets; line: string }
  /** Why the register can't be read for targets, in words a gate's line ends with. */
  | { ok: false; why: string };
