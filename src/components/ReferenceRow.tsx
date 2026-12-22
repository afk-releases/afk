"use client";

import { useState, type MouseEvent } from "react";
import Link from "next/link";
import {
  ArrowUpRight,
  ChevronDown,
  FileText,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Layers,
  ListTodo,
  MessageSquare,
  Rocket,
  X,
} from "lucide-react";
import { referenceGapLines, type ReferenceGap, type ReferenceKind, type ReferenceRow } from "@/lib/domain/references";
import { Button } from "@/components/ui/button";
import { formatUsd } from "@/lib/spend-format";
import { relativeTime } from "./relative-time";
import RefIcon from "./RefIcon";
import { journeyWhen } from "@/lib/journey-steps";
import { useRefKind } from "./RefKindsProvider";

/**
 * The shape everything at the foot of the todo pane is drawn in: a titled
 * section of `[icon] [token] [title] [meta]` rows.
 *
 * One row and five call sites (AFK-189) — Epic from `TodoDetail.tsx`
 * (AFK-215), Needs and Needed by from `TodoNeeds.tsx`, Mentioned in and Work
 * from `TodoReferences.tsx`. It lives
 * in a module of its own because two of those come off the board's store and
 * two off an endpoint, so neither owner can hold the row without the other
 * importing from a module that also fetches.
 *
 * Nothing here knows what a section means. A caller hands it rows and a
 * label; the row derives everything presentational from the semantics on
 * `ReferenceRow` and invents nothing of its own.
 */

/** Five rows a section before the expander — a glance, not a list. */
const PREVIEW = 5;

/**
 * One section: a peer of the attachments above it, on the same rule and with
 * the same heading type. Absent when it is empty, on its own terms — one
 * without the other is the ordinary case, not a degraded one.
 *
 * The heading is the label and its count, the count at 70% as a filter chip
 * carries its own. No gloss after an em dash: "attachment" needs one because
 * it does not say what is attached, and these say what they are.
 */
