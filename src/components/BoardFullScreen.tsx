"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { ChevronLeft, ChevronRight, XIcon } from "lucide-react";
import type { DesignPageData } from "@/lib/design-page";
import type { Board } from "@/lib/designs";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import Markdown from "./Markdown";
import { ScrollRegion } from "./ScrollRegion";
import { BoardZoomTools, useBoardZoom, type BoardZoom } from "./BoardZoom";
import { BoardFrame, boardSrc } from "./DesignBoardFrame";

/**
 * A board full screen over the whole window (AFK-11930, P3 of AFK-11895's
 * plan, boards 3 and 7 of its design): afk's dialog, so the page beneath is
 * inert and Tab stays inside, with the board fitted to the room between its
 * bar and its notes, the same zoom as on the page, and Previous and Next
 * walking the design's boards. Which board is open, and the address that
 * says so, are the design page's (`DesignView`); this draws it.
 */

/** The dialog's popup over the whole window, at every width: none of the primitive's sheet or centred panel. */
const WHOLE_WINDOW =
  "inset-0 h-dvh max-w-none gap-0 rounded-none border-0 bg-background p-0 pb-[env(safe-area-inset-bottom)] data-open:slide-in-from-bottom-0 data-closed:slide-out-to-bottom-0 sm:top-0 sm:left-0 sm:max-w-none sm:translate-x-0 sm:translate-y-0 sm:rounded-none sm:pb-[env(safe-area-inset-bottom)]";

export interface BoardFullScreenProps {
  data: DesignPageData;
  base: string;
  /** The board open full screen, or null while none is. */
  open: Board | null;
  /** Shows another board in its place, by its file. */
  onGo: (file: string) => void;
  /** Esc and Close alike. */
  onClose: () => void;
  /** What takes focus on leaving: the open board's Full screen control on the page. */
  finalFocus: () => HTMLElement | null;
}

/**
 * Everything beside the popup's portal made `inert` while it is open, as
 * C4Frame's Full screen does. The primitive hides the page from a screen
 * reader and guards the popup's ends, but Tab past its last control still
 * reached the page beneath in Chromium (AFK-11930's drive), so the page
 * takes no focus at all.
 */
