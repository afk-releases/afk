import { amendmentsByIds, listPendingAmendmentsIn, getAmendment } from "../store/bound/amendments";
import { consultationsForAmendments } from "../store/bound/consultations";
import { listProducts, todosByIds } from "../store/bound/products";
import { relationshipsAmong } from "../store/bound/relationships";
import { rolesTakingQuestions } from "../architect";
import { widenedChanges } from "../guardrails/hold";
import { signedDocTitle } from "../domain/sessions";
import { getDoc, signedDocFor } from "../store/bound/docs";
import { getProduct } from "../store/bound/products";
import { applyEdit } from "../apply-edit";
import { agreementPlacesFor } from "../working-agreement-places";
import { agreementSections, INTRO_SECTION, parseAgreement, SWITCHED_ROLES, termsInWords, TERMS_HEADING, type AgreementPlaces, type AgreementTerms } from "../working-agreement";
import type { AgreementCard, AmendmentDecisionView, AmendmentDetail, InboxFrom, InboxItem, InboxSettled } from "../domain/activity";
import { AGREEMENT_SUBJECT, AMENDMENT_SUBJECT, type AmendedDocument, writesAgreement } from "../domain/amendments";
import type { Actor } from "../domain/jobs";
import type { AmendmentDecision, LicensedTool, PolicyAmendment } from "../domain/policy-amendments";
import type { DeclaredToolSpec } from "../domain/declared-tools";
import { declaredToolSchema, describeTool } from "../declared-tools";
import { listDeliveryTargets } from "../store/bound/deliveries";
import type { Product } from "../domain/products";
import type { Consultation } from "../domain/relationships";
import type { Todo } from "../domain/todos";
import { fresh, standingFor, roleFrom, type InboxReader } from "./shared";
import { amendmentSets, SET_REFUSED, setDecision } from "../domain/policy-amendments";
import { JOB_PROFILE } from "../job-profiles";
import { andList } from "../pace-words";
import { noticeDetail } from "../notices";
import { answeredInItems, waitingSetOf } from "../amendment-set-answers";
import { decisionScope } from "../amendment-decisions";
import { seesOwner, type Sight } from "../sight";
import { getDeferredQuestion } from "../store/bound/deferred-questions";

/**
 * Pending Ops policy amendments on an open trust todo, titled as the trust
 * todo is: every one but an Architecture change an open proposal carries.
 * Amendments named to be accepted together are one item (AFK-13045), titled
 * as its oldest member's trust todo is and counted in its chip.
 */
async function amendmentItems(products: Product[]): Promise<InboxItem[]> {
  const pending = await listPendingAmendmentsIn(products.map((p) => p.id));
  const trusts = await todosByIds(pending.map((a) => a.trustTodoId));
  const details = await amendmentDetails(pending, trusts);
  // An Architecture change an open proposal carries is answered there, with it (AFK-2432).
  const shown = await answeredInItems(pending, trusts);
  const items: InboxItem[] = [];
  for (const p of products) {
    for (const set of amendmentSets(shown.filter((a) => a.productId === p.id))) {
      const a = set[0];
      const trust = trusts.get(a.trustTodoId)!;
      items.push(standingFor({
        ...fresh(),
        key: `amendment:${a.id}`,
        kind: "amendment",
        ref: trust.ref,
        title: trust.title,
        product: { id: p.id, name: p.name },
        client: null,
        from: setFrom(p.name, set),
        subject: setSubject(set, p.managed),
        snippet: trust.title,
        count: set.length,
        // A member joining the set brings it to the top, as a new question does its asker's.
        at: set.reduce((at, m) => (m.createdAt > at ? m.createdAt : at), a.createdAt),
        amendment: {
          ...details.get(a.id)!,
          ...(writesAgreement(p, a.document) ? { agreement: true as const } : {}),
          ...(set.length > 1 ? { set: set.map((m) => ({ id: m.id, document: m.document })) } : {}),
          ...(setDecision(set) ? {} : { newDecision: true as const }),
        },
      }, trust.id));
    }
  }
  return items.sort((x, y) => x.at.localeCompare(y.at));
}

/**
 * A set's subject (AFK-13045): each document once, in filing order, then
 * "amendments", or "changes" where any member is a first draft, a rewrite
 * or an Architecture change. One member reads as `amendmentSubject` says.
 */
