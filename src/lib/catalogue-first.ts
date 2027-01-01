/**
 * How long a boot's reads wait for the model catalogue's CLI to be asked.
 * It keeps a launch that can't go out yet, such as one whose account's
 * secret waits up to 60 s on a sealed OpenBao (`afkOwnReady`), from holding
 * Overview's first read back. The ask took 135 to 230 ms after the warm-up's
 * end on 24 fresh boards, on 2 CPUs (1 Jan 2027): 1 s is over four times the
 * slowest. A boot that reaches it reads beside the ask, as it did before.
 */
export const CATALOGUE_FIRST_MS = 1_000;

/**
 * Warm the model catalogue, and open once its CLI has been asked, its warm
 * has ended, or `boundMs` has passed, whichever is first (AFK-15132). Never
 * rejects, and leaves the warm running where it opens before its end.
 *
 * The boot's reads wait on this, since asking the CLI takes file reads
 * through `node:fs/promises` (AFK-14253). On a board on PGlite the store
 * answers in this process, so Overview's minute and the Metrics' fill after
 * it are one chain of microtasks, about 2 s on a copy, in which no file read
 * comes back. An ask begun beside it went out only as the chain ended, with
 * the first request it had held: the Agent SDK's load and the CLI's spawn
 * then ran under a person's first page.
 */
export function catalogueFirst(warm: (asked: () => void) => Promise<void>, boundMs: number = CATALOGUE_FIRST_MS): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, boundMs);
    const open = () => {
      clearTimeout(timer);
      resolve();
    };
    warm(open).then(open, open);
  });
}
