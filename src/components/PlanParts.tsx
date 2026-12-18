"use client";

import { createContext, Fragment, useContext, useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { Flag, Route } from "lucide-react";
import EpicBar from "./EpicBar";
import EpicPill from "./EpicPill";
import RefPreview from "./RefPreview";
import { ChipIcon, INLINE_ICON } from "./RefChip";
import { useRefPrefixes } from "./RefPrefixProvider";
import { ACTIVITY_WORD } from "./activity-words";
import { SizeChip } from "./SizeChip";
import { useStatusFailure } from "./useStatusFailure";
import Loading from "./Loading";
import ReadingWords, { useReadAgainAt } from "./ReadingWords";
import { refHref } from "@/lib/refs";
import { aheadWords } from "@/lib/moment-words";
import { isPlanWaiting, PLAN_SAYS_READING, roomQueuedWords, todoStateWords, type FoldedPlanPayload, type PlanLead, type PlanRow, type PlanTodo, type PlanTodoState, type PlanWaiting, type RoomRead } from "@/lib/plan-rows";
import { hiddenLine } from "@/lib/hidden-line";
import { useDetail } from "@/lib/client-data";
import type { RowCounts } from "@/lib/order";

/*
 * The pieces of a Plan row that Activity's Up next region draws too
 * (AFK-3593): an item's mark, its todos by status, a todo's state words and
 * the refs they link. One module, so the two surfaces say the same.
 */


/** Where a todo's link goes. */
export function todoHref(ref: string): string {
  return `/todos/${encodeURIComponent(ref)}`;
}

/**
 * An unfolded todo's size and state, across Todos and Done by: the size's
 * chip before the state words (AFK-3406, AFK-3582), the refs linked, and the
 * rest's line on hover.
 */
export function TodoState({ todo, now, size = true, wrap = false }: {
  todo: PlanTodo;
  now: string;
  /**
   * Its words wrap rather than truncate, each ref kept whole: everywhere but
   * Plan's desk rows, which stay one line (AFK-4280).
   */
  wrap?: boolean;
  /**
   * Its size's chip, on Plan's unfolded rows at the desk alone: the UX
   * standard's size rule keeps it off the todos beside a selected Up next
   * card and off upkeep's todos unfolded on a phone (AFK-3593).
   */
  size?: boolean;
}) {
  const s = todo.state;
  const tone = stateTone(s);
  // A room-held start's words run long with a cell's name, so its whole words go on hover too (AFK-6585).
  const room = useContext(PlanRoom);
  const line = "line" in s ? (s.line ?? undefined) : s.kind === "queued" && room ? (roomQueuedWords(todo.ref, room) ?? undefined) : undefined;
  return (
    <span
      data-state={s.kind}
      title={line}
      className={`flex min-w-0 items-center gap-2 text-xs lg:col-span-2 ${tone}`}
    >
      {size && todo.size && <SizeChip size={todo.size} />}
      <span className={wrap ? "min-w-0" : "min-w-0 truncate"}>
        <StateWords todo={todo} now={now} />
      </span>
    </span>
  );
}

/**
 * The refs a needs line names, and how many it counts after them (AFK-4280):
 * both where it needs two and both are seen, else the first and the rest as a
 * count, which follows a word so the link it may be stays inline. Where none
 * is seen it names none, and the line says `hiddenLine` of them all.
 */
export function needsNamed(s: { refs: string[]; more: number }): { refs: string[]; rest: number } {
  if (s.refs.length === 0) return { refs: [], rest: 0 };
  if (s.refs.length === 2 && s.more === 0) return { refs: s.refs, rest: 0 };
  return { refs: s.refs.slice(0, 1), rest: s.refs.length - 1 + s.more };
}

/**
 * A needs line's words, the same on every surface (AFK-4280): *Needs A*,
 * *Needs A and B*, *Needs A and 3 more*, or *Needs 3 items on products you
 * can't see*. Each ref stays whole where the line wraps; `drawRef` and `drawRest`
 * draw the refs and the count as their surface does.
 */
export function NeedsWords({ state, drawRef, drawRest }: {
  state: { refs: string[]; more: number };
  drawRef: (refId: string) => ReactNode;
  drawRest: (n: number) => ReactNode;
}) {
  const n = needsNamed(state);
  if (n.refs.length === 0) return <>Needs {hiddenLine(state.more)}</>;
  return (
    <>
      Needs
      {n.refs.map((r, i) => (
        <Fragment key={r}>
          {i > 0 ? " and " : " "}
          {drawRef(r)}
        </Fragment>
      ))}
      {n.rest > 0 && <> and {drawRest(n.rest)}</>}
    </>
  );
}

/**
 * The product's next start held for room in its cell (AFK-6585), as Plan
 * and Up next read it off the chrome's status: a queued todo under it says
 * so in place of the schedule's start time, which counts no room queue.
 * Undefined until the status first answers (AFK-4708): a queued todo then
 * says Loading…, since its start may yet be room's.
 */
export const PlanRoom = createContext<RoomRead>(null);

/** A todo's state words with the refs they name linked: what an unfolded row says, and a Waiting row's lead (AFK-4029). */
function StateWords({ todo, now }: { todo: PlanTodo; now: string }) {
  const s = todo.state;
  const room = useContext(PlanRoom);
  const statusFailure = useStatusFailure();
  if (s.kind === "queued" && room === undefined) return <Loading inline failure={statusFailure} name="afk's status" className="text-xs" />;
  const words = (s.kind === "queued" && room ? roomQueuedWords(todo.ref, room) : null) ?? todoStateWords(s, now);
  return s.kind === "waits_on" ? (
    <>
      {words}{" "}
      {s.hidden ? (
        s.ref
      ) : (
        <span className="relative z-[2] whitespace-nowrap">
          <RefLink refId={s.ref} />
        </span>
      )}
    </>
  ) : s.kind === "needs" ? (
    <NeedsWords
      state={s}
      drawRef={(r) => (
        <span className="relative z-[2] whitespace-nowrap">
          <RefLink refId={r} />
        </span>
      )}
      drawRest={(n) => (
        <Link href={todoHref(todo.ref)} className="relative z-[2] whitespace-nowrap underline decoration-dotted underline-offset-2 hover:text-foreground">
          {n} more
        </Link>
      )}
    />
  ) : (
    <>{words}</>
  );
}

/**
 * What a Waiting row's Todos lead with (AFK-4029, design a65a906f v2):
 * "Needs", the outside todo that starts soonest and +N for the rest, or the
 * state words of its todo that would start first.
 */
export function RowLead({ lead, now }: { lead: PlanLead; now: string }) {
  if (lead.kind === "state") return <span data-lead="state"><StateWords todo={lead.todo} now={now} /></span>;
  if (lead.team) return <TeamLead lead={lead} />;
  return (
    <span data-lead="needs">
      Needs
      {lead.ref && (
        <>
          {" "}
          <RefLink refId={lead.ref} />
        </>
      )}
      {lead.more > 0 && ` ${lead.ref ? "+" : ""}${lead.ref ? lead.more : hiddenLine(lead.more)}`}
    </span>
  );
}

/**
 * A Waiting row's lead where its soonest need is a request (AFK-14299):
 * "Waits on Payments platform · raised 12 days ago", amber past a stall
 * figure, and how many more it needs, on the desk and on a phone alike.
 */
export function TeamLead({ lead }: { lead: Extract<PlanLead, { kind: "needs" }> }) {
  const { words, stalled } = lead.team!;
  return (
    <span data-lead="team" className={stalled ? "text-warning" : ""}>
      {words.charAt(0).toUpperCase()}
      {words.slice(1)}
      {lead.more > 0 && ` +${lead.more}`}
    </span>
  );
}

/**
 * An unfolded todo's state's colour: a Do working in the brand's, one
 * waiting on you, or on another team past a stall figure (AFK-14299), in
 * amber, a Do's word in its own, anything else muted.
 */
function stateTone(s: PlanTodoState): string {
  if (s.kind === "working") return "text-primary";
  if (s.kind === "you") return "text-warning";
  if (s.kind === "team" && s.stalled) return "text-warning";
  return s.kind === "activity" ? ACTIVITY_WORD[s.word].className : "text-muted-foreground";
}

/**
 * A ref on the Roadmap: the link, with its hover card, led by the icon for
 * what it names (AFK-1838). Inline, so it truncates with the line it is in;
 * the icon is sized to the line's text and dropped for a ref on a product the
 * reader can't see, which stays plain as before. Only the ref is underlined.
 * `icon` is off where the row already wears the same epic's pill.
 */
export function RefLink({ refId, icon = true, className = "" }: { refId: string; icon?: boolean; className?: string }) {
  const prefixes = useRefPrefixes();
  const href = refHref(refId, prefixes) ?? `/todos/${encodeURIComponent(refId)}`;
  return (
    <RefPreview href={href} todoRef={refId} className={`font-mono hover:text-foreground ${className}`}>
      {icon && <ChipIcon refId={refId} className={INLINE_ICON} />}
      <span className="underline decoration-dotted underline-offset-2">{refId}</span>
    </RefPreview>
  );
}

/**
 * An item's mark (AFK-3592), as drawn: a milestone's Flag and a journey's
 * Route, each with its ref; an epic's pill; a person's lone todo, its kind's
 * mark and its ref. A phone's row shows the mark alone, as drawn.
 */
export function ItemMarker({ row, withRef = true }: { row: Omit<PlanRow, "todos">; withRef?: boolean }) {
  if (row.epic) return <EpicPill refId={row.epic.ref} label={row.epic.label} colour={row.epic.colour} title={row.epic.title} />;
  const Mark = row.kind === "milestone" ? Flag : row.kind === "journey" ? Route : null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {Mark ? (
        <Mark role="img" aria-label={row.kind === "milestone" ? "Milestone" : "Journey"} className="size-3.5 shrink-0 text-primary" />
      ) : (
        row.ref && <ChipIcon refId={row.ref} className="size-3.5 shrink-0" />
      )}
      {withRef && row.ref && <span className="font-mono text-2xs text-muted-foreground">{row.ref}</span>}
    </span>
  );
}

