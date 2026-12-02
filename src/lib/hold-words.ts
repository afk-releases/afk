/**
 * How a hold on starting work is said (AFK-1111), wherever it is said: a
 * queued card's reason, the Held pill's blocks and Overview's Ready tile
 * each put these in their own sentence, so one hold never reads two ways.
 * Pure and in the browser's bundle.
 */

/** A cell paused: "M5 is paused". */
export function pausedWords(cell: string): string {
  return `${cell} is paused`;
}

/** A cell with every slot taken: "all 4 of M5's Do slots are in use". */
export function fullWords(cell: string, ceiling: number): string {
  return `all ${ceiling} of ${cell}'s Do slots are in use`;
}

/** A ceiling of 0, a hold of its own: "Nothing can start on M5: its ceiling is 0". */
export function noRoomWords(cell: string): string {
  return `Nothing can start on ${cell}: its ceiling is 0`;
}

/** A Kubernetes-placed cell's queue of Dos full (AFK-2627): "waiting for room in Local cell, 2 ahead". */
export function aheadWords(cell: string, ahead: number): string {
  return `waiting for room in ${cell}, ${ahead} ahead`;
}

/** A Kubernetes-placed cell's sessions, from its pods (AFK-2627): "3 running, 2 waiting". */
export function queueWords(queue: { running: number; waiting: number }): string {
  return `${queue.running} running, ${queue.waiting} waiting`;
}

/** A sentence's first letter raised, for words that open one. */
export function opening(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Words that open a sentence, lowered to sit after a dash: "nothing can start on M5…". */
export function within(words: string): string {
  return words.charAt(0).toLowerCase() + words.slice(1);
}

/** A name's possessive (AFK-12491): "All clients'" for a name ending in s, "Acme's" otherwise. */
export function possessive(name: string): string {
  return /s$/i.test(name) ? `${name}'` : `${name}'s`;
}

/**
 * Why work waits for room on its pool's accounts (AFK-12491), R: "the room
 * left on All clients' accounts is kept for the sessions running there".
 * `level` is the pool's level as the pool section names it.
 */
export function roomKeptLine(level: string): string {
  return `the room left on ${possessive(level)} accounts is kept for the sessions running there`;
}
