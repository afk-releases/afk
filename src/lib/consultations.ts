import { getAmendment } from "./store/bound/amendments";
import { answerAsk, bindConsultation, createConsultation, getConsultation, latestConsultation, recordAsk } from "./store/bound/consultations";
import { getProduct, getTodo } from "./store/bound/products";
import { relationshipByKey } from "./store/bound/relationships";
import { releaseRefWords } from "./contract-words";
import { getSession } from "./store/bound/sessions";
import { ROLE_LABEL, type RoleJob } from "./domain/jobs";
import { type Product } from "./domain/products";
import { consultationAnswered, relationshipRoles, type Consultation, type ConsultationAsk, type ConsultVerdict, type RelationshipKey, type RelationshipWrite } from "./domain/relationships";
import { rolesTakingQuestions } from "./architect";
import { askableProducts } from "./reach";
import { roleWakes } from "./role-wakes";
import { consultationAnsweredTask, consultedRoleMessage } from "./wakes";
import { log } from "./log";

/**
 * Consultation (AFK-2429, P4 of AFK-2399's plan): before a relationship's
 * change reaches the user, the roles on the product at its other end are
 * asked, and each answer is recorded.
 *
 * - **Who is asked comes only from the records:** for each relationship the
 *   change writes or touches, the product at the other end from the asking
 *   architect's, and the roles the record names (the write's and the
 *   record's as it stands), never a product named by hand.
 * - **A role off there, or outside the asker's reach, is not asked** and
 *   holds nothing; nor does one the question couldn't reach. One reached
 *   holds the consultation until it answers.
 * - **An Architecture change's relationship writes go to the user only once
 *   a consultation over exactly those writes is answered** (`requireConsulted`),
 *   and that consultation is bound to the amendment, so its card says who
 *   was asked. A change touching a relationship without changing it is
 *   consulted the same way, recorded against its todo and branch for its
 *   Verify to read.
 */

/** A write's or a key's sort key. */
const keyOf = (k: RelationshipKey) => `${k.providerId}/${k.consumerId}/${k.kind}`;

/** Exactly these writes, in an order that doesn't depend on how they were drafted: what a consultation is found by. */
export function writesKey(writes: readonly RelationshipWrite[]): string {
  const sorted = [...writes].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  return `amendment:${JSON.stringify(sorted.map((w) => (w.action === "remove" ? [w.action, keyOf(w)] : [w.action, keyOf(w), w.crosses, w.contract, [...w.evidence].sort(), [...w.roles].sort()])))}`;
}

/** A touching change's subject: its todo, its branch and the relationships it touches. */
export function changeKey(todoId: string, branch: string, touches: readonly RelationshipKey[]): string {
  return `change:${JSON.stringify([todoId, branch, [...new Set(touches.map(keyOf))].sort()])}`;
}

/** The product at the other end of a relationship from `productId`'s. */
const otherEnd = (k: RelationshipKey, productId: string) => (k.providerId === productId ? k.consumerId : k.providerId);

/**
 * Whom a change asks, by product: for each relationship, the other end from
 * `productId`, and the roles the write names together with the record's as
 * it stands, so a removal or a narrowing still asks those who were.
 */
export async function counterparts(productId: string, writes: readonly RelationshipWrite[], touches: readonly RelationshipKey[] = []): Promise<Map<string, RoleJob[]>> {
  const out = new Map<string, RoleJob[]>();
  const add = (product: string, roles: readonly RoleJob[]) => {
    const had = out.get(product) ?? [];
    for (const r of roles) if (!had.includes(r)) had.push(r);
    out.set(product, had);
  };
  for (const w of writes) {
    const current = await relationshipByKey(w.providerId, w.consumerId, w.kind);
    add(otherEnd(w, productId), [...(w.action === "set" ? w.roles : relationshipRoles(w.kind)), ...(current?.roles ?? [])]);
  }
  for (const t of touches) {
    const current = await relationshipByKey(t.providerId, t.consumerId, t.kind);
    add(otherEnd(t, productId), current?.roles ?? relationshipRoles(t.kind));
  }
  return out;
}

/**
 * Put a consultation to one role on another product, as a cross-product
 * question reaches it (`tell`, waking it where it is away). Unreachable
 * where the words reached nobody.
 */
