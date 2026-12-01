import type { ListedTodo } from "./domain/todos";

/**
 * What a stop leaves to a person (AFK-5674, the UX standard's Term *A stopped
 * todo keeps its place, and a person lifts the stop*): said wherever a title
 * has room for the whole sentence.
 */
export const STOP_LIFTS = "nothing starts it until a person lifts the stop or starts it";

/** The first name of the person a stop records, or null where nobody was. */
export function stopperName(name: string | null | undefined): string | null {
  return name?.trim().split(/\s+/)[0] || null;
}

/**
 * A stopped todo's words, on a line that truncates: who stopped or reopened
 * it by first name where a person was recorded (AFK-1454, after AFK-1271's
 * Backlog), since on a hub of several "your" is wrong for all but them;
 * neutral where nobody was. Plan's rows and an incident's wait say it, so it
 * is browser-safe.
 */
export function stoppedWords(todo: Pick<ListedTodo, "stoppedBy">): string {
  const name = stopperName(todo.stoppedBy?.name);
  return name ? `stopped by ${name}` : "stopped";
}

/** The whole sentence, for a title (AFK-5674): "Stopped by Laurence: nothing starts it until …". `name` is the person recorded, if any. */
export function stoppedTitle(name: string | null | undefined): string {
  const first = stopperName(name);
  return `${first ? `Stopped by ${first}` : "Stopped"}: ${STOP_LIFTS}`;
}
