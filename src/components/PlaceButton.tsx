"use client";

import { useState } from "react";
import { ChevronDown, ListPlus } from "lucide-react";
import type { Todo, ListedTodo, TodoNeed, TodoPlacing, YieldPlacing } from "@/lib/domain/todos";
import { cachedTodoPane, readTodoPane } from "@/lib/todo-pane-client";
import { formatDay } from "@/lib/scheduled";
import { placeRefusal } from "@/lib/standing";
import { hiddenLine } from "@/lib/hidden-line";
import { stoppedTitle } from "@/lib/stop-words";
import RefChip from "./RefChip";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuInfo,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ItemSpot } from "@/lib/order";
import PlaceMenu from "./PlaceMenu";

/** What a press of Place meets, as the button and its list say it. */
export interface PlaceOffer {
  /** Everything the list names: the needs whose rows the press also places, then the ones that refuse it. */
  comes: (TodoNeed & { why?: TodoPlacing["blockedBy"][number]["why"] })[];
  /** The refs the press sends as `with`. */
  marks: string[];
  /** Why the press is refused, where it is: a need that takes a decision. */
  blocked: boolean;
}

export function placeOffer(marks: TodoNeed[], blockedBy: TodoPlacing["blockedBy"]): PlaceOffer {
  return {
    comes: [...marks, ...blockedBy],
    marks: marks.filter((m) => !m.hidden).map((m) => m.ref),
    blocked: blockedBy.length > 0,
  };
}

/** Why the todo itself cannot be placed, where that is so, said for a human: `placeRefusal`'s reason (AFK-2011). */
export function placeUnavailable(todo: ListedTodo): string | null {
  switch (placeRefusal(todo)) {
    // A hold is never in the order (AFK-525): nothing starts a Do on it.
    case "ask":
      return "An ask — the next step is yours, not a Do's";
    case "trust":
      return "A trust todo — it closes when the amendment is accepted, not by a Do";
    case "issue":
      return "A linked todo — it waits on another team's issue, not on a Do";
    case "iced":
      return "Iced — thaw it first (Thaw is in ⋯)";
    case "scheduled":
      return `Scheduled for ${formatDay(todo.surfacesOn!)} — surface it first (in ⋯)`;
    // Closed or on Activity, the row offers no Place to refuse.
    case "closed":
    case "activity":
    case null:
      return null;
  }
}

const BLOCKED_TITLE =
  "A need takes a decision first — thaw it, surface it, lift its stop, cut the need, or Start anyway from ⋯";

/** What a press of Place does to this todo's row, in words (AFK-1184). */
function placeTitle(placing: Pick<TodoPlacing, "row">): string {
  const row = placing.row;
  if (!row) return "Place";
  if (row.state === "upkeep_unordered") {
    return "Add to upkeep's order — the sweep starts it at upkeep's share of the line, when its turn and a slot come";
  }
  return `Place ${row.name} at the end of your order — the sweep starts its todos when their turn and a slot come`;
}

/** What the pressed button says: where the row is, and that a press takes it out; then a stop's whole sentence (AFK-5674). */
export function onTitle(placing: Pick<TodoPlacing, "row" | "stopped">, todo: Pick<ListedTodo, "stoppedBy">): string {
  const row = placing.row;
  const stopped = placing.stopped ? ` ${stoppedTitle(todo.stoppedBy?.name)}.` : "";
  if (!row) return "In your order";
  if (row.state === "upkeep") return `In upkeep's order — press to take it out.${stopped}`;
  return `In your order: ${row.name}${row.place ? `, #${row.place}` : ""} — press to take the row out. Rows it needs, added along with it, stay.${stopped}`;
}

/**
 * The needs whose rows a press of Place brings along (AFK-254; AFK-1184), as
 * its caret, its confirm and a drop on *In your order* all list them: ref,
 * title, and the one word of a need that refuses the press.
 */
