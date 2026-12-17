import { listProducts } from "./store/bound/products";
import { relationshipsOf } from "./store/bound/relationships";
import type { Product } from "./domain/products";
import type { Relationship, RelationshipKey } from "./domain/relationships";
import { pathsOf, type LandingChange } from "./landing-change";
import { globsMatch } from "./policies";
import { compareShapes, mayChangeShape, readRepoShape, type ShapeItem } from "./shape";

/**
 * The lander's `shape` finding (AFK-2430, P5 of AFK-2399's plan): what a
 * change adds to or removes from what the product declares it runs, by the
 * shape reading's keys (AFK-2425), and the relationships the product gives
 * whose evidence globs the change touches (AFK-2428). Like the lander's
 * other findings it only records, and never refuses a landing: whether the
 * change leaves the accepted views true is the Verify's gate
 * (`shape-gate.ts`).
 *
 * Only the repo's own items are read, at the change's base and head, since
 * the store's (runs, targets, egress, credentials) keep no history by
 * commit and no branch changes them. An item whose key stays and whose
 * detail changes is named too, but never counts as added or removed.
 */

/** One repo item as the finding names it. */
export interface ShapeFindingItem {
  key: string;
  kind: ShapeItem["kind"];
  paths: string[];
}

/** One relationship the change touches: the provider is always this product. */
export interface TouchedRelationship extends RelationshipKey {
  consumerName: string;
  crosses: string;
  /** The changed paths its evidence matches. */
  paths: string[];
}

export interface ShapeFinding {
  added: ShapeFindingItem[];
  removed: ShapeFindingItem[];
  changed: ShapeFindingItem[];
  touched: TouchedRelationship[];
  /** Why a side of the repo couldn't be read, where one couldn't. */
  unread?: string;
}

const itemOf = (i: ShapeItem): ShapeFindingItem => ({ key: i.key, kind: i.kind, paths: i.paths });

/** The relationships `product` gives whose evidence, read in `repo`, matches any of `paths`. */
export function touchedBy(product: Pick<Product, "id">, relationships: readonly Relationship[], names: ReadonlyMap<string, string>, repo: string, paths: string[]): TouchedRelationship[] {
  const out: TouchedRelationship[] = [];
  for (const r of relationships) {
    if (r.providerId !== product.id || r.evidence.length === 0) continue;
    const hit = paths.filter((p) => globsMatch(r.evidence, repo, [p]));
    if (hit.length === 0) continue;
    out.push({ providerId: r.providerId, consumerId: r.consumerId, kind: r.kind, consumerName: names.get(r.consumerId) ?? "a product no longer here", crosses: r.crosses, paths: hit });
  }
  return out;
}

/** The `shape` finding over a change in `repo`, read with git in `gitDir`: the lander's clone, or afk's bare repo for a Verify. */
export async function shapeOfChange(gitDir: string, repo: string, product: Product, change: LandingChange): Promise<ShapeFinding> {
  const paths = pathsOf(change);
  const out: ShapeFinding = { added: [], removed: [], changed: [], touched: [] };
  if (mayChangeShape(paths)) {
    const [before, after] = await Promise.all([readRepoShape(gitDir, repo, change.base), readRepoShape(gitDir, repo, change.head)]);
    const missing = [before, after].filter((r) => r.reading.missing).map((r) => r.reading.missing);
    if (missing.length) out.unread = missing.join("; ");
    else {
      const diff = compareShapes(before, after);
      out.added = diff.added.map(itemOf);
      out.removed = diff.removed.map(itemOf);
      out.changed = diff.changed.map((c) => itemOf(c.after));
    }
  }
  const relationships = await relationshipsOf(product.id);
  if (relationships.some((r) => r.providerId === product.id)) {
    const names = new Map((await listProducts()).map((p) => [p.id, p.name]));
    out.touched = touchedBy(product, relationships, names, repo, paths);
  }
  return out;
}

/** Whether the finding names anything for the Verify to read against the views. */
export const shapeFound = (f: ShapeFinding) => f.added.length + f.removed.length + f.changed.length + f.touched.length > 0;

const LISTED = 40;

export function describeShapeFinding(f: ShapeFinding): string {
  const lines: string[] = [];
  const at = (i: ShapeFindingItem) => (i.paths.length ? ` (at ${i.paths.map((p) => p || "the repo's root").join(", ")})` : "");
  for (const i of f.added) lines.push(`adds ${i.key}${at(i)}`);
  for (const i of f.removed) lines.push(`removes ${i.key}${at(i)}`);
  for (const i of f.changed) lines.push(`changes ${i.key}${at(i)}`);
  for (const t of f.touched) lines.push(`touches what this product gives ${t.consumerName} (${t.kind}: ${t.crosses}), by its evidence in ${t.paths.slice(0, 5).join(", ")}${t.paths.length > 5 ? ` and ${t.paths.length - 5} more` : ""}`);
  const unread = f.unread ? [`the repo's shape couldn't be read: ${f.unread}`] : [];
  if (lines.length === 0) return [`nothing found: no image, chart, workload or Compose service added or removed, and no relationship's evidence touched`, ...unread].join("\n");
  const n = lines.length;
  const shown = lines.slice(0, LISTED);
  if (n > LISTED) shown.push(`and ${n - LISTED} more`);
  return [`${n} change${n === 1 ? "" : "s"} to what the product declares it runs, for the Verify to read against its accepted Architecture:`, ...shown, ...unread].join("\n");
}
