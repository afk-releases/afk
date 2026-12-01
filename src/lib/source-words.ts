/**
 * What watches a place, named one way (the UX standard's *What watches a
 * place is named one way*): each outside kind of alert source by its
 * product's own name, and every kind of afk's own as `afk`. Pure, so a
 * line in the browser names a source as Settings does (AFK-11832).
 */

/** Each kind of source as a line names it. */
export const SOURCE_KIND_LABEL: Record<string, string> = { grafana: "Grafana", healthchecks: "Healthchecks.io", uptimerobot: "UptimeRobot" };

/** A source's kind as a line names it: `Grafana`, and `afk` for one of afk's own. */
export const sourceKindName = (kind: string): string => SOURCE_KIND_LABEL[kind] ?? "afk";
