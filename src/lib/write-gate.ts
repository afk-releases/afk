import type { RoleScope } from "./domain/jobs";
import { routePattern, ruleFor } from "./route-manifest";
import { may, type Need, type Sight } from "./sight";

/**
 * What a write control is drawn for (AFK-2034, ADR 0077): the need its route
 * has in the route manifest, read where the control is drawn rather than
 * typed in beside it, so the two can't drift. Pure, for `useWrite` and its
 * table test.
 *
 * A route that cuts its rows, or that anyone may reach, is drawn as it
 * always was: the route checks it itself. So is a route whose scope only its
 * body names, unless the caller names the scope its body will carry, which
 * the need is then read at (AFK-2771).
 * A write to a route the manifest doesn't name, or to a machine's, is a bug
 * in the control, and throws, so the suite meets it before a page does.
 */

/**
 * The need a control's write is drawn behind, and whether its route checks
 * it at All clients whatever scope the caller names; null where the route
 * checks it itself.
 */
function writeRule(method: string, url: string): { need: Need; atAll: boolean; body: boolean; addressed: boolean } | null {
  const path = new URL(url, "http://afk.invalid").pathname;
  const { rule, api } = ruleFor(method, path);
  if (!api || !rule) throw new Error(`afk's route manifest names no ${method.toUpperCase()} ${path}`);
  if (rule.need === "byPage") throw new Error(`${path} is a page, not a write`);
  switch (rule.where.at) {
    case "machine":
      throw new Error(`${method.toUpperCase()} ${path} is a machine's route, which no control sends`);
    case "anyone":
    case "cut":
      return null;
    case "body":
      return { need: rule.need, atAll: false, body: true, addressed: false };
    default:
      return { need: rule.need, atAll: rule.where.at === "all", body: false, addressed: rule.addressed === true };
  }
}

/** The need a control's write is drawn behind, or null where the route checks it itself. */
export function writeNeed(method: string, url: string): Need | null {
  const rule = writeRule(method, url);
  return rule && !rule.body ? rule.need : null;
}

/**
 * Whether a person with this sight is drawn the control that sends this
 * write, at the scope its caller names. `bodyAt` is the scope the write's
 * body names, where the caller knows it: a route that reads its scope from
 * the body is drawn by its need there, and where it is absent, as the route
 * checks it itself.
 */
export function mayWrite(sight: Sight, method: string, url: string, at: RoleScope, bodyAt?: RoleScope): boolean {
  const rule = writeRule(method, url);
  if (rule === null) return true;
  if (rule.body) return bodyAt === undefined || may(sight, rule.need, bodyAt);
  return may(sight, rule.need, rule.atAll ? { kind: "all" } : at);
}

/**
 * Whether a write's route is `addressed` (AFK-14294): it admits the holder
 * of the team it names whatever their role, so its control is drawn for
 * someone who holds that team; the route reads who holds it from the store
 * again.
 */
export function addressedWrite(method: string, url: string): boolean {
  return writeRule(method, url)?.addressed === true;
}

/**
 * Whether a write's route admits a Guest on their own item (AFK-14304,
 * `guest: "own"`): its control is drawn for a Guest the item reached, and
 * the route asks the store again whether it is theirs.
 */
export function guestOwnWrite(method: string, url: string): boolean {
  const path = new URL(url, "http://afk.invalid").pathname;
  return ruleFor(method, path).rule?.guest === "own";
}

/** Whether two URLs are the same route, as the manifest names it: a sender's URL may vary only in its ids. */
export function sameRoute(a: string, b: string): boolean {
  const path = (u: string) => new URL(u, "http://afk.invalid").pathname;
  const pa = routePattern(path(a));
  return pa !== null && pa === routePattern(path(b));
}

/**
 * A write's answer; a failure carries `line`, failureLine's words for it, and
 * a request that never reached afk is a failure with status 0 (AFK-4706).
 */
export type Sent<T> = { ok: true; status: number; data: T; line?: undefined } | { ok: false; status: number; data: T; line: string };

/**
 * Sends a control's write. `url` stands in for the sender's own where the id
 * is only known at the press: it must be the same route.
 */
export type Sender = <T = unknown>(opts?: { body?: unknown; url?: string }) => Promise<Sent<T>>;

/** A sender for a write whose route and scope are known only at the press, or null where the gate would refuse it. */
export type Writer = (method: string, url: string, scope?: string | RoleScope | null) => Sender | null;

