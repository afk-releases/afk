/**
 * What a scan the hub makes sets to have its pod read the cell's Zot itself,
 * with its client's reader mounted (AFK-6259): the hub's alone to set, so a
 * repo's checks.yaml naming it is read as if it didn't (AFK-6330). Kept apart
 * from checks.ts so .afk/guardrails.yaml can hold a change to it (AFK-6365).
 */
export const ZOT_READ_ENV = "AFK_CELL_ZOT_READ";

/** An env a repo declares, without what only the hub sets. */
export function withoutHubOnlyEnv(env: Record<string, string>): Record<string, string> {
  const rest = { ...env };
  delete rest[ZOT_READ_ENV];
  return rest;
}
