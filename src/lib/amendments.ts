import { acceptAmendment, acceptedAmendmentFor, acceptedVersionOf, settleMovedRewrites, draftAmendment, fileFirstDraftOnce, openFirstDraftFor, getAmendment, pendingAmendmentFor, settleAmendment } from "./store/bound/amendments";
import { getDoc, signedDocFor } from "./store/bound/docs";
import { getProduct, getTodo } from "./store/bound/products";
import { fileHoldUnclassified } from "./store/bound/todo-writes";
import { agreementCheckFor } from "./working-agreement-places";
import { type AmendedDocument, writesAgreement } from "./domain/amendments";
import { type DemoSlide } from "./domain/demo-deck";
import { type Actor } from "./domain/jobs";
import { type AmendmentDecision, type LicensedTool, type PolicyAmendment, type StaleEditCheck } from "./domain/policy-amendments";
import { signedDocTitle } from "./domain/sessions";
import { type RelationshipWrite } from "./domain/relationships";
import { type Todo } from "./domain/todos";
import { lineLabelRefusal } from "./line-labels";
import { registerShapeRefusal } from "./register-shape";
import { applyEdit } from "./apply-edit";
import { andList } from "./pace-words";
import { classifyLater } from "./todo-kind";
import type { Gate } from "./approvals-types";

/**
 * Ops policy amendments (AFK-526, part 2 of AFK-522's plan; adr/0046 as
 * amended). An amendment the ops manager drafts does not park on the user's
 * card: it waits on its trust todo, as an exact edit of the policy, and the
 * user answers it in the Inbox (AFK-685) — on every product since AFK-687
 * (I5 of AFK-683's plan), which stopped putting it on the deck as an
 * amendment slide. Accept writes it word for word and stamps `acceptedAt`;
 * the ops manager is then handed the answer (`tellOpsOfAmendments`, in
 * `sitting.ts`, which reaches the live session), and closes the trust todo. Amendment slides past decks carry stay their
 * record, and settle as their Inbox item does.
 *
 * Store-only, so the ops manager's tools can draft without reaching the
 * session manager.
 */

/** The set and decision a draft names (AFK-13045); each left out keeps what its trust todo's newest amendment named. */
export type SetNamed = { with?: string[]; decision?: AmendmentDecision | null; tool?: LicensedTool | null };

