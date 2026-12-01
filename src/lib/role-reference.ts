import { roleDocsFor } from "./store/bound/docs";
import { ROLE_REFERENCE_TITLES } from "./domain/sessions";
import type { RoleJob } from "./domain/jobs";

/**
 * The one decider of which document is a role's reference on a product
 * (AFK-7225, AFK-7407): the oldest under its `ROLE_REFERENCE_TITLES` title
 * among the role's own documents, or null where none exists yet or the role
 * keeps no reference. The briefing names what this picks, and the
 * architect's check and check_views read it (`architectureReference`), so
 * the doc_id a role is told is the one counted. Two reads keep their own
 * copy of the rule: `shape-gate.ts`, a guardrail file whose reads stay held
 * with the gate, and `policyDocsFor`, which finds the Quality reference in
 * the one statement that lists the policies.
 */
export async function roleReferenceDoc(productId: string, job: RoleJob): Promise<{ id: string; content: string } | null> {
  const title = ROLE_REFERENCE_TITLES[job];
  if (!title) return null;
  const docs = ((await roleDocsFor(productId, [job])).get(job) ?? []).filter((d) => d.title === title);
  const oldest = docs.sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  return oldest ? { id: oldest.id, content: oldest.content } : null;
}

/** The reference a role keeps, as its briefing names it: the title, and `roleReferenceDoc`'s id or null. Null for a role that keeps none. */
export async function roleReference(productId: string, job: RoleJob): Promise<{ title: string; id: string | null } | null> {
  const title = ROLE_REFERENCE_TITLES[job];
  if (!title) return null;
  return { title, id: (await roleReferenceDoc(productId, job))?.id ?? null };
}
