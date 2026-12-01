/*
 * What a session's job may reach on its own machine (AFK-896), apart from
 * `forwards.ts`, so a session's job reads it without loading the forwards
 * (AFK-8853).
 */

/** The service a session's job reaches its own machine as (AFK-896): the job is told `SESSION_HOST` and `SESSION_PORT_<port>`. */
export const SESSION_SERVICE = "session";

/** The ports a session's job may reach on the session's machine: a build's or test's `reach`, and those a lease was given since. */
export function reachOf(job: { spec?: Record<string, unknown>; result?: Record<string, unknown> | null }): number[] {
  const named = Array.isArray(job.spec?.reach) ? (job.spec.reach as unknown[]) : [];
  const given = job.result?.reach && typeof job.result.reach === "object" ? Object.keys(job.result.reach) : [];
  return [...new Set([...named, ...given].map(Number).filter((n) => Number.isInteger(n)))];
}

/** A port a session may name for its job to reach, or why not. */
export function readReachPort(port: unknown): number {
  const n = typeof port === "string" && /^\d+$/.test(port) ? Number(port) : port;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${String(port).slice(0, 20)} is not a port`);
  return n;
}

/** A simulator lease's page relay (AFK-11888), as its job records it once the relay is asked for. */
export interface LeaseRelay {
  /** Which origin: the session's own pinned copy, or stg-hub under its staging lease. */
  to: "copy" | "stg-hub";
  /** The origin the hub named from its own records. */
  origin: string;
  /** The relay's port on the session's machine, once its runner answered. */
  port?: number;
}

/** The lease's page relay, where one was asked for on it: such a lease is erased on every end, never kept. */
export function relayOf(job: { result?: Record<string, unknown> | null }): LeaseRelay | null {
  const r = job.result?.relay;
  return r && typeof r === "object" && typeof (r as LeaseRelay).origin === "string" ? (r as LeaseRelay) : null;
}
