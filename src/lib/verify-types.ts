import type { VerifyFinding } from "./domain/chrome-status";
import type { MeetsReason, MinorNote } from "./minor-notes";

/**
 * A Verify's verdict as it records it, declared below `verify.ts` so a
 * plan's Verify takes the type without reaching above itself (AFK-5216).
 */

/** What a Verify records: a pass, or a send-back with its findings. */
export interface VerifyVerdict {
  verdict: "pass" | "send_back";
  findings: Omit<VerifyFinding, "arguedTwice">[];
  /** What it weighed, its minor notes folded in after it (`foldMinorNotes`). */
  note?: string;
  /** A pass's minor notes as given, which a change Verify's pass is refused on where one names a rule that sends a change back however small. */
  minorNotes?: MinorNote[];
  /** Why the change meets each rule a pass was refused for in this round, or that its notes name so, as given (AFK-13126). */
  meets?: MeetsReason[];
}
