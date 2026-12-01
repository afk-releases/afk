/**
 * How a runner leaves once its CLI's stream is over (AFK-776). The end it
 * sends is what retires its link on the server and clears its token
 * (ADR 0054), so whatever else it hands over goes first: the last memory
 * sync, for a write no hook saw (a script the session left running, reaped
 * here first), and the last usage report. Sent after the end, both were
 * refused as from a runner the server no longer knows.
 *
 * A runner already shutting down — sent away, or its server gone — skips the
 * sync, which would only wait out a server that is not coming back.
 *
 * The runner runs this file under node's type stripping, so only erasable
 * TypeScript here.
 */
export type Leaving = {
  /** Put down what the session left running, naming it. */
  reap: () => Promise<string[]>;
  /** The last memory sync, or null where the session has no memory folder. */
  sync: (() => Promise<void>) | null;
  /** The last usage report. */
  report: () => Promise<void>;
  /** Hand over the end, with what was reaped. */
  end: (reaped: string[]) => void;
  shutting: () => boolean;
  log: (...args: unknown[]) => void;
};

/** How long the last sync and the last report may each hold up the end. */
export const LAST_SYNC_MS = 30_000;
export const LAST_REPORT_MS = 10_000;

function within(work: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise((r) => (timer = setTimeout(r, ms)))]).finally(() => clearTimeout(timer));
}

export async function leave(steps: Leaving): Promise<void> {
  const reaped = await steps.reap().catch(() => [] as string[]);
  if (steps.sync && !steps.shutting()) {
    await within(
      steps.sync().catch((e) => steps.log("could not sync memory at the end:", e)),
      LAST_SYNC_MS,
    );
  }
  await within(steps.report(), LAST_REPORT_MS);
  steps.end(reaped);
}
