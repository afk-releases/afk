import type { Account } from "./domain/clients";

/**
 * A provider's money stop as of now (AFK-11829). The stamp keeps the
 * provider's own words, and where they name when access comes back, as an
 * Anthropic workspace's spend limit does ("You will regain access on
 * 2026-12-01 at 00:00 UTC."), the stop lifts by itself then: every reader
 * asks this with its own now, so the pick, the budget line, the Inbox, the
 * release proof and Settings all agree. Words that name no time, such as a
 * credit balance, hold until a Check passes or a turn on it succeeds. Pure,
 * and in the browser's bundle.
 */
const REGAIN = /regain access on (\d{4}-\d{2}-\d{2}) at (\d{1,2}):(\d{2}) UTC/i;

/** When the provider's words say access comes back, or null where they name no time. */
export function regainAt(words: string): string | null {
  const m = REGAIN.exec(words);
  if (!m) return null;
  const at = Date.parse(`${m[1]}T${m[2].padStart(2, "0")}:${m[3]}:00.000Z`);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** The stop that stands at `now`, with when it lifts where its words say; null once that time has passed. */
export function providerStopNow(stop: Account["providerStop"], now: number): { at: string; reason: string; until: string | null } | null {
  if (!stop) return null;
  const until = regainAt(stop.reason);
  if (until !== null && Date.parse(until) <= now) return null;
  return { ...stop, until };
}
