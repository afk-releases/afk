"use client";

import { Compass, Flag, Layers, ListChecks, MessageCircleQuestion, MousePointerClick, Route, Scale, Shield, Ticket, UserRound } from "lucide-react";
import { AGREEMENT_SUBJECT, AMENDMENT_SUBJECT, type AmendedDocument } from "@/lib/domain/amendments";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { type RefKind } from "@/lib/domain/journeys";
import { TODO_KIND_LABEL, toTodoKind } from "@/lib/domain/todos";
import { cn } from "@/lib/utils";
import { EPIC_FILL } from "./EpicPill";
import { KindGlyph } from "./KindIcon";

/**
 * What a ref names, as an icon in its colour (AFK-1835, epic AFK-1834): the
 * one place the map lives, so a ref in prose, a chip and a hover card can't
 * disagree about what a thing looks like.
 *
 * - a todo wears its kind, as `KindGlyph` draws it; an ask or a trust todo
 *   its hold's icon instead, as the Inbox draws it, and a linked todo
 *   lucide's Ticket in `--info`, or Shield for a restricted issue (AFK-2655), a
 *   request MessageCircleQuestion in sky, the colour teams wear (AFK-14295); and a milestone the
 *   Roadmap's Flag, in mauve (AFK-3404). Neither a hold nor a milestone ever
 *   wears a kind;
 * - an epic is a solid tile in its colour, the Layers glyph in that colour's
 *   ink, since a solid mark is an epic and a stroked one a kind (AFK-208);
 * - a journey is the Route mark (AFK-1850), an exploration the sidebar's
 *   compass, and a manager or a pass the sidebar's person, each in the text
 *   colour.
 *
 * The box is an `inline-block` with `overflow: hidden`, so its baseline is
 * its bottom edge whatever it holds: as an `inline-grid` the epic's tile took
 * its glyph's baseline and sat 2px low. The size is the host's (`className`);
 * prose sets it in `globals.css`.
 */
export default function RefIcon({
  kind,
  muted = false,
  className,
}: {
  kind: RefKind;
  /**
   * Grey, for a todo in an epic beside that epic's pill, so the row carries
   * one colour (AFK-187, AFK-208): its kind, its hold's icon and its Flag
   * alike. Only a todo's ref is ever muted; the rest ignore it.
   */
  muted?: boolean;
  className?: string;
}) {
  const word = refKindWord(kind);
  const box = cn("ref-icon inline-block size-3.5 shrink-0 overflow-hidden", className);
  if (kind.names === "epic") {
    return (
      <span role="img" aria-label={word} title={word} className={cn(box, "ref-icon-tile rounded-[0.22em]", EPIC_FILL[kind.colour])}>
        <Layers aria-hidden className="m-[14%] block size-[72%]" />
      </span>
    );
  }
  return (
    <span role="img" aria-label={word} title={word} className={box}>
      <Glyph kind={kind} muted={muted} />
    </span>
  );
}

function Glyph({ kind, muted }: { kind: Exclude<RefKind, { names: "epic" }>; muted: boolean }) {
  const fill = "block size-full";
  switch (kind.names) {
    case "todo":
      // A click op wears MousePointerClick in the ask's teal (AFK-10219).
      if (kind.hold === "ask" && kind.clickOp) return <MousePointerClick aria-hidden className={cn(fill, muted ? "text-muted-foreground" : "text-kind-proof")} />;
      if (kind.hold === "ask") return <ListChecks aria-hidden className={cn(fill, muted ? "text-muted-foreground" : "text-kind-proof")} />;
      if (kind.hold === "trust") return <Scale aria-hidden className={cn(fill, muted ? "text-muted-foreground" : "text-pill-yellow")} />;
      if (kind.hold === "issue") {
        const Mark = kind.restricted ? Shield : Ticket;
        return <Mark aria-hidden className={cn(fill, muted ? "text-muted-foreground" : "text-info")} />;
      }
      if (kind.hold === "request") return <MessageCircleQuestion aria-hidden className={cn(fill, muted ? "text-muted-foreground" : "text-person-sky")} />;
      if (kind.milestone) return <Flag aria-hidden className={cn(fill, muted ? "text-muted-foreground" : "text-primary")} />;
      return <KindGlyph kind={kind.kind} muted={muted} className={fill} />;
    case "journey":
      return <Route aria-hidden className={cn(fill, "text-foreground")} />;
    case "exploration":
      return <Compass aria-hidden className={cn(fill, "text-foreground")} />;
    case "role":
    case "pass":
      return <UserRound aria-hidden className={cn(fill, "text-foreground")} />;
  }
}

/** What an icon says on hover and to a screen reader: "Defect", "Ask", "Security standard amendment", "Milestone", "Delivery lead". */
export function refKindWord(kind: RefKind): string {
  switch (kind.names) {
    case "todo": {
      // A hold or a milestone says itself alone (AFK-3404): neither wears a kind.
      if (kind.hold === "ask") return kind.clickOp ? "Click op" : "Ask";
      if (kind.hold === "trust") return trustWord(kind);
      if (kind.hold === "issue") return kind.restricted ? "Restricted issue with another team" : "Issue with another team";
      if (kind.hold === "request") return "Request to another team";
      if (kind.milestone) return "Milestone";
      const known = toTodoKind(kind.kind);
      return known ? capital(TODO_KIND_LABEL[known]) : "No kind yet";
    }
    case "epic":
      return "Epic";
    case "journey":
      return "Journey";
    case "exploration":
      return "Exploration";
    case "role":
      return ROLE_LABEL[kind.role];
    case "pass":
      return kind.pass === "architecture" ? "Codebase pass" : "UX pass";
  }
}

/** A trust todo names the document it amends, as its Inbox subject does (AFK-11181); "Amendment" where nothing says which. */
function trustWord({ amends, agreement }: { amends?: AmendedDocument; agreement?: true }): string {
  if (agreement) return AGREEMENT_SUBJECT;
  return amends ? AMENDMENT_SUBJECT[amends] : "Amendment";
}

function capital(word: string): string {
  return `${word[0].toUpperCase()}${word.slice(1)}`;
}
