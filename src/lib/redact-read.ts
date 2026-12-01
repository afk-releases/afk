import type { SessionEvent } from "./domain/chrome-status";
import { redactValue, type Rules } from "./redaction";

/**
 * A stored event as a read of history shows it (AFK-994): its payload with
 * the current rules applied, as a new event where anything was taken out and
 * the same one where nothing was. What is stored is never rewritten.
 */
export function redactEvent(event: SessionEvent, rules: Rules): SessionEvent {
  const { value, count } = redactValue(event.payload, rules);
  return count > 0 ? { ...event, payload: value } : event;
}

export function redactEvents(events: SessionEvent[], rules: Rules): SessionEvent[] {
  return events.map((e) => redactEvent(e, rules));
}
