import { consultationsOfChange } from "./store/bound/consultations";
import { getDoc, roleDocsFor, signedDocFor } from "./store/bound/docs";
import { getProduct } from "./store/bound/products";
import { type Verification, type VerifyRuling } from "./domain/chrome-status";
import { ROLE_LABEL } from "./domain/jobs";
import { type Product } from "./domain/products";
import { ARCHITECTURE_REFERENCE_TITLE } from "./domain/sessions";
import { consultationAnswered, type Consultation, type RelationshipKey } from "./domain/relationships";
import { citedWithReference, readArchitecture } from "./architecture";
import { bareOf } from "./delivery/verdicts";
import { readChange } from "./landing-change";
import { shapeOfChange, type ShapeFinding, type TouchedRelationship } from "./landing-shape";
import { mainRefOf } from "./main-ref";
import { run, tool } from "./delivery/exec";

/**
 * The Verify's gate on the `shape` finding (AFK-2430, P5 of AFK-2399's
 * plan): the views are a licence the user signs (Decided 4), so whether a
 * change leaves them true is decided here, by code, and `record_verify`
 * refuses a pass while it doesn't.
 *
 * - **It gates only where the architect is on and its Architecture
 *   accepted.** Anywhere else the finding is recorded and nothing more.
 * - **The views are left untrue** where the change adds a key neither the
 *   accepted Architecture nor the architect's Architecture reference cites
 *   (a key cited as planned counts as cited, AFK-2431; one in the reference
 *   too, AFK-7225), or removes one either still cites.
 * - **A relationship it touches needs a consultation** for this todo and
 *   branch that covers it, the newest such one, every role it reached
 *   having answered and none objecting (AFK-2429). An objection holds the
 *   round until a newer consultation agrees.
 * - **A person's ruling lifts it.** A send-back on it is kind
 *   `architecture`; argued twice it goes to the architect and on to the
 *   user, and their ruling on a prior round's `architecture` finding binds
 *   the Verify instead of this gate (Decided 5). A role's ruling, or the
 *   exploration's, doesn't.
 */

export type ConsultState = "none" | "owing" | "objected" | "agreed";

export interface RelationshipStanding {
  relationship: TouchedRelationship;
  state: ConsultState;
  consultation?: string;
  /** Who still owes an answer, where some do. */
  owing?: string[];
  /** Each objection, by whom, in their words. */
  objections?: { who: string; words: string }[];
}

export interface ShapeGate {
  /** Why it gates nothing, where it doesn't. */
  off?: string;
  /** Keys the change adds that the accepted views don't cite. */
  undrawn: string[];
  /** Keys the change removes that the accepted views still cite. */
  stillDrawn: string[];
  relationships: RelationshipStanding[];
}

export const shapeGateUnmet = (g: ShapeGate) => !g.off && (g.undrawn.length > 0 || g.stillDrawn.length > 0 || g.relationships.some((r) => r.state !== "agreed"));

const sameKey = (a: RelationshipKey, b: RelationshipKey) => a.providerId === b.providerId && a.consumerId === b.consumerId && a.kind === b.kind;

/**
 * The product's accepted Architecture, read here rather than through the
 * architect's own module, so the read that switches the gate on stays held
 * with it: found by its role, never by title, and only once signed.
 */
async function acceptedArchitecture(productId: string): Promise<{ content: string } | null> {
  const meta = await signedDocFor(productId, "architect");
  if (!meta?.acceptedAt) return null;
  const doc = await getDoc(meta.id);
  return doc ? { content: doc.content } : null;
}

/**
 * The architect's Architecture reference (AFK-7225), read here for the same
 * reason: the oldest under its title among the architect's own documents,
 * which counts unsigned, since it parks no card.
 */
async function architectureReference(productId: string): Promise<{ content: string } | null> {
  const docs = ((await roleDocsFor(productId, ["architect"])).get("architect") ?? []).filter((d) => d.title === ARCHITECTURE_REFERENCE_TITLE);
  return docs.sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0] ?? null;
}

/** How a touched relationship stands, from the consultations recorded for this change, newest first. */
export function standingOf(relationship: TouchedRelationship, consultations: readonly Consultation[]): RelationshipStanding {
  const c = consultations.find((x) => x.touches.some((t) => sameKey(t, relationship)));
  if (!c) return { relationship, state: "none" };
  const owing = c.asks.filter((a) => a.state === "asked" && !a.verdict).map((a) => `${a.productName}'s ${ROLE_LABEL[a.role] ?? a.role}`);
  const objections = c.asks.filter((a) => a.verdict === "object").map((a) => ({ who: `${a.productName}'s ${ROLE_LABEL[a.role] ?? a.role}`, words: a.words ?? "" }));
  const state: ConsultState = !consultationAnswered(c) ? "owing" : objections.length ? "objected" : "agreed";
  return { relationship, state, consultation: c.id, ...(owing.length ? { owing } : {}), ...(objections.length ? { objections } : {}) };
}

