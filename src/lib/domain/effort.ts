/* ---------- effort: how hard the model tries ---------- */

/**
 * The five effort levels, weakest first — and the order is load-bearing, not
 * incidental. Effort is the one setting in this app that is *ordinal*: the
 * picker draws it as a track with a thumb, and where the thumb sits is this
 * array's index. The CLI's own catalogue reports each model's levels as a
 * subset of these, in this order.
 *
 * Structurally identical to the SDK's `EffortLevel`, and deliberately not
 * imported from it: this is the vocabulary the store and the wire speak, and
 * the store outlives any one SDK version. `effortLevelsFor` in
 * `model-catalogue.ts` is where the two meet, and where a level the installed
 * CLI has stopped offering is dropped.
 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: unknown): value is EffortLevel {
  return EFFORT_LEVELS.includes(value as EffortLevel);
}

/** What each level is called, in the VSCode extension's own words. */
export const EFFORT_LABEL: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/**
 * The words for "no effort chosen here" — which is a real state, not the
 * bottom of the scale. Nothing is sent, and the CLI picks; a session running
 * on Auto is not a session running on Low.
 */
export const NO_EFFORT_LABEL = "Auto";

/**
 * A start request's `effort`, in the three answers it can carry — and the
 * three are the point. `undefined` is a caller that said nothing and wants
 * the chain (every button on a todo); `null` is a human
 * choosing Auto on one session; a level is a human choosing that level.
 * Anything else is malformed and comes back as `"bad"` rather than being
 * quietly read as one of the three.
 */
export function parseEffort(
  value: unknown,
): EffortLevel | null | undefined | "bad" {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return isEffortLevel(value) ? value : "bad";
}
