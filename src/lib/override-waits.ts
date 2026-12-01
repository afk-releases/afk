/**
 * How long a press of Override waits, well inside the door's 15 s
 * (Verification standard 2.33): read per call, so a test shortens them with
 * `AFK_OVERRIDE_JUDGE_MS` and `AFK_OVERRIDE_REPLY_MS`. A value past the
 * default, or one that isn't a positive number, reads as the default, so no
 * setting takes a press past the door's cut.
 */

/** How long a press waits for the step's reading on its way; it reads on behind a refusal. */
export const OVERRIDE_JUDGE_MS = 3_000;
/**
 * The deadline, from the press's arrival, by which it answers whatever the target's gates being judged again after
 * the override have reached (AFK-4714): both waits inside one, and the judging reads on behind the reply.
 */
export const OVERRIDE_REPLY_MS = 6_000;

function shortened(set: string | undefined, most: number): number {
  const n = Number(set);
  return n > 0 && n < most ? n : most;
}

export const overrideJudgeMs = () => shortened(process.env.AFK_OVERRIDE_JUDGE_MS, OVERRIDE_JUDGE_MS);
export const overrideReplyMs = () => shortened(process.env.AFK_OVERRIDE_REPLY_MS, OVERRIDE_REPLY_MS);
