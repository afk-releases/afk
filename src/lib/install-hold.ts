/**
 * A lander queue's turn (AFK-2639). Install now on a Mac once held the
 * lander while its swap waited, so a queue claimed its turn here; the Mac's
 * release is gone (AFK-2282) and nothing holds the lander now, so a turn
 * starts at once. The lander still claims each turn through
 * {@link claimTurn}, which keeps the shape it calls.
 */

/**
 * A queue's turn: starts at once. Call the returned function once the job
 * ends; its `rename` says what the turn runs, where that is decided only
 * once it has it (AFK-4073).
 */
export async function claimTurn(what: string): Promise<(() => void) & { rename(what: string): void }> {
  let running = what;
  const done = () => void running;
  return Object.assign(done, { rename: (to: string) => void (running = to) });
}
