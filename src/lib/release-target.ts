/**
 * The target a hub's release train promotes through (AFK-638), named by
 * `AFK_RELEASE_TARGET` as `<product slug>/<target>`, the chart's
 * `release.target`; null where it names none, as on a Mac. Apart from
 * `release-train.ts` so that what reads it needn't import the train.
 */
export interface ReleaseTarget {
  product: string;
  target: string;
}

export function releaseTarget(): ReleaseTarget | null {
  const m = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9._-]*)$/.exec(process.env.AFK_RELEASE_TARGET?.trim() ?? "");
  return m ? { product: m[1], target: m[2] } : null;
}

/** A preparation for Install now under way on this process (`prepareRelease`), as the panel reads it. */
export interface ReleasePrep {
  /** A step while a preparation runs, for the panel. */
  step: string | null;
  error: string | null;
  buildId: string | null;
  /** When the running preparation began, in ms: a proposal landed since is at the commit it writes, which the store names only once its evaluation records (AFK-9626). */
  since?: number | null;
  /**
   * The build afk's own prepare has claimed (AFK-9441), set before its first
   * await and cleared once `prepareRelease` has set `step` or refused: so no
   * read between afk's stamp and the prepare's own step takes its try for a
   * failed one (`afkPrepareFailed`). Absent until afk first prepares.
   */
  afkClaim?: string | null;
}

const g = globalThis as unknown as { __afkReleaseTrainPrep?: ReleasePrep };

/** The train's one preparation state, here so that a reader of whether a release is being prepared, such as `promotions` (AFK-5746), needn't import the train. */
export function releasePrep(): ReleasePrep {
  return (g.__afkReleaseTrainPrep ??= { step: null, error: null, buildId: null });
}
