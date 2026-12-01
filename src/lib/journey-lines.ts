/**
 * A criteria's `Journey:` lines (AFK-1850): numbered or not, any case. A todo
 * names the journeys it changes on them, by ref, through `set_acceptance`.
 */
export function journeyLines(criteria: string): string[] {
  return criteria.split("\n").filter((l) => /^\s*(?:\d+[.)]\s*)?journey\s*:/i.test(l));
}

/**
 * Whether text names exactly that ref, bounded at both ends so AFK-7 isn't
 * AFK-70 (as `mentionsRef` in refs.ts reads it). Kept here, since this file
 * is a guardrail file whose answer production's journey gates weigh
 * (AFK-1867), and guardrail code imports none of what decides it.
 */
function names(text: string, ref: string): boolean {
  const escaped = ref.trim().toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(text);
}

/** Which of these refs a criteria's `Journey:` lines name, in the order given. */
export function journeysNamed(criteria: string | null, refs: readonly string[]): string[] {
  if (!criteria) return [];
  const lines = journeyLines(criteria).join("\n");
  if (!lines) return [];
  return refs.filter((ref) => names(lines, ref));
}

/**
 * The criteria's `Still:` line, its words after the label, where it has one:
 * numbered or not, any case (AFK-1866). Here beside `Journey:` lines since
 * the lander's Accepts gate reads it (AFK-5505).
 */
export function stillLineOf(criteria: string | null): string | null {
  if (!criteria) return null;
  for (const l of criteria.split("\n")) {
    const m = /^\s*(?:\d+[.)]\s*)?still\s*:\s*(.*)$/i.exec(l);
    if (m) return m[1].trim() || null;
  }
  return null;
}
