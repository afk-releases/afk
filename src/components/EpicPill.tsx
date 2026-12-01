"use client";

import { useState, type MouseEvent } from "react";
import Link from "next/link";
import { Check } from "lucide-react";
import type { ProductEpic, TodoEpic } from "@/lib/domain/todos";
import { EXPLORATION_LABEL_MAX } from "@/lib/exploration-pill";
import { EPIC_COLOURS, epicColourName, type EpicColour } from "@/lib/epic-colour";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useWrite } from "./useWrite";
import PressRefusal from "./PressRefusal";

/**
 * An epic's pill (AFK-185, AFK-208): its label, or its ref where it has none,
 * in solid uppercase on the epic's stored colour, in that colour's own ink —
 * Jira's epic lozenge. It was an exploration's until epics were a thing of
 * their own; the geometry came with it unchanged. The colour is the epic's,
 * assigned once from a ring of twelve (AFK-617, `epic-colour.ts`): nothing
 * here derives one from a ref.
 *
 * A row can carry two registers of colour, and they part by weight rather than
 * palette, since the ring reuses the kinds' five hues: a stroked mark is a
 * kind, a solid pill is an epic.
 * The geometry is the kind chip's as it stood (`rounded-full px-1.5 py-px
 * text-2xs leading-4`), so an 18px pill sits on its band and a row that wears
 * one gains no height.
 *
 * The width is its line's and nothing else's (AFK-190). It used to be
 * `max-w-28` — 112px, fixed — while `--fs-2xs` steps 11px to 13px below `lg`,
 * so the box stayed put while the text grew ~18% and a twelve-to-fourteen
 * character label that read in full on a desktop lost its tail on a phone.
 * `EXPLORATION_LABEL_MAX` is what stops a label being too long; the container
 * is what stops it being too wide. `truncate` with `max-w-full` is the pair
 * that says so: where the row genuinely has run out the tail ellipsises,
 * rather than the pill wrapping to two lines and taking the row's level top
 * with it. `shrink-0` keeps it out of the competition for a band's slack — a
 * band that cannot hold the pill and its siblings wraps, and the pill reads
 * in full on a line of its own.
 *
 * The fills and inks are spelled out because Tailwind finds class names by
 * reading the source, and a `bg-pill-${colour}` it never saw would paint
 * nothing.
 */
export const EPIC_FILL: Record<EpicColour, string> = {
  red: "bg-pill-red text-pill-red-foreground",
  petrol: "bg-pill-petrol text-pill-petrol-foreground",
  yellow: "bg-pill-yellow text-pill-yellow-foreground",
  indigo: "bg-pill-indigo text-pill-indigo-foreground",
  green: "bg-pill-green text-pill-green-foreground",
  orange: "bg-pill-orange text-pill-orange-foreground",
  blue: "bg-pill-blue text-pill-blue-foreground",
  olive: "bg-pill-olive text-pill-olive-foreground",
  pink: "bg-pill-pink text-pill-pink-foreground",
  slate: "bg-pill-slate text-pill-slate-foreground",
  teal: "bg-pill-teal text-pill-teal-foreground",
  purple: "bg-pill-purple text-pill-purple-foreground",
};

/**
 * A pill that is a control meets the desk's 24px floor (AFK-2086, Q8) and
 * looks no bigger: a transparent 3px border with the fill clipped inside it
 * grows its box from 18px to 24, and a negative margin gives the 6px back, so
 * its row is as dense as before. The border is on all four sides (AFK-3211),
 * so each corner loses as much width as height and the ends stay round; its
 * cap grows by the border, so a truncated pill shows as much; and a floor on
 * its width covers a one- or two-letter label.
 */
const DESK_TARGET =
  "lg:-m-[3px] lg:min-w-6 lg:text-center lg:max-w-[calc(100%+6px)] lg:border-[3px] lg:border-transparent lg:bg-clip-padding";

/**
 * Below `lg` the same pill meets the phone's 44pt floor (AFK-2089) the same
 * way, on all four sides: a transparent 13px border with the fill clipped
 * inside it, given back by a negative margin. On every side, so each corner
 * loses as much width as height and the ends stay round; its cap grows by
 * the border, so a truncated pill shows as much; and a floor on its width
 * covers a short label.
 */
const PHONE_TARGET =
  "max-lg:-m-[13px] max-lg:min-w-11 max-lg:text-center max-lg:max-w-[calc(100%+26px)] max-lg:border-[13px] max-lg:border-transparent max-lg:bg-clip-padding";

/**
 * The same pill on a pane's line under its header row: the line above a
 * todo's title, beside its kind's and size's pills (AFK-3404, AFK-3406), and
 * the epic pane's label editor. There the border gives back only its left
 * side, into the pane's 16px padding, so the fill still lines up with the
 * title; above, below and after it takes its room, so its box stays inside its
 * line, clear of the header row's boxes and of the kind pill's (AFK-4470).
 */