/** An exact edit of the Ops policy, in Edit's contract. */
export interface AmendmentEdit {
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

/** Whether this product holds a sitting (its product manager is on). */
export async function holdsSitting(productId: string): Promise<boolean> {
  return (await getProduct(productId))?.rolesOn.includes("product_manager") ?? false;
}

/**
 * The policy an amendment edits, and what the edit would leave it, or why
 * it cannot be applied. Checked at drafting and again at Accept, since the
 * policy may move between them; a moved policy is refused, never merged.
 */
export async function applyAmendment(
  productId: string,
  edit: AmendmentEdit,
  /** The signed document it edits (AFK-1004): the Ops policy, or the Security standard. */
  document: AmendedDocument = "ops_manager",
): Promise<{ docId: string; content: string } | { error: string }> {
  const meta = await signedDocFor(productId, document);
  const doc = meta ? await getDoc(meta.id) : null;
  if (meta && !doc) return { error: `this product's ${documentName(document)} could not be read` };
  const product = await getProduct(productId);
  const edited = editPolicy(doc ? { id: doc.id, content: doc.content, acceptedAt: meta!.acceptedAt } : null, edit, document, product?.managed !== false);
  if ("error" in edited) return edited;
  // A Working agreement's block is checked against the connections as it is written (AFK-2654).
  const agreement = (await agreementCheckFor(productId, document))(edited.content);
  return agreement ? { error: agreement } : { docId: doc!.id, content: edited.content };
}

/**
 * `applyAmendment`'s decision on a policy already read: synchronous, so the
 * accept can make it inside the store's transaction (AFK-654).
 */
function editPolicy(
  policy: { id: string; content: string; acceptedAt: string | null } | null,
  edit: AmendmentEdit,
  document: AmendedDocument = "ops_manager",
  managed = true,
): { content: string } | { error: string } {
  const name = documentName(document, managed);
  if (!policy) return { error: `this product has no ${name} to amend — draft it first with create_doc, which files its first draft in the user's Inbox` };
  if (!policy.acceptedAt) {
    return { error: `this product's ${name} is not accepted, so an amendment to it would accept the rest unseen — have it accepted first` };
  }
  let content: string;
  try {
    content = applyEdit(policy.content, edit.oldString, edit.newString, edit.replaceAll);
  } catch (e) {
    return { error: `the amendment does not apply to the ${name} as it stands: ${(e as Error).message}` };
  }
  const shape = shapeRefusal(document, policy.content, content);
  return shape ? { error: shape } : { content };
}

/**
 * Why a write leaves a signed document out of its shape, or null: a Quality
 * register held to its shape (AFK-3674), and an Architecture to short line
 * labels (AFK-7268). No other document is held to one.
 */
function shapeRefusal(document: AmendedDocument, before: string | null, after: string): string | null {
  if (document === "tech_lead") return registerShapeRefusal(before, after);
  if (document === "architect") return lineLabelRefusal(before, after);
  return null;
}

/**
 * What a first draft's Accept would write (AFK-3547): the whole draft, into
 * the document where one stands unaccepted or as a new one where none does,
 * or why it can't be, where one was accepted meanwhile, so a stale draft
 * never overwrites a signed document.
 */
function firstDraftOver(
  policy: { acceptedAt: string | null } | null,
  draft: string,
  document: AmendedDocument,
  managed = true,
): { content: string } | { error: string } {
  if (policy?.acceptedAt) {
    return { error: `this product's ${documentName(document, managed)} was accepted since this first draft was filed, so it is not written over — change it with an amendment instead` };
  }
  // A first draft is held whole, with nothing before it to excuse a breach.
  const shape = shapeRefusal(document, null, draft);
  return shape ? { error: shape } : { content: draft };
}

/**
 * Why a document takes no rewrite (AFK-6983), or null: only those whose
 * panes draw text do, the Ops policy, the Security standard, the Quality
 * register and the Balance standard. An Architecture's pane draws views and
 * a Working agreement's its terms, so each changes by an edit.
 */
export function rewriteRefusal(document: AmendedDocument, managed = true): string | null {
  if (document === "architect" || writesAgreement({ managed }, document)) {
    return `the ${documentName(document, managed)} takes no rewrite, since its pane draws ${document === "architect" ? "views" : "terms"} rather than text: change it with old_string and new_string`;
  }
  return null;
}

/** What a rewrite's Accept leaves the Inbox and the drafting role, once its document moved (AFK-6983). */
export const REWRITE_MOVED = "the document had moved since it was drafted";

/**
 * What a rewrite's Accept would write (AFK-6983): its whole text, only while
 * the version it rewrites is still the accepted one, so it never writes
 * over a change accepted after it was drafted.
 */
function rewriteOver(
  policy: { content: string; acceptedAt: string | null; acceptedVersion?: number | null } | null,
  a: { newString: string; rewrites: number },
  document: AmendedDocument,
  managed = true,
): { content: string } | { error: string } {
  const name = documentName(document, managed);
  if (!policy?.acceptedAt) return { error: `this product's ${name} is not accepted, so there is nothing for a rewrite to replace` };
  if (policy.acceptedVersion !== a.rewrites) return { error: `${REWRITE_MOVED}: it rewrites version ${a.rewrites}, and version ${policy.acceptedVersion ?? "unknown"} is the accepted one` };
  const shape = shapeRefusal(document, policy.content, a.newString);
  return shape ? { error: shape } : { content: a.newString };
}

/**
 * What an amendment's Accept writes, edit or first draft, decided on the
 * document as the accept reads it, and held to `check`: a Working
 * agreement's against the connections as they stand at the Accept
 * (AFK-2654), read before the accept's transaction.
 */
export function writeOf(
  policy: { id: string; content: string; acceptedAt: string | null; acceptedVersion?: number | null } | null,
  a: AmendmentEdit & { creates?: boolean; rewrites?: number | null },
  document: AmendedDocument,
  managed: boolean,
  check: (content: string) => string | null,
) {
  const write = a.creates
    ? firstDraftOver(policy, a.newString, document, managed)
    : a.rewrites != null
    ? rewriteOver(policy, { newString: a.newString, rewrites: a.rewrites }, document, managed)
    : editPolicy(policy, a, document, managed);
  if ("error" in write) return write;
  const refusal = check(write.content);
  return refusal ? { error: refusal } : write;
}

/**
 * The Policy approvers' gate an amendment's answer is a vote on (AFK-1041):
 * the same key wherever it is answered, its own Inbox item or the proposal
 * that carries it (AFK-2432), so the votes count once.
 */
export function amendmentGate(
  amendment: Pick<PolicyAmendment, "id" | "productId" | "document"> & { creates?: boolean; rewrites?: number | null },
  productName: string | null,
  trust: Pick<Todo, "ref" | "title"> | null,
  {
    managed = true,
    together = [],
  }: {
    /** Whether the product is managed: an unmanaged one's ops manager signs a Working agreement (AFK-2654). */
    managed?: boolean;
    /** The refs of the other trust todos in its set (AFK-13045), named before the title: "with AFK-12 and AFK-14". */
    together?: readonly string[];
  } = {},
): Gate {
  const whose = `${productName ?? "this product"}'s ${documentName(amendment.document, managed)}`;
  const withWords = together.length ? `, with ${andList(together)}` : "";
  return {
    key: `amendment:${amendment.id}`,
    group: "policy",
    scope: { kind: "product", id: amendment.productId },
    // A first draft names its document, never an amendment of one (AFK-3547).
    what: amendment.creates
      ? `${whose}, first draft${withWords}`
      : amendment.rewrites != null
      ? `${whose}, rewrite${withWords}${trust ? `: ${trust.title}` : ""}`
      : `${whose} amendment${withWords}${trust ? `: ${trust.title}` : ""}`,
    on: trust?.ref ?? null,
    policy: amendment.document,
  };
}

/** "Ops policy", "Security standard": the document an amendment edits, by name; "Working agreement" for the ops manager's on an unmanaged product (AFK-2654). */
export function documentName(document: AmendedDocument, managed = true): string {
  return signedDocTitle(document, managed)!;
}

/**
 * Draft an amendment on a trust todo of this product, superseding the one
 * it held; it is the Inbox's at once. Throws where the trust todo is not
 * one, or the edit does not apply.
 */
export async function draftOnTrust(
  productId: string,
  trust: Todo,
  sessionId: string | null,
  edit: AmendmentEdit,
  document: AmendedDocument = "ops_manager",
  /** An Architecture change's relationship writes (AFK-2428), checked by the caller against the text it would leave. */
  relationships: RelationshipWrite[] = [],
  /** The set and decision it names (AFK-13045), checked by the caller (`namedSet`); what the trust todo named where left out. */
  set: SetNamed = {},
): Promise<PolicyAmendment> {
  if (trust.productId !== productId || trust.hold !== "trust") throw new Error(`${trust.ref} is not a trust todo on this product`);
  if (trust.state !== "open") throw new Error(`${trust.ref} is closed — file a new trust todo with file_trust`);
  const pending = await pendingAmendmentFor(trust.id);
  const was = pending?.document ?? (await acceptedAmendmentFor(trust.id))?.document;
  if (was && was !== document) throw new Error(`${trust.ref} carries an amendment to the ${documentName(was)}, not the ${documentName(document)}`);
  const applied = await applyAmendment(productId, edit, document);
  if ("error" in applied) throw new Error(applied.error);
  if (relationships.length > 0 && document !== "architect") throw new Error(`only an Architecture change records relationships, not the ${documentName(document)}`);
  return await draftAmendment({ productId, trustTodoId: trust.id, sessionId, ...edit, document, relationships, ...set });
}

/**
 * The accepted version a rewrite of this document to `content` would
 * replace (AFK-6983), checked before anything is filed and again at each
 * redraft. Throws where the document takes no rewrite, has none accepted,
 * would be left unchanged, or out of shape.
 */
export async function rewriteVersion(productId: string, content: string, document: AmendedDocument = "ops_manager"): Promise<number> {
  const product = await getProduct(productId);
  const managed = product?.managed !== false;
  const refusal = rewriteRefusal(document, managed);
  if (refusal) throw new Error(refusal);
  const name = documentName(document, managed);
  const meta = await signedDocFor(productId, document);
  const doc = meta ? await getDoc(meta.id) : null;
  if (!meta || !doc) throw new Error(`this product has no ${name} to rewrite — draft it first with create_doc, which files its first draft in the user's Inbox`);
  const version = meta.acceptedAt ? await acceptedVersionOf(meta.id) : null;
  if (version === null) throw new Error(`this product's ${name} is not accepted, so there is nothing for a rewrite to replace — have it accepted first`);
  if (doc.content === content) throw new Error(`the rewrite is the ${name} as it stands, word for word: there is nothing to change`);
  const shape = shapeRefusal(document, doc.content, content);
  if (shape) throw new Error(shape);
  return version;
}

/**
 * Draft a rewrite on a trust todo of this product (AFK-6983): the whole new
 * text of the accepted document, superseding the amendment it held, and
 * recording the accepted version it replaces. Throws where the trust todo
 * is not one, the document takes no rewrite or isn't accepted, or the text
 * leaves it out of shape.
 */
export async function draftRewriteOnTrust(
  productId: string,
  trust: Todo,
  sessionId: string | null,
  content: string,
  document: AmendedDocument = "ops_manager",
  /** The set and decision it names (AFK-13045), as `draftOnTrust` takes them. */
  set: SetNamed = {},
): Promise<PolicyAmendment> {
  if (trust.productId !== productId || trust.hold !== "trust") throw new Error(`${trust.ref} is not a trust todo on this product`);
  if (trust.state !== "open") throw new Error(`${trust.ref} is closed — file a new trust todo with file_trust`);
  const pending = await pendingAmendmentFor(trust.id);
  const was = pending?.document ?? (await acceptedAmendmentFor(trust.id))?.document;
  if (was && was !== document) throw new Error(`${trust.ref} carries an amendment to the ${documentName(was)}, not the ${documentName(document)}`);
  if (pending?.creates) throw new Error(`${trust.ref} carries a first draft — redraw it with content`);
  const version = await rewriteVersion(productId, content, document);
  const drafted = await draftAmendment({ productId, trustTodoId: trust.id, sessionId, oldString: "", newString: content, replaceAll: false, document, rewrites: version, ...set });
  // An Accept that landed between the version's read and the insert leaves it stale: settled here at once, as any other is.
  const meta = await signedDocFor(productId, document);
  if (meta && (await settleMovedRewrites(meta.id)).includes(drafted.id)) {
    throw new Error(`the ${documentName(document)} moved while the rewrite was drafted, so it settled unwritten: read_doc it and redraft on ${trust.ref}`);
  }
  return drafted;
}

/**
 * A signed document's first draft (AFK-3547, P1 of AFK-3531's plan): an
 * amendment that creates its document, filed on a trust todo of its own and
 * waiting in the user's Inbox, as a change to one does. `create_doc` files
 * it, whether or not a person is in the role's conversation, and nothing
 * holds the session. Its Accept writes the document and stamps it accepted
 * in one transaction (`acceptAmendment`). Throws where the document is
 * accepted already, since a first draft never writes over one. Where a first
 * draft of the document is open already, files nothing and hands that one
 * back with `filed: false`: the check and both writes are one transaction
 * (`fileFirstDraftOnce`), so two creates at once file one.
 */
export async function fileFirstDraft(args: {
  productId: string;
  document: AmendedDocument;
  sessionId: string | null;
  content: string;
  /** The trust todo's title: the Inbox row's snippet and the pane's headline. */
  headline?: string | null;
  /** What it was drawn from and what it found, as the role puts it: the trust todo's body. */
  why?: string | null;
}): Promise<{ trust: Todo; amendment: PolicyAmendment; filed: boolean }> {
  const product = await getProduct(args.productId);
  // An unmanaged product's ops manager signs a Working agreement in place of an Ops policy (AFK-2654).
  const name = documentName(args.document, product?.managed !== false);
  const meta = await signedDocFor(args.productId, args.document);
  if (meta?.acceptedAt) throw new Error(`this product's ${name} is accepted already — change it with file_trust`);
  const shape = shapeRefusal(args.document, null, args.content) ?? (await agreementCheckFor(args.productId, args.document))(args.content);
  if (shape) throw new Error(shape);
  const productName = product?.name ?? "this product";
  // Nothing in here schedules work: a timer set inside keeps the transaction's context past its commit.
  const once = await fileFirstDraftOnce(args.productId, args.document, async () => {
    const { hold } = await fileHoldUnclassified({
      productId: args.productId,
      hold: "trust",
      title: args.headline?.trim() || `${productName}'s ${name}`,
      body: args.why?.trim() || `The first draft of ${productName}'s ${name}. It waits in the Inbox, where Accept makes it ${productName}'s ${name}, signed by whoever accepts it.`,
      action: null,
      check: null,
      filedBy: { creator: "agent", sessionId: args.sessionId },
      forTodos: [],
    });
    const amendment = await draftAmendment({ productId: args.productId, trustTodoId: hold.id, sessionId: args.sessionId, oldString: "", newString: args.content, replaceAll: false, document: args.document, creates: true });
    return { trust: hold, amendment };
  });
  if ("filed" in once) {
    // Classified once committed, as `fileHold` classifies any hold (AFK-582).
    classifyLater(once.filed.trust.id);
    return { ...once.filed, filed: true };
  }
  return { trust: (await getTodo(once.waiting.trustTodoId))!, amendment: once.waiting, filed: false };
}

/**
 * Redraw a first draft on its trust todo (AFK-3547): `draft_amendment`'s
 * `content`, superseding the draft it carried, as a change's redraft does.
 * Refused where the trust todo carries no first draft, or the document has
 * been accepted since.
 */
export async function redraftFirstOnTrust(
  productId: string,
  trust: Todo,
  sessionId: string | null,
  content: string,
  document: AmendedDocument,
  /** The set and decision it names (AFK-13045), as `draftOnTrust` takes them. */
  set: SetNamed = {},
): Promise<PolicyAmendment> {
  if (trust.productId !== productId || trust.hold !== "trust") throw new Error(`${trust.ref} is not a trust todo on this product`);
  if (trust.state !== "open") throw new Error(`${trust.ref} is closed`);
  const first = await openFirstDraftFor(productId, document);
  if (first?.trustTodoId !== trust.id) {
    throw new Error(`${trust.ref} carries no first draft of the ${documentName(document)} — content redraws a first draft; a change is old_string and new_string`);
  }
  const meta = await signedDocFor(productId, document);
  if (meta?.acceptedAt) throw new Error(`this product's ${documentName(document)} was accepted since — close ${trust.ref} and change it with file_trust`);
  const shape = shapeRefusal(document, null, content) ?? (await agreementCheckFor(productId, document))(content);
  if (shape) throw new Error(shape);
  return await draftAmendment({ productId, trustTodoId: trust.id, sessionId, oldString: "", newString: content, replaceAll: false, document, creates: true, ...set });
}

/**
 * The user's answer to an amendment slide, settled on its amendment: Accept
 * writes the edit to the policy, recorded under the ops manager session
 * that drafted it, and stamps it accepted; a policy that moved since is
 * refused, with nothing written. Reject and Redirect record the user's line.
 * Null where the slide carries no pending amendment.
 */
export async function settleAmendmentAnswer(
  slide: DemoSlide,
  outcome: AmendmentAnswer,
  note: string | null,
  by: Actor | null = null,
): Promise<PolicyAmendment | null> {
  return slide.amendment ? await settlePendingAmendment(slide.amendment.id, outcome, note, by) : null;
}

/** What the user can answer an amendment: Accept, Decline… or Change it…. */
export type AmendmentAnswer = "accepted" | "rejected" | "redirected";

/**
 * The user's answer to a pending amendment, wherever it was given — a
 * slide, or its Inbox item (AFK-685) — settled as `settleAmendmentAnswer`
 * describes. Settling withdraws its copies still asking on an unheld deck
 * (the store's `settleAmendment`). Null where it is not pending.
 */
export async function settlePendingAmendment(
  id: string,
  outcome: AmendmentAnswer,
  note: string | null,
  /** The person answering it (AFK-1036), recorded on the amendment and, on Accept, on the policy. */
  by: Actor | null = null,
): Promise<PolicyAmendment | null> {
  const amendment = await getAmendment(id);
  if (!amendment || amendment.outcome !== null) return null;
  if (outcome !== "accepted") return await settleAmendment(amendment.id, outcome, note, by);
  // Read, edited, written and settled in one store transaction (AFK-654):
  // two accepts close together, each editing the body it read and writing
  // it whole, would leave only the second's edit.
  const product = await getProduct(amendment.productId);
  const check = await agreementCheckFor(amendment.productId, amendment.document);
  return await acceptAmendment(
    amendment.id,
    note,
    (policy, pending) => writeOf(policy, pending, pending.document, product?.managed !== false, check),
    by,
    staleCheckOf(amendment.document, product?.managed !== false, check),
  );
}

/**
 * Whether a waiting edit still applies to its document as just written
 * (AFK-10265): `applyAmendment`'s own test on the text the write leaves,
 * held to `check` as an Accept is, so the store settles each that doesn't.
 */
function staleCheckOf(document: AmendedDocument, managed: boolean, check: (content: string) => string | null): StaleEditCheck {
  return (content, edit) => {
    const write = writeOf({ id: "", content, acceptedAt: "accepted" }, edit, document, managed, check);
    return "error" in write ? write.error : null;
  };
}

/**
 * What a write of a signed document hands the store to settle the edits
 * still waiting on it (AFK-10265): a notice, an Undo, and a session's write
 * a person let through, as an Accept does.
 */
export async function staleEditCheck(productId: string, document: AmendedDocument): Promise<StaleEditCheck> {
  const [product, check] = await Promise.all([getProduct(productId), agreementCheckFor(productId, document)]);
  return staleCheckOf(document, product?.managed !== false, check);
}
