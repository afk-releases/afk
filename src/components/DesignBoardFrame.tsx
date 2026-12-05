"use client";

import type { Board } from "@/lib/designs";
import { BoardLayer, type BoardZoom } from "./BoardZoom";

/** A board's file as a path under the design origin's `/d/<token>/`. */
export function boardSrc(base: string, file: string): string {
  return base + file.split("/").map(encodeURIComponent).join("/");
}

/** A board's own address, which draws its design's page with that board full screen (AFK-11930). */
export function boardHref(id: string, file: string, version: number): string {
  return `/designs/${encodeURIComponent(id)}/boards/${file.split("/").map(encodeURIComponent).join("/")}?v=${version}`;
}

/**
 * One board in its sandboxed frame. The frame is the design origin's and runs
 * on an opaque origin; afk listens for nothing from it (AFK-845). The board
 * zooms and moves inside its frame under afk's own layer (AFK-11928). On the
 * page it is fitted to the width it is given and never past its real size:
 * the stage takes its height from the board's proportions in CSS, so every
 * board stands at its final height from the first render and a `#<file>`
 * lands on its board before any is measured (AFK-11927); only the frame's
 * scale waits for the measure. With `fill`, as full screen draws it
 * (AFK-11930), the stage fills the room it is given and the board fits it
 * both ways. Each frame loads lazily, so a long design on a phone doesn't
 * load every board at once. The frame is `inert`, so neither Tab nor a screen
 * reader enters the board's own document: a board is a picture, and the layer
 * named for it is its one stop, where afk's keys, Esc included, still reach
 * (AFK-13188).
 */
export function BoardFrame({ board, src, zoom, fill = false }: { board: Board; src: string; zoom: BoardZoom; fill?: boolean }) {
  const { view } = zoom;
  const stage = (
    <div
      ref={zoom.stage}
      className={`relative w-full overflow-hidden rounded-sm ${fill ? "h-full" : "bg-background"}`}
      style={fill ? undefined : { aspectRatio: `${board.w} / ${board.h}`, maxWidth: board.w }}
    >
      <iframe
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        inert
        loading="lazy"
        src={src}
        title={board.title}
        width={board.w}
        height={board.h}
        className="absolute top-0 left-0 block border-0 bg-white"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, transformOrigin: "0 0" }}
      />
      <BoardLayer zoom={zoom} title={board.title} />
    </div>
  );
  if (fill) return stage;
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
