"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
import Markdown from "./Markdown";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { C4Frame, type C4Opening, type C4PartInfo, type FrameView } from "./C4Frame";
import { PartRows } from "./C4Part";
import {
  C4_LABEL,
  C4_VIEWS,
  readArchitecture,
  readDiagram,
  type ArchitectureViews,
  type C4Diagram,
  type C4View,
} from "@/lib/architecture";
import {
  C4_MARK,
  changedParts,
  compareViews,
  groupedView,
  linesView,
  markDiagram,
  ownAliases,
  pickedView,
  placesOf,
  placeView,
  touchedCount,
  type OwnPart,
  type Place,
  type ViewChange,
} from "@/lib/architecture-views";
import { behindFull, nextFit, type RowFit } from "@/lib/c4-row";
import { possessive } from "@/lib/hold-words";

/**
 * The architect's views drawn (AFK-2427, boards 1, 3 and 5 of AFK-2399's
 * design): one view at a time on its page, and on a card each view a change
 * touches, before and after. The marks are computed here, by alias, and
 * never stored in the document. Each view is drawn full size in a frame that
 * zooms and moves, and a part chosen in it opens its row (AFK-3548).
 */

/**
 * The view switch: Context, Containers, Deployment, each a 44pt target below `lg`, with its count of parts where `counts` gives one (AFK-3549).
 * A page's toolbar folded past one row hides the counts, kept for screen readers (`data-fold-counts`, AFK-14987).
 * Below `sm` the buttons share the row from one basis, none narrower than its word, so a narrow column takes a second line rather than cutting *Deployment* off (AFK-8423).
 */
