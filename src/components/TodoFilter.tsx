"use client";

import { ListFilter, X } from "lucide-react";
import { TODO_KINDS, TODO_KIND_LABEL, toTodoKind, type TodoKind } from "@/lib/domain/todos";
import { BY_SESSION, BY_UNNAMED, UNOWNED, personChips } from "@/lib/todo-people";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { EpicColour } from "@/lib/epic-colour";
import { CreatorGlyph } from "./CreatorAvatar";
import EpicPill from "./EpicPill";
import { KindGlyph } from "./KindIcon";
import { PersonAvatar } from "./PersonAvatar";

/**
 * Everything you can narrow the list by, except which half of it you are in.
 *
 * Behind one button rather than along the strip, because the strip cannot
 * hold it. Kind alone is five values plus a `no kind` that appears when it is
 * needed, and who filed it and whose it is (AFK-1132) are a row per person; eleven chips in three registers is
 * about five wrapped rows and ~180px of chrome above the first todo in a
 * 276px column, and closer to 250px on a phone where every chip is 44pt.
 *
 * Open, Scheduled and Closed stay outside as chips. They are not an added
 * filter — they are which part of the list you are looking at, and the board's
 * selection drives them: naming a closed todo switches to Closed. Burying that in a
 * panel would break the idiom TODO-24 established.
 *
 * A Popover and not a DropdownMenu: the design system's rule is that a panel
 * of grouped multi-select is a container, and a container is a Popover — the
 * call `SessionsBell` made, whose anatomy this borrows. Checkbox rows rather
 * than chips, because a section holding six values reads down a column, and a
 * checkbox says "several of these at once" where a chip does not.
 */

/** What `?kind=` may hold beside the five: rows nothing has answered for. */
export const NO_KIND = "none";

export type KindFilter = TodoKind | typeof NO_KIND;

/**
 * `?kind=` as a filter (AFK-3404): the kinds it names, in the five's order.
 * A saved link from before the five still works: `bug` is `defect`, and
 * `ops`, `investigation` or any word it doesn't know falls away, so it shows
 * the board rather than an empty column.
 */
export function parseKindFilter(param: string | null): KindFilter[] {
  const named = new Set<KindFilter | null>((param ?? "").split(",").map((w) => (w === NO_KIND ? NO_KIND : toTodoKind(w))));
  return ([...TODO_KINDS, NO_KIND] as KindFilter[]).filter((k) => named.has(k));
}

/**
 * The panel's two people sections (AFK-1132): *Created by* a person or a
 * session, and *Owner*, yours, unowned or a person, each by the words
 * `todo-people.ts` keeps. The people offered are the ones on the half's own
 * rows, with their counts; the reader is "You" and comes first.
 */
export interface PeopleFilter {
  by: string[];
  owners: string[];
  byCounts: Record<string, number> | null;
  ownerCounts: Record<string, number> | null;
  /** Each person id's name, as the rows recorded it. */
  names: Record<string, string>;
  /** The reader's person id, or null where none is named. */
  youId: string | null;
  onBy: (next: string[]) => void;
  onOwners: (next: string[]) => void;
}

/** What `?by=`'s words read as, and the name a person's id gives. */
export function byLabel(key: string, people: Pick<PeopleFilter, "names" | "youId">): string {
  if (key === BY_SESSION || key === "agent") return "a session";
  if (key === "human") return "a person";
  if (key === BY_UNNAMED) return "someone unnamed";
  return key === people.youId ? "you" : (people.names[key] ?? "someone");
}

/** What `?owner=`'s words read as. */
export function ownerLabel(key: string, people: Pick<PeopleFilter, "names" | "youId">): string {
  if (key === UNOWNED) return "unowned";
  return key === people.youId ? "yours" : `${people.names[key] ?? "someone"}'s`;
}

/** What `?epics=` may hold beside epic refs: the rows in no epic. */
export const NO_EPIC = "none";

/** An epic as the panel's Epic section draws it: its pill, and how many of the half on screen it holds. */
export interface FilterEpic {
  ref: string;
  label: string | null;
  colour: EpicColour;
  title: string;
}

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

