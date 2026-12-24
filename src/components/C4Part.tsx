"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Focus, Search, X } from "lucide-react";
import Markdown from "./Markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/**
 * A chosen part's row and the parts of a view as a list (AFK-14989, P3 of
 * AFK-14961's plan, boards *desk-part* and *phone-containers* of its design):
 * on a desk the Parts panel over the frame's right edge, on a phone the sheet's
 * body and the rows beneath the drawing.
 */

/** What a chosen part shows: its row in the parts, and the lines the view draws from it and to it. */
export interface C4PartInfo {
  name: string;
  /** Its type and technology: "Container: Next.js". */
  kind: string;
  /** The boundary or node it is drawn in. */
  where?: string;
  described?: string;
  evidence?: string;
  /** The lines it draws out, each as "Postgres, reads and writes, over SQL". */
  calls: string[];
  /** The lines drawn to it, each as "Server, reads and writes, over SQL" (AFK-14989). */
  calledBy: string[];
  /** False where the parts beneath have no row for it, as for a part a change removes. */
  row?: boolean;
}

const LABEL = "text-2xs uppercase tracking-wide text-muted-foreground";

/** The Parts panel's width in a frame this wide: 360px, or 45% of the frame where that is less. */
export const panelWidth = (frameWidth: number) => Math.min(360, Math.round(frameWidth * 0.45));

/** The parts whose name or kind holds the words searched, ignoring case: every part while nothing is searched. */
export function findParts(parts: Record<string, C4PartInfo>, words: string): [string, C4PartInfo][] {
  const q = words.trim().toLowerCase();
  return Object.entries(parts).filter(([, p]) => `${p.name}\n${p.kind}`.toLowerCase().includes(q));
}

/** A part's description, cut to four lines with More where it runs longer. */
function Described({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [whole, setWhole] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !whole) setCut(el.scrollHeight > el.clientHeight + 1);
  }, [text, whole]);
  return (
    <div className="flex flex-col items-start">
      <p ref={ref} className={whole ? undefined : "line-clamp-4"}>
        {text}
      </p>
      {cut && !whole && (
        <button type="button" onClick={() => setWhole(true)} className="min-h-11 text-sm text-primary hover:underline lg:min-h-0">
          More
        </button>
      )}
    </div>
  );
}