async function askRole(c: Consultation, asker: Product, product: Product, role: RoleJob): Promise<ConsultationAsk["state"]> {
  try {
    const r = await roleWakes.tell(
      { roleOf: { productId: product.id, job: role } },
      async () => ({
        message: consultedRoleMessage({
          id: c.id,
          from: asker.name,
          product: product.name,
          role: ROLE_LABEL[role].toLowerCase(),
          what: c.what,
          lines: await relationshipLines(c),
          change: c.subject === "change" ? { ref: c.todoId ? ((await getTodo(c.todoId))?.ref ?? null) : null, branch: c.branch ?? "" } : null,
        }),
        event: { type: "consultation_asked", payload: { consultation: c.id, from: asker.name } },
      }),
      { key: `consultation-${c.id}`, ifAway: "wake", wake: { label: `Consulted by ${asker.name}'s architect`, attended: false } },
    );
    return "told" in r || "held" in r || "woke" in r ? "asked" : "unreachable";
  } catch (e) {
    log.error("consultations", `consultation ${c.id} could not reach ${product.name}'s ${role}`, e);
    return "unreachable";
  }
}

/**
 * Consult on a relationship's change: find the one already made over the
 * same subject and re-ask only the roles still owing, or make one and ask
 * every role at once. Off roles, and products outside the asker's reach,
 * are recorded as not asked.
 */
export async function consult(args: {
  productId: string;
  sessionId: string;
  what: string;
  writes?: RelationshipWrite[];
  change?: { todoId: string; branch: string; touches: RelationshipKey[] };
}): Promise<Consultation> {
  const asker = await getProduct(args.productId);
  if (!asker) throw new Error(`no product ${args.productId}`);
  const writes = args.writes ?? [];
  const touches = args.change?.touches ?? [];
  const subjectKey = args.change ? changeKey(args.change.todoId, args.change.branch, touches) : writesKey(writes);
  const found = await latestConsultation(args.productId, subjectKey);
  // A consultation already bound to an accepted amendment is history: a fresh change asks afresh.
  const reuse = found && (!found.amendmentId || !(await amendmentAccepted(found.amendmentId))) ? found : null;
  const id =
    reuse?.id ??
    (await createConsultation({
      productId: args.productId,
      sessionId: args.sessionId,
      subject: args.change ? "change" : "amendment",
      subjectKey,
      what: args.what,
      writes,
      touches,
      todoId: args.change?.todoId ?? null,
      branch: args.change?.branch ?? null,
    }));
  const c = (await getConsultation(id))!;
  const askable = await askableProducts(args.productId);
  for (const [productId, roles] of await counterparts(args.productId, writes, touches)) {
    const product = await getProduct(productId);
    if (!product) continue;
    const takes = askable && !askable.has(productId) ? [] : await rolesTakingQuestions(product);
    for (const role of roles) {
      const was = c.asks.find((a) => a.productId === productId && a.role === role);
      if (was?.verdict) continue;
      const state = takes.includes(role) ? await askRole(c, asker, product, role) : "off";
      await recordAsk(id, productId, role, state);
    }
  }
  return (await getConsultation(id))!;
}

/**
 * Whether the amendment a consultation was bound to was accepted, which
 * retires it: a redraft after a decline or a change asked for, with the same
 * writes, still stands on what was answered.
 */
async function amendmentAccepted(amendmentId: string): Promise<boolean> {
  return (await getAmendment(amendmentId))?.outcome === "accepted";
}

/** Each relationship a consultation is about, in words, each end by name. */
export async function relationshipLines(c: Pick<Consultation, "writes" | "touches">): Promise<string[]> {
  const names = new Map<string, string>();
  const name = async (id: string) => {
    if (!names.has(id)) names.set(id, (await getProduct(id))?.name ?? "a product no longer here");
    return names.get(id)!;
  };
  const lines: string[] = [];
  for (const w of c.writes) {
    const current = await relationshipByKey(w.providerId, w.consumerId, w.kind);
    const what = `what ${await name(w.providerId)} gives ${await name(w.consumerId)} (${w.kind})`;
    if (w.action === "remove") lines.push(`Removes ${what}${current ? `: ${current.crosses}` : ""}.`);
    else {
      const release = w.release === undefined ? "" : w.release ? ` A release is ${releaseRefWords(w.release, w.contract)}, and ${await name(w.consumerId)} is on ${w.pin ?? current?.pin?.release}.` : " No release is watched.";
      lines.push(`${current ? "Changes" : "Records"} ${what}: ${w.crosses}${current && current.crosses !== w.crosses ? ` (was: ${current.crosses})` : ""}.${w.contract ? ` Defined in ${w.contract}.` : ""}${release}`);
    }
  }
  for (const t of c.touches) {
    const current = await relationshipByKey(t.providerId, t.consumerId, t.kind);
    lines.push(`Touches what ${await name(t.providerId)} gives ${await name(t.consumerId)} (${t.kind})${current ? `: ${current.crosses}` : ""}, without changing it.`);
  }
  return lines;
}