function ViewSwitch({ views, shown, onShow, counts }: { views: C4View[]; shown: C4View; onShow: (v: C4View) => void; counts?: Partial<Record<C4View, number>> }) {
  if (views.length < 2) return null;
  return (
    <div role="group" aria-label="Which view" className="flex w-full flex-wrap overflow-hidden rounded-md border border-border sm:inline-flex sm:w-auto sm:flex-nowrap">
      {views.map((v) => (
        <button
          key={v}
          type="button"
          aria-pressed={v === shown}
          onClick={() => onShow(v)}
          className={`min-h-11 grow basis-11 px-2 text-sm sm:grow-0 sm:basis-auto sm:px-3 lg:min-h-8 ${v === shown ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
        >
          {C4_LABEL[v]}
          {/* Named "Context 14 parts": the count shows on a desk, and "parts" is read alone. */}
          {counts?.[v] !== undefined && (
            <>
              {" "}
              <span className="ml-0.5 font-mono text-2xs text-muted-foreground max-sm:sr-only [[data-fold-counts]_&]:sr-only">{counts[v]}</span>
              <span className="sr-only">{counts[v] === 1 ? " part" : " parts"}</span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

/** What the outlines mean, beside the switch: a key, each outline a stroke of its colour, so it never reads as a checkbox. */
export function C4Legend({ marks, productName }: { marks: boolean; productName?: string }) {
  const swatch = (colour: string) => <span aria-hidden className="inline-block h-0.5 w-4 rounded-full" style={{ background: colour }} />;
  return (
    <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground" aria-label="What the outlines mean">
      <li className="flex items-center gap-1.5">{swatch("var(--info)")}Another product</li>
      <li className="flex items-center gap-1.5">{swatch("var(--c4-outside)")}Outside {productName ?? "afk"}</li>
      {marks && (
        <>
          <li className="flex items-center gap-1.5">{swatch(C4_MARK.added)}Added</li>
          <li className="flex items-center gap-1.5">{swatch(C4_MARK.changed)}Changed</li>
        </>
      )}
    </ul>
  );
}

/** "Container: Next.js", "External Software System": an element's C4 type in words, with its technology. */
export function kindOf(type: string, techn?: string): string {
  const external = type.endsWith("_Ext");
  const base = type.replace(/_Ext$/, "").replace(/_[LR]$/, "");
  const store = /Db$/.test(base) ? " database" : /Queue$/.test(base) ? " queue" : "";
  const words: Record<string, string> = { Person: "Person", System: "Software System", Container: "Container", Component: "Component", Deployment_Node: "Node", Node: "Node" };
  const kind = `${external ? "External " : ""}${words[base.replace(/(Db|Queue)$/, "")] ?? base.replaceAll("_", " ")}${store}`;
  return techn ? `${kind}: ${techn}` : kind;
}

/** A label read mid-sentence: "Places orders with" as "places orders with", where its first word isn't an acronym. */
const midSentence = (label: string) => (/^[A-Z][a-z]/.test(label) ? label[0].toLowerCase() + label.slice(1) : label);

/**
 * Each part a view draws, by alias, as a chosen part shows it: its row, where
 * it is, and its lines both ways, those it draws out and those drawn to it
 * (AFK-14989), each named by the part at its other end.
 */
export function partsOf(diagram: C4Diagram, evidence: Record<string, string>, described: Record<string, string>): Record<string, C4PartInfo> {
  const nameOf = (alias: string) => diagram.elements.find((e) => e.alias === alias)?.name ?? alias;
  const line = (other: string, r: C4Diagram["rels"][number]) => [nameOf(other), r.label && midSentence(r.label), r.techn && `over ${r.techn}`].filter(Boolean).join(", ");
  const out: Record<string, C4PartInfo> = {};
  for (const e of diagram.elements) {
    if (e.type.endsWith("Boundary")) continue;
    out[e.alias] = {
      name: e.name,
      kind: kindOf(e.type, e.techn),
      where: e.parent ? nameOf(e.parent) : undefined,
      described: described[e.alias],
      evidence: evidence[e.alias],
      calls: diagram.rels.filter((r) => r.from === e.alias).map((r) => line(r.to, r)),
      calledBy: diagram.rels.filter((r) => r.to === e.alias).map((r) => line(r.from, r)),
    };
  }
  return out;
}

/** What a grouped view opens on: the product's boundary, or its own part where it is drawn as one (AFK-14988). */
const openingOf = (own: OwnPart | null): C4Opening | undefined => (own ? (own.boundary ? { boundary: own.label } : { part: own.alias }) : undefined);

/**
 * A view as its frame draws it: grouped around the product where it can be, with the product's own outline, and what it opens on; nothing for no view.
 * With `parts`, only those parts and the lines between them, grouped and opened on the product only where the pick keeps it (AFK-14992).
 */
function framed(diagram: C4Diagram | undefined, productName: string | undefined, marks: Omit<Parameters<typeof markDiagram>[1], "own"> = {}, parts?: ReadonlySet<string>) {
  if (!diagram) return { source: "", grouped: false, opensOn: undefined, kept: null };
  const { source, own, kept } = parts ? pickedView(diagram, productName, parts) : { ...groupedView(diagram, productName), kept: null };
  const ownOutline = ownAliases(diagram, productName).filter((a) => !kept || kept.has(a));
  return { source: markDiagram(source, { ...marks, own: ownOutline }), grouped: own !== null, opensOn: openingOf(own), kept };
}

/**
 * One part's lines as its frame draws them (AFK-14991): grouped where the
 * writer groups them, opening on the part, with the product's own outline
 * where it is drawn, and every alias drawn; null for no part.
 */
function linesFramed(diagram: C4Diagram | undefined, productName: string | undefined, alias: string | null) {
  const drawn = diagram && alias ? linesView(diagram, productName, alias) : null;
  if (!drawn || !alias) return null;
  const own = ownAliases(diagram, productName).filter((a) => drawn.kept.has(a));
  const opensOn: C4Opening = { part: alias };
  return { source: markDiagram(drawn.source, { own }), grouped: drawn.own !== null, opensOn, kept: drawn.kept };
}

/** One place of a Deployment view as its frame draws it (AFK-14990): grouped, so it takes the frame's count, opening on the place's node, and every alias drawn; null where the view has no such place. */
function placeFramed(diagram: C4Diagram | undefined, place: string | null) {
  const drawn = diagram && place ? placeView(diagram, place) : null;
  if (!drawn) return null;
  const kept = new Set(readDiagram("deployment", drawn.source).elements.map((e) => e.alias));
  return { source: drawn.source, grouped: true, opensOn: { node: drawn.place.name }, kept };
}

/**
 * Of a view's parts, those a reduced drawing draws, so the Parts panel and a phone's rows offer no part without a box: one place's (AFK-14990),
 * one part's lines, and what a change touches (AFK-14991).
 */
function keptOf(parts: Record<string, C4PartInfo>, kept: ReadonlySet<string> | null): Record<string, C4PartInfo> {
  return kept ? Object.fromEntries(Object.entries(parts).filter(([alias]) => kept.has(alias))) : parts;
}

/**
 * The chip *Only <part>'s lines* (AFK-14991, board desk-only-lines), after
 * the views or Place, its × named *Show every line*. Below `lg` it sits above
 * the frame with them.
 */
function OnlyChip({ name, onEnd }: { name: string; onEnd: () => void }) {
  return (
    <Badge className="h-auto max-w-full shrink-0 gap-0.5 bg-primary-soft py-0 pr-0.5 text-sm font-normal text-primary">
      <span className="truncate">Only {possessive(name)} lines</span>
      <Button variant="ghost" size="icon-xs" aria-label="Show every line" onClick={onEnd} className="hover:bg-primary/20 hover:text-primary">
        <X aria-hidden />
      </Button>
    </Badge>
  );
}

/**
 * *Only its lines* on the page's drawing (AFK-14991): the part drawn with
 * its lines alone, while one is, their drawing, the chip naming the part,
 * `show` and `drop`. The chip's × brings every line back and chooses the part
 * again through `choose`, leaving the frame where it is.
 */
function useOnlyLines(diagram: C4Diagram | undefined, productName: string | undefined, whole: Record<string, C4PartInfo>, choose: (alias: string, quiet: boolean) => void) {
  const [only, setOnly] = useState<string | null>(null);
  const lines = useMemo(() => linesFramed(diagram, productName, only), [diagram, productName, only]);
  const drawn = lines ? only : null;
  const drop = useCallback(() => setOnly(null), []);
  const end = () => {
    drop();
    if (drawn) choose(drawn, true);
  };
  const chip = drawn ? <OnlyChip name={whole[drawn]?.name ?? drawn} onEnd={end} /> : undefined;
  // One part's lines open afresh on the part, and the whole view comes back where it was.
  const keyed = (key: string) => (drawn ? `${key}~${drawn}` : key);
  return { drawn, lines, chip, show: setOnly, drop, keyed };
}

/** What the page's frame draws: one part's lines where they are drawn, else one place where one is chosen, else the view whole. */
function drawingOf(lines: ReturnType<typeof linesFramed>, diagram: C4Diagram | undefined, place: string | null, productName: string | undefined) {
  return lines ?? placeFramed(diagram, place) ?? framed(diagram, productName);
}

/** The switch and the key: on the page the key sits in the frame, elsewhere beside the switch. */
function headOf(page: boolean, switcher: React.ReactNode, legend: React.ReactNode) {
  if (page) return { head: switcher, legend, className: "flex flex-col" };
  return {
    head: (
      <>
        {switcher}
        {legend}
      </>
    ),
    legend: undefined,
    className: "flex flex-col gap-3",
  };
}

/** `onPlace` as Place tells it, dropping *Only its lines* first (AFK-14991): none where Place isn't offered. */
function useDroppingOnPlace(onPlace: ((alias: string | null) => void) | undefined, drop: () => void) {
  return useMemo(
    () =>
      onPlace &&
      ((alias: string | null) => {
        drop();
        onPlace(alias);
      }),
    [onPlace, drop],
  );
}

/** What follows the views in the toolbar: Place, then the chip, each where it shows; nothing where neither does. */
function afterViews(menu: React.ReactNode, chip: React.ReactNode): React.ReactNode {
  if (!menu && !chip) return undefined;
  return (
    <>
      {menu}
      {chip}
    </>
  );
}

/** What `?place=` holds for All places, which no alias can be. */
const ALL_PLACES = "*";

/**
 * Place on Deployment (AFK-14990, board desk-place-menu): a listbox of All
 * places, with the view's count, then each place with its count of parts.
 * Below `lg` it spans the width under the views.
 */
function PlaceMenu({ places, total, place, onPlace }: { places: Place[]; total: number; place: string | null; onPlace: (alias: string | null) => void }) {
  const items = { [ALL_PLACES]: "All places", ...Object.fromEntries(places.map((p) => [p.alias, p.name])) };
  const row = (value: string, name: string, count: number) => (
    <SelectItem key={value} value={value}>
      <span className="flex-1 whitespace-nowrap">{name}</span>
      <span className="font-mono text-2xs text-muted-foreground">{count}</span>
      <span className="sr-only">{count === 1 ? " part" : " parts"}</span>
    </SelectItem>
  );
  return (
    <Select items={items} value={place ?? ALL_PLACES} onValueChange={(v) => onPlace(v === ALL_PLACES || typeof v !== "string" ? null : v)}>
      <SelectTrigger aria-label="Place" className="max-lg:w-full lg:shrink-0">
        <span className="text-muted-foreground">Place</span>
        <SelectValue className="font-medium" />
      </SelectTrigger>
      {/* As wide as its longest place, so no name wraps, and never narrower than Place. */}
      <SelectContent align="start" alignItemWithTrigger={false} className="w-auto min-w-(--anchor-width)">
        {row(ALL_PLACES, "All places", total)}
        {places.map((p) => row(p.alias, p.name, p.count))}
      </SelectContent>
    </Select>
  );
}

type Placed = RowFit & { views: Partial<Record<string, FrameView>> };

/**
 * Where each view sits in its frame, by view, kept across the view switch
 * and shared by a change's Before and After, and how many shapes each draws
 * in a row, shared the same way (AFK-14969). A view is kept by its name, or
 * by a key naming one of its places, so each place opens afresh (AFK-14990). A new count redraws every
 * view, so each opens afresh at its frame's width; while a frame is in full
 * screen, only it places a view, so a frame beneath never opens the view
 * at its own width.
 */
function useFrameViews() {
  const [placed, setPlaced] = useState<Placed>({ shapes: null, fullFrame: null, views: {} });
  const place = useCallback(
    (view: string, frame: string) => (v: FrameView) => setPlaced((was) => (behindFull(was, frame) ? was : { ...was, views: { ...was.views, [view]: v } })),
    [],
  );
  const fit = useCallback(
    (frame: string) => (shapes: number, full: boolean) =>
      setPlaced((was) => {
        const next = nextFit(was, frame, shapes, full);
        if (next === was) return was;
        return next.shapes === was.shapes ? { ...was, ...next } : { ...next, views: {} };
      }),
    [],
  );
  return { placed: placed.views, place, shapes: placed.shapes, fit };
}

/** A row to open in the parts, or a part to choose from its row: the alias, a count so the same one opens again, and `quiet` where the frame stays where it is. */
type Reveal = { alias: string; n: number; quiet?: boolean };

function useReveal() {
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const open = useCallback((alias: string, quiet = false) => setReveal((r) => ({ alias, n: (r?.n ?? 0) + 1, ...(quiet && { quiet }) })), []);
  return [reveal, open] as const;
}

/** The elements' table for one view: alias, name and what shows it exists. A chosen part's link unfolds it and highlights its row. */
function Parts({
  diagram,
  evidence,
  described,
  limit,
  reveal,
}: {
  diagram: C4Diagram;
  evidence: Record<string, string>;
  described: Record<string, string>;
  limit?: number;
  reveal?: Reveal | null;
}) {
  const [all, setAll] = useState(false);
  const [lit, setLit] = useState<string | null>(null);
  const id = useId();
  const handled = useRef(0);
  const rows = diagram.elements.filter((e) => !e.type.endsWith("Boundary"));
  const shown = all || !limit ? rows : rows.slice(0, limit);
  useEffect(() => {
    if (!reveal || reveal.n === handled.current) return;
    if (!shown.some((e) => e.alias === reveal.alias)) {
      if (rows.some((e) => e.alias === reveal.alias)) setAll(true);
      return;
    }
    handled.current = reveal.n;
    const row = document.getElementById(`${id}-${reveal.alias}`);
    row?.scrollIntoView({ block: "center" });
    row?.focus({ preventScroll: true });
    setLit(reveal.alias);
  }, [reveal, shown, rows, id]);
  useEffect(() => {
    if (!lit) return;
    const off = setTimeout(() => setLit(null), 2500);
    return () => clearTimeout(off);
  }, [lit, reveal]);
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <div className="overflow-x-auto">
        {/* Below `sm` each part is a row of its own, its cells stacked (board 5 of AFK-3531's design); the roles keep it a table. */}
        <table role="table" className="w-full text-left text-sm max-sm:block">
          <thead role="rowgroup" className="text-2xs uppercase tracking-wide text-muted-foreground max-sm:sr-only">
            <tr role="row">
              <th role="columnheader" className="py-1 pr-3 font-medium">Part</th>
              <th role="columnheader" className="py-1 pr-3 font-medium">What it is</th>
              <th role="columnheader" className="py-1 font-medium">What shows it exists</th>
            </tr>
          </thead>
          <tbody role="rowgroup" className="max-sm:block">
            {shown.map((e) => (
              <tr key={e.alias} id={`${id}-${e.alias}`} role="row" tabIndex={-1} className={`border-t border-border align-top outline-none transition-colors focus:ring-2 focus:ring-ring/50 focus:ring-inset max-sm:flex max-sm:flex-col max-sm:gap-0.5 max-sm:py-2 ${lit === e.alias ? "bg-primary-soft" : ""}`}>
                <td role="cell" className="py-1.5 pr-3 font-medium max-sm:p-0">{e.name}</td>
                <td role="cell" className="py-1.5 pr-3 text-muted-foreground max-sm:p-0">{described[e.alias] ?? e.type.replaceAll("_", " ")}</td>
                <td role="cell" className="py-1.5 text-xs max-sm:p-0">
                  {evidence[e.alias] ? <Markdown>{evidence[e.alias]}</Markdown> : <span className="text-muted-foreground">Not given</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {limit && rows.length > limit && (
        <button type="button" onClick={() => setAll(!all)} className="min-h-11 self-start text-sm text-muted-foreground hover:text-foreground lg:min-h-7">
          {all ? "Fewer parts" : `All ${rows.length} parts`}
        </button>
      )}
    </div>
  );
}

/** A drawing's parts' table: every part while a first drawing is reviewed, else three and *All N parts*. */
function ViewParts({ diagram, views, review, reveal }: { diagram: C4Diagram; views: ReturnType<typeof readArchitecture>; review: boolean; reveal: Reveal | null }) {
  return <Parts diagram={diagram} evidence={views.evidence} described={views.described} limit={review ? undefined : 3} reveal={reveal} />;
}

/**
 * Place on Deployment (AFK-14990), where `onPlace` offers it: the place
 * chosen, kept across a view switch and told to `onPlace`, the place drawn
 * while Deployment shows, the key its frame keeps its view under, and the
 * menu, where the view has more than one place.
 */
function usePlace(views: ArchitectureViews, shown: C4View, opened: string | null, onPlace: ((alias: string | null) => void) | undefined) {
  const deployment = views.diagrams.deployment;
  const places = useMemo(() => (deployment ? placesOf(deployment) : []), [deployment]);
  const known = places.some((p) => p.alias === opened);
  const [place, setPlace] = useState(() => (known ? opened : null));
  // A link naming a place the view lacks draws All places, so the address stops naming it.
  useEffect(() => {
    if (opened && !known) onPlace?.(null);
  }, [opened, known, onPlace]);
  const offered = shown === "deployment" && onPlace !== undefined;
  const onePlace = offered ? place : null;
  const choose = (alias: string | null) => {
    setPlace(alias);
    onPlace?.(alias);
  };
  const menu = offered && places.length > 1 ? <PlaceMenu places={places} total={partCount(deployment!)} place={place} onPlace={choose} /> : undefined;
  return { onePlace, key: onePlace ? `${shown}@${onePlace}` : shown, menu };
}

/** The view the drawing opens at: the one asked for where it draws it, else Containers, or the first view while a first drawing is reviewed. */
function firstView(drawn: C4View[], view: C4View | undefined, review: boolean): C4View {
  if (view && drawn.includes(view)) return view;
  if (!review && drawn.includes("containers")) return "containers";
  return drawn[0] ?? "context";
}

/** A view's count of parts: its elements, less the boundaries that hold them. */
export const partCount = (diagram: C4Diagram) => diagram.elements.filter((e) => !e.type.endsWith("Boundary")).length;

/**
 * The accepted views, one at a time, as the architect page draws them
 * (board 1): the switch, each view with its count of parts, the drawing and
 * its parts with their evidence. Reviewing a first drawing (`review`,
 * AFK-3549, board 2 of AFK-3531's design), it opens at the first view, and
 * every part is listed. As the page's own drawing (`page`, AFK-14987), it
 * takes the page's width with the key in the frame, and `beneath` places the
 * parts at the page's reading width. An accepted page's drawing has no table
 * beneath it, since its Parts panel holds every part (AFK-14989): on a phone
 * its parts are rows that choose a part in the drawing, and the panel and the
 * sheet link to no row.
 * Given `onPlace`, Deployment offers Place (AFK-14990): one place drawn at
 * a time, the choice kept across a view switch and told to `onPlace` for the
 * page's address.
 * As the page's drawing, its Parts panel and sheet offer *Only its lines*
 * (AFK-14991): the view drawn with the part and the parts its lines meet,
 * a chip naming it in the toolbar, whose × brings every line back with the
 * part chosen. A view switch or another place drops it; full screen keeps it.
 */
export function ArchitectureDrawing({
  content,
  productName,
  view,
  review = false,
  page = false,
  beneath,
  place: opened = null,
  onPlace,
}: {
  content: string;
  productName?: string;
  /** The view it opens at, where it draws one. */
  view?: C4View;
  review?: boolean;
  page?: boolean;
  /** What sits beneath the page's drawing, given the parts' table, or a phone's rows, to place. */
  beneath?: (parts: React.ReactNode) => React.ReactNode;
  /** The Deployment place it opens at, by alias, where the view has it. */
  place?: string | null;
  /** Told each place chosen, null for All places: offers Place on Deployment. */
  onPlace?: (alias: string | null) => void;
}) {
  const views = useMemo(() => readArchitecture(content), [content]);
  const drawn = C4_VIEWS.filter((v) => views.diagrams[v]);
  const [shown, setShown] = useState<C4View>(() => firstView(drawn, view, review));
  const counts = useMemo(() => Object.fromEntries(drawn.map((v) => [v, partCount(views.diagrams[v]!)])), [drawn, views]);
  const put = beneath ?? ((x: React.ReactNode) => x);
  const { placed, place: keep, shapes, fit } = useFrameViews();
  const [reveal, open] = useReveal();
  const [pick, choose] = useReveal();
  const diagram = views.diagrams[shown];
  const whole = useMemo(() => (diagram ? partsOf(diagram, views.evidence, views.described) : {}), [diagram, views]);
  const only = useOnlyLines(diagram, productName, whole, choose);
  const show = (v: C4View) => {
    setShown(v);
    only.drop();
  };
  const { onePlace, key: placeKey, menu } = usePlace(views, shown, opened, useDroppingOnPlace(onPlace, only.drop));
  const { lines } = only;
  const drawing = useMemo(() => drawingOf(lines, diagram, onePlace, productName), [lines, diagram, onePlace, productName]);
  const parts = useMemo(() => keptOf(whole, drawing.kept), [whole, drawing]);
  const key = only.keyed(placeKey);
  // Only an accepted page's drawing goes without its table.
  const rows = page && !review;
  if (!diagram) return <>{put(<p className="text-sm text-muted-foreground">The document draws no view in Mermaid&apos;s C4 syntax yet.</p>)}</>;
  const switcher = <ViewSwitch views={drawn} shown={shown} onShow={show} counts={counts} />;
  const keyed = headOf(page, switcher, <C4Legend marks={false} productName={productName} />);
  const table = rows ? <PartRows key={`rows-${shown}`} parts={parts} onChoose={choose} /> : <ViewParts key={`parts-${shown}`} diagram={diagram} views={views} review={review} reveal={reveal} />;
  return (
    <div className={keyed.className}>
      <C4Frame
        source={drawing.source}
        grouped={drawing.grouped}
        opensOn={drawing.opensOn}
        label={`${C4_LABEL[shown]} view`}
        name="Diagram"
        view={placed[key] ?? null}
        onView={keep(key, "drawing")}
        parts={parts}
        onRow={rows ? undefined : open}
        pick={pick}
        onOnly={page ? only.show : undefined}
        ringed={only.drawn}
        head={keyed.head}
        extra={afterViews(menu, only.chip)}
        legend={keyed.legend}
        page={page}
        shapes={shapes}
        onShapes={fit("drawing")}
      />
      {put(table)}
    </div>
  );
}

/** "Added Postgres and Website; changed Server": a view's change in words. */
function changeWords(change: ViewChange): string[] {
  const nameOf = (alias: string, d: C4Diagram | null) => d?.elements.find((e) => e.alias === alias)?.name ?? alias;
  const relWords = (key: string, d: C4Diagram | null) => {
    const r = d?.rels.find((x) => x.key === key);
    const [from, to] = key.split("->");
    const label = r ? /"([^"]*)"/.exec(r.line)?.[1] : undefined;
    return `${nameOf(from, d)} → ${nameOf(to, d)}${label ? ` (${label})` : ""}`;
  };
  const list = (xs: string[]) => (xs.length <= 2 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  const out: string[] = [];
  if (change.added.length) out.push(`Adds ${list(change.added.map((a) => nameOf(a, change.after)))}.`);
  if (change.changed.length) out.push(`Changes ${list(change.changed.map((a) => nameOf(a, change.after)))}.`);
  if (change.removed.length) out.push(`Removes ${list(change.removed.map((a) => nameOf(a, change.before)))}.`);
  if (change.addedRels.length) out.push(`Draws ${list(change.addedRels.map((k) => relWords(k, change.after)))}.`);
  if (change.changedRels.length) out.push(`Redraws ${list(change.changedRels.map((k) => relWords(k, change.after)))}.`);
  if (change.removedRels.length) out.push(`No longer draws ${list(change.removedRels.map((k) => relWords(k, change.before)))}.`);
  return out;
}

/**
 * *Only what changed* on a change's view (AFK-14992): the parts it touches,
 * how many of them are parts, whether it is on (on when a view opens, and
 * kept for each view), what it picks, and each way's own place in the
 * frame. A baseline touches nothing.
 */
function useOnlyWhatChanged(change: ViewChange | undefined, baseline: boolean) {
  const [whole, setWhole] = useState<Partial<Record<C4View, boolean>>>({});
  const wholeFrames = useFrameViews();
  const onlyFrames = useFrameViews();
  const picked = useMemo(() => (change ? changedParts(change) : new Set<string>()), [change]);
  const touched = change && !baseline ? touchedCount(change, picked) : 0;
  const only = touched > 0 && !whole[change!.view];
  const setOnly = (on: boolean) => setWhole((w) => ({ ...w, [change!.view]: !on }));
  return { touched, only, pick: only ? picked : undefined, frames: only ? onlyFrames : wholeFrames, way: only ? "only" : "whole", setOnly };
}

/** The switch, where the change touches a part, with the view's name before it where no view switch names it. */
function OnlyWhatChanged({ views, view, narrow }: { views: C4View[]; view: C4View; narrow: ReturnType<typeof useOnlyWhatChanged> }) {
  const id = useId();
  if (narrow.touched === 0) return null;
  return (
    <div className="flex items-center gap-2.5 text-sm">
      {views.length < 2 && <span className="font-medium">{C4_LABEL[view]}</span>}
      <Switch id={id} checked={narrow.only} onCheckedChange={narrow.setOnly} />
      <label htmlFor={id}>Only what changed</label>
    </div>
  );
}

/** Beneath the frames while it is on: how many parts the change touches. */
function TouchedLine({ narrow }: { narrow: ReturnType<typeof useOnlyWhatChanged> }) {
  if (!narrow.only) return null;
  return (
    <p className="text-sm text-muted-foreground">
      The {narrow.touched === 1 ? "1 part" : `${narrow.touched} parts`} this change touches, and the lines between them.
    </p>
  );
}

/** Before or After, below `2xl`, where the two don't sit side by side. */
function SideToggle({ side, onSide }: { side: "before" | "after"; onSide: (s: "before" | "after") => void }) {
  return (
    <div role="group" aria-label="Before or after" className="grid grid-cols-2 overflow-hidden rounded-md border border-border 2xl:hidden">
      {(["before", "after"] as const).map((s) => (
        <button
          key={s}
          type="button"
          aria-pressed={side === s}
          onClick={() => onSide(s)}
          className={`min-h-11 text-sm lg:min-h-8 ${side === s ? "bg-accent font-medium text-foreground" : "text-muted-foreground"}`}
        >
          {s === "before" ? "Before" : "After"}
        </button>
      ))}
    </div>
  );
}

/** What a change does in words, but on a baseline, and what shows each element it adds. */
function ChangeNotes({ change, baseline, evidence }: { change: ViewChange; baseline: boolean; evidence: Record<string, string> }) {
  const words = baseline ? [] : changeWords(change);
  const shows = change.added.filter((a) => evidence[a]);
  const nameOf = (alias: string) => change.after?.elements.find((e) => e.alias === alias)?.name ?? alias;
  return (
    <>
      {words.length > 0 && (
        <div className="flex flex-col gap-1">
          <h4 className="text-2xs uppercase tracking-wide text-muted-foreground">What changes</h4>
          <ul className="flex list-disc flex-col gap-0.5 pl-5 text-sm">
            {words.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {shows.length > 0 && (
        <div className="flex flex-col gap-1">
          <h4 className="text-2xs uppercase tracking-wide text-muted-foreground">What shows it</h4>
          <ul className="flex flex-col gap-0.5 text-sm">
            {shows.map((a) => (
              <li key={a} className="flex flex-wrap gap-x-2">
                <span className="font-medium">{nameOf(a)}:</span>
                <Markdown>{evidence[a]}</Markdown>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

/**
 * An Architecture change drawn (boards 3 and 5): each view it changes,
 * before and after, side by side on a screen wide enough to read both
 * (`2xl`) and as a Before and After toggle below it, 44pt below `lg`; what changed in words, and what shows each element it
 * adds. With no `before` it is the baseline's create card: every view,
 * After alone.
 *
 * Each view a change touches opens with *Only what changed* on (AFK-14992,
 * board *inbox-amendment* of AFK-14961's design): Before and After draw only
 * the parts it adds, removes or changes, the part at the other end of each
 * line it adds, removes or changes, and every line between them. Off, the
 * whole view. A baseline, or a view whose change touches no part, doesn't
 * offer it. Each way keeps its own place in the frame.
 */
export function ArchitectureChange({ before, after, productName }: { before: string | null; after: string; productName?: string }) {
  const changes = useMemo(() => compareViews(before === null ? null : readArchitecture(before), readArchitecture(after)), [before, after]);
  const { evidence, described } = useMemo(() => readArchitecture(after), [after]);
  const views = changes.map((c) => c.view);
  const [view, setView] = useState<C4View | null>(null);
  const [side, setSide] = useState<"before" | "after">("after");
  const [reveal, open] = useReveal();
  const change = changes.find((c) => c.view === view) ?? changes[0];
  const narrow = useOnlyWhatChanged(change, before === null);
  const afterParts = useMemo(() => (change?.after ? partsOf(change.after, evidence, described) : {}), [change, evidence, described]);
  const beforeParts = useMemo(() => {
    if (!change?.before) return {};
    // What the Before drew is told as it was, beside what the After's table says of it.
    const was = before === null ? null : readArchitecture(before);
    const parts = partsOf(change.before, was?.evidence ?? {}, was?.described ?? {});
    // A part the change removes has no row in the After's table to open.
    for (const alias of Object.keys(parts)) if (!change.after?.elements.some((e) => e.alias === alias)) parts[alias].row = false;
    return parts;
  }, [change, before]);
  if (!change) return <p className="text-sm text-muted-foreground">It changes no view&apos;s drawing.</p>;
  const baseline = before === null;
  const { pick } = narrow;
  const { placed, place, shapes, fit } = narrow.frames;
  const marked =
    change.after &&
    framed(
      change.after,
      productName,
      baseline ? {} : { added: change.added, changed: change.changed, addedRels: change.addedRels, changedRels: change.changedRels },
      pick,
    );
  const was = change.before && framed(change.before, productName, {}, pick);
  const switcher = <ViewSwitch views={views} shown={change.view} onShow={setView} />;
  const column = (which: "before" | "after", drawn: ReturnType<typeof framed> | null) => (
    <div className={`${side === which || baseline ? "flex" : "hidden"} min-w-0 flex-1 flex-col gap-1 2xl:flex`}>
      {drawn ? (
        <C4Frame
          source={drawn.source}
          grouped={drawn.grouped}
          opensOn={drawn.opensOn}
          label={baseline ? `${C4_LABEL[change.view]} view` : `${C4_LABEL[change.view]} view, ${which}`}
          name={baseline ? "Diagram" : `Diagram, ${which}`}
          key={narrow.way}
          view={placed[change.view] ?? null}
          onView={place(change.view, which)}
          parts={keptOf(which === "before" ? beforeParts : afterParts, drawn.kept)}
          onRow={open}
          head={!baseline && <h4 className="text-xs font-medium text-muted-foreground">{which === "before" ? "Before" : "After"}</h4>}
          fullHead={switcher}
          shapes={shapes}
          onShapes={fit(which)}
        />
      ) : (
        <p className="rounded-md border border-dashed border-border px-3 py-6 text-center text-sm text-muted-foreground">
          {which === "before" ? "Not drawn before" : "No longer drawn"}
        </p>
      )}
    </div>
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {switcher}
          <OnlyWhatChanged views={views} view={change.view} narrow={narrow} />
        </div>
        <C4Legend marks={!baseline} productName={productName} />
      </div>
      {!baseline && <SideToggle side={side} onSide={setSide} />}
      <div className="flex flex-col gap-3 2xl:flex-row">
        {!baseline && column("before", was ?? null)}
        {column("after", marked ?? null)}
      </div>
      <TouchedLine narrow={narrow} />
      <ChangeNotes change={change} baseline={baseline} evidence={evidence} />
      {change.after && <Parts key={change.view} diagram={change.after} evidence={evidence} described={described} limit={baseline ? undefined : 3} reveal={reveal} />}
    </div>
  );
}

/** The raw text, folded beneath the drawing: *The text, line by line*. */
export function TextFold({ children }: { children: React.ReactNode }) {
  return (
    <details className="group">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-sm text-muted-foreground hover:text-foreground lg:min-h-7">
        <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
        The text, line by line
      </summary>
      <div className="mt-2">{children}</div>
    </details>
  );
}