const PHONE_TARGET_LINE =
  "max-lg:-ml-[13px] max-lg:min-w-11 max-lg:text-center max-lg:max-w-[calc(100%+13px)] max-lg:border-[13px] max-lg:border-transparent max-lg:bg-clip-padding";

function pillClass(colour: EpicColour, whole = false, control = false): string {
  // `whole` is a pane's line under its header row (AFK-215, AFK-228): the pill
  // leads it, and the kind's and size's pills after it wrap to a line of their
  // own before it gives way (AFK-3404), so a label too long for the pane wraps
  // inside the pill rather than losing its tail.
  const fit = whole ? "whitespace-normal wrap-anywhere" : "truncate";
  const target = control ? ` ${DESK_TARGET} ${whole ? PHONE_TARGET_LINE : PHONE_TARGET}` : "";
  return `inline-block max-w-full shrink-0 ${fit} rounded-full px-1.5 py-px align-middle text-2xs leading-4 font-medium uppercase tracking-wide ${EPIC_FILL[colour]}${target}`;
}

/** What hovering a pill says: the ref, and the heading where the host has it. */
function pillTitle(ref: string, label: string | null, title?: string): string {
  return title ? `${ref} · ${title}` : label ? `${ref} · ${label}` : ref;
}

/** The pill with nothing behind it: on a card a hovered ref opens, which is itself a link. */
export default function EpicPill({
  refId,
  label,
  colour,
  title,
  className = "",
}: {
  refId: string;
  label: string | null;
  colour: EpicColour;
  /** The epic's heading, where the host has it — what hovering says. */
  title?: string;
  className?: string;
}) {
  return (
    <span title={pillTitle(refId, label, title)} className={`${pillClass(colour)} ${className}`}>
      {label ?? refId}
    </span>
  );
}

/**
 * Upkeep's chip, where an epic's pill would be: the work nobody owns, on
 * upkeep's row on Plan and its breakdown and on an Up next card (AFK-1995).
 * Outlined and solid, in the pill's geometry.
 */
export function UpkeepChip() {
  return (
    <span className="inline-block max-w-full shrink-0 truncate rounded-full border border-border px-1.5 py-px align-middle text-2xs leading-4 text-muted-foreground">
      Upkeep
    </span>
  );
}

/**
 * The pill on a todo (AFK-208): the epic it is in, on an Activity card, a row
 * of Todos' flat list and the line above a todo's title in its pane, and the
 * way into it. Plan's rows draw the inert `EpicPill`.
 *
 * A press opens the epic by the server's own link (`epicHref`, its container
 * on its home product) and stops at the pill, since the row it sits in
 * selects itself on click. Where the surface can open it without leaving —
 * the Todos pane, which draws the epic's pane in place — `onOpen` does that
 * and says so; a modified click is still a link, and still opens a tab. No
 * hover card: the title names the epic, and nothing else on a row has one,
 * its own ref included.
 */
export function EpicPillLink({
  epic,
  onOpen,
  whole = false,
}: {
  epic: TodoEpic;
  /** Open it in place, where the surface can: true when it did, and the link does not go. */
  onOpen?: (epic: TodoEpic) => boolean;
  /** Every character, wrapping if it must — for the pill leading a pane's line under its header row. */
  whole?: boolean;
}) {
  return (
    <Link
      href={epic.href}
      title={`${pillTitle(epic.ref, epic.label, epic.title)} — click to open`}
      onClick={(e) => {
        e.stopPropagation();
        if (onOpen && plainClick(e) && onOpen(epic)) e.preventDefault();
      }}
      className={`${pillClass(epic.colour, whole, true)} cursor-pointer no-underline transition-opacity hover:opacity-85`}
    >
      {epic.label ?? epic.ref}
    </Link>
  );
}

/**
 * A press that means *open it here*: the main button, no modifier. A middle
 * click, ⌘ or ⇧ is the reader asking for a tab or a window, which a link does
 * by itself.
 */
export function plainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/**
 * The pill on a line of its own under the epic pane's header row (AFK-228),
 * whole as the todo pane's is, with the label's editor behind it, on
 * `RefPrefixCard`'s anatomy: one input, what leaving it empty does, Cancel
 * and Save. It writes through `PATCH /api/epics/[id]`, as
 * `update_epic`'s `label` does, and the last writer wins.
 *
 * Under the label, the colour (AFK-617): the ring's twelve as round swatches
 * in two rows of six. The current one is pressed and carries a check in its
 * ink; one another live epic of this product already wears carries a dot,
 * and names that epic, since a person recolouring is usually choosing away
 * from a clash. The pill above previews the pick, and the one Save writes the
 * label and the colour together. Only a person picks: no session tool takes
 * a colour.
 *
 * Only here: on a row the pill is the way to the epic, and a press there that
 * opened an editor would be the wrong door. Membership is not a human's to
 * write (ADR 0025); the words are.
 */
