"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, Link2, ListPlus, MoreHorizontal } from "lucide-react";
import type { EpicDrawer, ProductEpic } from "@/lib/domain/todos";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import AttachedDocs from "./AttachedDocs";
import AttachedDesigns from "./AttachedDesigns";
import FiledBy from "./FiledBy";
import { FilerMark, filerRef } from "./FilerMark";
import SpendLine from "./SpendLine";
import Markdown from "./Markdown";
import RefChip from "./RefChip";
import RefIcon from "./RefIcon";
import { EpicLabelEditor } from "./EpicPill";
import { YieldTable } from "./YieldTable";
import { useSteers } from "./SightProvider";
import { useStatusRefresh } from "./StatusProvider";
import { BlockPlaceButton, PlaceNeedsList, placeOffer } from "./PlaceButton";
import PlaceMenu from "./PlaceMenu";
import { useWrite } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import type { ItemSpot } from "@/lib/order";
import { relativeTime } from "./relative-time";
import { epicCountsLine, epicProgressParts } from "./epic-progress";
import EpicBar from "./EpicBar";
import { journeyWhen } from "@/lib/journey-steps";
import { hiddenLine } from "@/lib/hidden-line";
import type { TodoActions } from "./useTodoActions";
import TabTitle from "./TabTitle";
import { refTitle } from "@/lib/tab-title";
import { momentWords } from "@/lib/moment-words";
import { criteriaCount, sectionHref, type RefSection } from "@/lib/ref-sections";
import { formatUsd } from "@/lib/spend-format";
import { SummaryGroup, SummaryRow } from "./RefSummary";
import { useSpend, useSpendFailure } from "./SpendLine";
import { ReadFailed } from "./Loading";

/** An epic's parts as its own page lays them out (AFK-3453), as a todo's are (`TodoPageParts`). */
export interface EpicPageParts {
  actions: ReactNode;
  head: ReactNode;
  main: ReactNode;
  side: ReactNode;
  /** Its page below `lg` (AFK-3454), as a todo's is (`TodoPageParts`): the head with its progress, rows, and the sections they open. */
  phone: { head: ReactNode; rows: ReactNode; sections: Partial<Record<RefSection, ReactNode>> };
}

