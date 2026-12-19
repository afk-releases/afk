import { getDoc, signedDocFor } from "../store/bound/docs";
import { getProduct } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import type { DocOwner } from "../store/docs";
import type { DocMeta } from "../domain/documents";
import { ROLE_LABEL, type RoleJob } from "../domain/jobs";
import { QUESTION_KIND_ROLE, QUALITY_REFERENCE_TITLE, QUALITY_REGISTER_TITLE, ROLE_REFERENCE_TITLES, SIGNED_ROLE_DOCS, WORKING_AGREEMENT_TITLE, referenceRoleOf } from "../domain/sessions";
import { qualityReferenceRefusal } from "../register-shape";
import { callerFor } from "../reach";

/**
 * The write rules of the documents a role owns, moved out of `docs.ts`
 * (AFK-14555): the Quality register's, the roles' references', the signed
 * documents', and where a refused session goes instead.
 */

/** What a role is called, in prose. */
export function roleLabel(job: RoleJob): string {
  return ROLE_LABEL[job] ?? job;
}

/**
 * Whether a document is a product's Quality register (AFK-1743): the tech
 * lead's own document under its title.
 */
export function isQualityRegister(doc: { roleJob: DocMeta["roleJob"]; title: string }): boolean {
  return doc.roleJob === "tech_lead" && doc.title === QUALITY_REGISTER_TITLE;
}

/**
 * Whether a session not doing the tech lead's job may write a product's
 * Quality register (AFK-1743, on AFK-1676's answer): only while that
 * product's tech lead is off, and only from a session on that product. Every
 * such write still parks on the user's card, which is the gate; this only
 * says who may put one there. The other signed documents keep their
 * owner-only rule whether or not their role is on, since a wider rule would
 * let any session open an Ops policy or Security standard change.
 */
export async function registerOpen(productId: string | null, sessionId: string | null, product?: string): Promise<boolean> {
  if (!productId || !sessionId) return false;
  const caller = await callerFor(sessionId, product);
  if (caller.kind !== "session" || caller.productId !== productId) return false;
  return !(await getProduct(productId))?.rolesOn.includes("tech_lead");
}

/**
 * Where a create_doc of a Quality register in a product's tree goes
 * (AFK-1743): among the tech lead's own documents, where it is signed, so a
 * register is never an ordinary tree document by its title. Refused where the
 * tech lead is on, or the session is not on that product, or the product has
 * one already. Any other owner is handed back as it came.
 */
export async function registerOwner(owner: DocOwner, title: string, writer: string | null, product?: string): Promise<DocOwner> {
  if (title !== QUALITY_REGISTER_TITLE || !("productId" in owner) || ("roleJob" in owner && owner.roleJob)) return owner;
  if (!(await registerOpen(owner.productId, writer, product))) {
    throw new Error(
      `the ${QUALITY_REGISTER_TITLE} is the Tech lead's document, and while the tech lead is off there, only a session on that product writes it — nothing was written. ${routeToRole("tech_lead")}`,
    );
  }
  const existing = await signedDocFor(owner.productId, "tech_lead");
  if (existing) {
    throw new Error(`this product has a ${QUALITY_REGISTER_TITLE} already (doc_id ${existing.id}) — change it with edit_doc or update_doc, which need the user's Accept on a card`);
  }
  return { productId: owner.productId, roleJob: "tech_lead" };
}

/**
 * Whether a session is a product's own role of `job`, on that product:
 * checked against the session row fresh, as `requireWritable` checks a role's.
 */
async function isRoleOn(productId: string, sessionId: string | null, job: RoleJob): Promise<boolean> {
  const session = sessionId ? await getSession(sessionId) : null;
  return session?.job === job && session.altitude === "product" && session.attachId === productId;
}

/** Who writes each role's reference, as its refusal names them, and the todo that made it: the Ops reference's, then the two that followed it. */
const REFERENCE_WRITER: Partial<Record<RoleJob, { who: string; ref: string }>> = {
  ops_manager: { who: "ops manager", ref: "AFK-6984" },
  architect: { who: "architect", ref: "AFK-7225" },
  tech_lead: { who: "tech lead", ref: "AFK-7225" },
};

function referenceRefused(job: RoleJob): string {
  const writer = REFERENCE_WRITER[job]!;
  return `only this product's ${writer.who} writes its ${ROLE_REFERENCE_TITLES[job]}, among its own documents (${writer.ref}) — nothing was written. ${routeToRole(job)}`;
}

