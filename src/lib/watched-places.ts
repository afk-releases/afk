import type { OpsSchedule, ProbeLine } from "./ops-schedule-types";
import type { AlertGroupStateRow, AlertReading, AlertSourceRow } from "./store/alert-poll";
import type { PlaceProbeRow } from "./store/place-readings";
import { NO_CHECKS_GROUP_KEY } from "./alert-collectors/uptimerobot";
import { sourceKindName } from "./source-words";

/**
 * What watches each place a product serves people from (AFK-2877, P5 of
 * AFK-2852's plan). A place is one the accepted Ops policy names with
 * `serves:` (AFK-2876). Two things can watch it: alert sources whose
 * `place` names it, and afk's own probe where the policy probes it, which
 * the `place_down` source reads.
 *
 * Pure but for the reads `readWatchedPlaces` is handed, so the card's
 * route, the alert poll and the tests share one reading.
 */

/**
 * How many failed probe minutes in a row make a place read down: one blip
 * a poll apart would otherwise read bad at two polls and wake the ops
 * manager for nothing. Three in a row is an outage, and with the poll's own
 * persistence the wake still follows within about ten minutes (AFK-2852's
 * answer, 3 Nov 2026).
 */
export const PLACE_DOWN_RUN = 3;

/** The `place_down` source's label, one per product with a probed serving place. */
export const PLACE_DOWN_LABEL = "afk's probe";

/** The group key a place reads under on the `place_down` source. */
export const placeGroupKey = (place: string) => `place:${place}`;

/**
 * The URLs the probe clock reads of a product: the policy's `probe:` lines,
 * and its `prod_health` as `prd`'s where the policy serves `prd` and probes
 * it no other way, since nothing else reads `prod_health` on a clock.
 */
export function probeLinesOf(schedule: OpsSchedule | null): ProbeLine[] {
  if (!schedule) return [];
  const lines = [...schedule.probes];
  if (schedule.prodHealth && schedule.serves.includes("prd") && !lines.some((l) => l.target === "prd")) {
    lines.push({ target: "prd", url: schedule.prodHealth });
  }
  return lines;
}

/** The serving places the probe clock reads, in the policy's order. */
export function probedServingPlaces(schedule: OpsSchedule | null): string[] {
  const lines = probeLinesOf(schedule);
  return (schedule?.serves ?? []).filter((place) => lines.some((l) => l.target === place));
}

/** A probed URL as the card and `read_alerts` show it. */
export interface ProbedUrl {
  url: string;
  /** The last minute's status: an HTTP status, `timeout` or `failed`; null before the first answer. */
  status: string | null;
  /** When it was last read: a probe whose cell stopped answering reads as stale, never as up. */
  at: string | null;
  failures: number;
  failingSince: string | null;
}

function probedUrls(place: string, lines: ProbeLine[], rows: PlaceProbeRow[]): ProbedUrl[] {
  return lines
    .filter((l) => l.target === place)
    .map((l) => {
      const row = rows.find((r) => r.target === place && r.url === l.url);
      return { url: l.url, status: row?.status ?? null, at: row?.at ?? null, failures: row?.failures ?? 0, failingSince: row?.failingSince ?? null };
    });
}

/** Whether a place's run of failures stands: any of its URLs failed `PLACE_DOWN_RUN` minutes in a row, up to its last reading. */
export const placeDown = (urls: ProbedUrl[]) => urls.some((u) => u.failures >= PLACE_DOWN_RUN);

/**
 * The `place_down` source's readings: a group for each probed serving place
 * with a reading, bad while its run of failures stands. A place the probe
 * hasn't answered for yet gives no group; null where none has.
 */
export function placeDownReadings(schedule: OpsSchedule | null, rows: PlaceProbeRow[]): AlertReading[] | null {
  const lines = probeLinesOf(schedule);
  const readings: AlertReading[] = [];
  for (const place of probedServingPlaces(schedule)) {
    const urls = probedUrls(place, lines, rows).filter((u) => u.at !== null);
    if (urls.length === 0) continue;
    const down = placeDown(urls);
    readings.push({ groupKey: placeGroupKey(place), label: `${place}: ${down ? "down" : "up"}`, bad: down, details: { place, urls } });
  }
  return readings.length > 0 ? readings : null;
}

/** One source on the card, with its last reading. */
export interface WatchingSource {
  kind: AlertSourceRow["kind"];
  label: string;
  enabled: boolean;
  /** The variables it is read with that don't reach the alert poll: the poll skips it until each does. */
  needs: string[];
  /** When the poll last read it; null before it has. */
  readAt: string | null;
  /** Whether the poll could read it at its last reading. */
  reachable: boolean | null;
  /** How many of the groups its last read returned read bad, its own reachability apart. */
  failing: number;
  /** How many groups its last read returned. */
  returned: number;
}

export interface WatchedPlace {
  place: string;
  /** The place as Releases names it: `board` is this board. */
  label: string;
  /** afk's own probe of the place, a line for each URL, or null where the policy doesn't probe it. */
  probe: ProbedUrl[] | null;
  sources: WatchingSource[];
}