export function setSubject(set: readonly (Pick<PolicyAmendment, "document" | "creates"> & { rewrites?: number | null })[], managed = true): string {
  if (set.length === 1) return amendmentSubject(set[0], managed);
  const names = [...new Set(set.map((a) => signedDocTitle(a.document, managed)!))];
  const changes = set.some((a) => a.creates || a.rewrites != null || a.document === "architect");
  return `${andList(names)} ${changes ? "changes" : "amendments"}`;
}

/** Who a set is from (AFK-13045): each role that filed a member, once, in filing order. */
function setFrom(place: string, set: readonly Pick<PolicyAmendment, "document">[]): InboxFrom {
  const roles = [...new Set(set.map((a) => JOB_PROFILE[a.document].noun))];
  return { lead: `${place} ${andList(roles)}`.trim(), trail: null };
}

/**
 * One amendment as its Inbox pane draws it (AFK-2116), which the pane reads
 * as it opens: the edit, its trust todo's body as why, and its writes beside
 * the entries they change.
 */
export async function amendmentDetail(a: PolicyAmendment): Promise<AmendmentDetail> {
  // The set it is answered in (AFK-13045): while it waits, as the Inbox draws it; once answered, as it was answered.
  const set = a.outcome === null ? await waitingSetOf(a) : await answeredSetOf(a);
  const [detail, ...others] = await Promise.all([memberDetail(a), ...set.filter((m) => m.id !== a.id).map(memberDetail)]);
  const decision = setDecision(set);
  return {
    ...detail,
    ...(set.length > 1 ? { members: set.map((m) => (m.id === a.id ? detail : others.find((o) => o.id === m.id)!)) } : {}),
    ...(decision ? await decisionView(decision).then((view) => (view ? { decision: view } : {})) : { decision: null }),
  };
}

/** The set an answered amendment was answered in (AFK-13045), in filing order: itself alone where it was answered alone. */
async function answeredSetOf(a: PolicyAmendment): Promise<PolicyAmendment[]> {
  const others = await amendmentsByIds(a.answeredWith);
  return [a, ...others.values()].sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.id.localeCompare(y.id));
}

/**
 * The earlier decision as the pane links it (AFK-13045): a plan by its
 * title, an answer by the first name of the person who gave it and the
 * question's header. Null where it can no longer be read.
 */
async function decisionView(decision: AmendmentDecision): Promise<AmendmentDecisionView | null> {
  const scope = await decisionScope(decision);
  if (decision.kind === "plan") {
    const doc = await getDoc(decision.id).catch(() => null);
    return doc ? { kind: "plan", title: doc.title, href: `/docs/${encodeURIComponent(doc.id)}`, scope } : null;
  }
  const question = await getDeferredQuestion(decision.id).catch(() => null);
  if (!question?.answeredBy) return null;
  const by = question.answeredBy.name.split(" ")[0] || question.answeredBy.name;
  return { kind: "answer", by, header: question.header ?? question.question, href: `/sessions/${encodeURIComponent(question.sessionId)}`, scope };
}

/**
 * An amendment's detail as one reader may see it (AFK-13045): a decision at
 * a scope they can't see keeps only its kind and where it sits, with no
 * title, name, header or link. The pane's route cuts every read by it.
 */
export function decisionSeenBy(detail: AmendmentDetail, sight: Sight): AmendmentDetail {
  const d = detail.decision;
  if (!d || "hidden" in d) return detail;
  if (seesOwner(sight, d.scope)) return detail;
  return { ...detail, decision: { kind: d.kind, hidden: d.scope?.kind === "client" ? "client" : "product" } };
}

/** One amendment's own detail, as its pane draws it alone. */
async function memberDetail(a: PolicyAmendment): Promise<AmendmentDetail> {
  const trusts = await todosByIds([a.trustTodoId]);
  const detail = { ...(await amendmentDetails([a], trusts, { relationships: true })).get(a.id)!, ...trustOf(trusts.get(a.trustTodoId)) };
  // A notice's record and whether its Undo stands (AFK-7227), read against the standard as it is now.
  const notice = await noticeDetail(a);
  if (notice) detail.notice = notice;
  if (a.tool) detail.tool = await toolLines(a.productId, a.tool);
  const product = await getProduct(a.productId);
  if (!writesAgreement(product, a.document)) return detail;
  return { ...detail, agreement: true, agreementCard: await agreementCardOf(a, product!.name, detail.why) };
}

