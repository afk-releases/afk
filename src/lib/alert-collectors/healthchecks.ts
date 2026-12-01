import type { AlertReading } from "../store/alert-poll";

/**
 * healthchecks.io's own account API (`GET https://healthchecks.io/api/v3/checks/`,
 * `X-Api-Key` header) — the dead man's switch the todo body names: Grafana's
 * `heartbeat` alert group pings a healthchecks.io check on every successful
 * evaluation loop, and a check going quiet there is "the monitoring itself
 * stopped", not "nothing is wrong".
 *
 * First run live by AFK-384, with the project's read-only key, which is
 * given each check's `unique_key` in place of its `uuid`.
 */

export interface HealthchecksCredentials {
  apiKey: string;
}

export function readHealthchecksCredentials(
  env: Record<string, string | undefined>,
): HealthchecksCredentials | null {
  const apiKey = env.HEALTHCHECKS_API_KEY;
  if (!apiKey) return null;
  return { apiKey };
}

export interface HealthchecksCheck {
  /** Given to a read-write key only. */
  uuid?: string;
  /** Given to a read-only key in place of `uuid` (AFK-384's first live read): stable per check, and no use for pinging. */
  unique_key?: string;
  name: string;
  slug: string;
  tags: string;
  status: "up" | "down" | "grace" | "paused" | "new";
  last_ping: string | null;
}

export interface HealthchecksListResponse {
  checks: HealthchecksCheck[];
}

/**
 * `paused` and `new` are excluded rather than read as bad — a paused check
 * is deliberately off, and a `new` one has never pinged yet and would read
 * as permanently down from the moment it is created, which is not a fact
 * about the world. `grace` counts as bad: the check is already late, which
 * is the leading edge of exactly the silence this source exists to catch.
 */
export function parseChecksResponse(response: HealthchecksListResponse, filter: string | null): AlertReading[] {
  return response.checks
    .filter((c) => c.status !== "paused" && c.status !== "new")
    .filter((c) => !filter || c.tags.split(" ").includes(filter))
    .map((c) => ({
      groupKey: c.uuid ?? c.unique_key ?? c.slug,
      label: c.name || c.slug,
      bad: c.status === "down" || c.status === "grace",
      details: { status: c.status, lastPing: c.last_ping, tags: c.tags },
    }));
}

export async function collectHealthchecksState(
  creds: HealthchecksCredentials,
  filter: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<AlertReading[]> {
  const res = await fetchImpl("https://healthchecks.io/api/v3/checks/", {
    headers: { "X-Api-Key": creds.apiKey },
  });
  if (!res.ok) {
    throw new Error(`healthchecks.io checks API: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as HealthchecksListResponse;
  return parseChecksResponse(body, filter);
}
