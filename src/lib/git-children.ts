/**
 * The live git children of this process, and their peak since the hub's
 * server readings last took it (AFK-3957): each `git http-backend` afk's git
 * remote runs, and each `git archive` of a tree offered to a cell's check
 * pods (`treeArchive` in `cells/checks.ts`, AFK-9651). A leaf, so both count
 * their children without loading the readings collector (AFK-6167);
 * `server-readings.ts` reads both for its writes. On `globalThis`, since the
 * git route, the tree route and the collector's clock are separate bundles
 * (Verification standard 2.15).
 */

interface Children {
  live: number;
  peak: number;
}

const g = globalThis as unknown as { __afkGitChildren?: Children };
const children = (): Children => (g.__afkGitChildren ??= { live: 0, peak: 0 });

/** A git child started; `gitChildEnded` once when it closes. */
export function gitChildStarted(): void {
  const c = children();
  c.live++;
  c.peak = Math.max(c.peak, c.live);
}

export function gitChildEnded(): void {
  const c = children();
  c.live = Math.max(0, c.live - 1);
}

/** The git children live now. */
export function gitChildren(): number {
  return children().live;
}

/** The most children live at once since the last take, the live count included; the peak starts again from nothing. */
export function takeGitPeak(): number {
  const c = children();
  const peak = Math.max(c.peak, c.live);
  c.peak = 0;
  return peak;
}

/** A peak a write that failed took, back beside whatever came since. */
export function putBackGitPeak(peak: number): void {
  const c = children();
  c.peak = Math.max(c.peak, peak);
}