/**
 * The tool declaration an amendment licenses as the pane draws it
 * (AFK-13479): its lines as set_tool's own Question draws them, or, where
 * this server's schema can't read the spec yet (an afk tool whose code is
 * still to reach it), the spec as written.
 */
async function toolLines(productId: string, tool: LicensedTool): Promise<{ name: string; lines: string[] }> {
  const parsed = declaredToolSchema.safeParse(tool.spec);
  if (!parsed.success) return { name: tool.name, lines: JSON.stringify(tool.spec, null, 2).split("\n") };
  const targets = new Map((await listDeliveryTargets(productId)).map((t) => [t.name, t]));
  return { name: tool.name, lines: describeTool(tool.name, parsed.data as DeclaredToolSpec, targets) };
}

/**
 * A Working agreement's card (board 2): its terms in words as Accept would
 * leave them, and as accepted on a change; its sections; and what it was
 * drafted from, its why's first line. Read against the connections as they
 * stand. A change that no longer applies to the document draws only what
 * the document says now.
 */
async function agreementCardOf(a: PolicyAmendment, productName: string, why: string): Promise<AgreementCard> {
  const [places, meta] = await Promise.all([agreementPlacesFor(a.productId), signedDocFor(a.productId, "ops_manager")]);
  const current = meta ? ((await getDoc(meta.id))?.content ?? null) : null;
  let after: string | null = a.creates ? a.newString : null;
  if (!a.creates && current !== null) {
    try {
      after = applyEdit(current, a.oldString, a.newString, a.replaceAll);
    } catch {
      after = current;
    }
  }
  const termsOf = (content: string | null) => (content === null ? null : (parseAgreement(content)?.terms ?? null));
  const words = (content: string | null) => {
    const terms = termsOf(content);
    return terms ? termsInWords(terms, places, productName) : [];
  };
  const first = why.trim().split("\n")[0]?.trim() ?? "";
  return {
    read: /^drafted\b/i.test(first) ? first : null,
    terms: words(after),
    ...(a.creates ? {} : { before: words(current) }),
    sections: after === null ? [] : agreementSections(after).filter((x) => x.heading !== TERMS_HEADING && x.heading !== INTRO_SECTION),
    accept: acceptSays(termsOf(after), a.creates ? null : termsOf(current), places),
  };
}

const ROLE_WORDS: Partial<Record<(typeof SWITCHED_ROLES)[number], string>> = { architect: "the architect", tech_lead: "the tech lead" };

/**
 * What Accept does, as the card's last line says it (board 2): a first
 * draft lets afk file and write where its terms say, and switches on the
 * roles it names; a change is written word for word, and switches the roles
 * it changes.
 */
function acceptSays(after: AgreementTerms | null, before: AgreementTerms | null, places: AgreementPlaces): string {
  const on = SWITCHED_ROLES.filter((r) => after?.roles[r] && !before?.roles[r]).map((r) => ROLE_WORDS[r]);
  const off = SWITCHED_ROLES.filter((r) => before?.roles[r] && after && !after.roles[r]).map((r) => ROLE_WORDS[r]);
  const roles = [on.length ? `switches on ${on.join(" and ")}` : "", off.length ? `switches off ${off.join(" and ")}` : ""].filter(Boolean).join(", and ");
  if (before) return `Accept writes it word for word into the Working agreement, signed by you${roles ? `, and ${roles}` : ""}.`;
  const where = [
    places.tracker ? `file in ${TOOL_WORD[places.tracker.tool] ?? places.tracker.tool}` : "",
    after?.wiki && places.wiki ? `write in ${TOOL_WORD[places.wiki.tool] ?? places.wiki.tool}` : "",
  ].filter(Boolean);
  const lets = where.length ? `Accepting lets afk ${where.join(" and ")}, as these terms say` : "Accepting makes these the terms afk works by";
  return `${lets}${roles ? `, and ${roles}` : ""}. Until then it files nothing.`;
}

const TOOL_WORD: Record<string, string> = { github: "GitHub", "github-issues": "GitHub Issues", jira: "Jira", confluence: "Confluence" };

