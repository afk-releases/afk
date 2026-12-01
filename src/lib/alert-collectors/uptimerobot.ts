import type { AlertReading } from "../store/alert-poll";

/**
 * UptimeRobot's account API (`POST https://api.uptimerobot.com/v2/getMonitors`,
 * form-encoded, the API key as a body field rather than a header — UptimeRobot's
 * own convention) — the probes that watch a product from outside, one client's ops
 * Terraform module's three monitors (`terraform/workspaces/<name>-uptimerobot-prd/monitors.tf`
 * in its ops repo) being the one place this is provisioned today.
 *
 * First run live by AFK-384, with the account's read-only key: the
 * documented shape held.
 *
 * Each monitor's down time over the last 30 days comes back too
 * (`custom_uptime_ratios=30` sets the period, `custom_down_durations=1`
 * asks for it), kept in the group's details, so the store gives a place's
 * down minutes over 30 days as the service recorded them, minutes afk's
 * own probe never reads while no afk server runs (AFK-6492). The ratio
 * itself isn't kept: the live response never filled `custom_uptime_ratios`
 * under that name, and the down seconds already give the minutes.
 */

export interface UptimeRobotCredentials {
  apiKey: string;
}

export function readUptimeRobotCredentials(
  env: Record<string, string | undefined>,
): UptimeRobotCredentials | null {
  const apiKey = env.UPTIMEROBOT_API_KEY;
  if (!apiKey) return null;
  return { apiKey };
}

/** UptimeRobot's status codes: 0 paused, 1 not checked yet, 2 up, 8 seems down, 9 down. */
export interface UptimeRobotMonitor {
  id: number;
  friendly_name: string;
  url: string;
  status: 0 | 1 | 2 | 8 | 9;
  /** The seconds down over the same periods, `-`-separated: "112.000". */
  custom_down_durations?: string;
}

export interface UptimeRobotResponse {
  stat: "ok" | "fail";
  monitors?: UptimeRobotMonitor[];
  error?: { message: string };
}

/**
 * The group a source tied to a place reads with whether anything still
 * checks it (AFK-9062): bad while no monitor matching its filter is up,
 * down or paused, ok otherwise, so it clears itself once checks return.
 */
export const NO_CHECKS_GROUP_KEY = "__no_checks__";

/**
 * A paused monitor (0) and one never checked yet (1) are excluded, the same
 * reasoning `healthchecks.ts` excludes `paused`/`new` — neither is a fact
 * about whether the thing being watched is up. 8 ("seems down", UptimeRobot's
 * own not-yet-confirmed state) counts as bad already: this collector's own
 * persistence gate is what tells a real outage from a blip, so there is no
 * need for UptimeRobot's confirmation delay on top of afk's.
 *
 * A source tied to a place (`placed`) is the place's watch from outside,
 * so there a paused monitor reads bad instead (AFK-9062): UptimeRobot
 * pauses every monitor of an account left unused for six months, and a
 * paused check left out of the read would keep its last reading for good.
 * Such a source also reads `NO_CHECKS_GROUP_KEY`, bad where nothing
 * matching its filter is left checking. A monitor not checked yet still
 * counts for nothing: the persistence gate outlasts a new one's first check.
 */
export function parseMonitorsResponse(
  response: UptimeRobotResponse,
  filter: string | null,
  options: { placed?: boolean; label?: string } = {},
): AlertReading[] {
  if (response.stat !== "ok") {
    throw new Error(`UptimeRobot getMonitors: ${response.error?.message ?? "unknown error"}`);
  }
  const matching = (response.monitors ?? []).filter((m) => !filter || m.friendly_name.includes(filter));
  const readings = matching
    .filter((m) => m.status !== 1 && (options.placed || m.status !== 0))
    .map((m) => ({
      groupKey: String(m.id),
      label: m.status === 0 ? `${m.friendly_name}: paused, not checked` : m.friendly_name,
      bad: m.status === 0 || m.status === 8 || m.status === 9,
      details: { status: m.status, url: m.url, ...downThirtyDays(m) },
    }));
  if (!options.placed) return readings;
  const source = options.label ?? "UptimeRobot";
  const none = readings.length === 0;
  return [
    ...readings,
    {
      groupKey: NO_CHECKS_GROUP_KEY,
      label: none ? `${source}: no check ${filter ? `matching "${filter}" ` : ""}is checking the place` : `${source}: checks the place`,
      bad: none,
      details: { filter, checks: readings.length },
    },
  ];
}

/** The 30-day down seconds, where the response carries a number for them; nothing where it doesn't. */
function downThirtyDays(m: UptimeRobotMonitor): { down30dSeconds?: number } {
  const down = Number.parseFloat(m.custom_down_durations ?? "");
  return Number.isFinite(down) ? { down30dSeconds: down } : {};
}

export async function collectUptimeRobotState(
  creds: UptimeRobotCredentials,
  filter: string | null,
  fetchImpl: typeof fetch = fetch,
  options: { placed?: boolean; label?: string } = {},
): Promise<AlertReading[]> {
  const res = await fetchImpl("https://api.uptimerobot.com/v2/getMonitors", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      api_key: creds.apiKey,
      format: "json",
      custom_uptime_ratios: "30",
      custom_down_durations: "1",
    }).toString(),
  });
  if (!res.ok) {
    throw new Error(`UptimeRobot getMonitors: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as UptimeRobotResponse;
  return parseMonitorsResponse(body, filter, options);
}