export function Section({
  label,
  rows,
  action,
  onOpen,
  counted = true,
  scanning = false,
  gaps = [],
  fold,
}: {
  label: string;
  rows: ReferenceRow[];
  /**
   * A press on a row, before its link goes — where the surface can open the
   * thing in place, it calls `preventDefault` (the Epic row, AFK-215).
   */
  onOpen?: (row: ReferenceRow, e: MouseEvent) => void;
  /** The count after the label. Off for a section that holds one row by nature — Epic. */
  counted?: boolean;
  /** The trailing control a row of this section carries, if any — by row id. */
  action?: (row: ReferenceRow) => RowAction | undefined;
  /** The product has no index yet — the last row says so while it builds. */
  scanning?: boolean;
  gaps?: ReferenceGap[];
  /**
   * The rows folded behind *Show N done* (AFK-3452): a milestone's done
   * needs. Every other row shows, however many; without it the first few
   * show and the rest are behind *Show N more*.
   */
  fold?: (row: ReferenceRow) => boolean;
}) {
  // Local state, not `?` state: how much of a list you are looking at is a
  // glance, not a place you would send someone to.
  const [expanded, setExpanded] = useState(false);
  const notes = referenceGapLines(gaps);
  // Absent only when there is genuinely nothing to say. Gaps count as
  // something to say: a product whose repos are all uncloned would otherwise
  // look identical to a todo nothing points at, and "could not look" is not
  // the same answer as "nothing here".
  if (rows.length === 0 && !scanning && notes.length === 0) return null;
  const folded = fold ? rows.filter(fold).length : 0;
  const shown = expanded ? rows : fold ? rows.filter((r) => !fold(r)) : rows.slice(0, PREVIEW);
  const hidden = rows.length - shown.length;
  const more = fold ? "done" : "more";

  return (
    <div className="mt-3 border-t border-border pt-2">
      <p className="flex items-baseline gap-1.5 text-2xs uppercase tracking-wide text-muted-foreground">
        {label}
        {counted && <span>{rows.reduce((n, r) => n + (r.hidden ?? 1), 0)}</span>}
      </p>
      <div className="mt-1.5 flex flex-col gap-0.5">
        {shown.map((row) => (
          <Row
            key={row.id}
            row={row}
            action={action?.(row)}
            onOpen={onOpen && ((e) => onOpen(row, e))}
          />
        ))}
        {hidden > 0 && (
          <button
            onClick={() => setExpanded(true)}
            className="flex min-h-11 items-center gap-2 rounded-md px-1.5 text-left hover:bg-primary-soft lg:min-h-7"
          >
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="text-2xs text-muted-foreground">
              Show {hidden} {more}
            </span>
          </button>
        )}
        {expanded && (fold ? folded > 0 : rows.length > PREVIEW) && (
          <button
            onClick={() => setExpanded(false)}
            className="flex min-h-11 items-center gap-2 rounded-md px-1.5 text-left hover:bg-primary-soft lg:min-h-7"
          >
            <ChevronDown className="size-3.5 shrink-0 rotate-180 text-muted-foreground" />
            <span className="text-2xs text-muted-foreground">Show fewer</span>
          </button>
        )}
        {scanning && (
          /* The last row of Work while the product's scan builds its index.
             It simply goes away when the scan settles — finding nothing is
             not a message — and the count above climbs as rows land. */
          <div className="flex min-h-11 items-center gap-2 px-1.5 lg:min-h-7">
            <span className="ml-1 inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-muted-foreground" />
            <span className="text-2xs text-muted-foreground">
              Checking commits and pull requests…
            </span>
          </div>
        )}
        {notes.map((note) => (
          /* Only what genuinely could not be looked at. A repo with a
             checkout and no remote still contributed its commits above; only
             its pull requests are missing, and only they are named here. */
          <p key={note} className="px-1.5 pt-1 text-3xs leading-relaxed text-muted-foreground">
            {note}
          </p>
        ))}
      </div>
    </div>
  );
}

/**
 * The kind → icon map, here and nowhere else. The icon is the only thing on
 * the row that says what it is, now that the heading says something else.
 *
 * A need draws `todo` like any other todo: its section heading — Needs,
 * Needed by — is what says the direction, which is the same division of
 * labour, and a todo drawing two different icons in one foot would not be.
 */
const ICONS: Record<ReferenceKind, typeof ListTodo> = {
  todo: ListTodo,
  epic: Layers,
  doc: FileText,
  session: MessageSquare,
  commit: GitCommitHorizontal,
  pull_request: GitPullRequest,
  delivery: Rocket,
  landing: GitMerge,
};

/**
 * A todo's or an epic's row leads with the icon for what its ref names
 * (AFK-1838, epic AFK-1834), in place of the generic `ListTodo` or `Layers`:
 * its kind, its hold, or the epic's tile. Its slot is kept, empty, while the
 * page asks, so the row doesn't shift; a ref that names nothing the reader
 * can see falls back to the generic icon, so the column stays aligned. A
 * session's row keeps `MessageSquare`: its token is the session's mode, not a
 * ref, since every session listed is this todo's own. A document's, a
 * commit's, a pull request's and a delivery's keep theirs.
 *
 * A named row's icon rides its ref's text, as `.ref-icon-inline` places it,
 * so it sits on the ref's capitals at every pixel ratio (AFK-2534): centred
 * in the row, and lifted by the design's 0.06em, it sat 1px high.
 */
function named(row: ReferenceRow): boolean {
  return (row.kind === "todo" || row.kind === "epic") && row.token !== "" && !row.hidden;
}

function RowIcon({ row, className }: { row: ReferenceRow; className: string }) {
  const Icon = ICONS[row.kind];
  return <Icon className={`size-3.5 shrink-0 text-muted-foreground ${className}`} />;
}