export function PlaceNeedsList({ comes }: { comes: PlaceOffer["comes"] }) {
  return (
    <div className="flex flex-col">
      {comes.filter((need) => !need.hidden).map((need) => (
        <div
          key={need.id}
          className="flex min-h-8 min-w-0 items-center gap-2 px-2 py-1 text-xs"
          title={`${need.title}${need.productName ? ` (${need.productName})` : ""}`}
        >
          <RefChip refId={need.ref} className="text-xs" />
          <span className="min-w-0 flex-1 truncate">{need.title}</span>
          {need.why && <span className="shrink-0 pl-2 text-2xs text-warning">{need.why}</span>}
        </div>
      ))}
      {/* Work on products you can't see, which someone who can must place (AFK-1131). */}
      {comes.some((need) => need.hidden) && (
        <div className="flex min-h-8 items-center px-2 py-1 text-xs text-muted-foreground">
          {hiddenLine(comes.filter((need) => need.hidden).length)}
        </div>
      )}
    </div>
  );
}

/** The one line a refused press says under its list. */
export function PlaceBlockedInfo() {
  return <DropdownMenuInfo className="text-pretty">{BLOCKED_TITLE}.</DropdownMenuInfo>;
}

/** Place or take out several todos' rows at once: an epic's members. */
export interface BlockPlace {
  /** The todos are in the order, and the press takes their rows out. */
  on: boolean;
  offer: PlaceOffer;
  onPress: () => void;
}

/** What Place or Take out on a block reads: `Place 3`, `Place 3 +2`, `Take out 3`. */
export function blockPlaceLabel(count: number, ready: BlockPlace): string {
  if (ready.on) return `Take out ${count}`;
  const n = ready.offer.comes.length;
  return `Place ${count}${n > 0 ? ` +${n}` : ""}`;
}

/**
 * Place on a block (AFK-254, AFK-256; AFK-1184): the row button's shape for many todos,
 * a caret listing what comes with them where anything does, disabled while a
 * need takes a decision: the epic pane's one filled button.
 */