/** These amendments' details, by id, read once for the lot. */
async function amendmentDetails(
  amendments: PolicyAmendment[],
  trusts: Map<string, Todo>,
  /** An Architecture change's relationships (AFK-2428), worked out only on the pane's own read, never the list's. */
  opts: { relationships?: boolean } = {},
): Promise<Map<string, AmendmentDetail>> {
  // The held changes a Security standard widening (AFK-2863) or its first draft (AFK-5356) waits on, named in words, never by their diff.
  const widened = await widenedChanges(amendments.filter((a) => a.document === "security_lead"));
  const related = opts.relationships ? await relationshipDetails(amendments) : new Map<string, NonNullable<AmendmentDetail["relationships"]>>();
  // Who was asked about its relationships (AFK-2429), in one read, on the pane's own read alone.
  const consulted = related.size > 0 ? await consultationsForAmendments([...related.keys()]) : new Map<string, Consultation>();
  // Each rewrite's document (AFK-6983), whose versions its pane links, on the pane's own read alone.
  const docs = opts.relationships ? await rewriteDocs(amendments) : new Map<string, string>();
  return new Map(amendments.map((a) => [a.id, {
    ...(related.has(a.id) ? { relationships: related.get(a.id)! } : {}),
    ...(consulted.get(a.id)?.asks.length ? { consulted: consulted.get(a.id)!.asks } : {}),
    id: a.id,
    oldString: a.oldString,
    newString: a.newString,
    replaceAll: a.replaceAll,
    why: trusts.get(a.trustTodoId)?.body ?? "",
    held: widened.get(a.trustTodoId) ?? [],
    document: a.document,
    ...(a.creates ? { creates: true as const } : {}),
    ...(a.rewrites != null ? { rewrite: true as const } : {}),
    ...(a.rewrites != null && docs.has(a.id) ? { rewrites: { docId: docs.get(a.id)!, version: a.rewrites, wrote: a.wrote } } : {}),
  }]));
}

/** A trust todo's ref and title, as a set's member is drawn under them (AFK-13045); nothing where it can't be read. */
function trustOf(trust: Todo | undefined): Pick<AmendmentDetail, "trust"> {
  return trust ? { trust: { ref: trust.ref, title: trust.title } } : {};
}

/** Amendment id → the id of the document each rewrite among these replaces (AFK-6983). */
async function rewriteDocs(amendments: PolicyAmendment[]): Promise<Map<string, string>> {
  const rewrites = amendments.filter((a) => a.rewrites != null);
  if (rewrites.length === 0) return new Map();
  const keys = [...new Set(rewrites.map((a) => `${a.productId}/${a.document}`))];
  const ids = new Map(await Promise.all(keys.map(async (k) => {
    const [productId, document] = k.split("/") as [string, AmendedDocument];
    return [k, (await signedDocFor(productId, document))?.id ?? null] as const;
  })));
  return new Map(rewrites.flatMap((a) => {
    const id = ids.get(`${a.productId}/${a.document}`);
    return id ? [[a.id, id] as const] : [];
  }));
}

/**
 * Each Architecture change's relationship writes as its pane says them
 * (AFK-2428): each end by name, the record as it stands, and whether the
 * provider has an architect taking questions, since the card says where it
 * hasn't. Read only on the pane's own path (`amendmentDetail`), and in a
 * fixed number of reads, however many writes.
 */
async function relationshipDetails(amendments: PolicyAmendment[]): Promise<Map<string, NonNullable<AmendmentDetail["relationships"]>>> {
  const carrying = amendments.filter((a) => a.document === "architect" && a.relationships.length > 0);
  if (carrying.length === 0) return new Map();
  const writes = carrying.flatMap((a) => a.relationships);
  // Every record and every provider read at once, so the rows are built from maps with nothing awaited in the loop.
  const [products, records] = await Promise.all([
    listProducts().then((ps) => new Map(ps.map((p) => [p.id, p]))),
    relationshipsAmong([...new Set(writes.map((w) => w.providerId))]),
  ]);
  const byKey = new Map(records.map((r) => [`${r.providerId}/${r.consumerId}/${r.kind}`, r]));
  const providers = [...new Set(writes.map((w) => w.providerId))].flatMap((id) => (products.has(id) ? [products.get(id)!] : []));
  const takes = new Map(await Promise.all(providers.map(async (p) => [p.id, (await rolesTakingQuestions(p)).includes("architect")] as const)));
  return new Map(carrying.map((a) => [a.id, a.relationships.map((write) => ({
    write,
    provider: products.get(write.providerId)?.name ?? "a product no longer here",
    consumer: products.get(write.consumerId)?.name ?? "a product no longer here",
    current: byKey.get(`${write.providerId}/${write.consumerId}/${write.kind}`) ?? null,
    providerHasArchitect: takes.get(write.providerId) ?? false,
  }))]));
}