function NamedIcon({ row }: { row: ReferenceRow }) {
  const kind = useRefKind(row.token);
  const box = "ref-icon-inline mr-2 [--ref-icon-size:14px]";
  if (kind === undefined) return <span aria-hidden className={box} />;
  if (kind) return <RefIcon kind={kind} className={box} />;
  const Icon = ICONS[row.kind];
  return <Icon className={`${box} text-muted-foreground`} />;
}

/**
 * The meta word is the only coloured thing on any row: a pull request's
 * state, and a need that closed as won't do.
 */
const PR_STATE_COLOUR = {
  merged: "text-primary",
  open: "text-success",
  closed: "text-destructive",
  draft: "text-muted-foreground",
} as const;

/** A landing's state word in its colour, as Activity's card draws it (AFK-4952). */
const LANDING_STATE_COLOUR = {
  landed: "text-success",
  conflict: "text-destructive",
  failed: "text-destructive",
  running: "text-primary",
  queued: "text-muted-foreground",
  // A landing through a pull request (AFK-10411): open there, or merged there unchecked.
  "open on GitHub": "text-info",
  "merged on GitHub": "text-warning",
} as const;

/** The one destructive control a row can carry: cutting a need (AFK-189). */
export interface RowAction {
  /** Its title and its aria-label — `Cut the need on AFK-7`. */
  label: string;
  onClick: () => void;
}

const SHAPE =
  "block rounded-md px-1.5 py-1 min-h-11 lg:flex lg:items-center lg:gap-2 lg:py-0 lg:min-h-7";
/**
 * The same row kept on two lines at every width. A session row that carries
 * its cost (AFK-318) is one column wider than the pane is: at 184px, the
 * pane's width beside two other columns on the Todos tab, one line left the
 * title nothing and pushed the time out of the card. The cost rides the
 * second line, at the title's end.
 */
const STACKED = "block rounded-md px-1.5 py-1 min-h-11";
const HOVER = "hover:bg-primary-soft";

/**
 * Whether a row keeps two lines at every width: a landing's, as a costed
 * session's does, as the todo page's board draws it, and a request's, whose
 * position with its team runs too long to share a line with its title
 * (AFK-14299).
 */
function stacks(row: ReferenceRow): boolean {
  if (row.spendUsd !== undefined || row.kind === "landing") return true;
  return row.stacked === true;
}

/**
 * How a row's meta fits beside its token: whole on a row of one line, and on
 * a stacked row wrapping at its spaces, right-aligned, beside the whole
 * token, rather than running under the row's action (AFK-14739).
 */
function metaFit(stacked: boolean): string {
  return stacked ? "min-w-0 text-right" : "shrink-0 whitespace-nowrap";
}

/**
 * One row: `[icon] [token] [title] [meta]`, the whole of it the link.
 *
 * One line at `lg` and up. Below it, two — icon, token, arrow and meta on the
 * first, title on the second, indented to hang under the token — which is the
 * shape SessionRow already takes at that width, and `min-h-11` is what
 * carries the 44pt floor.
 *
 * The token is deliberately not a `RefChip`: it is only sometimes a ref, and
 * as often a short sha, a `#212` or a session mode.
 *
 * An `action` rides the row as a **sibling** of the link — a button inside an
 * anchor is not markup — with the wrapper taking the hover, so the row still
 * reads as one thing. It is always drawn, never revealed on hover: below `lg`
 * there is no hover to reveal it with, and a destructive control that
 * materialises under a moving pointer is worse than a quiet one always there.
 */