/**
 * An item's todos by status (AFK-3591's decided 3, AFK-3592): done, running,
 * ready, waiting, and proofs apart, each figure with its word, a status with
 * none left out. Running is the primary's colour, ready the foreground's,
 * proofs their kind's.
 */
export function StatusLine({ status }: { status: RowCounts }) {
  const parts: { n: number; word: string; className: string }[] = [
    { n: status.done, word: "done", className: "" },
    { n: status.running, word: "running", className: "text-primary" },
    { n: status.ready, word: "ready", className: "text-foreground" },
    { n: status.waiting, word: "waiting", className: "" },
    { n: status.proof, word: status.proof === 1 ? "proof" : "proofs", className: "text-kind-proof" },
  ].filter((p) => p.n > 0);
  return (
    <span data-status className="text-muted-foreground">
      {parts.map((p, i) => (
        <Fragment key={p.word}>
          {i > 0 && " · "}
          <span className={p.className}>
            {p.n} {p.word}
          </span>
        </Fragment>
      ))}
    </span>
  );
}

/**
 * An item's todos as the bar the epic page draws (AFK-6133, design 2bcd6571
 * v2): done green, under way mauve, not started grey, then "N of M". A proof
 * counts by its state, as any todo does, so one on Activity is under way.
 */
export function barOf(status: RowCounts): { done: number; underWay: number; open: number; total: number } {
  const open = status.proof + status.running + status.ready + status.waiting;
  return { done: status.done, underWay: status.running + status.proofRunning, open, total: status.done + open };
}

