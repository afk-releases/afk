import { C4_VIEWS, ELEMENT_CALL, readDiagram, REL_CALL, type ArchitectureViews, type C4Diagram, type C4Element, type C4View } from "./architecture";
/**
 * How the Architect page draws a view (AFK-15119): what a change marks, the
 * product's own part, the one writer of a view's source, and the places,
 * lines and picks drawn from it. `architecture.ts` reads the document as
 * data for the gates; nothing a gate, `shape.ts` or the lander reads is here.
 */

export interface ViewChange {
  view: C4View;
  before: C4Diagram | null;
  after: C4Diagram | null;
  added: string[];
  changed: string[];
  removed: string[];
  addedRels: string[];
  changedRels: string[];
  removedRels: string[];
}

/**
 * How each view differs between two versions of the document, element by
 * element and relationship by relationship. A view whose diagram reads the
 * same is left out.
 */
export function compareViews(before: ArchitectureViews | null, after: ArchitectureViews): ViewChange[] {
  const out: ViewChange[] = [];
  for (const view of C4_VIEWS) {
    const b = before?.diagrams[view] ?? null;
    const a = after.diagrams[view] ?? null;
    if (!a && !b) continue;
    if (a && b && a.source.trim() === b.source.trim()) continue;
    const diff = <T extends { line: string }>(xs: T[], ys: T[], key: (t: T) => string) => {
      const was = new Map(xs.map((x) => [key(x), x.line]));
      const is = new Map(ys.map((y) => [key(y), y.line]));
      return {
        added: [...is.keys()].filter((k) => !was.has(k)),
        changed: [...is.keys()].filter((k) => was.has(k) && was.get(k) !== is.get(k)),
        removed: [...was.keys()].filter((k) => !is.has(k)),
      };
    };
    const els = diff(b?.elements ?? [], a?.elements ?? [], (e) => e.alias);
    const rels = diff(b?.rels ?? [], a?.rels ?? [], (r) => r.key);
    out.push({
      view,
      before: b,
      after: a,
      added: els.added,
      changed: els.changed,
      removed: els.removed,
      addedRels: rels.added,
      changedRels: rels.changed,
      removedRels: rels.removed,
    });
  }
  return out;
}

/** afk's marks for a change, from the Mocha palette: green added, peach changed. */
export const C4_MARK = { added: "#a6e3a1", changed: "#fab387" } as const;

/** The outline of the product's own system on its context view: surface2, as its containers are. */
export const C4_OWN = "#585b70";

/** Whether an element's label is the product's name, ignoring case. */
const namedFor = (e: C4Element, productName: string) => e.name.toLowerCase() === productName.toLowerCase();

/**
 * The part a view takes as the product's own where no part at any depth is
 * named for it (AFK-15034): on Containers the only `System_Boundary` at the
 * drawing's top level, on Context the only `System` there (a `System_Ext`
 * never counts). None where there are several, or on another view.
 */
function soleOwn(diagram: C4Diagram, productName: string): C4Element | undefined {
  if (diagram.elements.some((e) => namedFor(e, productName))) return undefined;
  const type = diagram.view === "containers" ? "System_Boundary" : diagram.view === "context" ? "System" : null;
  const top = diagram.elements.filter((e) => !e.parent && e.type === type);
  return top.length === 1 ? top[0] : undefined;
}

/**
 * The aliases of the product's own system in a diagram: every `System` named
 * as the product is, or else, on Context, the only `System` at its top level
 * (AFK-15034).
 */
export function ownAliases(diagram: C4Diagram | null | undefined, productName: string | undefined): string[] {
  if (!diagram || !productName) return [];
  const named = diagram.elements.filter((e) => e.type === "System" && namedFor(e, productName)).map((e) => e.alias);
  if (named.length > 0 || diagram.view !== "context") return named;
  const sole = soleOwn(diagram, productName);
  return sole ? [sole.alias] : [];
}