export function EpicLabelEditor({
  productId,
  epicId,
  refId,
  label,
  colour,
  neighbours,
  productName,
  title,
  onSaved,
  readOnly = false,
}: {
  /** Drawn as the pill alone, for a reader the gate wouldn't let write it (AFK-1267). */
  readOnly?: boolean;
  /** Its home product, whose Members write its words. */
  productId: string;
  epicId: string;
  refId: string;
  label: string | null;
  colour: EpicColour;
  /** The other live epics homed on its product — who already wears which colour. */
  neighbours: ProductEpic["neighbours"];
  /** Its home product, named — where those neighbours live. */
  productName: string;
  title: string;
  /**
   * The label was written; the host refreshes whatever it drew the pill
   * from. Saving… stands until a promise it returns resolves.
   */
  onSaved: () => unknown;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(label ?? "");
  const [picked, setPicked] = useState<EpicColour>(colour);
  const [saving, setSaving] = useState(false);
  // A refused save reads inside the popover, as role="alert" (AFK-11246).
  const [error, setError] = useState<string | null>(null);
  // A Member's of its home product, as the route's need says (AFK-1267, AFK-2771).
  const send = useWrite("PATCH", `/api/epics/${encodeURIComponent(epicId)}`, productId);

  async function save() {
    if (!send) return;
    setSaving(true);
    setError(null);
    const res = await send<{ error?: string }>({
      body: { label: draft, colour: picked },
    });
    if (!res.ok) {
      setSaving(false);
      setError(res.line);
      return;
    }
    await onSaved();
    setSaving(false);
    setOpen(false);
  }

  if (readOnly || !send) {
    return (
      <span title={pillTitle(refId, label, title)} className={pillClass(colour, true)}>
        {label ?? refId}
      </span>
    );
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        // Re-read from the epic each time it opens: an exploration may have
        // renamed it under an abandoned draft.
        if (next) {
          setDraft(label ?? "");
          setPicked(colour);
          setError(null);
        }
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            title={`${pillTitle(refId, label, title)} — click to change the label and colour`}
            className={`${pillClass(open ? picked : colour, true, true)} cursor-pointer transition-opacity hover:opacity-85`}
          />
        }
      >
        {label ?? refId}
      </PopoverTrigger>
      <PopoverContent align="start">
        <p className="text-xs text-muted-foreground">
          The words {refId}&apos;s pill shows, here and on every todo in it. One to three is
          plenty.
        </p>
        <Input
          autoFocus
          value={draft}
          maxLength={EXPLORATION_LABEL_MAX}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !saving) save();
          }}
          placeholder={refId}
        />
        <p className="text-xs text-muted-foreground">Leave empty to show {refId}.</p>
        <ColourSwatches
          picked={picked}
          onPick={setPicked}
          neighbours={neighbours}
          productName={productName}
        />
        <PressRefusal line={error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button size="sm" onClick={save} disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Which neighbour wears each colour, the first named where several do. */
function wornBy(neighbours: ProductEpic["neighbours"]): Partial<Record<EpicColour, string>> {
  const out: Partial<Record<EpicColour, string>> = {};
  for (const n of neighbours) out[n.colour] ??= n.label ?? n.ref;
  return out;
}

/** The label popover's "Its colour" fieldset (AFK-617). */
function ColourSwatches({
  picked,
  onPick,
  neighbours,
  productName,
}: {
  picked: EpicColour;
  onPick: (colour: EpicColour) => void;
  neighbours: ProductEpic["neighbours"];
  productName: string;
}) {
  const worn = wornBy(neighbours);
  return (
    <fieldset className="mt-1 flex flex-col gap-2">
      <legend className="mb-2 text-xs text-muted-foreground">Colour</legend>
      <div className="grid grid-cols-6 justify-items-center gap-2">
        {EPIC_COLOURS.map((c) => {
          const selected = c === picked;
          const by = worn[c];
          const name = by ? `${epicColourName(c)} — ${by} uses it` : epicColourName(c);
          return (
            <button
              key={c}
              type="button"
              aria-label={name}
              aria-pressed={selected}
              title={name}
              onClick={() => onPick(c)}
              className={`flex size-[34px] cursor-pointer items-center justify-center rounded-full ${EPIC_FILL[c]} ${
                selected ? "ring-2 ring-foreground ring-offset-2 ring-offset-popover" : ""
              }`}
            >
              {selected ? (
                <Check className="size-4" strokeWidth={2.5} aria-hidden />
              ) : by ? (
                <span className="size-1.5 rounded-full bg-current opacity-75" aria-hidden />
              ) : null}
            </button>
          );
        })}
      </div>
      {Object.keys(worn).length > 0 && (
        <p className="flex items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground" aria-hidden />
          Another live epic in {productName} uses it
        </p>
      )}
    </fieldset>
  );
}
