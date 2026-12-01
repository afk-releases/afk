import { getProduct, listProducts, todosByIds } from "./store/bound/products";
import { listPendingAmendmentsIn } from "./store/bound/amendments";
import { relationshipByKey, relationshipsAmong, relationshipsOf } from "./store/bound/relationships";
import { ROLE_JOBS, type RoleJob } from "./domain/jobs";
import { type Product } from "./domain/products";
import {
  RELATIONSHIP_KINDS,
  relationshipRoles,
  type Relationship,
  type RelationshipKind,
  type RelationshipRelease,
  type RelationshipView,
  type RelationshipWrite,
} from "./domain/sessions";
import { readArchitecture, type ArchitectureViews } from "./architecture";
import { rolesTakingQuestions } from "./architecture-accepted";
import { mayRead, type Caller } from "./reach";

/**
 * Relationships between products of one client (AFK-2428, P3 of AFK-2399's
 * plan): the rules a write is checked by as it is drafted, who reads one,
 * and whether the views draw them. The store holds the record
 * (`store/relationships.ts`); an Architecture change's Accept writes it.
 *
 * - **The provider's architect records it,** in its own Architecture
 *   change. The consumer's records one only while the provider has no
 *   architect taking questions (off, or no baseline accepted), and the card
 *   says so.
 * - **A session reads one only where its reach reads both ends,** so a grant
 *   on one product never discloses the other, or what crosses to it.
 * - **The context view draws the other end,** by a system named as that
 *   product is, by its label or its alias: a write that leaves it undrawn is
 *   refused as drafted, and the weekly check counts one undrawn as drift.
 */

/** One relationship write as the architect's tools take it. */
export interface RelationshipWriteInput {
  action: "set" | "remove";
  /** The product that gives it: an id or a name, of this client. */
  provider: string;
  /** The product that uses it. */
  consumer: string;
  kind: string;
  crosses?: string;
  contract?: string;
  evidence?: string[];
  /** Roles consulted beyond the kind's own. */
  roles?: string[];
  /** Which ref of an unmanaged provider's repo counts as a release (AFK-2660); null takes it away. */
  release?: { ref: "main" | "tags"; pattern?: string; repo?: string } | null;
  /** The release the consumer is on: a tag, or a commit of the default branch. */
  pin?: string;
}

export const CROSSES_MAX = 200;
export const CONTRACT_MAX = 500;
export const EVIDENCE_MAX = 20;
export const PATTERN_MAX = 100;
export const PIN_MAX = 200;

