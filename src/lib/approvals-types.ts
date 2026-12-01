import type { AmendedDocument } from "./domain/amendments";
import type { ApproverGroup } from "./domain/delivery-chains";
import type { RoleScope } from "./domain/jobs";

/**
 * An approval gate on a signed document, declared below `approvals.ts` so
 * the amendments take the type without reaching above themselves (AFK-5216).
 */

/** One gate a vote counts towards. */
export interface Gate {
  /** `card:<question>`, `live:<session>:<request>`, `amendment:<id>`, `release:<commit>`, `held:<id>`. */
  key: string;
  group: ApproverGroup;
  scope: RoleScope;
  /** What an approval approves, read after "Approved" / "Declined": "delivering acme-shop 4f2a91c to prd". */
  what: string;
  /** The ref it's on, where it has one. */
  on: string | null;
  /** Someone who may not approve it: a held setting's asker. */
  notBy?: string | null;
  /** The signed document it is judged against, where not the Ops policy: an amendment's own (AFK-3019). */
  policy?: AmendedDocument;
  /**
   * Where Proof session may vote on this gate as one of its group (AFK-11839):
   * set by `cardVote` alone, on a fixture repo's Pull requests item, with the
   * ref of the session whose steps pressed, which its vote records.
   */
  fixture?: { pressedBy: string };
}
