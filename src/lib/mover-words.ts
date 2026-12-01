import { AFK_PROMOTION_JOB, AFK_ROLLBACK_JOB } from "./afk-jobs";
import { APPROVERS } from "./domain/declared-tools";

/**
 * Who moved a place, from a delivery's job, as History and the Record of
 * changes word it: afk's rollback as `afk, on a breach`, afk's promotion as
 * `afk` (AFK-9440), a Do's as `a Do`, a role's as `the ⟨role⟩`, and a
 * person's own press as `⟨name⟩`. A promotion a role's verdict let go says
 * so (AFK-9443), as row W2's `approved by ⟨role⟩` reads: `afk, approved by
 * the Security lead`, and never `your`, since History is read by people who
 * didn't approve it. A delivery a person accepted or pressed Install now on
 * names them beside whoever asked, whatever its job (AFK-11011): `the ops
 * manager, approved by ⟨name⟩`. `accepter` is that person's name where the
 * reader may see them (AFK-9669), and `accepted` says a person let it go
 * where the name is held back: then `a person` stands in. A delivery afk
 * made itself on a person's Accept of a stored Delivery item (AFK-11872)
 * names afk, the item by its Inbox label and id, the person and whoever
 * stored it, apart from a promotion a person let go: `afk, on a Delivery
 * item ⟨name⟩ accepted (⟨id⟩), asked by the ops manager`.
 */
export function moverWords(d: Mover): string {
  const person = d.accepter || "a person";
  if (d.madeOnItem) return `afk, on a Delivery item ${person} accepted (${d.madeOnItem.slice(0, 8)})${d.job ? `, asked by ${askerOf(d.job)}` : ""}`;
  if (!d.job) return person;
  if (d.job === AFK_ROLLBACK_JOB) return "afk, on a breach";
  const by = [...rolesApproving(d.job, d.judgement, d.approvedBy), ...(personLetGo(d) ? [person] : [])];
  return by.length ? `${askerOf(d.job)}, approved by ${by.join(" and ")}` : askerOf(d.job);
}

type Mover = { job: string | null; madeOnItem?: string | null; judgement?: string | null; approvedBy?: readonly string[]; acceptedAt?: string | null; accepter?: string | null; accepted?: boolean };

/** Whoever asked, by the delivery's job. */
function askerOf(job: string): string {
  if (job === AFK_PROMOTION_JOB) return "afk";
  return job === "do" ? "a Do" : `the ${job.replace(/_/g, " ")}`;
}

/** The roles whose approval the gate recorded on a promotion's judgement: as the read found them in the whole judgement where it says (AFK-11460), else searched in the judgement given. */
function rolesApproving(job: string, judgement: string | null | undefined, approvedBy: readonly string[] | undefined): string[] {
  if (job !== AFK_PROMOTION_JOB) return [];
  return APPROVERS.filter((r) => (approvedBy ? approvedBy.includes(r) : judgement?.includes(`; approved by ${r}: `)));
}

/** Whether a person's Accept or press let it go, by when, by name, or by the mark of a name held back. */
const personLetGo = (d: Mover): boolean => [d.acceptedAt, d.accepter, d.accepted].some(Boolean);
