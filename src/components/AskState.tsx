"use client";

import { useState } from "react";
import { Ban, ChevronDown, CircleCheck, CircleDashed, CircleDot, RotateCcw, UserRound, UsersRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { blockedOnName, blockedOnPerson, sinceDay, stateSet, stateWords, type PersonState } from "@/lib/domain/person-state";
import type { Todo } from "@/lib/domain/todos";
import PressRefusal from "./PressRefusal";
import { BlockPersonDialog, BlockTeamDialog } from "./AskStateDialogs";
import { useYou } from "./you-context";
import { useWrite, type Sender } from "./useWrite";
import { useStatePress, type Press, type StateMode } from "./useStatePress";

export type { StateMode } from "./useStatePress";

/* ---------------------------------------------------------------------------
 * Where a person stands on an Ask or a request (AFK-14300, drawn in *Where a
 * person stands on an Ask*): the control beside the steps' count, which
 * opens the menu of states. The box under it while it is blocked, and Done
 * my part, are `AskStateBox.tsx`'s; the two dialogs `AskStateDialogs.tsx`'s.
 * Each press is a `PATCH /api/todos/<id>` with `{ person }`, sent through
 * the sender its pane hands in, so a reader the gate refuses is drawn none.
 * ------------------------------------------------------------------------- */

/**
 * A pane's hold on where its person stands (AFK-14300): the state as the
 * pane's read gave it, or as a press here last wrote it, until the next read
 * brings another; the PATCH its presses send, where the gate lets the reader
 * steer it; whether the reader is the person it is blocked on; and when the
 * menu's Blocked on afk was last picked, which opens Can't do this….
 */
export function usePersonState(todo: Pick<Todo, "id" | "productId">, read: PersonState | null) {
  const [held, setHeld] = useState<{ from: PersonState | null; person: PersonState | null } | null>(null);
  const person = held?.from === read ? held.person : read;
  const setPerson = (p: PersonState | null) => setHeld({ from: read, person: p });
  const statePatch = useWrite("PATCH", `/api/todos/${encodeURIComponent(todo.id)}`, todo.productId);
  const you = useYou()?.id ?? null;
  const onYou = blockedOnPerson(person)?.id === you ? person?.by.id !== you : false;
  const [sendBackAt, setSendBackAt] = useState(0);
  return { person, setPerson, statePatch, onYou, sendBackAt, sendBack: () => setSendBackAt(Date.now()) };
}

/** Each state's mark, in its colour: Not started muted, On it mauve, Blocked on… peach. */
function StateMark({ state, raised = false }: { state: PersonState | null; raised?: boolean }) {
  if (state?.state === "blocked") return <Ban aria-hidden className="size-3.5 text-warning" />;
  const on = stateSet(state) || raised;
  return on ? <CircleDot aria-hidden className="size-3.5 text-primary" /> : <CircleDashed aria-hidden className="size-3.5 text-muted-foreground" />;
}

/** The control's words: a request reads Raised once raised, where nothing blocks it. */
function controlWords(state: PersonState | null, mode: StateMode, raised: boolean): string {
  const derived = mode === "request" && state?.state !== "blocked";
  if (!derived) return stateWords(state);
  return raised ? "Raised" : "Not started";
}

/**
 * Whose word the state is, where it is someone else's than the reader's: an
 * Admin reading an Ask Jo set reads "Jo Bell", never "you". Null where it is
 * theirs, unset, or read with no person (a Mac's one person).
 */
function useWhose(person: PersonState | null): string | null {
  const you = useYou()?.id ?? null;
  return you && stateSet(person) && person.by.id !== you ? person.by.name : null;
}

/** The control's head: the mark, the words, and since when, or Setting… while a press is out. */
function ControlHead({ person, words, raised, saving }: { person: PersonState | null; words: string; raised: boolean; saving: boolean }) {
  const since = stateSet(person) && !saving ? sinceDay(person.at) : null;
  return (
    <>
      <StateMark state={person} raised={raised} />
      <span className={person?.state === "blocked" ? "text-warning" : ""}>{saving ? "Setting…" : words}</span>
      {since && <span className="font-normal text-muted-foreground">since {since}</span>}
    </>
  );
}

/** What the control is handed: the todo, where its person stands, and the sender its presses go through. */
export interface StateControlProps {
  todo: Pick<Todo, "id" | "ref" | "title" | "productId">;
  person: PersonState | null;
  mode: StateMode;
  send: Sender | null;
  raised?: boolean;
  onSaved: (person: PersonState | null) => void;
  /** Blocked on afk: opens Can't do this…, the one form for it. */
  onSendBack?: () => void;
  /** Raised, on a request not raised yet: opens Mark raised…. */
  onRaise?: () => void;
}

/**
 * The state control (AFK-14300, board *The state control open*): where the
 * person stands and since when, which opens the menu. Not started and On it
 * set it at once; under Blocked on…, afk opens Can't do this… (`onSendBack`),
 * and one of our people and another team their dialogs. Done is not in the
 * menu: it stays the pane's own button. On a request, Raised opens Mark
 * raised… (`onRaise`), and only one of our people blocks it. Where `send`
 * is null the reader reads the state alone.
 */
export function StateControl(props: StateControlProps) {
  const { todo, person, mode, send, raised = false, onSaved } = props;
  const { saving, error, press } = useStatePress(send, onSaved);
  const [dialog, setDialog] = useState<"person" | "team" | null>(null);
  const words = controlWords(person, mode, raised);
  const whose = useWhose(person);
  const where = whose ? `Where ${whose} stands` : "Where you stand";
  const head = (
    <>
      {whose && <span className="font-normal">{whose} ·</span>}
      <ControlHead person={person} words={words} raised={raised} saving={saving} />
    </>
  );
  if (!send) return <span className="inline-flex items-center gap-1.5 text-xs">{head}</span>;
  const saved = (p: PersonState | null) => (setDialog(null), onSaved(p));
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="max-w-full gap-1.5" aria-label={`${where}: ${words}`} disabled={saving} focusableWhenDisabled />}>
          {head}
          <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[min(19rem,var(--available-width))]">
          <WhereItems {...props} raised={raised} press={press} label={where} />
          <DropdownMenuSeparator />
          <BlockedItems mode={mode} onSendBack={props.onSendBack} onDialog={setDialog} />
        </DropdownMenuContent>
      </DropdownMenu>
      <PressRefusal line={error} />
      {dialog === "person" && <BlockPersonDialog todo={todo} send={send} onClose={() => setDialog(null)} onSaved={saved} />}
      {dialog === "team" && <BlockTeamDialog todo={todo} send={send} onClose={() => setDialog(null)} onSaved={saved} />}
    </>
  );
}

