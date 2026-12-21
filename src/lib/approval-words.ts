import type { EvidenceItem } from "./domain/declared-tools";
import type { ReleaseGate } from "./domain/releases";

/**
 * Whose approval a kept change waits on (AFK-14591). A delivery's judgement
 * stores its `changes` gate, and a Delivery's Inbox item its kept changes,
 * once for every reader, so the words name nobody: *a Production approver's
 * approval*, as `keptLine` and `keptChanges` in `delivery/gate.ts` word it.
 * Judgements stored before that say *your approval*. Each reader's cut
 * words either as theirs or as the group's.
 */

const STORED_APPROVAL = /\b(?:your|a Production approver's) approval\b/g;

/** A stored line with its approval worded as `whose`: "your", "the Production approvers'". */
export function approvalWorded(line: string, whose: string): string {
  return line.replace(STORED_APPROVAL, `${whose} approval`);
}

/** "your", as the kept reading words a Production approver's approval before any reader's cut. */
export const YOUR = "your";

/**
 * A `changes` gate worded as the kept reading words a Production approver's
 * approval, *your approval*, whether its judgement was stored naming no
 * reader or, before AFK-14591, as *your approval*: marked by its key, never
 * its words, so each reader's cut words it (`approvalsSeenBy`). Any other
 * line as it is.
 */
export function yourWords(e: EvidenceItem): EvidenceItem {
  if (e.key !== "changes") return e;
  return { ...e, label: approvalWorded(e.label, YOUR), ...(e.detail ? { detail: e.detail.map((l) => approvalWorded(l, YOUR)) } : {}) };
}

/** A step's `changes` gate marked as a Production approver's approval, so each reader's cut words it (AFK-14591); any other gate unmarked. */
export const approvalMark = (e: EvidenceItem): Pick<ReleaseGate, "approval"> => (e.key === "changes" ? { approval: "changes" } : {});