/** One way of a part's lines: *It calls* or *It is called by*, each line as "<part>, <label>". None where it has none that way. */
function LineList({ title, icon, lines }: { title: string; icon: React.ReactNode; lines: string[] }) {
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <h4 className="flex items-center gap-1 text-xs text-muted-foreground [&_svg]:size-3.5">
        {icon}
        {title}
      </h4>
      <ul className="flex flex-col gap-1 pl-4.5">
        {lines.map((l, i) => (
          <li key={`${i}-${l}`}>{l}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * What a chosen part's row says, in the panel and the phone's sheet: its kind and place, its description, what shows it exists and its lines both ways.
 * Given `onOnly`, *Only its lines* follows them (AFK-14991).
 */
export function PartBody({ info, onRow, onOnly }: { info: C4PartInfo; onRow?: () => void; onOnly?: () => void }) {
  return (
    <>
      <p className="text-xs text-muted-foreground">
        {info.kind}
        {info.where && ` · in ${info.where}`}
      </p>
      {info.described && <Described text={info.described} />}
      <div className="flex flex-col gap-1">
        <h3 className={LABEL}>What shows it exists</h3>
        <div className="text-xs">{info.evidence ? <Markdown>{info.evidence}</Markdown> : <span className="text-muted-foreground">Not given</span>}</div>
      </div>
      <div className="flex flex-col gap-2">
        <h3 className={LABEL}>
          Its lines · {info.calls.length} out, {info.calledBy.length} in
        </h3>
        <LineList title="It calls" icon={<ArrowRight aria-hidden />} lines={info.calls} />
        <LineList title="It is called by" icon={<ArrowLeft aria-hidden />} lines={info.calledBy} />
      </div>
      {onOnly && (
        <Button variant="outline" size="sm" className="self-start" onClick={onOnly}>
          <Focus aria-hidden />
          Only its lines
        </Button>
      )}
      {onRow && (
        <button type="button" onClick={onRow} className="min-h-11 self-start text-sm text-primary hover:underline lg:min-h-0">
          Row in the parts
        </button>
      )}
    </>
  );
}

/** The parts found, each a button with its kind that chooses it. */
function PartList({ found, onChoose }: { found: [string, C4PartInfo][]; onChoose: (alias: string) => void }) {
  if (found.length === 0) return <p className="text-muted-foreground">No part matches.</p>;
  return (
    <ul className="-mx-2 flex flex-col">
      {found.map(([alias, p]) => (
        <li key={alias}>
          <button type="button" onClick={() => onChoose(alias)} className="flex min-h-11 w-full flex-col items-start rounded-md px-2 py-1.5 text-left hover:bg-accent lg:min-h-0">
            <span className="font-medium">{p.name}</span>
            <span className="text-xs text-muted-foreground">{p.kind}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * The Parts panel, over the frame's right edge on a desk, so the drawing
 * never reflows: *Find a part* and Close in its head; then the chosen part's
 * row, or, with none chosen or while words are searched, every part found,
 * each choosing its part.
 */
export function PartsPanel({
  parts,
  chosen,
  width,
  onChoose,
  onClose,
  onRow,
  onOnly,
}: {
  parts: Record<string, C4PartInfo>;
  chosen: string | null;
  width: number;
  onChoose: (alias: string) => void;
  onClose: () => void;
  /** Opens a part's row in the table beneath, where the drawing has one. */
  onRow?: (alias: string) => void;
  /** Draws only a part's lines, where the drawing offers it (AFK-14991). */
  onOnly?: (alias: string) => void;
}) {
  const [words, setWords] = useState("");
  const find = useRef<HTMLInputElement>(null);
  const info = chosen ? parts[chosen] : undefined;
  // The list's button goes with the list, so focus stays in the panel, where Escape still reaches it.
  const choose = (alias: string) => {
    setWords("");
    onChoose(alias);
    find.current?.focus();
  };
  return (
    <aside
      aria-label="Parts"
      data-c4-row
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute inset-y-0 right-0 z-10 flex touch-auto select-text flex-col border-l border-border bg-popover text-sm text-popover-foreground shadow-md"
      style={{ width }}
    >
      <div className="flex items-center gap-2 p-3">
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">Find a part</span>
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          {/* Opened from the toolbar it takes focus; opened by choosing a part, focus stays on the part. */}
          <Input ref={find} type="search" autoFocus={!info} placeholder="Find a part" value={words} onChange={(e) => setWords(e.target.value)} className="pl-8" />
        </label>
        <Button variant="outline" size="icon-sm" aria-label="Close" onClick={onClose}>
          <X aria-hidden />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pb-3">
        {info && !words.trim() ? (
          <div key={chosen} className="flex flex-col gap-3">
            <div>
              <p className={LABEL}>Chosen</p>
              <h2 className="text-base font-semibold">{info.name}</h2>
            </div>
            <PartBody info={info} onRow={onRow && info.row !== false ? () => onRow(chosen!) : undefined} onOnly={onOnly && (() => onOnly(chosen!))} />
          </div>
        ) : (
          <PartList found={findParts(parts, words)} onChoose={choose} />
        )}
      </div>
    </aside>
  );
}

/**
 * The parts beneath a phone's drawing: *Parts · N*, *Find a part*, which puts
 * a search field above them, and a row for each part, its name, kind and two
 * lines of its description, a tap on which chooses it in the drawing.
 */
export function PartRows({ parts, onChoose }: { parts: Record<string, C4PartInfo>; onChoose: (alias: string) => void }) {
  const [finding, setFinding] = useState(false);
  const [words, setWords] = useState("");
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 id={id} className={LABEL}>
          Parts · {Object.keys(parts).length}
        </h2>
        <Button variant="link" size="sm" aria-expanded={finding} onClick={() => setFinding(!finding)}>
          Find a part
        </Button>
      </div>
      {finding && <Input type="search" autoFocus aria-label="Find a part" value={words} onChange={(e) => setWords(e.target.value)} />}
      <ul className="flex flex-col">
        {findParts(parts, words).map(([alias, p]) => (
          <li key={alias} className="border-t border-border">
            <button type="button" onClick={() => onChoose(alias)} className="flex min-h-11 w-full flex-col items-start gap-0.5 py-2 text-left text-sm">
              <span className="font-medium">{p.name}</span>
              <span className="text-xs text-muted-foreground">{p.kind}</span>
              {p.described && <span className="line-clamp-2 text-muted-foreground">{p.described}</span>}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
