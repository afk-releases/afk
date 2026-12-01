import type { EvidenceItem } from "../domain/declared-tools";
import type { ChainJudgement } from "./chain";

/** How `journeys-replayed` reads where some journey has no replay against the build yet, which only an evaluation asks for (`journeys-gates.ts`). */
export const NO_REPLAY = /^journeys replayed: no replay yet of /;

/** A `journeys-replayed` line naming a journey with no replay yet, and nothing else holding it: no failure, which only another build lifts, and no override. */
export const replaysAsked = (e: EvidenceItem): boolean => e.key === "journeys-replayed" && !e.met && !e.override && !e.untilReevaluated && NO_REPLAY.test(e.label);

/**
 * What a chain step judged afresh asks that only an evaluating call starts
 * and that nothing has started yet (AFK-12481): a release Verify of its
 * range (`askRange`), or replays of its journeys on a step with no staging
 * place before it (`staged` false), as `judgeStep` asks for them. The
 * asking line's label, or null. A check gate's run is the release gate's
 * sweep's to start (`refreshCheckLines`), and a line under way, held by the
 * step before or lifted only by another build asks nothing.
 */
export function evaluationAsks(judged: Pick<ChainJudgement, "evidence" | "askRange"> | null, staged: boolean): string | null {
  if (!judged) return null;
  if (judged.askRange) return rangeAsked(judged.evidence, judged.askRange.counted);
  return staged ? null : (judged.evidence.find(replaysAsked)?.label ?? null);
}

/** The `range` line that asks a release Verify, worded as the gate words it where the line is gone. */
function rangeAsked(evidence: readonly EvidenceItem[], counted: string): string {
  const line = evidence.find((e) => e.key === "range");
  return line ? line.label : `range review: no release Verify has read ${counted} yet`;
}
