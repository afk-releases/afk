/**
 * A press's bound, read per call so a test shortens it with the setting
 * `name`; a value past `bound`, or not a positive number, reads as `bound`,
 * so no setting takes a press past the door's cut (AFK-12289).
 */
export function pressBoundMs(name: string, bound: number): number {
  const set = Number(process.env[name]);
  return set > 0 && set < bound ? set : bound;
}