/** The menu's first group, where the person stands: Not started and On it, or on a request Raised in On it's place. */
function WhereItems({ person, mode, raised, press, onRaise, label }: Pick<StateControlProps, "person" | "mode" | "onRaise"> & { raised: boolean; press: (p: Press) => Promise<boolean>; label: string }) {
  const request = mode === "request";
  const onIt = person?.state === "on_it";
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>{label}</DropdownMenuLabel>
      {!(request && raised) && <StateItem icon={<CircleDashed className="text-muted-foreground" />} label="Not started" current={!stateSet(person) && !raised} onClick={() => void press({ set: "not_started" })} />}
      {request ? (
        <StateItem icon={<CircleDot className="text-primary" />} label="Raised" current={raised && person?.state !== "blocked"} onClick={() => (raised ? void press({ set: "not_started" }) : onRaise?.())} />
      ) : (
        <StateItem icon={<CircleDot className="text-primary" />} label="On it" sub={onIt ? `since ${sinceDay(person.at)}` : undefined} current={onIt} onClick={() => void press({ set: "on_it" })} />
      )}
    </DropdownMenuGroup>
  );
}

/** The menu's second group, Blocked on…: afk where the steps are wrong (not on a request), one of our people (not for a Guest), and another team (an Ask's alone). */
function BlockedItems({ mode, onSendBack, onDialog }: { mode: StateMode; onSendBack?: () => void; onDialog: (d: "person" | "team") => void }) {
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>Blocked on…</DropdownMenuLabel>
      {mode !== "request" && onSendBack && <StateItem icon={<RotateCcw />} label="afk: the steps are wrong" sub="Can't do this…: back to the ops manager with what happened" onClick={onSendBack} />}
      {mode !== "guest" && <StateItem icon={<UserRound />} label="One of our people…" sub="It stays yours, and shows in their Yours too" onClick={() => onDialog("person")} />}
      {mode === "ask" && <StateItem icon={<UsersRound />} label="Another team…" sub="Link a request to them, or say what you need" onClick={() => onDialog("team")} />}
    </DropdownMenuGroup>
  );
}

/** One line of the menu: its mark, its words, a line under where it has one, and a tick on the state that stands. */
function StateItem({ icon, label, sub, current = false, onClick }: { icon: React.ReactNode; label: string; sub?: string; current?: boolean; onClick: () => void }) {
  return (
    <DropdownMenuItem onClick={onClick} className="items-start py-1.5">
      <span aria-hidden className="mt-0.5 [&_svg]:size-4">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm">{label}</span>
        {sub && <span className="text-2xs leading-snug text-muted-foreground">{sub}</span>}
      </span>
      {current && <CircleCheck aria-label="where it stands now" className="mt-0.5 text-primary" />}
    </DropdownMenuItem>
  );
}

/** Whose state the reader reads, where it isn't theirs: "Jo Bell · Blocked on you · since today". */
export function StateByline({ person }: { person: PersonState }) {
  const onYou = blockedOnPerson(person)?.id === (useYou()?.id ?? null);
  const words = onYou ? "Blocked on you" : person.block ? `Blocked on ${blockedOnName(person.block)}` : stateWords(person);
  return (
    <span className="inline-flex items-center gap-1.5 text-xs">
      <span>{person.by.name}</span>
      <StateMark state={person} />
      <span className={person.state === "blocked" ? "text-warning" : ""}>{words}</span>
      <span className="text-muted-foreground">since {sinceDay(person.at)}</span>
    </span>
  );
}