/** Whether a contract names a URL rather than a path in the provider's repo. */
export const contractIsUrl = (contract: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(contract);

/**
 * A relationship write's release ref and pin, checked (AFK-2660): only an
 * unmanaged provider's contract is watched, in a repo it mirrors; `main`
 * counts only commits changing the contract's path, so it needs one; a tag
 * glob is one git takes; and a first ref, or a changed one, names the
 * consumer's pin, so the sweep never guesses what the consumer is on.
 */
function checkRelease(
  n: string,
  w: RelationshipWriteInput,
  provider: Product,
  contract: string,
  current: Relationship | null,
): Pick<Extract<RelationshipWrite, { action: "set" }>, "release" | "pin"> {
  if (w.release === undefined) {
    if (w.pin !== undefined && !current?.release) throw new Error(`${n}: a pin goes with a release ref: name release too`);
    return w.pin !== undefined ? { pin: checkPin(n, w.pin, current!.release!) } : {};
  }
  if (w.release === null) {
    if (w.pin !== undefined) throw new Error(`${n}: release null takes the release ref away, and its pin with it: name no pin`);
    return { release: null };
  }
  if (provider.managed !== false) {
    throw new Error(`${n}: ${provider.name} is managed, so its architect is consulted on a change to what it gives (consult), and no release ref is watched`);
  }
  const repos = provider.repos.map((r) => r.name);
  if (repos.length === 0) throw new Error(`${n}: ${provider.name} has no mirrored repo yet: name a release ref once its code connection has been fetched`);
  const repo = w.release.repo?.trim() || (repos.length === 1 ? repos[0] : "");
  if (!repo) throw new Error(`${n}: ${provider.name} has ${repos.length} repos: name the release's repo, one of ${repos.join(", ")}`);
  if (!repos.includes(repo)) throw new Error(`${n}: ${provider.name} has no repo ${JSON.stringify(repo)}: name one of ${repos.join(", ")}`);
  let release: RelationshipRelease;
  if (w.release.ref === "main") {
    if (w.release.pattern !== undefined) throw new Error(`${n}: main takes no pattern: a release is a commit on the default branch that changes the contract`);
    if (!contract || contractIsUrl(contract)) throw new Error(`${n}: with main as the release ref, only a commit that changes the contract counts: name the contract as a path in ${repo}`);
    release = { repo, ref: "main" };
  } else {
    const pattern = (w.release.pattern ?? "").trim();
    if (!pattern) throw new Error(`${n}: tags need a pattern, a glob as git takes it, such as v*`);
    if (pattern.length > PATTERN_MAX || /[\s\\]|\.\.|^[-/]|\/$/.test(pattern)) throw new Error(`${n}: the pattern is a glob of tag names of at most ${PATTERN_MAX} characters, such as v* or release-*`);
    release = { repo, ref: "tags", pattern };
  }
  const changed = JSON.stringify(current?.release ?? null) !== JSON.stringify(release);
  if (w.pin === undefined) {
    if (changed || !current?.pin) throw new Error(`${n}: name the consumer's pin, the release it is on now, with the release ref`);
    return { release };
  }
  return { release, pin: checkPin(n, w.pin, release) };
}

/** A pin as a release ref takes it: a tag the pattern matches, or a commit by its hash. */
function checkPin(n: string, raw: string, release: RelationshipRelease): string {
  const pin = raw.trim();
  if (!pin || pin.length > PIN_MAX) throw new Error(`${n}: the pin is the release the consumer is on, at most ${PIN_MAX} characters`);
  if (release.ref === "main") {
    if (!/^[0-9a-f]{7,40}$/.test(pin)) throw new Error(`${n}: with main as the release ref, the pin is a commit hash of the default branch`);
  } else if (!globMatches(release.pattern, pin)) {
    throw new Error(`${n}: the pin ${JSON.stringify(pin)} doesn't match the pattern ${release.pattern}, so it is never a release`);
  }
  return pin;
}

/** Whether a tag name matches a glob as git's for-each-ref takes it: `*` and `?` stop at a slash, `[...]` a class. */
export function globMatches(pattern: string, name: string): boolean {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end < 0) re += "\\[";
      else {
        re += `[${pattern.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`).test(name);
}

/** Lower-case letters and digits only, so "Acme Platform", `acme_platform` and `acme-platform` meet. */
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Whether these views' context draws `product`: a system whose label or alias is its name or its slug. */
export function drawsProduct(views: ArchitectureViews, product: Pick<Product, "name" | "slug">, opts: { inside?: boolean } = {}): boolean {
  const context = views.diagrams.context;
  if (!context) return false;
  const names = new Set([squash(product.name), squash(product.slug)]);
  return context.elements.some(
    (e) =>
      e.type.startsWith("System") &&
      !e.type.endsWith("Boundary") &&
      // `inside`: only a system drawn as afk's, never an outside one (System_Ext, SystemDb_Ext, SystemQueue_Ext).
      !(opts.inside && e.type.endsWith("_Ext")) &&
      (names.has(squash(e.name)) || names.has(squash(e.alias))),
  );
}

/** A product of this client named by id, slug or name, never another client's. */
async function productOfClient(clientId: string, named: string): Promise<Product | null> {
  const wanted = named.trim();
  const byId = await getProduct(wanted);
  if (byId) return byId.clientId === clientId ? byId : null;
  const lower = wanted.toLowerCase();
  return (await listProducts()).find((p) => p.clientId === clientId && (p.slug === lower || p.name.toLowerCase() === lower)) ?? null;
}

