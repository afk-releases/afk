"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { DesignPageData } from "@/lib/design-page";
import type { Board } from "@/lib/designs";
import { useIsMobile } from "@/hooks/use-mobile";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { roleScopeOf } from "./SightProvider";
import { useWrite } from "./useWrite";
import { HoldScope } from "./ScopeProvider";
import DesignShareDialog from "./DesignShareDialog";
import PageHeader from "./PageHeader";
import Markdown from "./Markdown";
import RefText from "./RefText";

/** A board's file as a path under the design origin's `/d/<token>/`. */
export function boardSrc(base: string, file: string): string {
  return base + file.split("/").map(encodeURIComponent).join("/");
}

export function boardHref(id: string, file: string, version: number): string {
  return `/designs/${encodeURIComponent(id)}/boards/${file.split("/").map(encodeURIComponent).join("/")}?v=${version}`;
}

/**
 * One board in its sandboxed frame, scaled to the width it is given. The
 * frame is the design origin's and runs on an opaque origin; afk listens for
 * nothing from it (AFK-845).
 */
export function BoardFrame({ board, src, fit = true }: { board: Board; src: string; fit?: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  const [k, setK] = useState(1);
  useEffect(() => {
    if (!fit || !stage.current) return;
    const el = stage.current;
    const measure = () => setK(Math.min(1, Math.max(el.clientWidth, 1) / board.w));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [board.w, fit]);
  return (
    <div
      ref={stage}
      className="relative w-full overflow-hidden rounded-sm bg-background"
      style={{ height: board.h * k, maxWidth: fit ? undefined : board.w }}
    >
      <iframe
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src={src}
        title={board.title}
        width={board.w}
        height={board.h}
        className="absolute top-0 left-0 block border-0 bg-white"
        style={{ transform: `scale(${k})`, transformOrigin: "0 0" }}
      />
    </div>
  );
}

/** A desk board on a phone: its outline at the board's proportions, opening it alone. */
function Silhouette({ board, href }: { board: Board; href: string }) {
  return (
    <Link
      href={href}
      className="flex w-full items-center justify-center rounded-sm border border-dashed border-border bg-secondary text-xs text-muted-foreground"
      style={{ aspectRatio: `${board.w} / ${Math.min(board.h, board.w * 2)}` }}
    >
      Open at {board.w} × {board.h}
    </Link>
  );
}

export default function DesignView({ data }: { data: DesignPageData }) {
  const router = useRouter();
  const phone = useIsMobile();
  const [sharing, setSharing] = useState(false);
  // Sharing is a Member's of the design's owner (AFK-1267): a Viewer reads it.
  const at = data.scope ? roleScopeOf(data.scope) : ({ kind: "all" } as const);
  const shares = useWrite("POST", `/api/designs/${encodeURIComponent(data.id)}/shares`, at) !== null;
  const general = data.manifest.notes.filter((n) => !n.board);
  const versions = Object.fromEntries(data.versions.map((v) => [String(v.version), `Version ${v.version}`]));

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
      <article className="flex w-full flex-col gap-4 px-4 pt-4 pb-10 lg:px-7 lg:pt-5">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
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
              <Button variant="outline" onClick={() => setSharing(true)}>
                Share…
              </Button>
            )}
          </div>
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
        </header>
        {general.length > 0 && (
          <ul className="flex max-w-[72ch] list-disc flex-col gap-1 pl-5 text-sm text-muted-foreground">
            {general.map((n, i) => (
              <li key={i} className="design-note">
                <Markdown>{n.text}</Markdown>
              </li>
            ))}
          </ul>
        )}
        {!data.base ? (
          <p className="text-sm text-muted-foreground">The design origin is not listening yet, so the boards cannot load.</p>
        ) : (
          <div className="flex flex-wrap items-start gap-6">
            {data.manifest.boards.map((b) => {
              const href = boardHref(data.id, b.file, data.version);
              const notes = data.manifest.notes.filter((n) => n.board === b.file);
              const small = b.frame === "phone";
              return (
                <figure
                  key={b.file}
                  className={`m-0 flex min-w-0 max-w-full flex-col gap-2 rounded-lg border border-border bg-card p-2.5 ${small ? "flex-none" : "flex-[1_1_560px]"}`}
                  style={small ? { width: phone ? "100%" : Math.min(b.w, 420) + 22 } : undefined}
                >
                  <figcaption className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
                    <Link href={href} className="-my-3 inline-flex min-h-11 min-w-11 items-center font-medium text-foreground hover:underline lg:my-0 lg:inline lg:min-h-0 lg:min-w-0">
                      {b.title}
                    </Link>
                    <span>
                      {b.w} × {b.h}
                    </span>
                  </figcaption>
                  {phone && b.frame !== "phone" ? (
                    <Silhouette board={b} href={href} />
                  ) : (
                    <BoardFrame board={b} src={boardSrc(data.base!, b.file)} />
                  )}
                  {notes.map((n, i) => (
                    <div key={i} className="design-note max-w-[72ch] text-sm text-muted-foreground">
                      <Markdown>{n.text}</Markdown>
                    </div>
                  ))}
                </figure>
              );
            })}
          </div>
        )}
      </article>
      </div>
      {sharing && shares && <DesignShareDialog designId={data.id} scope={at} version={data.version} onClose={() => setSharing(false)} />}
    </div>
  );
}
