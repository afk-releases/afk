"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import type { DesignPageData } from "@/lib/design-page";
import type { Board } from "@/lib/designs";
import { boardFragment, designPagePath } from "@/lib/design-ref";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { roleScopeOf } from "./SightProvider";
import { useWrite } from "./useWrite";
import { HoldScope } from "./ScopeProvider";
import DesignShareDialog from "./DesignShareDialog";
import PageHeader from "./PageHeader";
import Markdown from "./Markdown";
import RefText from "./RefText";
import { goingUp } from "@/lib/back";
import { BoardZoomTools, useBoardZoom } from "./BoardZoom";
import { BoardFrame, boardHref, boardSrc } from "./DesignBoardFrame";
import BoardFullScreen from "./BoardFullScreen";

export { boardHref };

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
function BoardSection({ data, board, n, base, onFullScreen, opener }: {
  data: DesignPageData;
  board: Board;
  n: number;
  base: string;
  onFullScreen: () => void;
  opener: (el: HTMLButtonElement | null) => void;
}) {
  const notes = data.manifest.notes.filter((note) => note.board === board.file);
  const zoom = useBoardZoom(board);
  return (
    <section id={board.file} aria-labelledby={`board-${n}`} className="flex min-w-0 flex-col gap-3">
      {/* The heading row: number, title and size, with the board's
          zoom (AFK-11928) and Full screen (AFK-11930) at its end. */}
      <div className="flex items-start gap-3">
        <span className="pt-0.5 text-sm text-muted-foreground tabular-nums lg:pt-0">{n}</span>
        <div className="flex min-w-0 flex-1 flex-col lg:flex-row lg:items-baseline lg:gap-3">
          <h2 id={`board-${n}`} className="text-base font-semibold wrap-anywhere">
            {board.title}
          </h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            {board.w} × {board.h}
          </span>
        </div>
        <BoardZoomTools zoom={zoom} />
        <Button ref={opener} variant="outline" size="sm" className="max-lg:size-11 max-lg:px-0" aria-label={`Full screen: ${board.title}`} onClick={onFullScreen}>
          <Maximize2 aria-hidden />
          <span className="max-lg:hidden">Full screen</span>
        </Button>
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

/** The board a path opens full screen: its file where the path is `/designs/<id>/boards/<file>`, else null. */
export function boardOfPath(pathname: string | null, id: string): string | null {
  const m = /^\/designs\/([^/]+)\/boards\/(.+)$/.exec(pathname ?? "");
  if (!m) return null;
  try {
    if (decodeURIComponent(m[1]) !== id) return null;
    return m[2].split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
}

/**
 * Which board is open full screen, read from the address (AFK-11930), and
 * the moves that change it. Full screen pushes the board's own address, so
 * the browser's back leaves it; Previous and Next replace it in place. Esc
 * and Close step back where this page pushed it, and otherwise, the address
 * opened cold, go up to the page at that board with a push marked going up,
 * so the page offers no back down to the board (the UX standard's *Going up
 * never offers a way back down*). Leaving puts the page at that board.
 */
function useOpenBoard(data: DesignPageData) {
  const file = boardOfPath(usePathname(), data.id);
  const open = data.manifest.boards.find((b) => b.file === file) ?? null;
  const pushed = useRef(false);
  const openers = useRef(new Map<string, HTMLButtonElement>());
  const was = useRef<string | null>(null);
  // The last board open, whose Full screen control takes focus once the dialog has gone.
  const last = useRef<string | null>(null);
  if (open) last.current = open.file;
  useEffect(() => {
    if (open) {
      was.current = open.file;
      return;
    }
    pushed.current = false;
    const left = was.current;
    was.current = null;
    if (left) document.getElementById(left)?.scrollIntoView?.({ block: "start" });
  }, [open]);
  return {
    open,
    show: (to: string) => {
      pushed.current = true;
      window.history.pushState(null, "", boardHref(data.id, to, data.version));
    },
    go: (to: string) => window.history.replaceState(null, "", boardHref(data.id, to, data.version)),
    close: () => {
      if (!open) return;
      if (pushed.current) return window.history.back();
      goingUp();
      window.history.pushState(null, "", designPagePath(data.id, data.version, open.file));
    },
    opener: (f: string) => (el: HTMLButtonElement | null) => void (el ? openers.current.set(f, el) : openers.current.delete(f)),
    finalFocus: () => (last.current ? (openers.current.get(last.current) ?? null) : null),
  };
}

/**
 * Boards, then each board's section. The list leads to the sections, so it
 * goes where the design origin isn't listening and none is drawn.
 */
function DesignBoards({ data }: { data: DesignPageData }) {
  const boards = data.manifest.boards;
  const base = data.base;
  const full = useOpenBoard(data);
  if (!base) return <p className="text-sm text-muted-foreground">The design origin is not listening yet, so the boards cannot load.</p>;
  return (
    <>
      {boards.length > 0 && <BoardsList boards={boards} />}
      {boards.map((b, i) => (
        <BoardSection key={b.file} data={data} board={b} n={i + 1} base={base} onFullScreen={() => full.show(b.file)} opener={full.opener(b.file)} />
      ))}
      <BoardFullScreen data={data} base={base} open={full.open} onGo={full.go} onClose={full.close} finalFocus={full.finalFocus} />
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
