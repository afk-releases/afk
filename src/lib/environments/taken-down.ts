import type { ProductEnvironment } from "../domain/releases";

/**
 * What a row says of the pods it names (AFK-4808, AFK-10882): whether the
 * stuck environments' clock (`stuck-sweep.ts`) took them down, and whether
 * they may still run the images the row names. Below that clock and the
 * release train, which both read it.
 */

/** The line a taken-down environment's output ends with, before the reason. */
export const TAKEN_DOWN = "afk took it down, since it could never come up: ";

/** Whether a row is an environment the stuck environments' clock took down, which holds no room. */
export function takenDown(row: Pick<ProductEnvironment, "state" | "output">): boolean {
  return row.state === "failed" && !!row.output?.includes(TAKEN_DOWN);
}

/**
 * Whether an environment's pods may still run the images its row names, so
 * the cell's Zot must keep them (AFK-10747, AFK-10882): deploying, deployed,
 * failed but not taken down, since a failed redeploy leaves the pods it
 * replaced running, and interrupted. A stopped one, or one the stuck
 * environments' clock took down, runs nothing.
 */
export function runsItsImages(row: Pick<ProductEnvironment, "state" | "output">): boolean {
  return row.state === "deploying" || row.state === "deployed" || row.state === "interrupted" || (row.state === "failed" && !takenDown(row));
}

/** Why the stuck environments' clock took it down, or null where it didn't. */
export function takenDownWhy(row: Pick<ProductEnvironment, "state" | "output">): string | null {
  if (!takenDown(row)) return null;
  const out = row.output!;
  return out.slice(out.lastIndexOf(TAKEN_DOWN) + TAKEN_DOWN.length).split("\n")[0] || null;
}
