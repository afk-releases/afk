"use client";

import { useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import type { TodoSessionMode } from "@/lib/domain/sessions";
import type { Todo, ListedTodo, TodoKind, TodoNeed, TodoOutcome } from "@/lib/domain/todos";
import { sayNeeds } from "@/lib/needs";
import { isIced } from "@/lib/icebox";
import { addDays, dayKey } from "@/lib/board-calendar";
import { formatDay, isScheduled, surfacesOnProblem, untilDay } from "@/lib/scheduled";
import type { StartOptions } from "./useTodoActions";
import { TODO_MODE_BUTTONS } from "./todo-modes";
import { FRESH_DO_LABEL, freshDoTitle } from "@/lib/revive-words";
import { useTodoPress } from "./todo-press";
import { ASK_REASONS, type AskReasonKind } from "./ask-reasons";
import { AskReasonForm } from "./AskReasonForm";
import { isClickOp } from "@/lib/click-op";
import { isSentBack } from "@/lib/holds";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent } from "@/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuInfo,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ContextMenuInfo, ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";

/**
 * The parts an item list is drawn with (AFK-225): the `⋯`'s dropdown, or a
 * right-click's context menu (a Roadmap todo's, AFK-1510). Base UI's one menu
 * underneath, so a list written once renders under either.
 */
export interface MenuParts {
  Item: React.ComponentType<React.ComponentProps<typeof DropdownMenuItem>>;
  Separator: React.ComponentType<React.ComponentProps<typeof DropdownMenuSeparator>>;
  Info: React.ComponentType<React.ComponentProps<typeof DropdownMenuInfo>>;
}

export const DROPDOWN_PARTS: MenuParts = {
  Item: DropdownMenuItem,
  Separator: DropdownMenuSeparator,
  Info: DropdownMenuInfo,
};

export const CONTEXT_PARTS: MenuParts = {
  Item: ContextMenuItem,
  Separator: ContextMenuSeparator,
  Info: ContextMenuInfo,
};

/**
 * The popover an item opens once its menu has closed: Schedule…, or one of
 * an ask's reasons — Can't do this…, Send as work… (AFK-464) or
 * Won't do… (AFK-864).
 */
export type TodoMenuAsk = "schedule" | AskReasonKind;

/** What the item list is about and what its presses do: the `⋯` and a right-click share it. */
export interface TodoMenuItemsProps {
  todo: ListedTodo;
  /** A session is live on it, whatever the job: nothing more can start. */
  busy: boolean;
  /** What it needs that is not done — what holds Start back. */
  unmet: TodoNeed[];
  /** Which job is starting, while one is. */
  starting: TodoSessionMode | null;
  /**
   * Lead with Start now (AFK-254): every host whose primary press is Ready.
   * A parked card's pane leaves it out, since its ▶ Start is the same act.
   */
  withStart?: boolean;
  /**
   * Offer Start a fresh Do (AFK-11146): the host's press reads Revive, and
   * this begins a new Do instead, past unmet needs under their line. Only
   * the todo's own `⋯`: Plan's menus offer no start on Activity.
   */
  fresh?: boolean;
  onStart: (mode: TodoSessionMode, options?: StartOptions) => void;
  onClose: (outcome: TodoOutcome) => void;
  onLeaveActivity: () => void;
  onIce: (on: boolean) => void;
  /**
   * The ice of the item in the Plan that holds it (AFK-1184, AFK-3592): Ice
   * the item, or Thaw it where it is iced. Absent for a todo in no item to
   * ice — upkeep's, a hold's — and no menu entry.
   */
  rowIce?: { iced: boolean; onIce: (on: boolean) => void };
  /**
   * Make it a milestone, or clear the mark (AFK-2676): on the todo's own
   * pane and page only. Absent, there is no item.
   */
  onMilestone?: (on: boolean) => void;
  /**
   * Lift the stop (AFK-5674), on a stopped todo that is no hold. `placed`:
   * it has a place in the order (its placing's `queued`), which the item's
   * title says. Absent, there is no item.
   */
  liftStop?: { placed: boolean; onLift: () => void };
}

/**
 * An open todo's `⋯`: the todo pane's menu. Its items are `TodoMenuItems`.
 * It has no Kind item: afk reads a todo's kind, and nobody sets it (AFK-3404).
 *
 * It owns the popovers its items open, anchored on `anchor` where the host
 * names one — the pane's actions — and on the trigger otherwise, since the
 * menu itself has closed by the time they open.
 */
