import type { TodoCreator } from "@/lib/domain/todos";

/**
 * Who filed a todo, as a face: the Claude mark for an agent, a head and
 * shoulders for the person at the keyboard.
 *
 * One glyph for the filter toggles, their active chips and the pane's filed-by
 * chip — the places where who filed a todo is still a question you ask. The
 * board row and the Activity card stopped wearing it with AFK-186: human or
 * agent is no longer the first cut, and the title is the row's to itself.
 * Nothing renders for an unknown creator; the absence is the statement, and a
 * third glyph meaning "we don't know" would put a face on 102 rows that never
 * had one.
 *
 * Inline SVG on `currentColor`, which is how every other glyph outside
 * lucide is drawn here (`SessionChrome`), so the colour is the caller's.
 */
export function CreatorGlyph({ creator, className }: { creator: TodoCreator; className?: string }) {
  return creator === "agent" ? (
    // The Claude asterisk: six spokes on the same rotation as the mark,
    // stroked rather than filled so it holds its shape at 10px.
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      className={className}
      aria-hidden
    >
      <path d="M8 1.9v12.2M2.72 4.95l10.56 6.1M2.72 11.05l10.56-6.1" />
    </svg>
  ) : (
    // Head and shoulders, the shape an avatar slot takes everywhere.
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      className={className}
      aria-hidden
    >
      <circle cx="8" cy="5.6" r="2.6" />
      <path d="M3.2 13.4a4.8 4.8 0 0 1 9.6 0" />
    </svg>
  );
}

/** What each creator is called, wherever one is named to the reader. */
export const CREATOR_LABEL: Record<TodoCreator, string> = {
  agent: "a session",
  human: "you",
};