export default function TodoFilter({
  compact = false,
  kinds,
  kindCounts,
  onKinds,
  people,
  epics,
}: {
  /**
   * The funnel without the word, for a strip carrying a third chip (AFK-153):
   * Open · Scheduled · Closed and "Filter" need ~290px of a 276px column. The
   * word stays as the button's name, and the count of what is on still shows.
   */
  compact?: boolean;
  kinds: KindFilter[];
  /** How many of the half on screen carry each kind, `no kind` included; null while not read, so the rows draw no count. */
  kindCounts: Record<KindFilter, number> | null;
  onKinds: (next: KindFilter[]) => void;
  people: PeopleFilter;
  /**
   * The Epic section, first, as Backlog's panel has it (AFK-833): the epics
   * to offer, the refs pressed (`none` is *Not in an epic*), and the counts
   * by ref over the half on screen, null while not read. Absent, the panel
   * has no such section.
   */
  epics?: {
    offered: FilterEpic[];
    wanted: string[];
    counts: Record<string, number> | null;
    onChange: (next: string[]) => void;
  };
}) {
  const on = kinds.length + people.by.length + people.owners.length + (epics?.wanted.length ?? 0);
  const byCounts = people.byCounts ?? {};
  const ownerCounts = people.ownerCounts ?? {};
  const n = (counts: Record<string, number> | null, key: string) => (counts ? (counts[key] ?? 0) : null);
  const filers = personChips(byCounts, people.names, people.youId, people.by, [BY_SESSION, BY_UNNAMED]);
  const owners = personChips(ownerCounts, people.names, people.youId, people.owners, [UNOWNED]);
  // "Yours" is offered whether or not you own any of the half, as Unowned is.
  if (people.youId && !owners.some((o) => o.id === people.youId)) owners.unshift({ id: people.youId, name: people.names[people.youId] ?? "", n: 0 });
  // `no kind` earns its row only when there is something behind it. After the
  // backfill that is nothing, and a permanent zero would be a filter for the
  // absence of a thing that no longer happens.
  const values: KindFilter[] =
    (kindCounts?.[NO_KIND] ?? 0) > 0 || kinds.includes(NO_KIND)
      ? [...TODO_KINDS, NO_KIND]
      : [...TODO_KINDS];

  // A pressed epic no longer offered keeps its row, as its ref alone.
  const offered: (Omit<FilterEpic, "colour"> & { colour: EpicColour | null })[] = epics
    ? [
        ...epics.offered,
        ...epics.wanted
          .filter((ref) => ref !== NO_EPIC && !epics.offered.some((e) => e.ref === ref))
          .map((ref) => ({ ref, label: null, colour: null, title: ref })),
      ]
    : [];

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="ghost"
            title={epics ? "Narrow the list by epic, what a todo is, who filed it and whose it is" : "Narrow the list by what a todo is, who filed it and whose it is"}
            aria-label={compact ? "Filter" : undefined}
            // The tint is reserved for the popover being open, so "open" and
            // "something is on" never mean the same colour — the count says
            // the second.
            className="ml-auto gap-1 rounded-4xl px-1.5 text-muted-foreground data-popup-open:bg-muted"
          />
        }
      >
        <ListFilter />
        {!compact && "Filter"}
        {on > 0 && <span>{on}</span>}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className={`${epics ? "max-h-[min(36rem,var(--available-height))] w-[min(17rem,var(--available-width))] overflow-y-auto" : "w-[min(15rem,var(--available-width))] overflow-hidden"} gap-0 p-0`}
      >
        {epics && (
          <>
            <Section label="Epic" />
            {offered.map((e) => (
              <Row
                key={e.ref}
                on={epics.wanted.includes(e.ref)}
                n={n(epics.counts, e.ref)}
                onClick={() => epics.onChange(toggle(epics.wanted, e.ref))}
              >
                <span className="flex min-w-0 flex-1">
                  {e.colour ? (
                    <EpicPill refId={e.ref} label={e.label} colour={e.colour} title={e.title} />
                  ) : (
                    <span className="truncate font-mono text-xs">{e.ref}</span>
                  )}
                </span>
              </Row>
            ))}
            <Row
              on={epics.wanted.includes(NO_EPIC)}
              n={n(epics.counts, NO_EPIC)}
              onClick={() => epics.onChange(toggle(epics.wanted, NO_EPIC))}
            >
              <span className="flex-1 truncate">Not in an epic</span>
            </Row>
          </>
        )}
        <Section label="Kind" />
        {values.map((value) => (
          <Row
            key={value}
            on={kinds.includes(value)}
            n={n(kindCounts, value)}
            onClick={() => onKinds(toggle(kinds, value))}
          >
            <KindGlyph kind={value === NO_KIND ? null : value} />
            <span className="flex-1 truncate">
              {value === NO_KIND ? "No kind" : capital(TODO_KIND_LABEL[value])}
            </span>
          </Row>
        ))}
        <Section label="Created by" />
        {filers.map((p) => (
          <Row key={p.id} on={people.by.includes(p.id)} n={n(people.byCounts, p.id)} onClick={() => people.onBy(toggle(people.by, p.id))}>
            <PersonAvatar name={p.name} id={p.id} size="xs" />
            <span className="flex-1 truncate">{p.id === people.youId ? "You" : p.name}</span>
          </Row>
        ))}
        {(byCounts[BY_UNNAMED] > 0 || people.by.includes(BY_UNNAMED)) && (
          <Row
            on={people.by.includes(BY_UNNAMED)}
            n={n(people.byCounts, BY_UNNAMED)}
            onClick={() => people.onBy(toggle(people.by, BY_UNNAMED))}
          >
            <CreatorGlyph creator="human" className="size-3.5 shrink-0" />
            <span className="flex-1 truncate" title="Filed by hand before afk recorded who filed it">Someone unnamed</span>
          </Row>
        )}
        <Row
          on={people.by.includes(BY_SESSION)}
          n={n(people.byCounts, BY_SESSION)}
          onClick={() => people.onBy(toggle(people.by, BY_SESSION))}
        >
          <CreatorGlyph creator="agent" className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">A session</span>
        </Row>
        <Section label="Owner" />
        {owners.map((p) => (
          <Row
            key={p.id}
            on={people.owners.includes(p.id)}
            n={n(people.ownerCounts, p.id)}
            onClick={() => people.onOwners(toggle(people.owners, p.id))}
          >
            <PersonAvatar name={p.name} id={p.id} size="xs" />
            <span className="flex-1 truncate">{p.id === people.youId ? "Yours" : p.name}</span>
          </Row>
        ))}
        <Row
          on={people.owners.includes(UNOWNED)}
          n={n(people.ownerCounts, UNOWNED)}
          onClick={() => people.onOwners(toggle(people.owners, UNOWNED))}
        >
          <span aria-hidden className="size-4 shrink-0 rounded-full border border-dashed border-muted-foreground" />
          <span className="flex-1 truncate">Unowned</span>
        </Row>
        {on > 0 && (
          <button
            type="button"
            onClick={() => {
              onKinds([]);
              people.onBy([]);
              people.onOwners([]);
              epics?.onChange([]);
            }}
            className="border-t border-border px-3 py-2 text-left text-sm text-muted-foreground hover:bg-accent"
          >
            Clear all
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * One section strip in a filter panel. Exported because Activity's product
 * filter is a sibling built from these rather than a `TodoFilter` taking a
 * config: the two panels share an anatomy, not a shape, and generalising this
 * one into a sections-driven panel is a refactor that feature did not need to
 * pay for.
 */
export function Section({ label }: { label: string }) {
  return (
    <div className="border-b border-border px-3 py-2 text-2xs uppercase tracking-wide text-muted-foreground [&:not(:first-child)]:border-t">
      {label}
    </div>
  );
}

/**
 * One value in a filter panel. A row with nothing behind it greys rather than
 * disappears — a value vanishing from the list is worse than a zero, because
 * you cannot tell an empty bucket from a bucket that was never there.
 *
 * Exported alongside `Section` for the reason given there.
 */
export function Row({
  on,
  n,
  onClick,
  children,
}: {
  on: boolean;
  /** Null before the first load: no number rather than a false 0. */
  n: number | null;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={`flex min-h-11 w-full items-center gap-2 px-3 text-left text-sm hover:bg-accent lg:min-h-8 ${
        n === 0 && !on ? "text-muted-foreground" : ""
      }`}
    >
      <Checkbox checked={on} tabIndex={-1} disabled role="none" aria-hidden className="pointer-events-none shrink-0" />
      {children}
      {n !== null && <span className="shrink-0 text-2xs text-muted-foreground">{n}</span>}
    </button>
  );
}

/**
 * What is on, under the strip, as glyph and word, and removable.
 *
 * This is what keeps a kind's glyph beside its word exactly when it is doing
 * work, and costs nothing when it is not. The trade accepted with the popover:
 * there is no permanent legend teaching the five glyphs. Every chip carries
 * its word, as the panel's rows and the picker's items do — the word is what
 * teaches the glyph (AFK-186).
 */
export function ActiveFilters({
  kinds,
  onKinds,
  people,
  epics,
}: {
  kinds: KindFilter[];
  onKinds: (next: KindFilter[]) => void;
  people: PeopleFilter;
  /** The epics pressed, each a chip of its pill (AFK-833). */
  epics?: { offered: FilterEpic[]; wanted: string[]; onChange: (next: string[]) => void };
}) {
  if (kinds.length + people.by.length + people.owners.length + (epics?.wanted.length ?? 0) === 0) return null;
  return (
    <div className="-mt-1 flex flex-wrap items-center gap-1">
      {epics?.wanted.map((ref) => {
        const e = epics.offered.find((x) => x.ref === ref);
        return (
          <button
            key={ref}
            type="button"
            onClick={() => epics.onChange(epics.wanted.filter((x) => x !== ref))}
            title="Stop filtering by this"
            className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-border px-1.5 py-px text-2xs leading-4 text-muted-foreground"
          >
            {ref === NO_EPIC ? (
              "not in an epic"
            ) : e ? (
              <EpicPill refId={ref} label={e.label} colour={e.colour} title={e.title} />
            ) : (
              ref
            )}
            <X className="size-2.5 opacity-70" />
          </button>
        );
      })}
      {kinds.map((value) => (
        <button
          key={value}
          type="button"
          onClick={() => onKinds(kinds.filter((k) => k !== value))}
          title={`Stop filtering by ${value === NO_KIND ? "no kind" : TODO_KIND_LABEL[value]}`}
          className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-border px-1.5 py-px text-2xs leading-4 text-muted-foreground"
        >
          <KindGlyph kind={value === NO_KIND ? null : value} className="size-3" />
          {value === NO_KIND ? "no kind" : TODO_KIND_LABEL[value]}
          <X className="size-2.5 opacity-70" />
        </button>
      ))}
      {people.by.map((key) => (
        <button
          key={`by-${key}`}
          type="button"
          onClick={() => people.onBy(people.by.filter((k) => k !== key))}
          title="Stop filtering by who filed it"
          className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-border px-1.5 py-px text-2xs leading-4 text-muted-foreground"
        >
          by {byLabel(key, people)}
          <X className="size-2.5 opacity-70" />
        </button>
      ))}
      {people.owners.map((key) => (
        <button
          key={`owner-${key}`}
          type="button"
          onClick={() => people.onOwners(people.owners.filter((k) => k !== key))}
          title="Stop filtering by whose it is"
          className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-border px-1.5 py-px text-2xs leading-4 text-muted-foreground"
        >
          {ownerLabel(key, people)}
          <X className="size-2.5 opacity-70" />
        </button>
      ))}
      <button
        type="button"
        onClick={() => {
          onKinds([]);
          people.onBy([]);
          people.onOwners([]);
          epics?.onChange([]);
        }}
        className="cursor-pointer px-1 text-2xs text-muted-foreground hover:text-foreground"
      >
        clear
      </button>
    </div>
  );
}

export function capital(word: string): string {
  return `${word[0].toUpperCase()}${word.slice(1)}`;
}