export default function TodoMenu({
  anchor,
  triggerClassName = "",
  onSchedule,
  ...items
}: TodoMenuItemsProps & {
  anchor?: React.RefObject<HTMLElement | null>;
  triggerClassName?: string;
  onSchedule: (day: string | null) => Promise<void>;
}) {
  const [asking, setAsking] = useState<TodoMenuAsk | null>(null);
  const own = useRef<HTMLSpanElement>(null);
  const at = anchor ?? own;
  const { todo } = items;

  return (
    <span ref={own} className="flex">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              title="More"
              aria-label="More"
              className={`text-muted-foreground data-popup-open:bg-muted ${triggerClassName}`}
            />
          }
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[min(15rem,var(--available-width))]">
          <TodoMenuItems
            {...items}
            parts={DROPDOWN_PARTS}
            onAsk={setAsking}
            onSurface={() => void onSchedule(null)}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      <TodoMenuPopovers
        asking={asking}
        anchor={at}
        todo={todo}
        onClose={() => setAsking(null)}
        onSchedule={onSchedule}
      />
    </span>
  );
}

/**
 * The popover an item asks for, once its menu has closed, anchored on
 * `anchor`: the `⋯`'s host, or the row a right-click opened on (AFK-1510).
 */
export function TodoMenuPopovers({
  asking,
  anchor,
  todo,
  onClose,
  onSchedule,
}: {
  asking: TodoMenuAsk | null;
  anchor: React.RefObject<HTMLElement | null>;
  todo: ListedTodo;
  onClose: () => void;
  onSchedule: (day: string | null) => Promise<void>;
}) {
  return (
    <>
      {(asking === "sendback" || asking === "handback" || asking === "decline") && todo.hold === "ask" && (
        <AskReasonPopover kind={asking} anchor={anchor} todo={todo} onClose={onClose} />
      )}
      {asking === "schedule" && (
        <SchedulePopover
          anchor={anchor}
          initial={todo.surfacesOn}
          onClose={onClose}
          onSchedule={async (day) => {
            onClose();
            await onSchedule(day);
          }}
        />
      )}
    </>
  );
}

/**
 * The items of an open todo's menu, drawn with `parts`.
 *
 * Three groups: what starts something (`Start now` where the host asks for it
 * — immediate, past the cap on Do sessions, where the host's own press is
 * Ready (AFK-254) — or `Start anyway` when a need holds Start back; nothing
 * about Ready is here), when and where it is work (`Lift the stop` on a
 * stopped todo, `Ice` or `Thaw`, and `Schedule…`, or on a scheduled todo
 * `Surface now` and `Change date…`), then
 * what ends something (`Done`, `Take off Activity` on a parked card, `Won't
 * do`). No item adds a need (AFK-2904): sessions add them, through
 * `add_todo` and `update_todo`, and the needs pane's × still cuts one.
 *
 * `Schedule…` and `Change date…` open a popover through `onAsk`;
 * `Surface now` is `onSchedule(null)`.
 */