export function TodosBar({ status, className = "w-20" }: { status: RowCounts; className?: string }) {
  const bar = barOf(status);
  return (
    <span data-bar-todos className="flex min-w-0 items-center gap-2 whitespace-nowrap">
      <span className={`shrink-0 ${className}`}>
        <EpicBar progress={{ members: bar.total, open: bar.open, done: bar.done, inFlight: bar.underWay }} />
      </span>
      <span className="tabular-nums">
        {bar.done} of {bar.total}
      </span>
    </span>
  );
}

/** What an unfolded row's todos are read at (AFK-4525): the product, the tried pace or null, and the reading's instant. */
export interface RowsReading {
  productId: string;
  pace: number | null;
  at: string;
}

/**
 * Every unfolded row's fetch of its todos, while it is mounted (AFK-5854):
 * a press on one of Plan's todos waits for each to read Plan again before
 * its word goes. Null where nothing waits on them, as on Up next.
 */
export const RowRereads = createContext<Set<() => Promise<void>> | null>(null);

/**
 * Plan's folded payload for a product at its own pace (AFK-8781), as Plan's
 * page and an Up next region read it, asking with `PLAN_SAYS_READING`: with
 * nothing kept, as after a boot, `waiting` says the plan is still being read,
 * which the server's nudge ends, or that its cold read failed, when the page
 * asks again once afk reads it again. `plan` is null meanwhile.
 */
