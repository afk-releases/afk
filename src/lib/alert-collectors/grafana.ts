import type { AlertReading } from "../store/alert-poll";

/**
 * Grafana's unified alerting, read through its Prometheus-compatible rules
 * endpoint (`GET {baseUrl}/api/prometheus/grafana/api/v1/rules`) — the same
 * surface a Prometheus-speaking client would use, stable across Grafana
 * versions in a way the native provisioning API is not.
 *
 * First run live against grafana.ops.spdv.co.uk by AFK-384, with a Viewer
 * service-account token (`afk-alert-poll`), which corrected two things the
 * AFK-350 fixtures had assumed: a group's folder comes in its own `file`
 * field rather than inside `name`, and the always-firing heartbeat rule.
 *
 * The dedup key is `<folder>;<group>/<rule>`, matching the notification policy's own
 * `group_by: [grafana_folder, alertname]` (deploy/argo/platform/kube-
 * prometheus-stack-config/externalsecret-notifications.yaml in a client's
 * platform repo) — the same grouping Grafana itself already uses to decide "one
 * notification", so afk's "one wake" lines up with it rather than inventing
 * a second grouping nobody else uses.
 */

export interface GrafanaCredentials {
  baseUrl: string;
  apiToken: string;
}

/** Null when the token is absent — the caller's cue to skip this source, not to read it as down. */
export function readGrafanaCredentials(
  baseUrl: string | null,
  env: Record<string, string | undefined>,
): GrafanaCredentials | null {
  const apiToken = env.GRAFANA_API_TOKEN;
  if (!baseUrl || !apiToken) return null;
  return { baseUrl, apiToken };
}

/** One rule as Grafana's Prometheus-compatible endpoint reports it — the fields this collector reads. */
export interface GrafanaRule {
  name: string;
  /** The rule's own evaluation state — "firing" is the alerting one; "pending" and "inactive" are not yet or not. */
  state?: "firing" | "pending" | "inactive";
  /** Whether the rule itself evaluated cleanly — "error"/"nodata" mean the rule could not be read, not that it fired. */
  health?: "ok" | "error" | "nodata" | "unknown";
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

export interface GrafanaRuleGroup {
  /** The rule group's own name. */
  name: string;
  /** The folder the group lives in, as Grafana's Prometheus-compatible endpoint reports it. */
  file?: string;
  rules: GrafanaRule[];
}

export interface GrafanaRulesResponse {
  data?: { groups?: GrafanaRuleGroup[] };
}

/**
 * A rule is bad when it is firing, or when it could not be evaluated at all
 * — `health !== "ok"` is the "a rule erroring" half of the todo's "monitoring
 * health is its own reading": a rule stuck on `nodata`/`error` means Grafana
 * itself cannot tell whether it should fire, which is exactly the blind spot
 * this poll exists to catch, not merely a rule that is currently quiet.
 *
 * A rule labelled `heartbeat: "true"` is the other way round. It fires
 * always, by design, to ping the dead man's switch (kube-prometheus-stack's `Watchdog`),
 * so firing is its healthy state and anything else means Grafana's alerting
 * has stopped. Read straight, it would wake the ops manager every tick.
 */
function ruleIsBad(rule: GrafanaRule): boolean {
  if (!!rule.health && rule.health !== "ok") return true;
  if (rule.labels?.heartbeat === "true") return rule.state !== "firing";
  return rule.state === "firing";
}

/** Pure: turn one rules-API response into readings, applying an optional folder filter. */
export function parseRulesResponse(response: GrafanaRulesResponse, filter: string | null): AlertReading[] {
  const groups = response.data?.groups ?? [];
  const readings: AlertReading[] = [];
  for (const group of groups) {
    const groupName = group.file ? `${group.file};${group.name}` : group.name;
    if (filter && !groupName.includes(filter)) continue;
    for (const rule of group.rules) {
      readings.push({
        groupKey: `${groupName}/${rule.name}`,
        label: rule.name,
        bad: ruleIsBad(rule),
        details: {
          group: groupName,
          state: rule.state ?? null,
          health: rule.health ?? null,
          severity: rule.labels?.severity ?? null,
          summary: rule.annotations?.summary ?? null,
          runbook: rule.annotations?.runbook ?? null,
        },
      });
    }
  }
  return readings;
}

/** The real fetch, thrown on anything but 200 — the sweep reads that throw as the source itself being unreachable. */
export async function collectGrafanaAlerts(
  creds: GrafanaCredentials,
  filter: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<AlertReading[]> {
  const res = await fetchImpl(`${creds.baseUrl.replace(/\/$/, "")}/api/prometheus/grafana/api/v1/rules`, {
    headers: { Authorization: `Bearer ${creds.apiToken}` },
    // Never followed: a redirect would carry the token past the address check (AFK-2877).
    redirect: "error",
  });
  if (!res.ok) {
    throw new Error(`Grafana rules API: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as GrafanaRulesResponse;
  return parseRulesResponse(body, filter);
}
