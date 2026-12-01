/* ---------- acceptance criteria name their journey (AFK-414) ---------- */

/**
 * What cannot be demoed is not accepted (AFK-372's *Outcome*): every
 * acceptance criterion names the journey that will demonstrate the work —
 * driven on a copy of the Do's branch before it lands (AFK-1860) — or says in one line why there is none. The tool cannot
 * tell whether a todo changes something a person can see, so the product
 * manager declares which it is, on a line of its own that a Do and assembly
 * both read. Only the line's presence is checked — a `No journey:` reason is
 * judged at the demo, not here — and nothing else about the shape is: a
 * one-criterion todo is one numbered line. A deliberate change to how a
 * screen looks or reads — its styling, layout or wording (AFK-537, narrowed
 * by AFK-11227) — names `Still:` instead, the surface and the state it is
 * seen in, since a recording of that costs a rehearsal and shows no more
 * than a screenshot. A new or changed behaviour names a `Journey:` line even
 * where nothing on its screen moves.
 */
const JOURNEY_LINE = /^\s*(?:(?:no\s+)?journey|still)\s*:\s*\S/im;

/**
 * Why `set_acceptance` refuses this text, or null when it names its journey.
 * Empty text clears the criteria and needs none.
 */
export function acceptanceJourneyGap(text: string): string | null {
  if (!text.trim() || JOURNEY_LINE.test(text)) return null;
  return "acceptance criteria name the journey that demonstrates them — on a copy of the change before it lands — add a line `Journey:` with either the todo's demo in prose (who starts it, where, and who sees the effect) or the ref of an existing journey the todo changes, or, for a deliberate change to how a screen looks or reads (its styling, layout or wording, a rewording included), `Still: <the surface, and the state it is seen in>`, never for a new or changed behaviour, which takes `Journey:` even where nothing moves, or `No journey: <why nothing a person sees changes, and what demonstrates it instead>`";
}
