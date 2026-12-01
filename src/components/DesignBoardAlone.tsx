"use client";

import type { DesignPageData } from "@/lib/design-page";
import type { Board } from "@/lib/designs";
import { BoardFrame, boardSrc } from "./DesignView";
import { HoldScope } from "./ScopeProvider";
import PageHeader from "./PageHeader";

/**
 * One board at real size (AFK-845); the page scrolls both ways where it is
 * bigger than the screen. Its header (AFK-984) leads with the one back: where
 * you came from, or its design at this version when you arrived cold.
 */
export default function DesignBoardAlone({ data, board }: { data: DesignPageData; board: Board }) {
  const notes = data.manifest.notes.filter((n) => n.board === board.file);
  return (
    <div className="flex h-full min-h-0 flex-col">
      {data.scope && <HoldScope scope={data.scope} />}
      <PageHeader
        parent={{ href: `/designs/${encodeURIComponent(data.id)}?v=${data.version}`, label: data.title }}
        title={board.title}
        meta={
          <span className="shrink-0 text-xs text-muted-foreground max-lg:hidden">
            {board.w} × {board.h} · version {data.version}
          </span>
        }
      />
      <p className="px-4 pt-2 text-xs text-muted-foreground lg:hidden">
        {board.w} × {board.h} · version {data.version}
      </p>
      {notes.map((n, i) => (
        <p key={i} className="max-w-[72ch] px-4 pt-2 text-sm text-muted-foreground lg:px-7">
          {n.text}
        </p>
      ))}
      <div className="mt-2 min-h-0 flex-1 overflow-auto overscroll-contain">
        {data.base ? (
          <div style={{ width: board.w }}>
            <BoardFrame board={board} src={boardSrc(data.base, board.file)} fit={false} />
          </div>
        ) : (
          <p className="px-4 text-sm text-muted-foreground">The design origin is not listening yet, so this board cannot load.</p>
        )}
      </div>
    </div>
  );
}