/**
 * An Architecture change's relationship writes, checked as drafted against
 * the text Accept would write (`after`). Throws on the first that cannot
 * stand, saying why, so the user never accepts a write that cannot be made.
 * With no text (a consultation's, AFK-2429), every rule but the drawing.
 */
export async function checkRelationshipWrites(productId: string, inputs: readonly RelationshipWriteInput[], after: string | null): Promise<RelationshipWrite[]> {
  if (inputs.length === 0) return [];
  const own = await getProduct(productId);
  if (!own) throw new Error(`no product ${productId}`);
  const views = after === null ? null : readArchitecture(after);
  const writes: RelationshipWrite[] = [];
  const seen = new Set<string>();
  for (const [i, w] of inputs.entries()) {
    const n = `relationships[${i}]`;
    const provider = await productOfClient(own.clientId, w.provider);
    const consumer = await productOfClient(own.clientId, w.consumer);
    if (!provider) throw new Error(`${n}: no product ${JSON.stringify(w.provider)} of ${own.name}'s client — a relationship joins two products of one client`);
    if (!consumer) throw new Error(`${n}: no product ${JSON.stringify(w.consumer)} of ${own.name}'s client — a relationship joins two products of one client`);
    if (provider.id === consumer.id) throw new Error(`${n}: a product doesn't give itself anything — name two products`);
    if (provider.id !== productId && consumer.id !== productId) throw new Error(`${n}: ${own.name}'s Architecture records only relationships ${own.name} gives or uses`);
    if (!(RELATIONSHIP_KINDS as readonly string[]).includes(w.kind)) throw new Error(`${n}: kind must be one of ${RELATIONSHIP_KINDS.join(", ")}`);
    const kind = w.kind as RelationshipKind;
    const key = `${provider.id}/${consumer.id}/${kind}`;
    if (seen.has(key)) throw new Error(`${n}: ${provider.name} → ${consumer.name} (${kind}) is written twice in this change`);
    seen.add(key);
    // The provider records what it gives; the consumer only while the provider has no architect to.
    if (consumer.id === productId && (await rolesTakingQuestions(provider)).includes("architect")) {
      throw new Error(
        `${n}: ${provider.name} gives it, and its architect records what it gives — ask it with ask_questions, naming product ${JSON.stringify(provider.name)} with kind architecture`,
      );
    }
    const current = await relationshipByKey(provider.id, consumer.id, kind);
    if (w.action === "remove") {
      if (!current) throw new Error(`${n}: no ${kind} relationship from ${provider.name} to ${consumer.name} is recorded — read_relationships lists them`);
      writes.push({ action: "remove", providerId: provider.id, consumerId: consumer.id, kind });
      continue;
    }
    const crosses = (w.crosses ?? "").trim();
    if (!crosses) throw new Error(`${n}: say what crosses, in a line`);
    if (crosses.length > CROSSES_MAX) throw new Error(`${n}: what crosses is one line of at most ${CROSSES_MAX} characters`);
    const contract = (w.contract ?? "").trim();
    if (contract.length > CONTRACT_MAX) throw new Error(`${n}: the contract is a repo path or a URL of at most ${CONTRACT_MAX} characters`);
    const evidence = [...new Set((w.evidence ?? []).map((g) => g.trim()).filter(Boolean))];
    if (evidence.length > EVIDENCE_MAX) throw new Error(`${n}: at most ${EVIDENCE_MAX} evidence globs`);
    const others: RoleJob[] = [];
    for (const r of w.roles ?? []) {
      if (!(ROLE_JOBS as readonly string[]).includes(r)) throw new Error(`${n}: no role ${JSON.stringify(r)} — roles are ${ROLE_JOBS.join(", ")}`);
      others.push(r as RoleJob);
    }
    const other = provider.id === productId ? consumer : provider;
    if (views && !drawsProduct(views, other)) {
      throw new Error(`${n}: the context view this change leaves doesn't draw ${other.name} — add it as a System labelled "${other.name}", with the Rel between them`);
    }
    const watched = checkRelease(n, w, provider, contract, current);
    writes.push({ action: "set", providerId: provider.id, consumerId: consumer.id, kind, crosses, contract, evidence, roles: relationshipRoles(kind, others), ...watched });
  }
  return writes;
}