/**
 * An amendment's subject: "Architecture, first draft" for one that creates
 * its document (AFK-3547), "Ops policy, rewrite" for one that replaces it
 * whole (AFK-6983), else what kind of change it is; the ops
 * manager's names its Working agreement on an unmanaged product (AFK-2654).
 */
export function amendmentSubject(a: Pick<PolicyAmendment, "document" | "creates"> & { rewrites?: number | null }, managed = true): string {
  if (a.creates) return `${signedDocTitle(a.document, managed)}, first draft`;
  // A rewrite names its document as a first draft does (AFK-6983).
  if (a.rewrites != null) return `${signedDocTitle(a.document, managed)}, rewrite`;
  return writesAgreement({ managed }, a.document) ? AGREEMENT_SUBJECT : AMENDMENT_SUBJECT[a.document];
}

/** How an amendment was settled, from its outcome; one with none left when its trust todo closed. */
export function amendmentSettled(
  outcome: PolicyAmendment["outcome"],
  at: string | null,
  by: Actor | null = null,
  /** The document it edits, which a refusal names (AFK-10265). */
  document: string = "policy",
): InboxSettled {
  switch (outcome) {
    case "accepted":
      return by ? { how: "Accepted", by, at, then: "" } : { how: "Accepted by you", at, then: "" };
    case "rejected":
      return by ? { how: "Declined", by, at, then: "" } : { how: "Declined by you", at, then: "" };
    case "redirected":
      return { how: "Sent back to be changed", at, then: "" };
    case "refused":
      return { how: "Not written", at, then: `: the ${document} had moved since it was drafted` };
    case "superseded":
      return { how: "Replaced by a newer draft", at, then: "" };
    default:
      return { how: "The todo closed", at: null, then: "" };
  }
}

/** Pending amendments, and how each was answered. */
export const amendmentReader: InboxReader = {
  open: (ctx) => amendmentItems(ctx.products),
  settled: {
    key: "amendment",
    row: async (_row, id, base, ctx) => {
      const a = await getAmendment(id);
      const product = a ? ctx.productOf.get(a.productId) : undefined;
      if (!a || !product) return null;
      // One still waiting left its own row only to stand in a set's (AFK-13045): that row is its record.
      if (a.outcome === null) return null;
      // A set answered at once is one row (AFK-13045), named by its subject and counted in its chip.
      const set = await answeredSetOf(a);
      // Its oldest member's row stands for it, so a member once listed alone adds no second row.
      if (set[0].id !== a.id) return null;
      const trust = (await todosByIds([a.trustTodoId])).get(a.trustTodoId);
      return {
        ...base,
        kind: "amendment",
        ref: trust?.ref ?? null,
        title: trust?.title ?? amendmentSubject(a, product.managed),
        product: { id: product.id, name: product.name },
        client: null,
        snippet: trust?.title ?? "",
        ...settledWords(set, product),
      };
    },
  },
};

/** A settled row's From, subject, count and line: an amendment's own, or its set's (AFK-13045). */
function settledWords(set: PolicyAmendment[], product: { name: string; managed?: boolean }): Pick<InboxItem, "from" | "subject" | "count" | "settled"> {
  const a = set[0];
  const managed = product.managed !== false;
  if (set.length === 1) {
    const settled = amendmentSettled(a.outcome, a.answeredAt, a.answeredBy, signedDocTitle(a.document, managed) ?? undefined);
    return { from: roleFrom(product.name, a.document), subject: amendmentSubject(a, product.managed), count: 1, settled };
  }
  return { from: setFrom(product.name, set), subject: setSubject(set, product.managed), count: set.length, settled: setSettled(set, managed) };
}

/**
 * How a set was settled (AFK-13045): as one amendment's line, but a refusal
 * reads "Neither written", or "None written" past two, naming the document
 * of the member that moved, whose note is its own reason.
 */
function setSettled(set: readonly PolicyAmendment[], managed: boolean): InboxSettled {
  const a = set[0];
  if (a.outcome !== "refused") return amendmentSettled(a.outcome, a.answeredAt, a.answeredBy);
  const moved = set.find((m) => !m.note?.startsWith(SET_REFUSED)) ?? a;
  return { how: set.length === 2 ? "Neither written" : "None written", at: a.answeredAt, then: `: the ${signedDocTitle(moved.document, managed)} had moved since they were drafted` };
}