/** The gate over a finding, against the product's accepted Architecture and the consultations for this todo and branch. */
export async function judgeShape(product: Pick<Product, "id" | "rolesOn">, todoId: string, branch: string, finding: ShapeFinding): Promise<ShapeGate> {
  const none: ShapeGate = { undrawn: [], stillDrawn: [], relationships: [] };
  if (!product.rolesOn.includes("architect")) return { ...none, off: "the architect is off on this product" };
  const accepted = await acceptedArchitecture(product.id);
  if (!accepted) return { ...none, off: "this product's Architecture isn't accepted yet" };
  // A key cited in the Architecture reference counts as one the accepted Architecture cites (AFK-7225).
  const reference = await architectureReference(product.id);
  const cited = new Set(citedWithReference(readArchitecture(accepted.content), reference?.content ?? null).cited);
  const consultations = finding.touched.length
    ? await consultationsOfChange({ todoId, bareBranch: branch })
    : [];
  return {
    undrawn: finding.added.map((i) => i.key).filter((k) => !cited.has(k)),
    stillDrawn: finding.removed.map((i) => i.key).filter((k) => cited.has(k)),
    relationships: finding.touched.map((t) => standingOf(t, consultations)),
  };
}

/**
 * A person's ruling on a prior round's `architecture` finding, which lifts
 * the gate, or null. Rulings carry over from round to round, so it is read
 * from the round's own.
 */
export function liftingRuling(rulings: readonly VerifyRuling[], earlier: readonly Pick<Verification, "findings">[]): VerifyRuling | null {
  const architecture = new Set(earlier.flatMap((r) => r.findings.filter((f) => f.kind === "architecture").map((f) => f.id)));
  return rulings.find((r) => r.person === true && architecture.has(r.finding)) ?? null;
}

function standingWords(s: RelationshipStanding): string {
  const r = s.relationship;
  const what = `what this product gives ${r.consumerName} (${r.kind}: ${r.crosses})`;
  switch (s.state) {
    case "none":
      return `${what}: no consultation is recorded for this todo and branch`;
    case "owing":
      return `${what}: consultation ${s.consultation} still waits on ${(s.owing ?? []).join(", ")}`;
    case "objected":
      return `${what}: consultation ${s.consultation} has an objection, which holds the round until a newer consultation agrees or the user rules: ${(s.objections ?? []).map((o) => `${o.who} said ${JSON.stringify(o.words)}`).join("; ")}`;
    case "agreed":
      return `${what}: consultation ${s.consultation} answered, and nobody objected`;
  }
}

/**
 * The gate in the Verify's brief. Quoted keys and words are the change's
 * and the roles', JSON-quoted where they are free text.
 */
export function describeShapeGate(g: ShapeGate, lifted: VerifyRuling | null = null): string {
  if (g.off) return `- The shape gate: gates nothing here, since ${g.off}. The \`shape\` finding is recorded and nothing more.`;
  const lines: string[] = [];
  for (const k of g.undrawn) lines.push(`adds ${k}, which neither the accepted Architecture nor its Architecture reference cites`);
  for (const k of g.stillDrawn) lines.push(`removes ${k}, which the accepted Architecture or its Architecture reference still cites`);
  for (const s of g.relationships) lines.push(standingWords(s));
  if (!shapeGateUnmet(g)) {
    return lines.length
      ? `- The shape gate: met. ${lines.join("; ")}.`
      : `- The shape gate: met. The change leaves the accepted Architecture true and touches no relationship.`;
  }
  if (lifted) return `- The shape gate: unmet, and lifted by ${lifted.by}'s ruling on ${lifted.finding}, which binds you in its place: ${lines.join("; ")}.`;
  return `- The shape gate: unmet, so record_verify refuses a pass. ${lines.join("; ")}. Send it back with a finding of kind architecture for each: the Do asks its architect (ask_questions, kind architecture) to draft the Architecture change, which the user accepts, or to consult with this todo and branch on a relationship it touches. Each is re-read when you record, so an amendment accepted or a consultation answered meanwhile counts.`;
}

/**
 * The finding and gate over a round's head, read in afk's bare repo: what
 * its brief quotes, and what `record_verify` reads again before a pass.
 */
export async function shapeOfRound(v: Pick<Verification, "productId" | "todoId" | "repoName" | "branch" | "headSha">): Promise<{ finding: ShapeFinding; gate: ShapeGate } | null> {
  const product = await getProduct(v.productId);
  if (!product) return null;
  const git = await bareOf(product, v.repoName);
  const main = await mainRefOf(git);
  const mb = main ? await run(tool("git"), ["merge-base", main, v.headSha], { cwd: git }) : null;
  const base = mb?.stdout.trim();
  if (!mb?.ok || !base) throw new Error(`${v.headSha.slice(0, 7)} shares no history with main`);
  const finding = await shapeOfChange(git, v.repoName, product, await readChange(git, base, v.headSha));
  return { finding, gate: await judgeShape(product, v.todoId, v.branch, finding) };
}

/**
 * Why `record_verify` refuses a pass on this round, or null. Where the
 * product gates and the change can't be read, it fails closed, as a gate
 * does on what it doesn't know: a person's ruling still lifts it.
 */
export async function shapeGateRefusal(v: Verification, earlier: readonly Pick<Verification, "findings">[]): Promise<string | null> {
  const product = await getProduct(v.productId);
  if (!product || !product.rolesOn.includes("architect") || !(await acceptedArchitecture(product.id))) return null;
  if (liftingRuling(v.rulings, earlier)) return null;
  let read: Awaited<ReturnType<typeof shapeOfRound>>;
  try {
    read = await shapeOfRound(v);
  } catch (e) {
    return `a pass is refused: the shape gate couldn't read this change (${(e as Error).message.slice(0, 300)}), and this product's architect gates it. Record your verdict again; where it keeps failing, send it back saying so.`;
  }
  if (!read || !shapeGateUnmet(read.gate)) return null;
  return `a pass is refused: ${describeShapeGate(read.gate).replace(/^- The shape gate: unmet, so record_verify refuses a pass\. /, "")}`;
}
