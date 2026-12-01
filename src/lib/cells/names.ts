/**
 * The grammar of the names a cell is told and asks by (AFK-2549): a
 * product's slug and an environment's name. The hub decides it here; the cell
 * agent, which ships as files of its own and may only take afk's types, keeps
 * a copy of each pattern in `cell-agent/templates.mts` written
 * `satisfies typeof` this one, so a copy that drifts fails the typecheck, and
 * `cell-agent/wire.test.ts` holds both ends to the same answers.
 */

import type { EnvironmentName } from "../environments/spec";

/** A product's slug: a DNS label's characters, as a namespace and a host carry it. */
export const PRODUCT_SLUG = "^[a-z0-9][a-z0-9-]{0,62}$";

/** An environment's name: integration, demo, or a Do's own `do-<ref>` (AFK-814). */
export const ENVIRONMENT_NAME = "^(integration|demo|do-[a-z0-9-]{1,40})$";

const SLUG = new RegExp(PRODUCT_SLUG);
const ENVIRONMENT = new RegExp(ENVIRONMENT_NAME);

export function isProductSlug(v: unknown): v is string {
  return typeof v === "string" && SLUG.test(v);
}

export function isEnvironmentName(v: unknown): v is EnvironmentName {
  return typeof v === "string" && ENVIRONMENT.test(v);
}
