"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import { useDetail } from "@/lib/client-data";
import { ReadFailed } from "./Loading";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { RELATIONSHIP_KIND_LABEL, type ClientLandscape as Landscape, type RelationshipView } from "@/lib/domain/relationships";
import { MermaidDiagram } from "./Markdown";
import { c4Lines } from "./c4-frame";
import { SectionHead } from "./OverviewDashboard";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ScrollRegion } from "./ScrollRegion";

/** The most a line's label carries, so it clears the boxes beside it; its dialog has the rest. */
const LABEL_MAX = 36;

/**
 * The room between boxes, each side: wider than C4's default 50, so a
 * label at its line's middle clears the boxes it joins. Set on this chart
 * alone, by its directive, so other documents' C4 views keep Mermaid's.
 */
const SHAPE_MARGIN = 120;

/** A string as a C4 argument takes it: one line, with no double quote to end it early. */
const arg = (s: string) => s.replace(/\s+/g, " ").replaceAll('"', "'").trim();

const clip = (s: string) => (s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1).trimEnd()}…` : s);

/** A relationship's label: its kind and what crosses, as board 6 writes them. */
export function relationshipLabel(r: Pick<RelationshipView, "kind" | "crosses">): string {
  return `${RELATIONSHIP_KIND_LABEL[r.kind]} · ${r.crosses}`;
}

/**
 * One line of the landscape: what a provider gives a consumer. Mermaid's C4
 * keeps one `Rel` for each from and to, so a provider giving a consumer
 * more than one kind is one line carrying them all.
 */
export interface LandscapeLine {
  provider: RelationshipView["provider"];
  consumer: RelationshipView["consumer"];
  relationships: RelationshipView[];
}

/** The landscape's lines, in the order each pair's first relationship comes. */
export function landscapeLines(relationships: readonly RelationshipView[]): LandscapeLine[] {
  const lines = new Map<string, LandscapeLine>();
  for (const r of relationships) {
    const key = `${r.providerId}>${r.consumerId}`;
    const line = lines.get(key) ?? { provider: r.provider, consumer: r.consumer, relationships: [] };
    line.relationships.push(r);
    lines.set(key, line);
  }
  return [...lines.values()];
}

/** A line's label: its relationship's kind and what crosses, or where it carries several, their kinds. */
export function lineLabel(line: LandscapeLine): string {
  const [only, ...more] = line.relationships;
  if (more.length === 0) return clip(relationshipLabel(only));
  return `${line.relationships.map((r) => RELATIONSHIP_KIND_LABEL[r.kind]).join(", ")} · ${line.relationships.length} relationships`;
}

/**
 * A line's accessible name: the label it shows first, as voice control
 * hears it (WCAG 2.5.3), then which way it runs, then each relationship
 * whole where the label clipped or grouped them.
 */
export function lineName(line: LandscapeLine): string {
  const shown = lineLabel(line);
  const whole = line.relationships.map(relationshipLabel).join("; ");
  const name = `${shown}, from ${line.provider.name} to ${line.consumer.name}`;
  return whole === shown ? name : `${name}: ${whole}`;
}

/**
 * The landscape in Mermaid's C4 syntax (AFK-2399's Decided 12): each product
 * with a relationship a `System`, in the order its first relationship was
 * accepted, a product another team runs reading "Run by <team>" under its
 * name (AFK-14305), and each line a `Rel` from provider to consumer, in the
 * order given, which is the order Mermaid draws its lines in.
 */
export function landscapeChart(lines: readonly LandscapeLine[], runBy: ReadonlyMap<string, string> = new Map()): string {
  const alias = landscapeAliases(lines);
  const named = new Map(lines.flatMap((l) => [l.provider, l.consumer]).map((p) => [p.id, p.name]));
  const systems = [...alias].map(([id, a]) => {
    const team = runBy.get(id);
    return `  System(${a}, "${arg(named.get(id) ?? "")}"${team ? `, "Run by ${arg(team)}"` : ""})`;
  });
  const rels = lines.map((l) => `  Rel(${alias.get(l.provider.id)}, ${alias.get(l.consumer.id)}, "${arg(lineLabel(l))}")`);
  return [
    `%%{init: {"c4": {"c4ShapeMargin": ${SHAPE_MARGIN}}}}%%`,
    "C4Context",
    ...systems,
    ...rels,
    `  UpdateLayoutConfig($c4ShapeInRow="2", $c4BoundaryInRow="1")`,
  ].join("\n");
}

/** Each drawn product's alias in the chart, `p0` on, in the order its first relationship comes. */
export function landscapeAliases(lines: readonly LandscapeLine[]): Map<string, string> {
  const alias = new Map<string, string>();
  for (const line of lines) {
    for (const p of [line.provider, line.consumer]) if (!alias.has(p.id)) alias.set(p.id, `p${alias.size}`);
  }
  return alias;
}

/** The dashes that outline a product another team runs, on its box and on the key's (AFK-2661). */
export const UNMANAGED_DASH = "6 4";

/**
 * Outline each product another team runs with dashes (AFK-2661, board 6 of
 * AFK-2418's design), keeping the blue every system is drawn in: Mermaid's
 * C4 draws no dashed element, so its box is found by the id Mermaid gives
 * it, the drawing's own id and the alias, as `C4Frame` finds a part. Done
 * on every drawing, since a redraw makes the boxes afresh.
 */
export function dashUnmanaged(svg: SVGSVGElement, aliases: readonly string[]): void {
  for (const alias of aliases) {
    const box = svg.querySelector(`[id="${svg.id}-${alias}"]`);
    if (!box) continue;
    box.classList.add("landscape-unmanaged");
    for (const outline of box.querySelectorAll("rect, path")) {
      if (!outline.closest(".label") && !outline.classList.contains("c4-ring")) outline.setAttribute("stroke-dasharray", UNMANAGED_DASH);
    }
  }
}

/**
 * Make each line in a drawn landscape a button: its line and label are
 * gathered into one group, given a wide transparent stroke to take the
 * pointer, a name, and a tab stop. Mermaid draws a C4 chart's lines in the
 * order its `Rel`s are written, each followed by its label, so the `n`th
 * line with an arrowhead is the `n`th of `names`. The drawing becomes a
 * group, since an image can't hold buttons. `MermaidDiagram` has already
 * framed it and placed its labels (`frameC4`), marking each label and its
 * backing with its line's index, so they join its line's group. Done once
 * per drawing.
 */
export function makeLinesOpen(svg: SVGSVGElement, names: readonly string[], open: (i: number) => void): void {
  if (svg.dataset.landscape) return;
  svg.dataset.landscape = "1";
  svg.setAttribute("role", "group");
  svg.setAttribute("aria-label", "How the products connect");
  const lines = c4Lines(svg);
  lines.forEach((line, i) => {
    if (i >= names.length) return;
    const parts: Element[] = [line, ...svg.querySelectorAll(`[data-c4-label="${i}"]`)];
    // Not framed: its labels still follow it.
    if (parts.length === 1) for (let next = line.nextElementSibling; next && !lines.includes(next as SVGElement); next = next.nextElementSibling) parts.push(next);
    const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
    group.setAttribute("class", "landscape-rel");
    group.setAttribute("role", "button");
    group.setAttribute("tabindex", "0");
    group.setAttribute("aria-label", names[i]);
    line.before(group);
    const hit = line.cloneNode() as SVGElement;
    hit.removeAttribute("marker-end");
    hit.removeAttribute("marker-start");
    hit.setAttribute("stroke", "transparent");
    hit.setAttribute("stroke-width", "14");
    hit.setAttribute("class", "landscape-hit");
    group.append(hit, ...parts);
    group.addEventListener("click", () => open(i));
    group.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open(i);
      }
    });
  });
}

/**
 * *How its products connect* (AFK-2433, board 6 of AFK-2399's design), on a
 * client's Overview after its bands: the client's products as C4 systems and
 * the relationships its architects recorded and you accepted as lines from
 * the product that gives each to the product that uses it, labelled with its
 * kind and what crosses. A line opens its relationships. A product another
 * team runs is outlined with dashes, with a key saying which is which
 * (AFK-2661), and reads "Run by <team>" under its name (AFK-14305). Live products with none are named beneath. Nothing shows where the client has no relationship
 * the reader reads both ends of.
 */
export default function ClientLandscape({ clientId }: { clientId: string }) {
  const { data, failure } = useDetail<Landscape>(`/api/clients/${encodeURIComponent(clientId)}/landscape`);
  const [opened, setOpened] = useState<LandscapeLine | null>(null);
  const lines = useMemo(() => landscapeLines(data?.relationships ?? []), [data]);
  const runBy = useMemo(() => new Map((data?.products ?? []).flatMap((p) => (p.team ? [[p.id, p.team] as const] : []))), [data]);
  const chart = useMemo(() => landscapeChart(lines, runBy), [lines, runBy]);
  // The drawing is kept across polls while its chart is unchanged, so its listeners read the latest lines.
  const latest = useRef(lines);
  latest.current = lines;
  // Which drawn boxes another team runs (AFK-2661): read at each drawing, as the lines are.
  const unmanaged = useMemo(() => {
    const ids = new Set((data?.products ?? []).filter((p) => p.managed === false).map((p) => p.id));
    return [...landscapeAliases(lines)].filter(([id]) => ids.has(id)).map(([, a]) => a);
  }, [data, lines]);
  const latestUnmanaged = useRef(unmanaged);
  latestUnmanaged.current = unmanaged;
  const onDrawn = useCallback((svg: SVGSVGElement) => {
    dashUnmanaged(svg, latestUnmanaged.current);
    makeLinesOpen(
      svg,
      latest.current.map(lineName),
      (i) => setOpened(latest.current[i] ?? null),
    );
  }, []);

  // Drawn only where a relationship holds; a first read that failed says so in its place, with no head (AFK-9161).
  if (failure !== null) return <ReadFailed failure={failure} name="How the products connect" />;
  if (!data || lines.length === 0) return null;
  const joined = new Set(lines.flatMap((l) => [l.provider.id, l.consumer.id]));
  const none = data.products.filter((p) => !p.archived && !joined.has(p.id));

  return (
    <section aria-labelledby="h-landscape">
      <SectionHead id="h-landscape" title="How the products connect" aside="as each product's architect records it" />
      <div className="rounded-lg border border-border bg-card px-3.5 py-3">
        {unmanaged.length > 0 && <RunsKey />}
        <MermaidDiagram chart={chart} onDrawn={onDrawn} className="block overflow-x-auto whitespace-pre text-xs" />
        {none.length > 0 && (
          <p className="mt-1 text-xs text-muted-foreground">No relationships recorded: {none.map((p) => p.name).join(", ")}.</p>
        )}
      </div>
      <Dialog open={opened !== null} onOpenChange={(open) => !open && setOpened(null)}>
        <DialogContent>{opened && <LineDetail line={opened} />}</DialogContent>
      </Dialog>
    </section>
  );
}

/** Which outline is which (AFK-2661), shown only where the drawing holds a product another team runs. */
function RunsKey() {
  const swatch = (dashed: boolean) => (
    <svg aria-hidden width="14" height="10" className="shrink-0">
      <rect x="1" y="1" width="12" height="8" rx="1.5" fill="none" stroke="var(--info)" strokeWidth="1.5" strokeDasharray={dashed ? "3 2" : undefined} />
    </svg>
  );
  return (
    <ul aria-label="Key" className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <li className="flex items-center gap-1.5">
        {swatch(false)}
        afk runs it
      </li>
      <li className="flex items-center gap-1.5">
        {swatch(true)}
        Another team runs it
      </li>
    </ul>
  );
}

/** What one line carries, each relationship whole, as its dialog shows them. */
function LineDetail({ line }: { line: LandscapeLine }) {
  const { provider, consumer, relationships } = line;
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {provider.name} → {consumer.name}
        </DialogTitle>
        <DialogDescription>
          What {provider.name} gives {consumer.name}
          {relationships.length > 1 ? `, in ${relationships.length} relationships` : ""}
        </DialogDescription>
      </DialogHeader>
      <ScrollRegion label={`What ${provider.name} gives ${consumer.name}`} className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto">
        {relationships.map((r) => (
          <RelationshipDetail key={r.id} r={r} />
        ))}
      </ScrollRegion>
      <Link
        href={`/p/${encodeURIComponent(provider.slug)}/architect`}
        className="self-start text-sm underline underline-offset-2 hover:text-foreground"
      >
        {provider.name}&rsquo;s architect
      </Link>
    </>
  );
}

function RelationshipDetail({ r }: { r: RelationshipView }) {
  return (
    <section aria-label={RELATIONSHIP_KIND_LABEL[r.kind]}>
      <h3 className="mb-1.5 text-xs font-medium text-info">{RELATIONSHIP_KIND_LABEL[r.kind]}</h3>
      <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
        <dt className="text-muted-foreground">What crosses</dt>
        <dd>{r.crosses}</dd>
        <dt className="text-muted-foreground">Contract</dt>
        <dd className={r.contract ? "font-mono text-xs break-all" : "text-muted-foreground"}>{r.contract || "None named"}</dd>
        <dt className="text-muted-foreground">Evidence</dt>
        <dd>
          {r.evidence.length === 0 ? (
            <span className="text-muted-foreground">None named</span>
          ) : (
            <ul className="flex flex-col gap-0.5 font-mono text-xs break-all">
              {r.evidence.map((g) => (
                <li key={g}>{g}</li>
              ))}
            </ul>
          )}
        </dd>
        <dt className="text-muted-foreground">Asked on it</dt>
        <dd>{r.roles.map((role) => ROLE_LABEL[role] ?? role).join(", ")}</dd>
        <dt className="text-muted-foreground">Accepted</dt>
        <dd>
          {format(new Date(r.acceptedAt), "d MMM yyyy")}
          {r.acceptedBy ? ` by ${r.acceptedBy.name}` : ""}
        </dd>
      </dl>
    </section>
  );
}