export function BlockPlaceButton({
  count,
  ready,
  pressing = false,
}: {
  count: number;
  ready: BlockPlace;
  /** A press is on its way: the button holds still until it lands. */
  pressing?: boolean;
}) {
  const { offer } = ready;
  const n = ready.on ? 0 : offer.comes.length;
  const blocked = !ready.on && offer.blocked;
  const disabled = pressing || blocked;
  const label = blockPlaceLabel(count, ready);
  const title = ready.on
    ? "Take their rows out of your order — rows they need, added along with them, stay"
    : blocked
      ? BLOCKED_TITLE
      : "Place their rows at the end of your order — the sweep starts them when their turn and a slot come";
  const main = (
    <Button
      size="sm"
      disabled={disabled}
      onClick={ready.onPress}
      title={disabled ? undefined : title}
      className={`gap-1.5 ${n > 0 ? "rounded-r-none" : ""}`}
    >
      <ListPlus className={pressing ? "animate-pulse" : ""} />
      {label}
    </Button>
  );
  // A disabled button takes no pointer, so the reason rides the wrapper.
  const wrapped = (
    <span className="flex" title={blocked ? title : undefined}>
      {main}
    </span>
  );
  if (n === 0) return wrapped;
  return (
    <span className="flex">
      {wrapped}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              size="icon-sm"
              aria-label="What comes with them"
              title="What comes with them"
              className="rounded-l-none shadow-[inset_1px_0_0_color-mix(in_oklch,var(--primary-foreground)_25%,transparent)]"
            />
          }
        >
          <ChevronDown />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[min(22rem,var(--available-width))]">
          <PlaceNeedsList comes={offer.comes} />
          {offer.blocked && <PlaceBlockedInfo />}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

/**
 * The Place button (AFK-1184, ADR 0084; the Ready button of AFK-254 before
 * it): one component for the todo pane's primary slot and an epic's yield
 * rows, so neither can disagree about what a press places.
 *
 * *Place* puts the todo's row on Plan at the end of its product's order — a
 * whole epic, an exploration's loose todos, or a todo filed by hand — or a
 * todo in upkeep at the end of upkeep's order. *Place +N* also places the
 * rows of N needs, a split button whose caret lists them. A need that takes
 * a decision — iced, scheduled, parked, won't do — is in the same list with
 * its word, and the button is disabled. Pressed once the row is in the
 * order, and pressing again takes the row out. An iced row reads *Thaw row*.
 *
 * Nothing here computes a closure: `reading` is the server's, and the press
 * sends its `marks` as `with`, so a refusal means the reading moved under it
 * and the next poll redraws the button. A yield row's reading counts the
 * closure rather than naming it (AFK-1773): its caret and its press read the
 * todo's pane for what that is, when they are used.
 *
 * `look` is where it is drawn: `pane`, the page's one filled button; `row`,
 * a quiet glyph (glyph `+N` and a caret).
 */
export default function PlaceButton({
  todo,
  reading,
  look,
  onReady,
  onThaw,
  menu,
  className = "",
}: {
  todo: ListedTodo;
  reading: TodoPlacing | YieldPlacing;
  look: "pane" | "row";
  /** Place its row with the needs named, or take the row out. */
  onReady: (on: boolean, withRefs: string[]) => Promise<void>;
  /** Thaw its iced row. Absent where nothing here thaws one. */
  onThaw?: () => Promise<void>;
  /**
   * Place as a menu (AFK-3594), on the pane: the item a press places on its
   * product, and the press itself. Absent, a press places at the end.
   */
  menu?: { productId: string; item: string; onPlace: (at: ItemSpot) => Promise<void> };
  className?: string;
}) {
  const [pressing, setPressing] = useState(false);
  // A counted reading's closure, once its caret or a press has read it.
  const [read, setRead] = useState<TodoPlacing | null>(null);
  const counted = !("marks" in reading);
  const whole = counted ? (read ?? cachedTodoPane(todo.ref)?.placing ?? null) : reading;
  const on = reading.queued;
  const iced = reading.row?.state === "iced";
  const unavailable = on ? null : placeUnavailable(todo) ?? (iced && !onThaw ? "The row is iced — thaw it first (Thaw row is in ⋯)" : null);
  const offer = whole ? placeOffer(whole.marks, whole.blockedBy) : null;
  const blocked = counted ? reading.blocked : offer!.blocked;
  const n = on ? 0 : counted ? reading.comes : offer!.comes.length;
  const disabled = pressing || unavailable !== null || (!on && blocked);

  /** The closure as the press acts on it: the reading's, or the pane's read now. */
  async function closure(): Promise<PlaceOffer | null> {
    if (!counted) return offer;
    const pane = await readTodoPane(todo.ref);
    if (!pane) return null;
    setRead(pane.placing);
    return placeOffer(pane.placing.marks, pane.placing.blockedBy);
  }
  // A press that thaws places nothing more, so an iced row shows no +N.
  const label = n > 0 && !iced ? `+${n}` : "";
  const glyph = <ListPlus className={pressing ? "animate-pulse" : ""} />;

  async function press(next: boolean) {
    setPressing(true);
    try {
      if (next && iced && onThaw) await onThaw();
      else if (!next) await onReady(false, []);
      else {
        const now = await closure();
        // Moved under it: the read redraws the button with what it says now.
        if (!now || now.blocked) return;
        await onReady(true, now.marks);
      }
    } catch {
      // A refused press already alerts; the button coming back is the signal.
    } finally {
      setPressing(false);
    }
  }

  const title =
    unavailable ??
    (on
      ? onTitle(reading, todo)
      : iced
        ? "The row is iced — thaw it, and it is back where it was"
        : blocked
          ? BLOCKED_TITLE
          : n > 0
            ? `${placeTitle(reading)}. It places the rows of the ${n} ${n === 1 ? "need" : "needs"} under the caret too.`
            : placeTitle(reading));
  const pressed = on ? "bg-primary-soft text-primary hover:bg-primary-soft" : "";
  // Led by the words the pane's look shows, then whose (AFK-2088).
  const aria = on
    ? `In your order, ${todo.ref}`
    : iced
      ? `Thaw row of ${todo.ref}`
      : n > 0
        ? `Place +${n}, ${todo.ref} and the ${n} it needs`
        : `Place ${todo.ref}`;

  const list = (
    <DropdownMenuContent align="end" className="w-[min(22rem,var(--available-width))]">
      {offer ? (
        <PlaceNeedsList comes={offer.comes} />
      ) : (
        <DropdownMenuInfo>Reading what comes with it…</DropdownMenuInfo>
      )}
      {blocked && <PlaceBlockedInfo />}
    </DropdownMenuContent>
  );

  // A disabled button takes no pointer, so the reason rides the wrapper.
  const wrap = (children: React.ReactNode) => (
    <span className={`flex ${className}`} title={disabled && !pressing ? title : undefined}>
      {children}
    </span>
  );

  // On the pane, Place is a menu of where (AFK-3594): the top, after an item, the end, or into a milestone.
  if (menu && look === "pane" && !iced && !disabled) {
    const placeAt = async (at: ItemSpot) => {
      setPressing(true);
      try {
        await menu.onPlace(at);
      } finally {
        setPressing(false);
      }
    };
    return wrap(
      <PlaceMenu
        productId={menu.productId}
        item={menu.item}
        onPlace={placeAt}
        trigger={
          <Button
            variant={on ? "ghost" : "default"}
            size="sm"
            // Led by the words it shows (AFK-2088): Place +2, then whose.
            aria-label={on ? `In your Plan, ${todo.ref}` : n > 0 ? `Place +${n}, ${todo.ref} and the ${n} it needs` : `Place ${todo.ref}`}
            title={
              on
                ? `In your Plan${reading.row ? `: ${reading.row.name}` : ""} — move it, or take it out${reading.stopped ? `. ${stoppedTitle(todo.stoppedBy?.name)}.` : ""}`
                : "Place it in the Plan: at the top, after an item, at the end, or into a milestone"
            }
            className={`gap-1.5 ${pressed}`}
          >
            {glyph}
            {on ? "In your Plan" : `Place${label ? ` ${label}` : ""}`}
            <ChevronDown />
          </Button>
        }
      >
        {!on && n > 0 && offer && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Comes with it</DropdownMenuLabel>
              <PlaceNeedsList comes={offer.comes} />
            </DropdownMenuGroup>
          </>
        )}
        {on && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void press(false)}>Take out of the Plan</DropdownMenuItem>
          </>
        )}
      </PlaceMenu>,
    );
  }

  const row = look === "row";
  const main = (
    <Button
      variant={row || on ? "ghost" : "default"}
      size={row ? (n > 0 ? "xs" : "icon-sm") : "sm"}
      aria-label={aria}
      aria-pressed={on}
      title={disabled ? undefined : title}
      disabled={disabled}
      onClick={() => void press(!on)}
      className={`${row ? "text-muted-foreground group-hover:text-primary disabled:opacity-40" : "gap-1.5"} ${pressed} ${
        n > 0 ? "rounded-r-none" : ""
      }`}
    >
      {glyph}
      {row ? label : on ? "In your order" : iced ? "Thaw row" : `Place${label ? ` ${label}` : ""}`}
    </Button>
  );
  if (n === 0) return wrap(main);
  return (
    <span className={`flex ${className}`}>
      <span className="flex" title={disabled && !pressing ? title : undefined}>
        {main}
      </span>
      <DropdownMenu onOpenChange={(open) => void (open && counted && closure())}>
        <DropdownMenuTrigger
          render={
            <Button
              variant={row ? "ghost" : "default"}
              size={row ? "icon-xs" : "icon-sm"}
              aria-label="What comes with it"
              title="What comes with it"
              className={`rounded-l-none ${
                row
                  ? "text-muted-foreground group-hover:text-primary data-popup-open:bg-muted"
                  : "shadow-[inset_1px_0_0_color-mix(in_oklch,var(--primary-foreground)_25%,transparent)]"
              }`}
            />
          }
        >
          <ChevronDown />
        </DropdownMenuTrigger>
        {list}
      </DropdownMenu>
    </span>
  );
}
