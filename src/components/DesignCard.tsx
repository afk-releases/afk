"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import type { DesignCard as Card } from "@/lib/design-ref";
import { designPagePath, type DesignLink } from "@/lib/design-ref";
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from "@/components/ui/preview-card";
import { attemptSignal, failureLine, readReply, useAgainWhile } from "@/lib/client-data";
import { ReadFailed } from "./Loading";

/**
 * What a `design:` link draws, wherever markdown is rendered (AFK-846): the
 * board's still, the design's title and version, opening the design page.
 * Resolved as an `asset:` reference is — a metadata request, cached per link
 * for the life of the page, nothing drawn until it lands, only a 404 drawn
 * as missing, and any other failure drawn as why, in `failureLine`'s words,
 * read again while mounted, one try at a time and backing off to the minute
 * (AFK-8509, AFK-9351).
 *
 * It carries `data-asset`, so the todo body's click-to-edit leaves its click
 * alone, as it does an attachment's.
 */
const cache = new Map<string, Promise<{ card: Card | null } | { failure: string }>>();

function cardHref(link: DesignLink): string {
  const q = new URLSearchParams();
  if (link.version) q.set("v", String(link.version));
  if (link.board) q.set("board", link.board);
  const s = q.toString();
  return `/api/designs/${encodeURIComponent(link.id)}${s ? `?${s}` : ""}`;
}

function loadCard(link: DesignLink): Promise<{ card: Card | null } | { failure: string }> {
  const key = cardHref(link);
  const held = cache.get(key);
  if (held) return held;
  // Shared by every reader of the key, so no reader's clean-up aborts it;
  // the deadline alone ends one that never answers (AFK-9351).
  const { signal, end } = attemptSignal();
  const pending = (async () => {
    try {
      const res = await fetch(key, { signal });
      if (res.status === 404) return { card: null };
      const reply = await readReply<Card>(res);
      if (reply.ok) return { card: reply.data };
      cache.delete(key);
      return { failure: reply.line };
    } catch (e) {
      cache.delete(key);
      return { failure: await failureLine(e) };
    } finally {
      end();
    }
  })();
  cache.set(key, pending);
  return pending;
}

