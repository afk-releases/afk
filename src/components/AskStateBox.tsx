"use client";

import { useState } from "react";
import Link from "next/link";
import { CircleAlert, CircleCheck, CircleDot, Link2, LoaderCircle, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { teamBlockOf, teamBox, type BlockOnPerson, type BlockOnTeam, type PersonState } from "@/lib/domain/person-state";
import type { Todo } from "@/lib/domain/todos";
import PressRefusal from "./PressRefusal";
import RefText from "./RefText";
import { BlockTeamDialog, useClientOf } from "./AskStateDialogs";
import { useStatePress, type StateMode } from "./useStatePress";
import type { Sender } from "./useWrite";

/* ---------------------------------------------------------------------------
 * The box under the state control while it is blocked (AFK-14300, boards
 * *Blocked on Ana Ruiz*, *afk writing the request*, *afk couldn't file a
 * request* and *The Ask's todo page*), and the box the person it is blocked
 * on reads, with Done my part (board *Blocked on you*).
 * ------------------------------------------------------------------------- */

/** What the box is handed: the todo, where its person stands, and the sender its presses go through. */
interface BoxProps {
  todo: Pick<Todo, "id" | "ref" | "title" | "productId">;
  person: PersonState | null;
  mode: StateMode;
  send: Sender | null;
  onSaved: (person: PersonState | null) => void;
}

/**
 * The box under the control while it is blocked: on one of our people, the
 * reason, where else it sits, and Set back to On it; on another team, afk
 * writing, why it couldn't, or the request it waits on. Nothing while it
 * isn't blocked.
 */
export function BlockedBox(props: BoxProps) {
  const { person, mode, send, onSaved } = props;
  const { saving, error, press } = useStatePress(send, onSaved);
  const back = send ? <SetBack saving={saving} mode={mode} onPress={() => void press({ set: mode === "request" ? "not_started" : "on_it" })} /> : null;
  const onPerson = person?.state === "blocked" ? person.block : null;
  if (onPerson?.on === "person") return <PersonBox block={onPerson} back={back} error={error} />;
  const team = teamBlockOf(person);
  return team ? <TeamBox {...props} block={team} back={back} error={error} /> : null;
}

/** The box of a block on one of our people: the reason, where else it sits, and Set back to On it. */
function PersonBox({ block, back, error }: { block: BlockOnPerson; back: React.ReactNode; error: string | null }) {
  return (
    <div className="mt-2 rounded-md border border-border bg-card p-3">
      <p className="text-sm">&ldquo;{block.why}&rdquo;</p>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <span className="mr-auto text-xs text-muted-foreground">In {block.person.name}&rsquo;s Yours until they press Done my part.</span>
        {back}
      </div>
      <PressRefusal line={error} />
    </div>
  );
}

/** Set back to On it, or on a request the block taken off, each with its own word while afk answers; it tells nobody. */
function SetBack({ saving, mode, onPress }: { saving: boolean; mode: StateMode; onPress: () => void }) {
  const [words, word] = mode === "request" ? ["Take the block off", "Taking the block off…"] : ["Set back to On it", "Setting back…"];
  return (
    <Button variant="outline" size="sm" className="gap-1.5" disabled={saving} focusableWhenDisabled onClick={onPress}>
      <CircleDot aria-hidden className="size-3.5" />
      {saving ? word : words}
    </Button>
  );
}

/** The box of a block on another team: afk writing, why it couldn't with the presses to put it right, or the request it waits on; and Set back to On it. */
function TeamBox({ todo, person, send, onSaved, block, back, error }: BoxProps & { block: BlockOnTeam; back: React.ReactNode; error: string | null }) {
  const [dialog, setDialog] = useState<"words" | "link" | null>(null);
  const box = teamBox(person)!;
  const words = box.kind === "request" ? null : box.words;
  return (
    <div className="mt-2 rounded-md border border-border bg-card p-3 text-sm">
      <TeamBand box={box} team={block.team.name} />
      <Quoted words={words} />
      {box.kind === "request" && <WaitsOn todo={todo} request={box.request} team={block.team} />}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <TeamBoxPresses kind={box.kind} team={block.team.name} onOpen={send ? setDialog : null} />
        {back}
      </div>
      <PressRefusal line={error} />
      {dialog && <ReopenDialog todo={todo} send={send} team={block.team.id} words={words} linking={dialog === "link"} onClose={() => setDialog(null)} onSaved={onSaved} />}
    </div>
  );
}

/** The person's words, quoted, where afk writes or couldn't write the request from them. */
function Quoted({ words }: { words: string | null }) {
  return words ? <blockquote className="mt-2 border-l-2 border-border pl-3 text-sm italic text-muted-foreground">{words}</blockquote> : null;
}

/** What a team block's box offers beside Set back: where afk's request goes while it writes, or the presses that put right one it couldn't file. */
function TeamBoxPresses({ kind, team, onOpen }: { kind: "request" | "writing" | "failed"; team: string; onOpen: ((d: "words" | "link") => void) | null }) {
  if (kind === "writing") return <span className="mr-auto text-xs text-muted-foreground">It goes into {team}&rsquo;s Inbox item.</span>;
  return kind === "failed" && onOpen ? <MendPresses onOpen={onOpen} /> : null;
}

/** The team dialog opened again from the box, at the words or at the requests to link; nothing for a reader with no sender. */
function ReopenDialog({ todo, send, team, words, linking, onClose, onSaved }: Pick<BoxProps, "todo" | "send" | "onSaved"> & { team: string; words: string | null; linking: boolean; onClose: () => void }) {
  if (!send) return null;
  return <BlockTeamDialog todo={todo} send={send} start={{ team, words: words ?? "", linking }} onClose={onClose} onSaved={(p) => (onClose(), onSaved(p))} />;
}

/** The band atop a team block's box: afk writing, in mauve with a turning circle, or why it couldn't, in peach; nothing once a request stands. */
function TeamBand({ box, team }: { box: NonNullable<ReturnType<typeof teamBox>>; team: string }) {
  if (box.kind === "writing") {
    return (
      <p role="status" className="flex items-center gap-2 rounded-md bg-primary-soft px-2.5 py-1.5 text-xs font-medium text-primary">
        <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
        afk is writing the request from your words…
      </p>
    );
  }
  if (box.kind !== "failed") return null;
  return (
    <p role="status" className="flex items-start gap-2 rounded-md bg-warning-soft px-2.5 py-1.5 text-xs text-warning">
      <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>{failedWords(box.refused, team)}</span>
    </p>
  );
}

/** Why afk couldn't file a request from the person's words: the judge's reason, or that the session ended without one. */
function failedWords(refused: string | null, team: string): string {
  if (!refused) return "afk couldn't write the request this time.";
  return `afk couldn't file a request from your words: ${refused.replace(/^\w+: /, "")} Say what you need from ${team}, to know or to have done.`;
}

/** Change your words… and Link an open request…, which put right a request afk couldn't file. */
function MendPresses({ onOpen }: { onOpen: (d: "words" | "link") => void }) {
  return (
    <>
      <Button variant="outline" size="sm" className="gap-1.5" onClick={() => onOpen("words")}>
        <Pencil aria-hidden className="size-3.5" />
        Change your words…
      </Button>
      <Button variant="outline" size="sm" className="gap-1.5" onClick={() => onOpen("link")}>
        <Link2 aria-hidden className="size-3.5" />
        Link an open request…
      </Button>
    </>
  );
}

/** The request a block waits on, once one is linked or filed, when the block lifts, and the team's Inbox item; unnamed where it is on a product the reader can't open. */
function WaitsOn({ todo, request, team }: { todo: Pick<Todo, "productId">; request: { ref: string }; team: { id: string; name: string } }) {
  const client = useClientOf(todo.productId);
  return (
    <p className="text-sm">
      <RefText text={request.ref ? `Waits on ${request.ref}, a request to ${team.name}.` : `Waits on a request to ${team.name}, on a product you can't open.`} />
      <span className="block text-xs text-muted-foreground">Lifts to On it once {team.name} answers.</span>
      {client && (
        <Link href={`/c/${client.slug}/inbox?item=${encodeURIComponent(`team:${team.id}`)}`} className="mt-1 inline-block text-xs font-medium hover:underline">
          Open the team&rsquo;s Inbox item
        </Link>
      )}
    </p>
  );
}

/**
 * What the person an Ask is blocked on reads above its steps (board
 * *Blocked on you*): whose Ask it is, their reason, and Done my part, their
 * one press, which tells them once and puts it back to On it.
 */
export function BlockedOnYou({ person, send, onSaved }: { person: PersonState; send: Sender | null; onSaved: (person: PersonState | null) => void }) {
  const { saving, error, press } = useStatePress(send, onSaved);
  const why = (person.block as BlockOnPerson | null)?.why ?? "";
  return (
    <div className="mt-2 rounded-md bg-warning-soft p-3">
      <p className="text-sm">
        <span className="font-medium">{person.by.name}:</span> &ldquo;{why}&rdquo;
      </p>
      {send && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button size="sm" className="gap-1.5" disabled={saving} focusableWhenDisabled onClick={() => void press({ set: "done_my_part" })}>
            <CircleCheck aria-hidden className="size-3.5" />
            {saving ? "Telling them…" : "Done my part"}
          </Button>
          <span className="text-xs text-muted-foreground">
            Tells {person.by.name}, and puts the Ask back to On it. It stays {person.by.name}&rsquo;s.
          </span>
        </div>
      )}
      <PressRefusal line={error} />
    </div>
  );
}
