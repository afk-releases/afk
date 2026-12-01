import { listPendingAmendments } from "./store/bound/amendments";
import { getDoc, signedDocFor } from "./store/bound/docs";
import { getProduct, setProductRole, todosByIds } from "./store/bound/products";
import { fileHold } from "./store/bound/todo-writes";
import { applyAmendment, draftOnTrust } from "./amendments";
import { parseAgreement, roleEdit, SWITCHED_ROLES, type AgreementRole, type AgreementTerms } from "./working-agreement";
import { ROLE_LABEL, type RoleJob } from "./domain/jobs";
import { roleSwitched } from "./role-start-watch";
import type { Product } from "./domain/products";
import type { Todo } from "./domain/todos";

/**
 * An unmanaged product's roles follow its Working agreement (AFK-2654,
 * Decided 8 of AFK-2418's plan, as AFK-2418 answered on 9 Nov 2026). The
 * agreement's `roles` drives the architect and the tech lead: Accept
 * switches each on or off as it says. Its `security_lead` only licenses
 * that role's findings to file upstream, since the Security lead is on from
 * birth on every product (AFK-2864), so nothing here switches it.
 */

/** The accepted agreement's terms, or null where none is accepted or its block doesn't read. */
async function acceptedTerms(productId: string): Promise<{ terms: AgreementTerms; content: string } | null> {
  const meta = await signedDocFor(productId, "ops_manager");
  if (!meta?.acceptedAt) return null;
  const content = (await getDoc(meta.id))?.content;
  const parsed = content === undefined ? null : parseAgreement(content);
  return parsed && content !== undefined ? { terms: parsed.terms, content } : null;
}

/**
 * Switch the architect and the tech lead on or off as the accepted
 * agreement's `roles` says, after an Accept. Hands back the roles it
 * switched on, for the caller's kick-offs. Nothing on a managed product, or
 * one with no accepted agreement.
 */
export async function applyAgreementRoles(productId: string): Promise<RoleJob[]> {
  const product = await getProduct(productId);
  if (product?.managed !== false) return [];
  const accepted = await acceptedTerms(productId);
  if (!accepted) return [];
  const on: RoleJob[] = [];
  for (const role of SWITCHED_ROLES) {
    const want = accepted.terms.roles[role];
    if (want === product.rolesOn.includes(role)) continue;
    await setProductRole(productId, role, want);
    // A person's Accept switches it, as the role's own switch does (AFK-12149): on clears a failing start's backoff, off its alert.
    await roleSwitched(productId, role, want);
    if (want) on.push(role);
  }
  return on;
}

/** What a person's switch of a role does on an unmanaged product. */
export type RoleSwitch =
  /** Switch it as asked. `drafted` is the amendment afk drafted to keep the agreement matching, where it did. */
  | { proceed: true; drafted?: Todo }
  /** Not switched: the role comes on with the agreement that names it, and `drafted` waits in the Inbox for that. */
  | { proceed: false; drafted: Todo }
  /** Refused, in words. */
  | { proceed: false; refused: string };

const isSwitched = (role: RoleJob): role is AgreementRole => (SWITCHED_ROLES as readonly string[]).includes(role);

/**
 * A person switching a role on an unmanaged product (AFK-2654), before the
 * switch is written. For the architect and the tech lead: on, where the
 * accepted agreement names it, switches at once; where it doesn't, afk
 * drafts the amendment naming it, and the role comes on at that Accept.
 * Off switches at once, and afk drafts the amendment taking it out, so the
 * agreement keeps matching. With no accepted agreement, on is refused. Any
 * other role, and every role on a managed product, switches as asked.
 */
export async function switchUnderAgreement(product: Product, role: RoleJob, on: boolean): Promise<RoleSwitch> {
  if (product.managed !== false || !isSwitched(role)) return { proceed: true };
  const accepted = await acceptedTerms(product.id);
  if (!accepted) {
    if (!on) return { proceed: true };
    return {
      proceed: false,
      refused: `${product.name}'s ${ROLE_LABEL[role]} comes on with the Working agreement that names it, and none is accepted yet. Change it… on the agreement's draft in the Inbox can ask for it. Nothing was switched.`,
    };
  }
  if (accepted.terms.roles[role] === on) return { proceed: true };
  const drafted = await draftRoleAmendment(product, role, on, accepted.content);
  return on ? { proceed: false, drafted } : { proceed: true, drafted };
}

/**
 * The amendment that sets one role in the agreement's `roles`, on a trust
 * todo of its own, drafted by afk itself rather than a session: the Inbox's
 * at once. Where an open one already asks the same, that one is handed back.
 */
async function draftRoleAmendment(product: Product, role: AgreementRole, on: boolean, content: string): Promise<Todo> {
  const title = `${product.name}'s Working agreement: the ${ROLE_LABEL[role]} ${on ? "on" : "off"}`;
  const pending = await listPendingAmendments(product.id);
  const trusts = await todosByIds(pending.map((a) => a.trustTodoId));
  const already = [...trusts.values()].find((t) => t.state === "open" && t.title === title);
  if (already) return already;
  const edit = roleEdit(content, role, on);
  if (!edit) throw new Error(`the Working agreement already has the ${ROLE_LABEL[role]} ${on ? "on" : "off"}`);
  // Checked before anything is filed, so a trust todo never stands without an amendment the Inbox can show.
  const applies = await applyAmendment(product.id, { ...edit, replaceAll: false });
  if ("error" in applies) throw new Error(applies.error);
  const { hold } = await fileHold({
    productId: product.id,
    hold: "trust",
    title,
    body: on
      ? `A person switched ${product.name}'s ${ROLE_LABEL[role]} on, and the Working agreement's roles doesn't name it. This amendment names it, and the role comes on once it is accepted.`
      : `A person switched ${product.name}'s ${ROLE_LABEL[role]} off. This amendment takes it out of the Working agreement's roles, so the agreement says what is on.`,
    action: null,
    check: null,
    filedBy: { creator: "agent", sessionId: null },
    forTodos: [],
  });
  await draftOnTrust(product.id, hold, null, { ...edit, replaceAll: false });
  return hold;
}
