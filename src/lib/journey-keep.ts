import { RECORDINGS_KEPT } from "./store/journey-recordings";
import { getSetting } from "./store/bound/settings";

/** The setting an installation keeps more or fewer of each journey's recordings by (AFK-8998). */
export const RECORDINGS_KEPT_SETTING = "journey_recordings_kept";

/**
 * How many of a journey's recordings keep their clips, main's and each
 * todo's apart, beside every one a person accepted: the setting
 * `journey_recordings_kept` where an installation sets it to a whole number
 * from 1 to 100, else `RECORDINGS_KEPT`.
 */
export async function recordingsKept(): Promise<number> {
  const v = Number(await getSetting(RECORDINGS_KEPT_SETTING));
  return Number.isInteger(v) && v >= 1 && v <= 100 ? v : RECORDINGS_KEPT;
}