export function useDesignCard(link: DesignLink): { card: Card | null; resolved: boolean; failure: string | null } {
  const key = cardHref(link);
  const [state, setState] = useState<{ card: Card | null; resolved: boolean; failure: string | null; key: string }>({
    card: null,
    resolved: false,
    failure: null,
    key,
  });
  const mine = state.key === key ? state : { card: null, resolved: false, failure: null, key };
  const { tries, reading } = useAgainWhile(mine.failure !== null, key);
  useEffect(() => {
    let cancelled = false;
    void reading(loadCard(link)).then((got) => {
      if (cancelled) return;
      setState("failure" in got ? { card: null, resolved: false, failure: got.failure, key } : { card: got.card, resolved: true, failure: null, key });
    });
    return () => {
      cancelled = true;
    };
    // The key is the link.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tries, reading]);
  return mine;
}

/** The still, or the board's outline at its proportions where it has none yet. */
export function DesignStill({ card, className = "" }: { card: Card; className?: string }) {
  if (card.still) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={card.still} alt={card.board?.title ?? card.title} className={`design-still ${className}`} />;
  }
  const b = card.board;
  return (
    <span
      className={`design-still design-still-none ${className}`}
      style={b ? { aspectRatio: `${b.w} / ${Math.min(b.h, b.w * 1.5)}` } : undefined}
    >
      No still yet
    </span>
  );
}

/** "Version 3 · 5 boards", or "Version 2 of 3" where the link pins an older one. */
export function versionLine(card: Card): string {
  const v = card.pinned && card.version !== card.latest ? `Version ${card.version} of ${card.latest}` : `Version ${card.version}`;
  return `${v} · ${card.boards === 1 ? "1 board" : `${card.boards} boards`}`;
}

export default function DesignCardLink({ link, label }: { link: DesignLink; label?: string }) {
  const { card, resolved, failure } = useDesignCard(link);
  if (failure !== null) {
    return (
      <span data-asset>
        <ReadFailed inline failure={failure} name="This design" />
      </span>
    );
  }
  if (!resolved) return null;
  if (!card) {
    return (
      <span data-asset className="asset-chip asset-chip-missing">
        <span className="min-w-0 truncate">{label || "This design"} — design not found</span>
      </span>
    );
  }
  return (
    <Link
      data-asset
      href={card.href}
      className={`design-card ${card.board && card.board.w < 600 ? "design-card-narrow" : ""}`}
      title={`${card.title} — open the design`}
    >
      <DesignStill card={card} />
      <span className="design-card-caption">
        <span className="design-card-title">{card.title}</span>
        <span className="design-card-meta">
          {card.board && card.boards > 1 ? `${card.board.title} · ` : ""}
          {versionLine(card)}
        </span>
      </span>
    </Link>
  );
}

/**
 * A `design:` link inside a sentence (AFK-2643): a link in the prose, as a
 * `doc:` link is, opening the design page, so the sentence still reads as
 * one. Hovering it at the desk opens a card with what `DesignCardLink` shows
 * — the still, the title and the version line. On touch a tap opens the
 * design and nothing else. The link is there from the first render, at the
 * design's page; a design that is gone reads as missing, as the card does.
 * A link with no words of its own takes the design's title once it lands.
 */
export function DesignInlineLink({ link, label }: { link: DesignLink; label?: string }) {
  const { card, resolved } = useDesignCard(link);
  if (resolved && !card) {
    return (
      <span data-asset className="design-link-missing">
        {label || "This design"} — design not found
      </span>
    );
  }
  const words = label || card?.title || "the design";
  return (
    <PreviewCard>
      <PreviewCardTrigger
        delay={400}
        render={<Link href={card?.href ?? designPagePath(link.id, link.version, link.board)} className="design-link" />}
      >
        {words}
      </PreviewCardTrigger>
      {card && (
        <PreviewCardContent align="start" className="w-80 gap-1.5">
          <DesignStill card={card} className="design-preview-still" />
          <span className="design-card-caption">
            <span className="design-card-title">{card.title}</span>
            <span className="design-card-meta">
              {card.board && card.boards > 1 ? `${card.board.title} · ` : ""}
              {versionLine(card)}
            </span>
          </span>
        </PreviewCardContent>
      )}
    </PreviewCard>
  );
}

/**
 * A pinned design where a question card or a demo slide shows its picture
 * (AFK-848): the board's still, and a link that opens the design page at the
 * pinned version. In a new tab, as the canvas link it replaces was, so a
 * card or a sitting is not left behind. Nothing is drawn until the card
 * resolves; a design since deleted says so. A failed read says why, with the
 * link beside it at the pinned version, so the design is still reached
 * (AFK-8509).
 */
export function PinnedDesign({
  link,
  open,
  stillClassName = "",
  linkClassName = "",
  newTabMark = false,
}: {
  link: DesignLink;
  /** The link's words: "Open design" on a card, "Open the design" on a slide. */
  open: string;
  stillClassName?: string;
  linkClassName?: string;
  /** Ends the link in ↗ (AFK-3735): a slide's does; a question card's, which AGENTS.md leaves alone, doesn't. */
  newTabMark?: boolean;
}) {
  const { card, resolved, failure } = useDesignCard(link);
  if (failure !== null) {
    return (
      <div className="flex flex-col items-start gap-1">
        <ReadFailed failure={failure} name="This design" className="text-xs" />
        <a
          href={designPagePath(link.id, link.version, link.board)}
          target="_blank"
          rel="noreferrer"
          className={`inline-flex min-h-11 min-w-11 items-center lg:min-h-0 lg:min-w-0 ${newTabMark ? "gap-1" : ""} ${linkClassName}`}
        >
          {open}
          {newTabMark && <ExternalLink aria-hidden className="size-3.5" />}
        </a>
      </div>
    );
  }
  if (!resolved) return null;
  if (!card) return <p className="text-xs text-muted-foreground">The design this was about is gone.</p>;
  return (
    <div className="flex flex-col items-start gap-1">
      <a href={card.href} target="_blank" rel="noreferrer" title={`${card.title} — open the design`} className="block">
        <DesignStill card={card} className={stillClassName} />
      </a>
      {/* Below lg the words' box is 44pt each way (AFK-3575): the words
          keep their look, and the card grows only by what the box adds. */}
      <a
        href={card.href}
        target="_blank"
        rel="noreferrer"
        className={`inline-flex min-h-11 min-w-11 items-center lg:min-h-0 lg:min-w-0 ${newTabMark ? "gap-1" : ""} ${linkClassName}`}
      >
        {open}
        {newTabMark && <ExternalLink aria-hidden className="size-3.5" />}
      </a>
    </div>
  );
}
