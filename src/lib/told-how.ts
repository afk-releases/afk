/** How a `tell` reached its role (AFK-5218, moved out of `session-manager.ts`). */
/** The shape of `TellResult` that `toldHow` reads, so this module needs no live session's type. */
type TellResult = { told: unknown } | { held: unknown } | { woke: unknown } | { refused: unknown } | { dropped: unknown };

/** How a `tell` reached its role, for callers that report it: a message (told, or held for its turn end), a wake, or not at all. */
export function toldHow(r: TellResult): "message" | "wake" | null {
  return "told" in r || "held" in r ? "message" : "woke" in r ? "wake" : null;
}