/**
 * Where a create_doc of a role's reference on a product goes (AFK-6984,
 * AFK-7225): among that product's role's own documents — the ops manager's
 * Ops reference, the architect's Architecture reference, the tech lead's
 * Quality reference — where only that role writes, whichever product owner
 * it named. Refused to every other session, so no session plants a document
 * under one of those titles anywhere on a product. Any other owner or title
 * is handed back as it came.
 */
export async function referenceOwner(owner: DocOwner, title: string, writer: string | null): Promise<DocOwner> {
  const job = referenceRoleOf(title);
  if (!job || !("productId" in owner)) return owner;
  if (!(await isRoleOn(owner.productId, writer, job))) throw new Error(referenceRefused(job));
  return { productId: owner.productId, roleJob: job };
}

/**
 * A rename onto a reference's title, or a move of a document under one onto
 * a product, by any write but its role's to its own document (AFK-6984,
 * AFK-7225): refused, as `referenceOwner` refuses a create. `to` is where
 * the document would stand after the write.
 */
export function requireReferencePlace(to: { productId: string | null; roleJob: DocMeta["roleJob"]; title: string }): void {
  const job = referenceRoleOf(to.title);
  if (!job || !to.productId || to.roleJob === job) return;
  throw new Error(referenceRefused(job));
}

/**
 * A write that leaves the tech lead's Quality reference with a breach of its
 * shape it lacked before (AFK-7225): refused, against the product's Quality
 * register as it stands. `before` is null for a create or a rename onto the
 * title.
 */
export async function requireQualityReferenceShape(
  after: { productId: string | null; roleJob: DocMeta["roleJob"]; title: string; content: string },
  before: string | null,
): Promise<void> {
  if (after.roleJob !== "tech_lead" || after.title !== QUALITY_REFERENCE_TITLE || !after.productId) return;
  const register = await signedDocFor(after.productId, "tech_lead");
  const registerContent = register ? ((await getDoc(register.id))?.content ?? null) : null;
  const refusal = qualityReferenceRefusal(before, after.content, registerContent);
  if (refusal) throw new Error(refusal);
}

/**
 * Where a session refused by `requireWritable` goes instead (AFK-437): the
 * role that owns the document, by the question kind that reaches it. Before
 * this the refusal said only no, and a client Do's session had nowhere to take
 * what it needed. The Ops policy says more, because the ops manager does not
 * grant it either — it brings it to the user as a recommendation.
 */
export function routeToRole(job: RoleJob): string {
  const kind = (Object.keys(QUESTION_KIND_ROLE) as (keyof typeof QUESTION_KIND_ROLE)[]).find(
    (k) => QUESTION_KIND_ROLE[k] === job,
  );
  if (job === "ops_manager") {
    return "If you need something the Ops policy does not cover, ask the ops manager — an ask_questions question of kind ops, or a loose end — and the ops manager brings it to the user as a recommendation to amend the policy. Nobody else writes it, and no one-off yes replaces it.";
  }
  return kind
    ? `If it needs to change, ask the ${roleLabel(job)}: an ask_questions question of kind ${kind}, or a loose end.`
    : `If it needs to change, say so to the ${roleLabel(job)} as a loose end.`;
}

/**
 * Whether a document is one only the user's acceptance changes (AFK-992): a
 * role's own document under the title `SIGNED_ROLE_DOCS` names for it — the
 * ops manager's Ops policy, the security lead's Security standard, and the
 * ops manager's Working agreement on an unmanaged product (AFK-2654). Read
 * off a document as it stands, or as a write would leave it, so a rename onto
 * or off the title counts both ways.
 */
export function isSignedDoc(doc: { roleJob: DocMeta["roleJob"]; title: string }): boolean {
  if (doc.roleJob === "ops_manager" && doc.title === WORKING_AGREEMENT_TITLE) return true;
  return doc.roleJob !== null && SIGNED_ROLE_DOCS[doc.roleJob] === doc.title;
}

/**
 * What a write of a signed document hands back beside the usual fields: its
 * acceptance stamp, read off the document as it stands after the write, so a
 * rename onto or off the title counts. An Ops policy write once also handed
 * the derive into auto-mode entries, retired with them (AFK-1010).
 */
export function policyFollowUp(doc: DocMeta): { acceptedAt?: string | null } {
  return isSignedDoc(doc) ? { acceptedAt: doc.acceptedAt } : {};
}