function Row({
  row,
  action,
  onOpen,
}: {
  row: ReferenceRow;
  action?: RowAction;
  onOpen?: (e: MouseEvent) => void;
}) {
  // A closed todo takes the master row's own treatment: struck through and
  // muted, icon included, by colour rather than opacity (AFK-2085).
  const dim = row.closed ? "text-muted-foreground" : "";
  const struck = row.closed ? "line-through" : "";
  const meta = row.prState ?? row.landingState ?? (row.at ? relativeTime(row.at) : row.meta);
  const metaColour = row.prState
    ? PR_STATE_COLOUR[row.prState]
    : row.landingState
      ? LANDING_STATE_COLOUR[row.landingState]
      : row.abandoned
        ? "text-warning"
        : "text-muted-foreground";
  // A landing's line ends with its moment, worded here in the reader's zone (AFK-4952).
  const title =
    row.kind === "landing" && row.at ? `${row.title} · ${row.momentWord ? `${row.momentWord} ` : ""}${journeyWhen(row.at)}` : row.title;

  const stacked = stacks(row);
  const shape = stacked ? STACKED : SHAPE;
  const inner = (
    <>
      {/* Line one at every width; the whole row at `lg`, unless stacked. */}
      <span className={`flex items-center gap-2 ${stacked ? "" : "lg:contents"}`}>
        {!named(row) && <RowIcon row={row} className={dim} />}
        {row.token && (
          <span
            className={`shrink-0 whitespace-nowrap font-mono text-2xs text-muted-foreground ${dim} ${stacked ? "flex-1" : "max-lg:flex-1"}`}
          >
            {named(row) && <NamedIcon row={row} />}
            {row.token}
          </span>
        )}
        {!row.token && <span className={`flex-1 ${stacked ? "" : "lg:hidden"}`} />}
        <span
          className={`min-w-0 flex-1 truncate text-sm ${stacked ? "hidden" : "max-lg:hidden"} ${dim} ${struck}`}
        >
          {title}
        </span>
        {row.external && <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" />}
        {meta && (
          <span className={`text-3xs ${metaFit(stacked)} ${metaColour}`}>{meta}</span>
        )}
        {row.live && (
          <span className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-primary" />
        )}
      </span>
      {/* Line two below `lg`, hanging under the token — and at every width for
          a row that carries its cost, which then sits at this line's end. */}
      <span
        className={`mt-0.5 flex items-baseline gap-2 pl-[22px] text-sm ${stacked ? "" : "lg:hidden"}`}
      >
        <span className={`min-w-0 flex-1 truncate ${dim} ${struck}`}>{title}</span>
        {row.spendUsd !== undefined && (
          <span className="shrink-0 whitespace-nowrap font-mono text-3xs text-muted-foreground">
            {formatUsd(row.spendUsd)}
          </span>
        )}
      </span>
    </>
  );

  if (!row.href) {
    // A commit in a repo with no remote: there is genuinely nowhere to send
    // you, so the row says so rather than looking clickable and doing nothing.
    // Or the count of work you can't see (AFK-1131), which names none of it.
    return (
      <span
        className={`${shape} ${HOVER} text-muted-foreground`}
        title={row.hidden ? "Work on a product you hold no role on" : `No remote on ${row.repo} — nothing to open`}
      >
        {inner}
      </span>
    );
  }

  const link = row.external ? (
    <a
      href={row.href}
      target="_blank"
      rel="noreferrer"
      className={action ? `${shape} min-w-0 flex-1` : `${shape} ${HOVER}`}
    >
      {inner}
    </a>
  ) : (
    // Rendered verbatim, never assembled here: a link to a thing is spelled
    // once, by whoever owns it (TODO-104).
    <Link
      href={row.href}
      onClick={onOpen}
      className={action ? `${shape} min-w-0 flex-1` : `${shape} ${HOVER}`}
    >
      {inner}
    </Link>
  );

  if (!action) return link;

  return (
    <div className={`flex items-center rounded-md ${HOVER}`}>
      {link}
      {/* 44pt below `lg` and small above it, which is the row's own shape —
          the answer TODO-69 deferred when it left ref chips alone, now that
          the thing it sits on is a row rather than an 11px line. */}
      <Button
        variant="ghost"
        size="icon-xs"
        onClick={action.onClick}
        title={action.label}
        aria-label={action.label}
        className="shrink-0 text-muted-foreground"
      >
        <X />
      </Button>
    </div>
  );
}