/** The epic's `⋯`, which holds only Copy link for now (AFK-228). */
function EpicMore({ epicRef, outlined }: { epicRef: string; outlined: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant={outlined ? "outline" : "ghost"}
            size="icon-sm"
            title="More"
            aria-label="More"
            className="text-muted-foreground data-popup-open:bg-muted"
          />
        }
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[min(15rem,var(--available-width))]">
        <DropdownMenuItem
          onClick={() =>
            navigator.clipboard?.writeText(
              `${window.location.origin}/todos/${encodeURIComponent(epicRef)}`,
            )
          }
        >
          <Link2 />
          Copy link
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * An epic selected in the Todos pane (AFK-208, ADR 0025), in the todo pane's
 * place and in its card.
 *
 * The head is the todo pane's (AFK-215, AFK-228): a header row of what the
 * epic is and what you can do — the epic's tile, its ref, and a `⋯` that
 * holds only Copy link for now — then its pill on a line of its own, whole,
 * which pressed edits the words. Title and body read, as a todo's do: a
 * session writes them with update_epic (TODO-73). The byline says who created it and when,
 * and names its home where that is another product; the progress line under
 * it says what it has come to.
 *
 * Then **Todos**, every member on whatever product as Activity's yield rows
 * draw an exploration's — struck when closed, with the shared Ready button
 * where the todo pane would offer one — and **Drawn by** (AFK-1318, ADR
 * 0089): each session that filed a member, with the plans it made, expanding
 * in place in `?doc=`, and the designs it made plans. An epic owns no
 * documents: its plans are its drawers'. Nothing here writes membership.
 *
 * An epic is a group, not a run (AFK-256, ADR 0029). The header's one filled
 * button readies its unready open members — `Ready N`, or `Ready N +M` where
 * M needs outside the epic come along, listed under the caret and refusing
 * the press where one takes a decision, as a row's Ready does. It is absent
 * once there is nothing to ready. The mark is each member's own: one filed
 * after the press is simply not Ready, and taking one off is its row's.
 */
export default function EpicPane({
  epic,
  here,
  actions,
  onChanged,
  placing = true,
  page,
}: {
  epic: ProductEpic;
  /** Offer Place on its members, all at once and each. Backlog is read only, so it passes false (AFK-1186). */
  placing?: boolean;
  /** The product whose pane this is — a member elsewhere names its product. */
  here: string;
  /** The board's acts, for a member's Start. */
  actions: TodoActions;
  /** The store moved — reload the page's detail, resolving once it has. */
  onChanged: () => unknown;
  /**
   * Draw it as its own page instead (AFK-3453): the acts for the page
   * header, the head and what it is made of for the main column, and its
   * progress, details and drawers for the side column.
   */
  page?: (parts: EpicPageParts) => ReactNode;
}) {
  const elsewhere = epic.productId !== here;
  // A Viewer of its home reads it (AFK-1267): no Place, and no edits to its
  // pill. Its words are a session's to write (update_epic, TODO-73). A member's Place is its own product's.
  const steers = useSteers(epic.productId);
  const progress = epicProgressParts(epic.progress);
  const refreshStatus = useStatusRefresh();
  const [readying, setReadying] = useState(false);
  // A refused Place reads under the row its menu sits in (AFK-11246), and the
  // members' Place says its refused step there too, as well as on the row.
  const { failure, saying } = usePressFailure();
  const [membersFailure, setMembersFailure] = useState<string | null>(null);
  // The server reads the members' closures once, into one plan (AFK-1773).
  const plan = epic.place;
  // Its open work on this product: what Place's menu places as the epic's item here (AFK-3594).
  const openHere = epic.todos.some((r) => r.todo.state === "open" && r.todo.productId === here);
  // Drawn only where the route's need is met here (AFK-2034).
  const sendPlace = useWrite("POST", `/api/products/${encodeURIComponent(here)}/place`, here);
  async function placeAt(at: ItemSpot) {
    if (!sendPlace) return;
    setReadying(true);
    try {
      await saying(`Could not place ${epic.ref}`, sendPlace({ body: { item: `epic:${epic.id}`, at } }));
      // Place pulses until the epic has been read back.
      await onChanged();
      refreshStatus();
    } finally {
      setReadying(false);
    }
  }
  async function readyMembers() {
    setReadying(true);
    try {
      const member = new Map(epic.todos.map((r) => [r.todo.ref, r.todo]));
      const steps = plan.steps.flatMap((s) => {
        const todo = member.get(s.ref);
        return todo ? [{ todo, with: s.with }] : [];
      });
      setMembersFailure(await actions.readyMany(steps, true));
      refreshStatus();
    } finally {
      setReadying(false);
    }
  }

  // What the epic is and what you can do about it (AFK-228): Place, and a
  // `⋯` that holds only Copy link for now. The pane's top row holds them,
  // and the page's header (AFK-3453).
  const acts = (
    <>
      {placing && steers && plan.count > 0 && plan.blockedBy.length > 0 ? (
        /* A need takes a decision first: the button says so, disabled, with what it would bring. */
        <BlockPlaceButton
          count={plan.count}
          pressing={readying}
          ready={{ on: false, offer: placeOffer(plan.extra, plan.blockedBy), onPress: () => void readyMembers() }}
        />
      ) : (
        placing &&
        steers &&
        sendPlace &&
        openHere && (
          /* Place's menu (AFK-3594): the epic as an item of this product's Plan. */
          <PlaceMenu
            productId={here}
            item={`epic:${epic.id}`}
            onPlace={placeAt}
            trigger={
              <Button
                size="sm"
                variant={plan.count > 0 ? "default" : "ghost"}
                className={`gap-1.5 ${plan.count > 0 ? "" : "bg-primary-soft text-primary hover:bg-primary-soft"}`}
                title="Place it in the Plan: at the top, after an item, at the end, or into a milestone"
              >
                <ListPlus className={readying ? "animate-pulse" : ""} />
                {plan.count > 0 ? `Place${plan.extra.length > 0 ? ` +${plan.extra.length}` : ""}` : "In your Plan"}
                <ChevronDown />
              </Button>
            }
          >
            {plan.count > 0 && plan.extra.length > 0 && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Comes with it</DropdownMenuLabel>
                  <PlaceNeedsList comes={placeOffer(plan.extra, []).comes} />
                </DropdownMenuGroup>
              </>
            )}
          </PlaceMenu>
        )
      )}
      <EpicMore epicRef={epic.ref} outlined={!!page} />
    </>
  );
  const refusals = <Refusals lines={[failure, membersFailure]} />;

  const pill = (
    <EpicLabelEditor
      productId={epic.productId}
      epicId={epic.id}
      refId={epic.ref}
      label={epic.label}
      colour={epic.colour}
      neighbours={epic.neighbours}
      productName={epic.productName}
      title={epic.title}
      onSaved={onChanged}
    />
  );

  /* What it has come to, on a line of its own (AFK-228), as a todo's
     schedule is: the done count leads, and in flight is the working
     session's mauve. */
  const progressLine = (
    <p className={`${page ? "mt-1" : "mt-0.5"} text-xs text-foreground`}>
      <span className="font-medium">{progress.done}</span>
      {progress.inFlight && (
        <>
          {" · "}
          <span className="text-primary">{progress.inFlight}</span>
        </>
      )}
    </p>
  );

  const body = epic.body ? (
    <Markdown>{epic.body}</Markdown>
  ) : (
    <p className="text-sm text-muted-foreground">No detail — the title is the whole thought.</p>
  );

  const acceptance = epic.acceptance && (
    <div className="mt-3 border-t border-border pt-2">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">
        Acceptance criteria
      </p>
      <div className="mt-1.5 text-sm">
        <Markdown>{epic.acceptance}</Markdown>
      </div>
    </div>
  );

  const todos = (
    <Section label="Todos" n={epic.todos.length + (epic.hiddenTodos ?? 0)}>
      {epic.todos.length === 0 && !epic.hiddenTodos ? (
        <p className="text-sm text-muted-foreground">No todos in it yet.</p>
      ) : (
        <>
          {epic.todos.length > 0 && (
            <YieldTable
              rows={epic.todos}
              showProduct={(row) => row.todo.productId !== here}
              actions={actions}
              placing={placing}
            />
          )}
          {/* Its members on products you can't see, as one count (AFK-1131). */}
          {!!epic.hiddenTodos && (
            <p className="mt-1 text-sm text-muted-foreground">{hiddenLine(epic.hiddenTodos, ["member", "members"])}</p>
          )}
        </>
      )}
    </Section>
  );

  const drawnBy = epic.drawnBy.length > 0 && (
    <Section label="Drawn by" n={epic.drawnBy.length}>
      <div className="flex flex-col gap-2">
        {epic.drawnBy.map((drawer, i) => (
          <Drawer key={drawer.sessionId || i} drawer={drawer} />
        ))}
      </div>
    </Section>
  );

  if (page) {
    // The pill, the title, and who created it and when.
    const headTop = (
      <>
        <div>{pill}</div>
        <h2 className="mt-2 wrap-anywhere text-xl font-medium">{epic.title}</h2>
        {/* As a todo's page says who filed it: who created it, by the
            prose pill, and when; or only when, where no session did. */}
        <p className="mt-1 text-xs text-muted-foreground first-letter:uppercase">
          {epic.createdBy ? (
            <span>
              <FiledBy creator="agent" filedBy={epic.createdBy} verb="created" /> ·
            </span>
          ) : (
            "Created"
          )}{" "}
          <span className="whitespace-nowrap" title={momentWords(epic.createdAt)}>
            {journeyWhen(epic.createdAt)}
          </span>
        </p>
      </>
    );
    return page({
      actions: <span className="flex items-center gap-1.5">{acts}</span>,
      // The head (AFK-3453, AFK-3411's design): the pill, the title, who
      // created it and when, and what it has come to.
      head: (
        <>
          {refusals}
          {headTop}
          {progressLine}
        </>
      ),
      phone: {
        // On a phone its progress leads, as its side column does at desk (AFK-3454).
        head: (
          <>
            {refusals}
            {headTop}
            <div className="mt-3">
              <EpicBar progress={epic.progress} />
            </div>
            <p className="mt-2 text-sm text-muted-foreground">{epicCountsLine(epic.progress)}</p>
          </>
        ),
        rows: (
          <>
            <SummaryGroup>
              <SummaryRow label="Description" href={sectionHref(epic.ref, "description")} preview={epic.body || "No detail — the title is the whole thought."} />
              {epic.acceptance && <SummaryRow label="Done when" href={sectionHref(epic.ref, "done-when")} value={criteriaCount(epic.acceptance)} />}
              <SummaryRow label="Todos" href={sectionHref(epic.ref, "todos")} value={epic.todos.length + (epic.hiddenTodos ?? 0)} />
            </SummaryGroup>
            <SummaryGroup>
              {epic.drawnBy.length > 0 && (
                <SummaryRow
                  label="Drawn by"
                  href={sectionHref(epic.ref, "drawn-by")}
                  value={epic.drawnBy.length === 1 && !epic.drawnBy[0].hidden ? <FilerMark session={epic.drawnBy[0]} /> : epic.drawnBy.length}
                />
              )}
              <EpicSpendRow epicId={epic.id} />
            </SummaryGroup>
          </>
        ),
        sections: {
          description: body,
          "done-when": acceptance,
          todos,
          "drawn-by": drawnBy,
        },
      },
      main: (
        <>
          <div className="mt-3 border-t border-border pt-3">{body}</div>
          {acceptance}
          {todos}
        </>
      ),
      side: (
        <>
          <section aria-label="Progress" className="mt-3 border-t border-border pt-2">
            <p className="text-2xs uppercase tracking-wide text-muted-foreground">Progress</p>
            <div className="mt-2">
              <EpicBar progress={epic.progress} />
            </div>
            <p className="mt-2 text-xs text-muted-foreground">{epicCountsLine(epic.progress)}</p>
          </section>
          <section aria-label="Details" className="mt-3 border-t border-border pt-2">
            <p className="text-2xs uppercase tracking-wide text-muted-foreground">Details</p>
            <dl className="mt-1.5 grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
              <dt className="text-muted-foreground">Home</dt>
              <dd className="min-w-0">{epic.productName || "a product that has gone"}</dd>
              <dt className="text-muted-foreground">Created</dt>
              <dd className="min-w-0" title={momentWords(epic.createdAt)}>
                {journeyWhen(epic.createdAt)}
              </dd>
              {/* What it has cost (AFK-318): its members' figures summed, and
                  any session at the epic's own altitude. */}
              <SpendLine endpoint={`/api/epics/${encodeURIComponent(epic.id)}/spend`} term />
            </dl>
          </section>
          {drawnBy}
        </>
      ),
    });
  }

  return (
    <div className="@container rounded-lg border border-border bg-card px-4 py-3 lg:max-h-[calc(100vh-8rem)] lg:overflow-y-auto">
      {/* An epic in a pane is selected in place, and leads the tab (AFK-867). */}
      <TabTitle selected={refTitle(epic.ref, epic.title)} />
      <div className="flex flex-wrap items-center gap-2">
        {/* What the epic is and what you can do about it, and nothing else,
            as the todo pane's row is (AFK-228): the epic's tile, as every ref
            to it wears it (AFK-1836), in the kind glyph's place, and the ref.
            The pane holds the epic, so the tile is drawn from what it knows
            rather than asked for. The pill has the next line, and who
            created it is the byline's. The row wraps rather than clip
            `Ready N +M` in a narrow pane. */}
        <span className="flex size-[18px] shrink-0 items-center justify-center">
          <RefIcon kind={{ names: "epic", colour: epic.colour, productId: epic.productId }} />
        </span>
        <RefChip refId={epic.ref} icon={false} />
        <span className="ml-auto flex shrink-0 items-center gap-1.5">{acts}</span>
      </div>
      {refusals}
      <div className="mt-1.5">{pill}</div>
      <p className="mt-1.5 wrap-anywhere text-base font-medium md:text-sm">{epic.title}</p>
      <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
        <FiledBy
          creator={epic.createdBy ? "agent" : null}
          filedBy={epic.createdBy ?? undefined}
          verb="created"
        />{" "}
        <span className="whitespace-nowrap" title={momentWords(epic.createdAt)}>
          {relativeTime(epic.createdAt)}
        </span>
        {elsewhere && (
          <>
            {" · "}
            <span className="whitespace-nowrap">
              on{" "}
              <Link
                href={`/todos/${encodeURIComponent(epic.ref)}`}
                title={`Home: ${epic.productName}'s Todos`}
                className="hover:text-primary"
              >
                {epic.productName || "a product that has gone"}
              </Link>
            </span>
          </>
        )}
      </p>
      {progressLine}
      {/* What it has cost (AFK-318): its members' figures summed, and any
          session at the epic's own altitude. */}
      <SpendLine endpoint={`/api/epics/${encodeURIComponent(epic.id)}/spend`} />
      <div className="mt-2 border-t border-border pt-2">{body}</div>
      {acceptance}
      {todos}
      {drawnBy}
    </div>
  );
}

