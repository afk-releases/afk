"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Briefcase, Check, ChevronDown, Search } from "lucide-react";
import type { WhereClient } from "@/lib/domain/activity";
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";

/* ---------------------------------------------------------------------------
 * Where a thing belongs: one control.
 *
 * The exploration composer asks it "which product, or which whole client"
 * (AFK-323). The `clients` switch is whether the client rows and the
 * `All of <client>` entries appear; off, it asks "which product" alone, as
 * Backlog's Add todo dialog did until hand-written todos went (AFK-662).
 *
 * Products are grouped under their client rather than listed flat: a flat list
 * has to put the client's name on every row, which eats the width the product
 * name needs, and it cannot say "all of this one" at all. `All of <client>` is
 * last in its group because it is the rarer choice — you explore a product
 * most days and a portfolio rarely.
 *
 * Controlled, with no memory of its own. Where the value comes from — the last
 * place used, a filter that has narrowed to one, nothing at all — is the
 * caller's question. `useWhereMemory` below is the remembering half.
 * ------------------------------------------------------------------------- */

/** A place, as it travels: which rung, and which row on it. */
export interface WhereValue {
  id: string;
  altitude: "product" | "client";
}

export function sameWhere(a: WhereValue | null, b: WhereValue | null): boolean {
  return a?.id === b?.id && a?.altitude === b?.altitude;
}

/** What a place is called, or null where it is no longer one. */
export function whereLabel(places: WhereClient[], value: WhereValue | null): string | null {
  if (!value) return null;
  if (value.altitude === "client") {
    const client = places.find((c) => c.id === value.id);
    return client ? `all of ${client.name}` : null;
  }
  for (const client of places) {
    const product = client.products.find((p) => p.id === value.id);
    if (product) return product.name;
  }
  return null;
}

/**
 * The place last used here, per viewer, in `localStorage` — one key per use,
 * because "where I last started an exploration" and "which product I last
 * added a todo to" are different habits and sharing a key would have each
 * overwrite the other.
 *
 * Read after mount, never during render: `localStorage` does not exist on the
 * server, and seeding state from it would tear hydration. `loaded` is what
 * tells a caller the difference between "nothing is remembered" and "we have
 * not looked yet" — which matters, because the first draws `Choose where…`
 * with Start off and the second would draw it wrongly for one frame.
 */
export function useWhereMemory(
  key: string,
): { remembered: WhereValue | null; remember: (value: WhereValue) => void; loaded: boolean } {
  const [remembered, setRemembered] = useState<WhereValue | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<WhereValue>;
        if (
          typeof parsed?.id === "string" &&
          (parsed.altitude === "product" || parsed.altitude === "client")
        ) {
          setRemembered({ id: parsed.id, altitude: parsed.altitude });
        }
      }
    } catch {
      // Storage unavailable or the stored value is rubbish: nothing remembered.
    }
    setLoaded(true);
  }, [key]);

  const remember = useCallback(
    (value: WhereValue) => {
      setRemembered(value);
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        // The choice just won't outlive the tab. Not worth telling anyone.
      }
    },
    [key],
  );

  return { remembered, remember, loaded };
}

/**
 * Whether a place still exists to be picked — a product that has since been
 * archived or deleted, or a client remembered by a picker that no longer
 * offers clients, is not a place any more, and a caller seeding from memory
 * must fall back to asking rather than start somewhere gone.
 */
export function wherePlaceExists(
  places: WhereClient[],
  value: WhereValue | null,
  clients: boolean,
): boolean {
  if (!value) return false;
  if (value.altitude === "client") {
    return clients && places.some((c) => c.id === value.id);
  }
  return places.some((c) => c.products.some((p) => p.id === value.id));
}

/** One row of the list: a product, or the whole of its client. */
interface PlaceItem extends WhereValue {
  name: string;
  meta?: string;
}

/** A client's rows, as base UI's combobox groups them. */
interface PlaceGroup {
  value: string;
  name: string;
  items: PlaceItem[];
}