export interface WatchedPlaces {
  /** `accepted` where the card has places to read; otherwise why it has none. */
  policy: "accepted" | "unaccepted" | "none_named" | "serves_none";
  places: WatchedPlace[];
  /** Every other source: one that names no place, or a place the policy no longer serves. */
  unplaced: WatchingSource[];
}

const COLLECTOR = "__collector__";

/**
 * Groups read within this long before a source's own reachability was
 * recorded are that read's: a poll records a source's groups one after
 * another, and its reachability last, and polls run 5 minutes apart.
 */
const ONE_READ_MS = 60_000;

/** The variables each kind outside afk is read with: Grafana's address too, unless a person stored one. */
function variablesOf(source: AlertSourceRow): string[] {
  if (source.kind === "grafana") return source.baseUrl ? ["GRAFANA_API_TOKEN"] : ["GRAFANA_API_TOKEN", "GRAFANA_URL"];
  if (source.kind === "healthchecks") return ["HEALTHCHECKS_API_KEY"];
  if (source.kind === "uptimerobot") return ["UPTIMEROBOT_API_KEY"];
  return [];
}

function watching(source: AlertSourceRow, groups: AlertGroupStateRow[], cardVars: ReadonlySet<string>): WatchingSource {
  const own = groups.filter((g) => g.sourceId === source.id);
  const collector = own.find((g) => g.groupKey === COLLECTOR);
  const read = collector ? own.filter((g) => g.groupKey !== COLLECTOR && !(g.groupKey === NO_CHECKS_GROUP_KEY && g.state !== "bad") && Date.parse(collector.lastReadAt) - Date.parse(g.lastReadAt) <= ONE_READ_MS) : [];
  return {
    kind: source.kind,
    label: source.label,
    enabled: source.enabled,
    needs: variablesOf(source).filter((v) => !cardVars.has(v)),
    readAt: collector?.lastReadAt ?? null,
    reachable: collector ? collector.state === "ok" : null,
    failing: read.filter((g) => g.state === "bad").length,
    returned: read.length,
  };
}

/** A source as a line names it: its kind, then its label. A kind of afk's own reads `afk`. */
export const sourceName = (s: Pick<WatchingSource, "kind" | "label">) => `${sourceKindName(s.kind)} · ${s.label}`;

/** afk's probe of one URL as a line names it: the URL as the policy writes it, without `https://`. */
export const probeName = (url: string) => `afk's probe · ${url.replace(/^https:\/\//, "")}`;

/**
 * What watches a delivery's target, as the production sign-off card says it
 * (AFK-2879, P7 of AFK-2852's plan): afk's probe of each URL the policy
 * probes there, then each switched-on source tied to it, named as the ops
 * manager's card names them. Empty where nothing watches it; null where the
 * schedule (the accepted policy's) doesn't name the target with `serves:`,
 * so the card says nothing. Names only: the card may be read hours after it
 * is made, and a reading frozen then would show a stale one as now.
 */
export function watchedBy(schedule: OpsSchedule | null, target: string, sources: Pick<AlertSourceRow, "kind" | "label" | "enabled" | "place">[]): string[] | null {
  if (!schedule?.serves.includes(target)) return null;
  const probes = probeLinesOf(schedule).filter((l) => l.target === target).map((l) => probeName(l.url));
  const watching = sources.filter((s) => s.kind !== "place_down" && s.enabled && s.place === target).map(sourceName);
  return [...probes, ...watching];
}

/** A place as Releases names it. */
export const placeLabel = (place: string) => (place === "board" ? "this board" : place);

/**
 * The card's reading of one product: each serving place with afk's probe
 * and the sources tied to it, then every other source. The `place_down`
 * source never shows as a source: the probe lines are its reading.
 * `cardVars` are the variables the product's Credentials card holds for
 * the alert poll or the ops manager.
 */
export function watchedPlaces(input: {
  accepted: boolean;
  schedule: OpsSchedule | null;
  sources: AlertSourceRow[];
  groups: AlertGroupStateRow[];
  probes: PlaceProbeRow[];
  cardVars: ReadonlySet<string>;
}): WatchedPlaces {
  const { schedule } = input;
  const shown = input.sources.filter((s) => s.kind !== "place_down");
  const serves = input.accepted ? (schedule?.serves ?? []) : [];
  const policy: WatchedPlaces["policy"] = !input.accepted ? "unaccepted" : schedule?.servesNone ? "serves_none" : serves.length === 0 ? "none_named" : "accepted";
  const lines = probeLinesOf(input.accepted ? schedule : null);
  const places = serves.map((place): WatchedPlace => {
    const urls = probedUrls(place, lines, input.probes);
    return {
      place,
      label: placeLabel(place),
      probe: urls.length > 0 ? urls : null,
      sources: shown.filter((s) => s.place === place).map((s) => watching(s, input.groups, input.cardVars)),
    };
  });
  const unplaced = shown.filter((s) => !s.place || !serves.includes(s.place)).map((s) => watching(s, input.groups, input.cardVars));
  return { policy, places, unplaced };
}