/**
 * The epic's refused Place lines, each under the row its press sits in, so a
 * sentence wraps in the column rather than widen a row that can't (AFK-11246).
 */
function Refusals({ lines }: { lines: (string | null)[] }) {
  return lines.map((line, i) => <PressRefusal key={i} line={line} className="mt-1" />);
}

/**
 * One session that filed a member (AFK-1318), named as a byline names a
 * filer — its ref, its name, a link into it — with its plans and its designs
 * beneath, as a todo's attachments and designs list. A session that made
 * neither is still named: who drew the work is the point.
 */
function Drawer({ drawer }: { drawer: EpicDrawer }) {
  if (drawer.hidden) {
    return <p className="text-sm text-muted-foreground">A session on a product you can&apos;t see</p>;
  }
  const ref = filerRef(drawer);
  const said = ref ? `${ref} · ${drawer.title}` : drawer.title;
  const name = (
    <>
      <FilerMark session={drawer} />
      <span className="min-w-0 truncate">{drawer.title}</span>
    </>
  );
  return (
    <div className="flex flex-col gap-1">
      {drawer.href ? (
        <Link
          href={drawer.href}
          title={`${said} — click to open`}
          className="flex min-w-0 items-center gap-1.5 text-sm hover:text-primary max-lg:min-h-11 lg:items-baseline"
        >
          {name}
        </Link>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5 text-sm max-lg:min-h-11 lg:items-baseline" title={said}>
          {name}
        </span>
      )}
      {drawer.plans.length > 0 && <AttachedDocs docs={drawer.plans} />}
      {drawer.designs.length > 0 && <AttachedDesigns designs={drawer.designs} />}
    </div>
  );
}

/** One of the pane's foot sections, on its own rule, with its count. */
function Section({
  label,
  n,
  children,
}: {
  label: string;
  n: number;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-3 border-t border-border pt-2">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">
        {label} <span>{n}</span>
      </p>
      <div className="mt-1.5">{children}</div>
    </div>
  );
}

/** Its Spend row on a phone (AFK-3454): a fact, which opens nothing. Nothing where nothing is spent, and the shared line where its read failed. */
function EpicSpendRow({ epicId }: { epicId: string }) {
  const endpoint = `/api/epics/${encodeURIComponent(epicId)}/spend`;
  const spend = useSpend(endpoint);
  const failure = useSpendFailure(endpoint);
  // A first read that failed says so where the row goes, never as nothing spent (AFK-9161).
  if (failure !== null)
    return (
      <li className="px-3.5 py-2.5">
        <ReadFailed failure={failure} name="The spend" />
      </li>
    );
  if (!spend) return null;
  return <SummaryRow label="Spend" value={<span className="font-mono">{formatUsd(spend.figure.costUsd)}</span>} />;
}