export default function WherePicker({
  places,
  value,
  onChange,
  clients = false,
  clientPickable,
  disabled = false,
  unset = "Choose where…",
  trigger,
  side = "top",
  align = "start",
}: {
  places: WhereClient[];
  value: WhereValue | null;
  onChange: (value: WhereValue) => void;
  /** Client rows and the `All of <client>` entries. Off: products only. */
  clients?: boolean;
  /** Which clients' `All of <client>` to offer, where `clients` is on: absent, each (AFK-1267). */
  clientPickable?: (clientId: string) => boolean;
  disabled?: boolean;
  /** What the trigger reads with nothing picked — never a silent default. */
  unset?: string;
  /**
   * The caller's own trigger, given what to say. Absent draws the composer's
   * chip. Backlog's dialog draws a full-width form field instead, which is
   * why this is a seam and not a class name.
   */
  trigger?: (state: { label: string; chosen: boolean }) => React.ReactElement;
  side?: "top" | "bottom";
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const chosen = whereLabel(places, value);
  const label = chosen ?? unset;

  // Every row there is to pick, grouped by client, `All of <client>` last in
  // its group because it is the rarer choice.
  const groups = useMemo<PlaceGroup[]>(
    () =>
      places.map((c) => ({
        value: c.id,
        name: c.name,
        items: [
          ...c.products.map((p): PlaceItem => ({ id: p.id, altitude: "product", name: p.name, meta: p.meta })),
          ...(clients && (clientPickable?.(c.id) ?? true)
            ? [{ id: c.id, altitude: "client", name: `All of ${c.name}`, meta: "no one product" } satisfies PlaceItem]
            : []),
        ],
      })),
    [places, clients, clientPickable],
  );

  // Matching is on the name a row shows, so typing "personal" finds both the
  // client's own entry and nothing else, and typing a product's name finds it
  // under whichever client owns it. A group shown keeps its `All of`.
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return groups;
    return groups
      .map((g) => ({
        ...g,
        items: g.items.filter((i) => i.altitude === "client" || i.name.toLowerCase().includes(needle)),
        matched: g.items.some((i) => i.altitude === "product" && i.name.toLowerCase().includes(needle)),
      }))
      .filter((g) => g.matched || (clients && g.name.toLowerCase().includes(needle)))
      .map(({ matched: _, ...g }) => g);
  }, [groups, query, clients]);

  const selected = useMemo(
    () => groups.flatMap((g) => g.items).find((i) => sameWhere(i, value)) ?? null,
    [groups, value],
  );

  return (
    <Combobox<PlaceItem>
      items={groups}
      filteredItems={shown}
      value={selected}
      onValueChange={(next) => {
        if (next) onChange({ id: next.id, altitude: next.altitude });
      }}
      isItemEqualToValue={sameWhere}
      itemToStringLabel={(item) => item.name}
      inputValue={query}
      onInputValueChange={setQuery}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
      disabled={disabled}
    >
      <ComboboxTrigger
        aria-label={TRIGGER_NAME}
        render={
          trigger?.({ label, chosen: chosen !== null }) ?? (
            <button
              type="button"
              title={TRIGGER_NAME}
              // Unchosen it does not shrink: it is the sentence that says
              // why Start is off, and half of it says nothing. Chosen, the
              // place's name wraps at its spaces inside it, never cut, since
              // two places can differ only in their last words (AFK-10156):
              // the footer gives it a line of its own where it and the model
              // dial can't share one, and it grows taller past that line.
              className={`flex min-h-11 items-center gap-1.5 rounded-[5px] border border-border px-2 py-1 text-left text-xs font-medium hover:bg-card disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-[26px] ${
                chosen
                  ? "min-w-0 bg-secondary text-foreground"
                  : "shrink-0 bg-transparent text-warning"
              }`}
            >
              {chosen && <span className="shrink-0 font-normal text-muted-foreground">in</span>}
              <span className="min-w-0 wrap-anywhere">{label}</span>
              <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
            </button>
          )
        }
      />
      <ComboboxContent
        side={side}
        align={align}
        aria-label={TRIGGER_NAME}
        className="max-h-[min(24rem,var(--available-height))] w-[min(20rem,var(--available-width))] overflow-y-auto p-1"
      >
        {/* There for the day there are forty products. Down and Up move
            through every row from here, across the clients; Enter picks the
            highlighted one and Escape closes. Base UI focuses it on a click
            or a key, and leaves a touch on the popup so a phone's keyboard
            doesn't cover the list. */}
        <div className="mb-1 flex items-center gap-2 border-b border-border px-2 py-1.5">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <ComboboxInput
            placeholder={clients ? "Find a product or client…" : "Find a product…"}
            aria-label={clients ? "Find a product or client" : "Find a product"}
          />
        </div>

        <ComboboxEmpty className="text-xs">Nothing matches.</ComboboxEmpty>
        <ComboboxList aria-label={clients ? "Products and clients" : "Products"}>
          {(group: PlaceGroup) => (
            <ComboboxGroup key={group.value} items={group.items}>
              {/* The client's name labels its group whether or not clients can
                  be picked: it is what makes a product name legible without
                  repeating the client on every row. */}
              <ComboboxLabel className="px-2 pt-1.5 pb-0.5 text-2xs">{group.name}</ComboboxLabel>
              <ComboboxCollection>
                {(item: PlaceItem) => <Option key={`${item.altitude}:${item.id}`} item={item} />}
              </ComboboxCollection>
              {group.items.length === 0 && !clients && (
                <p className="px-2 pb-1 text-2xs text-muted-foreground">No live products.</p>
              )}
            </ComboboxGroup>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

/** The trigger's name, and the popup's: what the picker sets, never the place it shows. */
const TRIGGER_NAME = "Where this exploration belongs";

/** One row. The tick marks what is picked; `meta` is the caller's word at the end. */
function Option({ item }: { item: PlaceItem }) {
  return (
    <ComboboxItem
      value={item}
      className="min-h-11 gap-2 rounded-[5px] px-2 py-1 text-left data-selected:bg-secondary data-highlighted:bg-accent lg:min-h-8"
    >
      {item.altitude === "client" && <Briefcase className="size-3.5 shrink-0 text-muted-foreground" />}
      {/* Whole, wrapping at its spaces: a long client's name outgrows its row at every width (AFK-10156). */}
      <span className="min-w-0 flex-1 wrap-anywhere">{item.name}</span>
      {item.meta && <span className="shrink-0 text-2xs text-muted-foreground">{item.meta}</span>}
      <ComboboxItemIndicator render={<Check className="size-3.5 shrink-0 text-primary" />} />
    </ComboboxItem>
  );
}
