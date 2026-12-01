import { redactText, type Rules } from "./redaction";

/**
 * What a health metric may say about itself (AFK-2223): the one list of
 * attributes the metrics endpoint carries, and the check every point passes
 * before it is sent (`../health-metrics.ts`).
 *
 * One endpoint takes the whole installation's metrics, where the SIEM export
 * keeps each client apart, and that is safe only because no metric carries
 * content. So an attribute may name the installation, the server replica, a
 * cell, a clock, a route pattern, a job or an outcome, and nothing else:
 * never a client, product, todo, session or person, and never text from the
 * record. A cell is the installation's own unit of infrastructure, and
 * whoever is on call needs to know which one is down.
 *
 * A key outside the list refuses the point. So does a value that carries a
 * secret by the current redaction rules (AFK-994), an id (a UUID) or a ref
 * (`ABC-123`), or one longer than a name is: those can only have come from
 * the record. A refused point is dropped, never sent, and Settings says so.
 */

/** The resource's attributes: who is sending. */
export const RESOURCE_ATTRIBUTES = [
  "service.name",
  "service.version",
  /** The server replica: its pod's name on a hub, the host's on a Mac. */
  "service.instance.id",
  /** The installation's name, as its Admin gave it. */
  "afk.installation",
] as const;

/** A point's attributes: which of a metric's series it is. */
export const POINT_ATTRIBUTES = [
  /** A cell, by its name. */
  "afk.cell",
  /** A clock, by its name (`clock.ts`). */
  "afk.clock",
  /** A route, as the app names its pattern (`/api/todos/[id]`), never a path. */
  "http.route",
  "http.request.method",
  /** A session's job (`do`, `verify`, `ops_manager`). */
  "afk.job",
  /** How something ended: a landing's or a delivery's state, a request's `ok` or `error`. */
  "afk.outcome",
  /** A SIEM sink: `all`, or `client` for every client's sink pooled. */
  "afk.siem.sink",
  /** A kind of token in the spend ledger: input, output, cache_read, cache_creation. */
  "afk.token.type",
  /** What a slow request's time went on (AFK-2213): wait, turn, query, other. */
  "afk.wait",
] as const;

export type ResourceAttribute = (typeof RESOURCE_ATTRIBUTES)[number];
export type PointAttribute = (typeof POINT_ATTRIBUTES)[number];

/** The longest value an attribute may hold: a name, never a passage. */
export const MAX_VALUE = 120;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const REF = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/;

/** Why one attribute can't be sent, or null where it may. */
export function attributeRefusal(key: string, value: string | number | boolean, allowed: readonly string[], rules: Rules): string | null {
  if (!allowed.includes(key)) return `${key} is not an attribute a metric may carry`;
  if (typeof value !== "string") return null;
  if (value.length > MAX_VALUE) return `${key} is longer than a name`;
  if (UUID.test(value)) return `${key} carries an id`;
  if (REF.test(value)) return `${key} carries a ref`;
  if (redactText(value, rules).count > 0) return `${key} carries a secret`;
  return null;
}

/** Why a set of attributes can't be sent, or null where every one may. */
export function attributesRefusal(attrs: Record<string, string | number | boolean>, allowed: readonly string[], rules: Rules): string | null {
  for (const [key, value] of Object.entries(attrs)) {
    const why = attributeRefusal(key, value, allowed, rules);
    if (why) return why;
  }
  return null;
}