export function TodoMenuItems({
  parts: { Item, Separator, Info },
  todo,
  busy,
  unmet,
  starting,
  withStart = false,
  fresh = false,
  onStart,
  onClose,
  onLeaveActivity,
  onSurface,
  onIce,
  rowIce,
  onMilestone,
  liftStop,
  onAsk,
}: TodoMenuItemsProps & {
  parts: MenuParts;
  onAsk: (ask: TodoMenuAsk) => void;
  /** Surface now: `onSchedule(null)`. */
  onSurface: () => void;
}) {
  const onActivity = todo.onActivityAt !== null;
  const scheduled = isScheduled(todo);
  const iced = isIced(todo);
  const held = unmet.length > 0;
  // A close, reopen or lift already out on it (AFK-4707): Done, Won't do and Lift the stop take no second press.
  const closing = useTodoPress(todo.ref) !== null;
  // A person's stop (AFK-5674): no Do starts a hold, so a hold has none to lift.
  const lifts = liftStop && todo.stoppedAt !== null && todo.hold === null && !onActivity ? liftStop : null;
  // The start section, where there is one: the separator below it goes too
  // where it is empty, so the menu never opens on a rule.
  const startShown = todo.hold === null && ((held && !busy) || withStart || (fresh && !busy));

  return (
    <>
      {/* The override, with the question it answers above it — the
          way RepoMenu asks and answers inside its own menu. A hold
          (AFK-525) offers neither: no Do is ever started on one. */}
      {todo.hold !== null ? null : fresh && !busy ? (
        <>
          {held && (
            <Info>
              Needs {sayNeeds(unmet)} done first. {FRESH_DO_LABEL} begins a Do past{" "}
              {unmet.length === 1 ? "it" : "them"} — the needs stay, and the session is told.
            </Info>
          )}
          <Item
            disabled={starting !== null}
            onClick={() => onStart("do", { fresh: true, ...(held ? { despiteNeeds: true } : {}) })}
            title={freshDoTitle(todo.ref)}
          >
            {starting === "do" ? "Starting…" : FRESH_DO_LABEL}
          </Item>
        </>
      ) : held && !busy ? (
        <>
          <Info>
            Needs {sayNeeds(unmet)} done first. Start anyway begins a Do past{" "}
            {unmet.length === 1 ? "it" : "them"} — the needs stay, and the session is told.
          </Info>
          <Item disabled={starting !== null} onClick={() => onStart("do", { despiteNeeds: true })}>
            {starting === "do" ? "Starting…" : "Start anyway"}
          </Item>
        </>
      ) : (
        withStart && (
          <Item
            disabled={starting !== null || busy}
            onClick={() => onStart("do")}
            title={
              busy
                ? "A session is already on this one"
                : `${TODO_MODE_BUTTONS.do.title} — now, past the cap on Do sessions`
            }
          >
            {starting === "do" ? "Starting…" : "Start now"}
          </Item>
        )
      )}
      {startShown && <Separator />}
      {/* A click op's ⋯ holds only what desk-menu draws (AFK-10219). */}
      {onMilestone && !isClickOp(todo) && (
        <Item
          onClick={() => onMilestone(todo.milestoneAt === null)}
          title={
            todo.milestoneAt === null
              ? "Make it an item of the Plan that contains what it needs, in Not placed yet until placed"
              : "Take the milestone out of the Plan"
          }
        >
          {todo.milestoneAt === null ? "Make it a milestone" : "Not a milestone"}
        </Item>
      )}
      {/* Beside Thaw and Surface now, which also make it work again: it
          keeps its place, and nothing starts at the press. */}
      {lifts && (
        <Item
          disabled={closing}
          onClick={lifts.onLift}
          title={
            lifts.placed
              ? "The sweep starts it where it stands in the order, when a turn and a slot come"
              : "Nothing starts it until it is placed"
          }
        >
          Lift the stop
        </Item>
      )}
      {scheduled ? (
        <>
          <Item
            onClick={onSurface}
            title="Make it work now — off the schedule, in the same filing place"
          >
            Surface now
          </Item>
          <Item onClick={() => onAsk("schedule")}>Change date…</Item>
        </>
      ) : (
        <>
          {/* Beside Schedule…, since both say "not work now"; never on a
              started todo, which is work (AFK-201). */}
          {iced ? (
            <Item
              onClick={() => onIce(false)}
              title="Make it work again — out of the icebox, in the same filing place"
            >
              Thaw
            </Item>
          ) : (
            !onActivity && (
              <Item
                onClick={() => onIce(true)}
                title="Not work now, and no day to come back on — it leaves the open list for the Icebox"
              >
                Ice
              </Item>
            )
          )}
          <Item
            onClick={() => onAsk("schedule")}
            title="Not work until a day — it leaves the open list and comes back on the day, in the same filing place"
          >
            Schedule…
          </Item>
          {rowIce && !onActivity && (
            <Item
              onClick={() => rowIce.onIce(!rowIce.iced)}
              title={
                rowIce.iced
                  ? "Thaw the item in the Plan — back where it was in your order, or in Not placed yet"
                  : "Ice the item in the Plan — nothing in it starts until you thaw it"
              }
            >
              {rowIce.iced ? "Thaw the item" : "Ice the item"}
            </Item>
          )}
        </>
      )}
      <Separator />
      {/* An ask sent back (AFK-864) — none while it already is — and its
          hand-back (AFK-464, Decided 5): it is work after all. */}
      {todo.hold === "ask" && !isSentBack(todo) && (
        <Item onClick={() => onAsk("sendback")} title={ASK_REASONS.sendback.title}>
          {ASK_REASONS.sendback.label}
        </Item>
      )}
      {/* A click op shows no Send as work, since Approve already gives the act
          to afk, and no Done, which returns as its pane's own button once Do
          it myself is pressed (AFK-10219, the design's desk-menu). */}
      {todo.hold === "ask" && !isClickOp(todo) && (
        <Item onClick={() => onAsk("handback")} title={ASK_REASONS.handback.title}>
          {ASK_REASONS.handback.label}
        </Item>
      )}
      {!isClickOp(todo) && (
        <Item disabled={closing} onClick={() => onClose("done")} title="Close it — the work landed">
          Done
        </Item>
      )}
      {/* Only on a parked card. Coming off while a session is running is
          conversational — you tell that session to stop, and it ends with
          `end_session({ stop: true })`. */}
      {onActivity && !busy && (
        <Item
          onClick={onLeaveActivity}
          title="Take it off Activity, stopped by you: nothing starts it until a person lifts the stop or starts it. Everything learned so far stays."
        >
          Take off Activity
        </Item>
      )}
      {/* Won't do on an ask takes a reason, which reaches its asker (AFK-864). */}
      {todo.hold === "ask" ? (
        <Item onClick={() => onAsk("decline")} title={ASK_REASONS.decline.title}>
          {ASK_REASONS.decline.label}
        </Item>
      ) : (
        <Item
          disabled={closing}
          onClick={() => onClose("wont_do")}
          title="Close it without delivering — decided against. Say why in the body."
        >
          Won&apos;t do
        </Item>
      )}
    </>
  );
}

