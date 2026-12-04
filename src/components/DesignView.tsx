"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { DesignPageData } from "@/lib/design-page";
import type { Board } from "@/lib/designs";
import { boardFragment } from "@/lib/design-ref";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { roleScopeOf } from "./SightProvider";
import { useWrite } from "./useWrite";
import { HoldScope } from "./ScopeProvider";
import DesignShareDialog from "./DesignShareDialog";
import PageHeader from "./PageHeader";
import Markdown from "./Markdown";
import RefText from "./RefText";
import { BoardLayer, BoardZoomTools, useBoardZoom, type BoardZoom } from "./BoardZoom";

/** A board's file as a path under the design origin's `/d/<token>/`. */
export function boardSrc(base: string, file: string): string {
  return base + file.split("/").map(encodeURIComponent).join("/");
}

export function boardHref(id: string, file: string, version: number): string {
  return `/designs/${encodeURIComponent(id)}/boards/${file.split("/").map(encodeURIComponent).join("/")}?v=${version}`;
}

/**
 * One board in its sandboxed frame. The frame is the design origin's and runs
 * on an opaque origin; afk listens for nothing from it (AFK-845). With a
 * `zoom`, the board is fitted to the width it is given and never past its
 * real size, and zooms and moves inside its frame under afk's own layer
 * (AFK-11928); without one, it is drawn at its real size. Fitted, the stage
 * takes its height from the board's proportions in CSS, so every board stands
 * at its final height from the first render and a `#<file>` lands on its
 * board before any is measured (AFK-11927); only the frame's scale waits for
 * the measure. Each frame loads lazily, so a long design on a phone doesn't
 * load every board at once.
 */
export function BoardFrame({ board, src, zoom }: { board: Board; src: string; zoom?: BoardZoom }) {
  const view = zoom?.view ?? { scale: 1, x: 0, y: 0 };
  const stage = (
    <div
      ref={zoom?.stage}
      className="relative w-full overflow-hidden rounded-sm bg-background"
      style={zoom ? { aspectRatio: `${board.w} / ${board.h}`, maxWidth: board.w } : { height: board.h, maxWidth: board.w }}
    >
      <iframe
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        loading="lazy"
        src={src}
        title={board.title}
        width={board.w}
        height={board.h}
        className="absolute top-0 left-0 block border-0 bg-white"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, transformOrigin: "0 0" }}
      />
      {zoom && <BoardLayer zoom={zoom} title={board.title} />}
    </div>
  );
  if (!zoom) return stage;
  // The frame's rule, tinted toward the brand while the board is zoomed in.
  return (
    <div
      className={`w-full rounded-md border p-px ${zoom.zoomed ? "border-primary/60" : "border-border"}`}
      style={{ maxWidth: board.w + 4 }}
    >
      {stage}
    </div>
  );
}

