"use client";

import { useState } from "react";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useWrite, type Sender } from "./useWrite";
import { ReadFailed } from "./Loading";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/** What `/api/todos/<id>/tools` answers: whether the todo's Dos reach afk's tools as a shell command. */
interface Tools {
  toolsByCommand: boolean;
}

const SAME = "Same as the account";
const COMMAND = "As a shell command";

/**
 * How a todo's Dos reach afk's tools (AFK-7507), built as the Runs on row
 * is: the value, then *Change…* for an Admin at All clients, which opens a
 * menu of the two ways and reads *Changing…* until afk answers (AFK-4644)
 * and the row is read again, a refusal read beside it (AFK-11246).
 * At the default it reads "Same as the account", since the Do then takes
 * what its account gives. Everyone else sees the value alone, on open and
 * closed todos alike. The server checks the same.
 */
export default function ToolsLine({ todoId }: { todoId: string }) {
  const endpoint = `/api/todos/${encodeURIComponent(todoId)}/tools`;
  // Read once per view: it changes only by this row's own press, which reads it again.
  const { data, refresh, failure } = useDetail<Tools>(endpoint, { pollMs: null });
  // The route asks an Admin at All clients, so nobody else is drawn the press.
  const send = useWrite("PATCH", endpoint, { kind: "all" });
  // A first read that failed says so in afk's words, rather than waiting for good: nothing reads it again.
  if (!data && failure) return <ReadFailed inline failure={failure} name="Tools" />;
  if (!data) return <span className="text-muted-foreground">…</span>;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-2">
      <span className={data.toolsByCommand ? "min-w-0 truncate" : "min-w-0 truncate text-muted-foreground"}>{data.toolsByCommand ? COMMAND : SAME}</span>
      {send && <ChangeTools send={send} byCommand={data.toolsByCommand} onChanged={refresh} />}
    </span>
  );
}

function ChangeTools({ send, byCommand, onChanged }: { send: Sender; byCommand: boolean; onChanged: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  // The menu closes at the pick, so its trigger reads Changing… and locks until afk answers (AFK-4644).
  const [changing, setChanging] = useState(false);
  const { failure, saying } = usePressFailure();
  const set = async (toolsByCommand: boolean) => {
    setOpen(false);
    setChanging(true);
    try {
      const res = await saying("Couldn't change how this todo's Do reaches afk's tools", send({ body: { toolsByCommand } }));
      if (res.ok) await onChanged();
    } finally {
      setChanging(false);
    }
  };
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger render={<Button variant="link" size="xs" className="px-0 text-primary" disabled={changing} focusableWhenDisabled />}>
          {changing ? "Changing…" : "Change…"}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          <DropdownMenuItem disabled={!byCommand} onClick={() => void set(false)}>
            {SAME}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={byCommand} onClick={() => void set(true)}>
            {COMMAND}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <PressRefusal as="span" line={failure} className="min-w-0" />
    </>
  );
}