/** Whether a source sets its own layout, which a frame keeps and the writer never groups. */
export const setsOwnLayout = (source: string) => /^\s*UpdateLayoutConfig\s*\(/m.test(source);

/** The product's own part of a view, which the writer draws its outside parts around: a boundary named for it, or its `System` part, or else the view's only one (AFK-15034). */
export interface OwnPart {
  alias: string;
  /** Its name as drawn, which is how a frame finds a boundary, since Mermaid gives a boundary no id. */
  label: string;
  boundary: boolean;
}

/**
 * The product's own part on Context or Containers (AFK-14988): the
 * `System_Boundary` at the drawing's top level whose label is the
 * product's name, or else its `System` part there, as `ownAliases` finds
 * it. Where no part at any depth is named for the product, the only
 * `System_Boundary` at the top level on Containers, or the only `System`
 * there on Context (AFK-15034). None on a Deployment view, which a place
 * groups for itself, nor where the source sets its own layout, which it keeps.
 */
export function ownPart(diagram: C4Diagram, productName: string | undefined): OwnPart | null {
  if (!productName || diagram.view === "deployment") return null;
  if (setsOwnLayout(diagram.source)) return null;
  const named = (e: C4Element) => !e.parent && namedFor(e, productName);
  const boundary = diagram.elements.find((e) => named(e) && e.type === "System_Boundary");
  const own = boundary ?? diagram.elements.find((e) => named(e) && e.type === "System") ?? soleOwn(diagram, productName);
  return own ? { alias: own.alias, label: own.name, boundary: own.type === "System_Boundary" } : null;
}

/** Which parts and lines the writer draws, each by default all: parts by alias, lines by `from->to`. */
export interface ViewPick {
  parts?: ReadonlySet<string>;
  rels?: ReadonlySet<string>;
}

/** A style line and the aliases it names: `UpdateElementStyle(a, …)`, `UpdateRelStyle(a, b, …)`. */
const STYLE_CALL = /^\s*Update\w*Style\s*\(\s*([A-Za-z_][\w-]*)\s*(?:,\s*([A-Za-z_][\w-]*)\s*)?[,)]/;

/** How a line moves the nesting of boundaries and nodes: in at a `{`, out at a `}`. */
const depthChange = (line: string) => (line.trim().endsWith("{") ? 1 : 0) - (line.trim().startsWith("}") ? 1 : 0);

/** The parts kept, with every boundary or node that holds one. */
function keptAliases(diagram: C4Diagram, parts: ReadonlySet<string> | undefined): Set<string> {
  if (!parts) return new Set(diagram.elements.map((e) => e.alias));
  const parentOf = new Map(diagram.elements.map((e) => [e.alias, e.parent]));
  const kept = new Set<string>();
  for (const alias of parts) {
    for (let up: string | undefined = alias; up !== undefined && !kept.has(up); up = parentOf.get(up)) kept.add(up);
  }
  return kept;
}

/** Whether a line that draws no element stays: a line whose ends both stay and the pick takes, a style line naming nothing left out, and every other line. */
function keepsLine(raw: string, dropped: (alias: string) => boolean, rels: ReadonlySet<string> | undefined): boolean {
  const rel = REL_CALL.exec(raw);
  const named = rel ? [rel[2], rel[3]] : (STYLE_CALL.exec(raw)?.slice(1).filter(Boolean) ?? []);
  if (named.some(dropped)) return false;
  return !rel || takes(rels, `${rel[2]}->${rel[3]}`);
}

/** Whether a pick takes this, where it names any at all. */
const takes = (picked: ReadonlySet<string> | undefined, key: string) => !picked || picked.has(key);

/** Whether the pick leaves out an alias the drawing has. */
function droppedBy(diagram: C4Diagram, parts: ReadonlySet<string> | undefined): (alias: string) => boolean {
  const kept = keptAliases(diagram, parts);
  const known = new Set(diagram.elements.map((e) => e.alias));
  return (alias) => known.has(alias) && !kept.has(alias);
}

/** The source with only the picked parts and lines: an element left out takes whatever it holds with it, and a line or style line naming it goes too. */
function pickedSource(diagram: C4Diagram, pick: ViewPick): string {
  const dropped = droppedBy(diagram, pick.parts);
  const out: string[] = [];
  let skipping = 0;
  for (const raw of diagram.source.split("\n")) {
    if (skipping > 0) {
      skipping += depthChange(raw);
      continue;
    }
    const el = ELEMENT_CALL.exec(raw);
    if (el && dropped(el[2])) skipping = Math.max(0, depthChange(raw));
    else if (el || keepsLine(raw, dropped, pick.rels)) out.push(raw);
  }
  return out.join("\n");
}

/** One element at the drawing's top level, with every line inside it where it opens a `{`, and every alias it draws. */
interface Block {
  lines: string[];
  aliases: Set<string>;
}

/** A source cut at its top level: each line outside an element as it stands, and each element's block. */
function piecesOf(source: string): ({ line: string } | { block: Block })[] {
  const pieces: ({ line: string } | { block: Block })[] = [];
  let open: Block | null = null;
  let depth = 0;
  for (const raw of source.split("\n")) {
    const el = ELEMENT_CALL.exec(raw);
    if (open) {
      open.lines.push(raw);
      if (el) open.aliases.add(el[2]);
      depth += depthChange(raw);
      if (depth <= 0) open = null;
    } else if (el) {
      const block = { lines: [raw], aliases: new Set([el[2]]) };
      pieces.push({ block });
      depth = depthChange(raw);
      if (depth > 0) open = block;
    } else pieces.push({ line: raw });
  }
  return pieces;
}

/** An alias no element of the drawing has, taken so the next one differs. */
function freeAlias(base: string, taken: Set<string>): string {
  let alias = base;
  while (taken.has(alias)) alias = `${alias}_`;
  taken.add(alias);
  return alias;
}

/** Blocks in a boundary with no label, no type and no outline, its style line after it; nothing for no blocks. */
function hiddenGroup(alias: string, blocks: Block[]): string[] {
  if (blocks.length === 0) return [];
  return [`  Boundary(${alias}, "", "") {`, ...blocks.flatMap((b) => b.lines.map((l) => `  ${l}`)), "  }", `  UpdateElementStyle(${alias}, $borderColor="transparent")`];
}

/**
 * The source with its outside parts in two groups around the product's
 * own part (AFK-14988): the parts that call it in a hidden boundary before
 * it, and those it calls in one after it. A part is a caller where its
 * lines into the product's own parts are at least as many as those from
 * them to it. Mermaid lays a boundary's loose shapes out before its child
 * boundaries, so a product drawn as one part goes in a hidden boundary of
 * its own, or it would draw above the callers. The groups take the place
 * of the first element, and every other line stays where it was.
 */
function groupedSource(view: C4View, source: string, own: OwnPart): string {
  const pieces = piecesOf(source);
  const blocks = pieces.flatMap((p) => ("block" in p ? [p.block] : []));
  const product = blocks.find((b) => b.aliases.has(own.alias));
  if (!product) return source;
  const read = readDiagram(view, source);
  const count = (from: Set<string>, to: Set<string>) => read.rels.filter((r) => from.has(r.from) && to.has(r.to)).length;
  const others = blocks.filter((b) => b !== product);
  const callers = others.filter((b) => count(b.aliases, product.aliases) >= count(product.aliases, b.aliases));
  const taken = new Set(read.elements.map((e) => e.alias));
  const groups = [
    ...hiddenGroup(freeAlias("callers", taken), callers),
    ...(own.boundary ? product.lines : hiddenGroup(freeAlias("product", taken), [product])),
    ...hiddenGroup(freeAlias("called", taken), others.filter((b) => !callers.includes(b))),
  ];
  let placed = false;
  const lines = pieces.flatMap((p) => {
    if ("line" in p) return [p.line];
    if (placed) return [];
    placed = true;
    return groups;
  });
  return lines.join("\n");
}

/**
 * The one writer of a view's source (AFK-14988, the writer of AFK-14961's
 * plan): the picked parts and lines, every one by default, grouped around
 * the product's own part where one is given. Every line that is neither
 * an element nor a line, the title and the style lines among them, stays
 * where it was, but for a style line naming a part left out. It writes no
 * `UpdateLayoutConfig`: a frame adds the layout (`withRow` in `c4-row.ts`).
 */
export function writeView(diagram: C4Diagram, own: OwnPart | null, pick: ViewPick = {}): string {
  const source = pick.parts || pick.rels ? pickedSource(diagram, pick) : diagram.source;
  return own ? groupedSource(diagram.view, source, own) : source;
}

/** A view as a frame draws it whole: grouped around the product where it has a part of its own, and as written otherwise. */
export function groupedView(diagram: C4Diagram, productName: string | undefined): { source: string; own: OwnPart | null } {
  const own = ownPart(diagram, productName);
  return { source: own ? writeView(diagram, own) : diagram.source, own };
}

/** The C4 calls that draw a deployment node, which holds parts. */
const NODE_CALL = /^(Deployment_Node|Node)(_[LR])?$/;

/** A place a Deployment view is drawn one at a time by (AFK-14990): a node, by alias, with its name and its count of the parts inside it, nested nodes included. */
export interface Place {
  alias: string;
  name: string;
  count: number;
}

/** Every element inside one, at any depth, by alias. */
function insideOf(diagram: C4Diagram, alias: string): Set<string> {
  const parentOf = new Map(diagram.elements.map((e) => [e.alias, e.parent]));
  const within = (a: string) => {
    for (let up = parentOf.get(a); up !== undefined; up = parentOf.get(up)) if (up === alias) return true;
    return false;
  };
  return new Set(diagram.elements.map((e) => e.alias).filter(within));
}

/**
 * A Deployment view's places (AFK-14990): each node at the drawing's top
 * level, except that one holding only nodes and more than half the view's
 * parts, a wrapper such as a cloud platform around its accounts, gives its
 * nodes instead. None on another view.
 */
export function placesOf(diagram: C4Diagram): Place[] {
  if (diagram.view !== "deployment") return [];
  const counted = (alias: string) => insideOf(diagram, alias).size;
  const node = (e: C4Element) => NODE_CALL.test(e.type);
  const place = (e: C4Element): Place => ({ alias: e.alias, name: e.name, count: counted(e.alias) });
  const total = diagram.elements.filter((e) => !e.type.endsWith("Boundary")).length;
  return diagram.elements
    .filter((e) => !e.parent && node(e))
    .flatMap((e) => {
      const children = diagram.elements.filter((c) => c.parent === e.alias);
      const wrapper = children.every(node) && counted(e.alias) * 2 > total;
      return wrapper ? children.map(place) : [place(e)];
    });
}

/**
 * One place's drawing (AFK-14990): every part in it, every part one of
 * their lines meets, drawn inside the nodes that hold it, and those lines
 * only, written by `writeView` grouped around the top-level node holding
 * the place. Null where the view has no such place.
 */
export function placeView(diagram: C4Diagram, alias: string): { source: string; own: OwnPart; place: Place } | null {
  const place = placesOf(diagram).find((p) => p.alias === alias);
  if (!place) return null;
  const inside = insideOf(diagram, alias);
  const rels = diagram.rels.filter((r) => inside.has(r.from) || inside.has(r.to));
  const parts = new Set([alias, ...inside, ...rels.flatMap((r) => [r.from, r.to])]);
  const own = topOf(diagram, alias);
  return { source: writeView(diagram, own, { parts, rels: new Set(rels.map((r) => r.key)) }), own, place };
}

/**
 * One part's lines drawn alone (AFK-14991, P4 of AFK-14961's plan): the
 * part, every part one of its lines meets, each inside the boundaries and
 * nodes that hold it, and those lines only, written by `writeView`. It is
 * grouped around the product's own part where the drawing keeps it, and
 * otherwise around the top-level element holding the part, as one place is
 * around its node; not where the source sets its own layout. `kept` is every
 * alias it draws. Null where the view has no such part.
 */
export function linesView(diagram: C4Diagram, productName: string | undefined, alias: string): { source: string; own: OwnPart | null; kept: Set<string> } | null {
  if (!diagram.elements.some((e) => e.alias === alias)) return null;
  const rels = diagram.rels.filter((r) => r.from === alias || r.to === alias);
  const parts = new Set([alias, ...rels.flatMap((r) => [r.from, r.to])]);
  const kept = keptAliases(diagram, parts);
  const own = linesOwn(diagram, productName, kept, alias);
  return { source: writeView(diagram, own, { parts, rels: new Set(rels.map((r) => r.key)) }), own, kept };
}

/** What one part's lines are grouped around: the product's own part where they keep it, else the top-level element holding the part; nothing where the source sets its own layout. */
function linesOwn(diagram: C4Diagram, productName: string | undefined, kept: ReadonlySet<string>, alias: string): OwnPart | null {
  if (setsOwnLayout(diagram.source)) return null;
  const found = ownPart(diagram, productName);
  return found && kept.has(found.alias) ? found : topOf(diagram, alias);
}

/** A C4 call that holds what is drawn inside it: a boundary or a deployment node. */
const HOLDER_CALL = /Boundary$|^(Deployment_Node|Node)(_[LR])?$/;

/** The element at the drawing's top level that holds a part, or the part itself where it is there, as the part the writer groups around. */
function topOf(diagram: C4Diagram, alias: string): OwnPart {
  const byAlias = new Map(diagram.elements.map((e) => [e.alias, e]));
  let holder = byAlias.get(alias)!;
  while (holder.parent !== undefined && byAlias.has(holder.parent)) holder = byAlias.get(holder.parent)!;
  return { alias: holder.alias, label: holder.name, boundary: holder.alias !== alias || HOLDER_CALL.test(holder.type) };
}

/**
 * The parts a change touches in its view (AFK-14992, P6 of AFK-14961's
 * plan): those it adds, removes or changes, and both ends of each line it
 * adds, removes or changes, by alias, Before's and After's together.
 */
export function changedParts(change: ViewChange): Set<string> {
  const ends = [...change.addedRels, ...change.changedRels, ...change.removedRels].flatMap((k) => k.split("->"));
  return new Set([...change.added, ...change.changed, ...change.removed, ...ends]);
}

/** How many of the picked aliases are parts, Before or After, a boundary not counted, as a view's count of parts leaves it out. */
export function touchedCount(change: ViewChange, parts: ReadonlySet<string>): number {
  const counted = new Set<string>();
  for (const d of [change.before, change.after]) for (const e of d?.elements ?? []) if (parts.has(e.alias) && !e.type.endsWith("Boundary")) counted.add(e.alias);
  return counted.size;
}

/**
 * A view drawn with only the picked parts, every line between them and
 * whatever holds them, grouped around the product's own part where the
 * pick keeps it (AFK-14992); `kept` is every alias it draws.
 */
export function pickedView(diagram: C4Diagram, productName: string | undefined, parts: ReadonlySet<string>): { source: string; own: OwnPart | null; kept: Set<string> } {
  const kept = keptAliases(diagram, parts);
  const found = ownPart(diagram, productName);
  const own = found && kept.has(found.alias) ? found : null;
  return { source: writeView(diagram, own, { parts }), own, kept };
}

/**
 * A diagram's source with what a change added outlined green and what it
 * changed peach, by `UpdateElementStyle` and `UpdateRelStyle` lines added at
 * its end. The document itself never carries them.
 */
export function markDiagram(
  source: string,
  marks: { added?: string[]; changed?: string[]; addedRels?: string[]; changedRels?: string[]; own?: string[] },
): string {
  const lines: string[] = [];
  // The product's own system, outlined as a container is, so only another product reads blue.
  for (const a of marks.own ?? []) if (!marks.added?.includes(a) && !marks.changed?.includes(a)) lines.push(`UpdateElementStyle(${a}, $borderColor="${C4_OWN}")`);
  const el = (alias: string, colour: string) => `UpdateElementStyle(${alias}, $borderColor="${colour}", $fontColor="${colour}")`;
  const rel = (key: string, colour: string) => {
    const [from, to] = key.split("->");
    return `UpdateRelStyle(${from}, ${to}, $lineColor="${colour}", $textColor="${colour}")`;
  };
  for (const a of marks.added ?? []) lines.push(el(a, C4_MARK.added));
  for (const a of marks.changed ?? []) lines.push(el(a, C4_MARK.changed));
  for (const r of marks.addedRels ?? []) lines.push(rel(r, C4_MARK.added));
  for (const r of marks.changedRels ?? []) lines.push(rel(r, C4_MARK.changed));
  if (lines.length === 0) return source;
  return `${source.replace(/\s+$/, "")}\n${lines.map((l) => `  ${l}`).join("\n")}\n`;
}