/** Who the design is on and who drew it, its version, and Version, Download PDF and Share…. */
function DesignHeader({ data, shares, onShare }: { data: DesignPageData; shares: boolean; onShare: () => void }) {
  const router = useRouter();
  const versions = Object.fromEntries(data.versions.map((v) => [String(v.version), `Version ${v.version}`]));
  return (
    <header className="flex flex-col gap-2">
      <p className="text-sm text-muted-foreground wrap-anywhere">
        On{" "}
        {data.owner.href ? (
          <Link href={data.owner.href} className="text-foreground hover:underline">
            {data.owner.ref && <><RefText linked={false} text={data.owner.ref} /> </>}
            {data.owner.label}
          </Link>
        ) : (
          data.owner.label
        )}
        {data.drawnBy && (
          <>
            {" · drawn by "}
            <Link href={data.drawnBy.href} className="text-foreground hover:underline">
              {data.drawnBy.title}
            </Link>
          </>
        )}
      </p>
      <p className="text-sm text-muted-foreground">
        Version {data.version}: {data.note}
      </p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <Select
          items={versions}
          value={String(data.version)}
          onValueChange={(v) => router.push(`/designs/${encodeURIComponent(data.id)}?v=${v as string}`)}
        >
          <SelectTrigger aria-label="Version" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {data.versions.map((v) => (
              <SelectItem key={v.version} value={String(v.version)}>
                {versions[String(v.version)]}
                {v.version === data.latest ? " · latest" : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {data.pdf && (
          <Button variant="outline" nativeButton={false} render={<a href={data.pdf} download />}>
            Download PDF
          </Button>
        )}
        {shares && (
          <Button variant="outline" onClick={onShare}>
            Share…
          </Button>
        )}
      </div>
    </header>
  );
}

/** The numbered Boards list, each row moving the page to its board's section. */
function BoardsList({ boards }: { boards: Board[] }) {
  return (
    <nav aria-labelledby="design-boards" className="flex flex-col gap-2">
      <h2 id="design-boards" className="text-sm font-semibold">
        Boards · {boards.length}
      </h2>
      <ol className="grid gap-x-8 lg:grid-cols-2">
        {boards.map((b, i) => (
          <li key={b.file} className="min-w-0 border-b border-border">
            {/* A row is 44pt below lg, as every control there is. */}
            <a
              href={boardFragment(b.file)}
              className="flex min-h-11 items-center gap-3 py-1.5 text-sm hover:underline lg:min-h-0"
            >
              <span className="w-5 shrink-0 text-muted-foreground tabular-nums">{i + 1}</span>
              <span className="min-w-0 flex-1 wrap-anywhere">{b.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {b.w} × {b.h}
              </span>
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** One board's section, its id the board's file: its heading row, the board, and its notes under it. */
function BoardSection({ data, board, n, base }: { data: DesignPageData; board: Board; n: number; base: string }) {
  const notes = data.manifest.notes.filter((note) => note.board === board.file);
  const zoom = useBoardZoom(board);
  return (
    <section id={board.file} aria-labelledby={`board-${n}`} className="flex min-w-0 flex-col gap-3">
      {/* The heading row: number, title and size, with the board's
          zoom at its end (AFK-11928). Until a board
          opens full screen on this page, its title opens it alone. */}
      <div className="flex items-start gap-3">
        <span className="pt-0.5 text-sm text-muted-foreground tabular-nums lg:pt-0">{n}</span>
        <div className="flex min-w-0 flex-1 flex-col lg:flex-row lg:items-baseline lg:gap-3">
          <h2 id={`board-${n}`} className="text-base font-semibold wrap-anywhere">
            <Link
              href={boardHref(data.id, board.file, data.version)}
              className="-my-3 inline-flex min-h-11 items-center hover:underline lg:my-0 lg:inline lg:min-h-0"
            >
              {board.title}
            </Link>
          </h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            {board.w} × {board.h}
          </span>
        </div>
        <BoardZoomTools zoom={zoom} />
      </div>
      <BoardFrame board={board} src={boardSrc(base, board.file)} zoom={zoom} />
      {notes.map((note, j) => (
        <div key={j} className="design-note max-w-[72ch] text-sm text-muted-foreground">
          <Markdown>{note.text}</Markdown>
        </div>
      ))}
    </section>
  );
}

/**
 * Boards, then each board's section. The list leads to the sections, so it
 * goes where the design origin isn't listening and none is drawn.
 */
function DesignBoards({ data }: { data: DesignPageData }) {
  const boards = data.manifest.boards;
  const base = data.base;
  if (!base) return <p className="text-sm text-muted-foreground">The design origin is not listening yet, so the boards cannot load.</p>;
  return (
    <>
      {boards.length > 0 && <BoardsList boards={boards} />}
      {boards.map((b, i) => <BoardSection key={b.file} data={data} board={b} n={i + 1} base={base} />)}
    </>
  );
}

export default function DesignView({ data }: { data: DesignPageData }) {
  const [sharing, setSharing] = useState(false);
  // Sharing is a Member's of the design's owner (AFK-1267): a Viewer reads it.
  const at = data.scope ? roleScopeOf(data.scope) : ({ kind: "all" } as const);
  const shares = useWrite("POST", `/api/designs/${encodeURIComponent(data.id)}/shares`, at) !== null;
  const general = data.manifest.notes.filter((n) => !n.board);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {data.scope && <HoldScope scope={data.scope} />}
      {/* Its header (AFK-984) leads with the one back: where you came from,
          or its owner when you arrived cold. A page arrived at from here
          names it by its title, since a design has no ref. */}
      <PageHeader
        parent={data.parent}
        title={data.title}
      />
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
      {/* One document that scrolls as a whole, in the centred column the
          UX standard's Single-column pages give the design page (AFK-11927):
          who it is on, the version and its controls, the design's notes,
          Boards, then each board in reading order with its notes under it. */}
      <article className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-4 lg:p-6">
        <DesignHeader data={data} shares={shares} onShare={() => setSharing(true)} />
        {general.length > 0 && (
          <ul className="flex max-w-[72ch] list-disc flex-col gap-1 pl-5 text-sm text-muted-foreground">
            {general.map((n, i) => (
              <li key={i} className="design-note">
                <Markdown>{n.text}</Markdown>
              </li>
            ))}
          </ul>
        )}
        <DesignBoards data={data} />
      </article>
      </div>
      {sharing && shares && <DesignShareDialog designId={data.id} scope={at} version={data.version} onClose={() => setSharing(false)} />}
    </div>
  );
}