function useInertBeneath(popup: RefObject<HTMLElement | null>, open: boolean) {
  useEffect(() => {
    if (!open) return;
    const made: HTMLElement[] = [];
    // The portal mounts with the popup, so wait a frame for it to be in the document.
    const frame = requestAnimationFrame(() => {
      const el = popup.current;
      if (!el) return;
      const beside = [...document.body.children].filter((c): c is HTMLElement => c instanceof HTMLElement && !c.contains(el));
      for (const child of beside.filter((c) => !c.inert)) {
        child.inert = true;
        made.push(child);
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      for (const child of made) child.inert = false;
    };
  }, [popup, open]);
}

export default function BoardFullScreen({ data, base, open, onGo, onClose, finalFocus }: BoardFullScreenProps) {
  // The board stays drawn while the dialog closes, so its leaving is the board's, not an empty window's.
  const last = useRef<Board | null>(null);
  if (open) last.current = open;
  const shown = open ?? last.current;
  // Hidden notes stay hidden from board to board for as long as the view is open.
  const [notesHidden, setNotesHidden] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  useInertBeneath(popup, open !== null);
  const change = (o: boolean) => {
    if (o) return;
    setNotesHidden(false);
    onClose();
  };
  return (
    <Dialog open={open !== null} onOpenChange={change}>
      {shown && (
        <DialogContent ref={popup} showCloseButton={false} finalFocus={finalFocus} className={WHOLE_WINDOW}>
          <OpenBoard key={shown.file} data={data} base={base} board={shown} onGo={onGo} notesHidden={notesHidden} onNotes={setNotesHidden} />
        </DialogContent>
      )}
    </Dialog>
  );
}

/** The board before and after `board` in the design's order, and its place in it. */
function placeOf(boards: Board[], board: Board) {
  const i = boards.findIndex((b) => b.file === board.file);
  return { n: i + 1, of: boards.length, prev: boards[i - 1] ?? null, next: boards[i + 1] ?? null };
}

type Place = ReturnType<typeof placeOf>;

function OpenBoard({ data, base, board, onGo, notesHidden, onNotes }: {
  data: DesignPageData;
  base: string;
  board: Board;
  onGo: (file: string) => void;
  notesHidden: boolean;
  onNotes: (hidden: boolean) => void;
}) {
  // Keyed by its file, so each board opens fitted.
  const zoom = useBoardZoom(board, true);
  const place = placeOf(data.manifest.boards, board);
  const notes = data.manifest.notes.filter((n) => n.board === board.file);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Bar data={data} board={board} zoom={zoom} place={place} onGo={onGo} />
      <div className="min-h-0 flex-1 p-2 lg:p-6">
        <BoardFrame board={board} src={boardSrc(base, board.file)} zoom={zoom} fill />
      </div>
      {notes.length > 0 && (
        <Notes title={board.title} hidden={notesHidden} onHidden={onNotes}>
          {notes.map((note, j) => (
            <div key={j} className="design-note">
              <Markdown>{note.text}</Markdown>
            </div>
          ))}
        </Notes>
      )}
      <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2 lg:hidden">
        <Walk place={place} onGo={onGo} words />
      </div>
    </div>
  );
}

/** The bar: Close, the title and its line under it, and at the desk the zoom, the walk and Close at its end. */
function Bar({ data, board, zoom, place, onGo }: { data: DesignPageData; board: Board; zoom: BoardZoom; place: Place; onGo: (file: string) => void }) {
  return (
    <div className="flex items-center gap-2 border-b border-border px-2 py-2 lg:px-4">
      <Close className="lg:hidden" />
      <div className="flex min-w-0 flex-1 flex-col">
        <DialogTitle className="truncate text-base leading-snug font-semibold">{board.title}</DialogTitle>
        <p className="truncate text-xs text-muted-foreground tabular-nums">
          <span className="max-lg:hidden">
            {data.title} · version {data.version} ·{" "}
          </span>
          {board.w} × {board.h}
          <span className="lg:hidden"> · {Math.round(zoom.view.scale * 100)}%</span>
        </p>
      </div>
      {zoom.zoomed && (
        <Button variant="outline" size="sm" className="lg:hidden" onClick={zoom.fit}>
          Fit
        </Button>
      )}
      <div className="flex shrink-0 items-center gap-2 max-lg:hidden">
        <BoardZoomTools zoom={zoom} />
        <span aria-hidden className="h-5 w-px bg-border" />
        <Walk place={place} onGo={onGo} />
        <span aria-hidden className="h-5 w-px bg-border" />
        <Close />
      </div>
    </div>
  );
}

function Close({ className = "" }: { className?: string }) {
  return (
    <DialogClose render={<Button variant="ghost" size="icon" className={className} aria-label="Close" />}>
      <XIcon aria-hidden />
    </DialogClose>
  );
}

/** Previous, *n of N* and Next: chevrons at the desk, and with their words at the phone's foot. */
function Walk({ place, onGo, words = false }: { place: Place; onGo: (file: string) => void; words?: boolean }) {
  const { prev, next } = place;
  return (
    <>
      <Button variant="outline" size={words ? "default" : "icon-sm"} aria-label={words ? undefined : "Previous board"} disabled={!prev} onClick={() => prev && onGo(prev.file)}>
        <ChevronLeft aria-hidden />
        {words && "Previous"}
      </Button>
      <span className="text-sm text-muted-foreground tabular-nums">
        {place.n} of {place.of}
      </span>
      <Button variant="outline" size={words ? "default" : "icon-sm"} aria-label={words ? undefined : "Next board"} disabled={!next} onClick={() => next && onGo(next.file)}>
        {words && "Next"}
        <ChevronRight aria-hidden />
      </Button>
    </>
  );
}

/** The board's notes under it, held to about 40% of the window and scrolling inside, with Hide notes beside them. */
function Notes({ title, hidden, onHidden, children }: { title: string; hidden: boolean; onHidden: (hidden: boolean) => void; children: React.ReactNode }) {
  return (
    // On a phone Hide notes sits above them, so the notes keep the screen's width.
    <div className="flex max-h-[40%] min-h-0 shrink-0 flex-col gap-1 border-t border-border px-4 py-2 lg:flex-row lg:items-start lg:gap-4 lg:px-6">
      {/* A long note scrolls inside its cap, so the box takes focus and is named while it does. */}
      <ScrollRegion id="board-notes" hidden={hidden} label={`Notes on ${title}`} className="max-h-full min-h-0 flex-1 overflow-y-auto lg:self-stretch">
        <div className="mx-auto flex max-w-[72ch] flex-col gap-2 text-sm text-muted-foreground">{children}</div>
      </ScrollRegion>
      <Button variant="ghost" size="sm" className="self-end max-lg:order-first lg:self-start" aria-expanded={!hidden} aria-controls="board-notes" onClick={() => onHidden(!hidden)}>
        {hidden ? "Show notes" : "Hide notes"}
      </Button>
    </div>
  );
}