/**
 * Schedule… and Change date…: one day, checked as you pick it (AFK-153).
 *
 * A popover rather than a dialog, because it is one field and a button, and it
 * sits where the `⋯` it was chosen from is. The platform's own date input,
 * because a calendar built here would be a second one to learn; `min` is
 * tomorrow, and the line under the field says what the day will do before
 * anything is pressed — the same sentence the card would otherwise have to
 * teach.
 */
export function SchedulePopover({
  anchor,
  initial,
  onClose,
  onSchedule,
}: {
  anchor: React.RefObject<HTMLElement | null>;
  /** The day it is scheduled for now, when this is Change date…. */
  initial: string | null;
  onClose: () => void;
  onSchedule: (day: string) => Promise<void>;
}) {
  const [day, setDay] = useState(initial ?? "");
  // The board's today and tomorrow, which the server judges the day against (AFK-2778).
  const now = new Date();
  const today = dayKey(now);
  const tomorrow = dayKey(addDays(now, 1));
  const ok = day !== "" && surfacesOnProblem(day, today) === null;
  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverContent anchor={anchor} align="end">
        <p className="text-2xs uppercase tracking-wide text-muted-foreground">Surfaces on</p>
        <Input
          type="date"
          autoFocus
          min={tomorrow}
          value={day}
          onChange={(e) => setDay(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && ok && onSchedule(day)}
        />
        <p className="text-xs text-pretty text-muted-foreground">
          {ok
            ? `${formatDay(day, true)}, ${untilDay(day)}. It leaves the open list until then, comes back on the day in the same filing place, and sends a push.`
            : day === ""
              ? "Pick a day after today."
              : "Pick a day after today — a todo that is work today is simply open."}
        </p>
        <div className="flex justify-end gap-1.5">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ok} onClick={() => onSchedule(day)}>
            Schedule
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * An ask's reason, from ⋯ (AFK-864): Can't do this…, Send as work…
 * (AFK-464, Decided 5) or Won't do…. The reason is required, since it is
 * what the ops manager reads. The page refetches on the write, so the pane
 * redraws once it lands. The pane's own row opens the same field inline
 * (`AskReasonForm`).
 */
function AskReasonPopover({
  kind,
  anchor,
  todo,
  onClose,
}: {
  kind: AskReasonKind;
  anchor: React.RefObject<HTMLElement | null>;
  todo: ListedTodo;
  onClose: () => void;
}) {
  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverContent anchor={anchor} align="end">
        <AskReasonForm kind={kind} todo={todo} onSent={onClose} />
      </PopoverContent>
    </Popover>
  );
}

