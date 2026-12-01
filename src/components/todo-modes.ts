import type { RetiredTodoMode, StoredTodoMode, TodoSessionMode } from "@/lib/domain/sessions";

/**
 * The job a todo offers, in the words the board says it in. The board's half
 * of the registry in `session-manager.ts`, which owns what the mode actually
 * runs; here it is only a label and hover words.
 *
 * Its own module because three surfaces read it — the todo pane, the master
 * row's session pills, and Activity — and a shared table that lives inside one
 * of its consumers is a shared table one import cycle away from moving again.
 */
export const TODO_MODE_BUTTONS: Record<TodoSessionMode, { label: string; title: string }> = {
  /* Pressed as ▶ Start, the todo pane's one filled button, and called Do
     wherever a session has to be named — which is what it has always been. */
  do: {
    label: "Do",
    title: "Start a session that grills, implements in its own worktree, lands and closes it",
  },
};

/**
 * The jobs that are gone, by name: the four the line ran (AFK-154) and Chat
 * (AFK-661). Nothing offers them now, but a stored session still says which
 * it was — on its pill, and in its title.
 */
const RETIRED_MODE_LABEL: Record<RetiredTodoMode, string> = {
  refine: "Refine",
  design: "Design",
  architect: "Architect",
  implement: "Implement",
  chat: "Chat",
};

/** What one job is called, wherever a mode has to be said out loud. */
export function modeLabel(mode: StoredTodoMode): string {
  return mode === "do" ? TODO_MODE_BUTTONS.do.label : RETIRED_MODE_LABEL[mode];
}