/**
 * The relationships touching `productIds` that the caller reads: both ends
 * in its reach (afk's own sessions read every one, each logged where its
 * client sees it). Each end named.
 */
export async function readableRelationships(caller: Caller, productIds: string[]): Promise<RelationshipView[]> {
  const rows = await relationshipsAmong(productIds);
  if (rows.length === 0) return [];
  const products = new Map((await listProducts()).map((p) => [p.id, p]));
  const out: RelationshipView[] = [];
  for (const r of rows) {
    const provider = products.get(r.providerId);
    const consumer = products.get(r.consumerId);
    if (!provider || !consumer) continue;
    const what = `Read the ${r.kind} relationship from ${provider.name} to ${consumer.name}`;
    if (!(await mayRead(caller, { productId: provider.id }, { what })) || !(await mayRead(caller, { productId: consumer.id }, { what }))) continue;
    out.push(viewOf(r, provider, consumer));
  }
  return out;
}

function viewOf(r: Relationship, provider: Product, consumer: Product): RelationshipView {
  return {
    ...r,
    provider: { id: provider.id, name: provider.name, slug: provider.slug },
    consumer: { id: consumer.id, name: consumer.name, slug: consumer.slug },
  };
}

/** Every relationship this product gives or uses, each end named: its own page's read, under the page's own reach. */
export async function relationshipViewsOf(productId: string): Promise<RelationshipView[]> {
  const rows = await relationshipsOf(productId);
  if (rows.length === 0) return [];
  const products = new Map((await listProducts()).map((p) => [p.id, p]));
  return rows.flatMap((r) => {
    const provider = products.get(r.providerId);
    const consumer = products.get(r.consumerId);
    return provider && consumer ? [viewOf(r, provider, consumer)] : [];
  });
}

/** The products this product's recorded relationships join it to that `content`'s context view doesn't draw, by name. */
export async function undrawnRelationships(productId: string, content: string): Promise<string[]> {
  const rows = await relationshipViewsOf(productId);
  if (rows.length === 0) return [];
  const views = readArchitecture(content);
  const others = new Map<string, { name: string; slug: string }>();
  for (const r of rows) {
    const other = r.providerId === productId ? r.consumer : r.provider;
    others.set(other.id, other);
  }
  return [...others.values()].filter((p) => !drawsProduct(views, p)).map((p) => p.name);
}

/**
 * The other products of this product's client that `content`'s context view
 * draws as afk's own (a `System`, never an `_Ext`), with no relationship
 * recorded between the two either way (AFK-4501), by name: what an accepted
 * baseline draws and nothing records yet. A pair an Architecture change
 * waiting in the Inbox already writes, on either product, is left out, since
 * that change records it. An archived product is never one.
 */
export async function unrecordedProducts(product: Pick<Product, "id" | "clientId">, content: string): Promise<string[]> {
  const views = readArchitecture(content);
  if (!views.diagrams.context) return [];
  const drawn = (await listProducts()).filter((p) => p.id !== product.id && p.clientId === product.clientId && p.status === "active" && drawsProduct(views, p, { inside: true }));
  if (drawn.length === 0) return [];
  const joined = new Set<string>();
  for (const r of await relationshipsOf(product.id)) joined.add(r.providerId === product.id ? r.consumerId : r.providerId);
  const pending = (await listPendingAmendmentsIn([product.id, ...drawn.map((p) => p.id)])).filter((a) => a.document === "architect" && a.relationships.length > 0);
  const trusts = await todosByIds(pending.map((a) => a.trustTodoId));
  for (const a of pending) {
    if (trusts.get(a.trustTodoId)?.state !== "open") continue;
    for (const w of a.relationships) {
      if (w.action !== "set") continue;
      if (w.providerId === product.id) joined.add(w.consumerId);
      if (w.consumerId === product.id) joined.add(w.providerId);
    }
  }
  return drawn.filter((p) => !joined.has(p.id)).map((p) => p.name);
}