export function usePlanAnswer(productId: string) {
  // Moves and `?fresh` go to `url`; only the read asks to be told it waits.
  const url = `/api/products/${encodeURIComponent(productId)}/plan?rows=folded`;
  const readUrl = `${url}&${PLAN_SAYS_READING}`;
  const { data: answer, setData, refresh, failure } = useDetail<FoldedPlanPayload | PlanWaiting>(readUrl);
  const waiting = answer && isPlanWaiting(answer) ? answer : null;
  const plan = answer && !isPlanWaiting(answer) ? answer : null;
  useReadAgainAt(waiting && "unread" in waiting ? waiting.retryAt : null, refresh);
  return { url, readUrl, plan, waiting, setData, refresh, failure };
}

/** What a region reading Plan says while it waits (`PlanWaiting`), naming what it waits for as `what`. */
export function PlanWaitingWords({ waiting, what, className }: { waiting: PlanWaiting; what: string; className?: string }) {
  return (
    <ReadingWords className={className}>
      {"unread" in waiting
        ? `${what} couldn't be read. afk reads it again at ${aheadWords(waiting.retryAt)}, and it shows here once it's in.`
        : `${what} is still being read. It shows here once it's in.`}
    </ReadingWords>
  );
}

/**
 * An unfolded row's open todos (AFK-4525), from its own GET at the pace its
 * bars are drawn at, fetched again whenever the reading above it moves, so
 * its list and its row's figures come from one reading but for one fetch.
 * `todos` is null until they come, and `failure` says why while a first read
 * has failed (AFK-4652).
 */
export function useRowTodos(reading: RowsReading, row: string): { todos: PlanTodo[] | null; failure: string | null } {
  const pace = reading.pace !== null ? `&pace=${reading.pace}` : "";
  const { data, failure, refresh } = useDetail<{ todos: PlanTodo[] }>(
    `/api/products/${encodeURIComponent(reading.productId)}/plan/todos?row=${encodeURIComponent(row)}${pace}`,
  );
  const at = useRef(reading.at);
  useEffect(() => {
    if (at.current === reading.at) return;
    at.current = reading.at;
    void refresh();
  }, [reading.at, refresh]);
  const rereads = useContext(RowRereads);
  useEffect(() => {
    if (!rereads) return;
    rereads.add(refresh);
    return () => void rereads.delete(refresh);
  }, [rereads, refresh]);
  return { todos: data?.todos ?? null, failure };
}
