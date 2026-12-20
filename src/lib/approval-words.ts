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