/** Who still owes an answer, in words: "Acme till's Security lead, …". */
export function owing(c: Pick<Consultation, "asks">): string[] {
  return c.asks.filter((a) => a.state === "asked" && !a.verdict).map((a) => `${a.productName}'s ${ROLE_LABEL[a.role]}`);
}

/**
 * The gate an Architecture change's relationship writes pass before they
 * reach the user: a consultation over exactly these writes, every role it
 * reached having answered. Returns it, to bind to the amendment; throws
 * saying what is missing. Writes that ask nobody (none) pass with none.
 */
export async function requireConsulted(productId: string, writes: readonly RelationshipWrite[]): Promise<Consultation | null> {
  if (writes.length === 0) return null;
  const c = await latestConsultation(productId, writesKey(writes));
  if (!c || (c.amendmentId && (await amendmentAccepted(c.amendmentId)))) {
    throw new Error(
      "these relationship writes haven't been consulted on: call consult with exactly these relationships and what changes, which asks the roles on each other product, then file once they have answered",
    );
  }
  if (!consultationAnswered(c)) {
    throw new Error(`still waiting on ${owing(c).join(", ")} (consultation ${c.id}): you are told once every role has answered; consult again re-asks those still owing`);
  }
  return c;
}

/** Bind the consultation to the amendment it was filed with. */
export async function bindToAmendment(c: Consultation | null, amendmentId: string): Promise<void> {
  if (c) await bindConsultation(c.id, amendmentId);
}

/**
 * A role's answer to a consultation (`answer_consultation`): recorded as
 * its verdict and words, and the asking architect told once every role it
 * reached has answered.
 */
export async function answerConsultation(args: { sessionId: string; consultationId: string; verdict: ConsultVerdict; words: string }): Promise<Consultation> {
  const session = await getSession(args.sessionId);
  if (!session || session.altitude !== "product") throw new Error("only a product's role answers a consultation");
  const role = session.job as RoleJob;
  const c = await getConsultation(args.consultationId);
  const mine = c?.asks.find((a) => a.productId === session.attachId && a.role === role);
  if (!c || !mine) throw new Error(`no consultation ${args.consultationId} asked this product's ${ROLE_LABEL[role] ?? role}`);
  if (mine.verdict) throw new Error(`you answered consultation ${c.id} already: ${mine.verdict}`);
  if (mine.state !== "asked") throw new Error(`consultation ${c.id} recorded this role as not asked`);
  // The write holds answer-once itself: of two answers in flight, the second writes nothing.
  if (!(await answerAsk({ consultationId: c.id, productId: session.attachId, role, verdict: args.verdict, words: args.words, sessionId: args.sessionId }))) {
    throw new Error(`you answered consultation ${c.id} already`);
  }
  const now = (await getConsultation(c.id))!;
  if (consultationAnswered(now)) await tellAsker(now);
  return now;
}

/** The asking architect hears every answer at once, waking it where it is away. */
async function tellAsker(c: Consultation): Promise<void> {
  const todo = c.todoId ? await getTodo(c.todoId) : undefined;
  await roleWakes.tell(
    { roleOf: { productId: c.productId, job: "architect" } },
    async () => ({
      message: consultationAnsweredTask({ ...c, asks: c.asks.map((a) => ({ ...a, role: ROLE_LABEL[a.role] })) }, todo?.ref ?? null),
      event: { type: "consultation_answered", payload: { consultation: c.id } },
    }),
    { key: `consultation-answered-${c.id}`, ifAway: "wake", wake: { label: "Consultation answered", attended: false } },
  );
}
