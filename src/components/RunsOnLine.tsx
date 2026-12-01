"use client";

import { useState } from "react";
import { readReply, useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useWrite, type Sender } from "./useWrite";
import { ReadFailed } from "./Loading";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/** What `/api/todos/<id>/account` answers: the pin, the Kiro model named on it, the product's name, and for an Admin at All clients the accounts it may name. */
interface RunsOn {
  account: { id: string; name: string; kiro?: boolean } | null;
  model?: string | null;
  product: { name: string };
  options?: { id: string; name: string }[];
}

/** What `?models=1` answers: the pinned seat's own list, and the Kiro ID the dials give the Do now. */
interface ModelChoices {
  models: { id: string; name: string }[];
  settings: string | null;
}

/** A Kiro model's ID as the line reads it: Kiro's Auto as "Auto", any other as its ID (AFK-8575). */
const modelWords = (id: string) => (id === "auto" ? "Auto" : id);

/**
 * The account a todo's Do runs on (AFK-7264), built like the Owner row: the
 * value, then *Change…* for an Admin at All clients, which opens a menu of
 * the accounts the todo's client may run on and reads *Changing…* until afk
 * answers (AFK-4644). Unpinned, it reads "Same as <product>", as the Pool
 * card's first option reads. Everyone else sees the value alone, on open and
 * closed todos alike. The server checks the same.
 *
 * Pinned to a Kiro account, the value also names the Kiro model chosen for
 * the todo's Do, "Dev Squad Kiro · Auto" (AFK-8575), and an Admin at All
 * clients gets *Model…* beside *Change…*: a menu of the seat's own models,
 * read as it opens, under "Same as Settings (<the ID the dials give>)".
 * Either press reads Changing… until the pin is read again, and a refusal
 * reads beside its trigger (AFK-11246).
 */
export default function RunsOnLine({ todoId }: { todoId: string }) {
  const endpoint = `/api/todos/${encodeURIComponent(todoId)}/account`;
  // Read once per view: the pin changes only by this row's own press, which reads it again.
  const { data, refresh, failure } = useDetail<RunsOn>(endpoint, { pollMs: null });
  // An Admin's at All clients, as the route's need says.
  const change = useWrite("PATCH", endpoint, { kind: "all" });
  // A first read that failed says so in afk's words, rather than waiting for good: nothing reads it again.
  if (!data && failure) return <ReadFailed inline failure={failure} name="Runs on" />;
  if (!data) return <span className="text-muted-foreground">…</span>;
  const same = `Same as ${data.product.name}`;
  const value = data.account ? (data.model ? `${data.account.name} · ${modelWords(data.model)}` : data.account.name) : same;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-2">
      <span className={data.account ? "min-w-0 truncate" : "min-w-0 truncate text-muted-foreground"}>{value}</span>
      {change && data.options && <ChangeAccount send={change} current={data.account?.id ?? null} same={same} options={data.options} onChanged={refresh} />}
      {change && data.options && data.account?.kiro && <ChangeModel send={change} endpoint={endpoint} current={data.model ?? null} onChanged={refresh} />}
    </span>
  );
}

function ChangeModel({ send, endpoint, current, onChanged }: { send: Sender; endpoint: string; current: string | null; onChanged: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [changing, setChanging] = useState(false);
  // Read each time the menu opens: the seat's list is Kiro's, and nothing here keeps it.
  const [choices, setChoices] = useState<ModelChoices | "failed" | null>(null);
  const { failure, saying } = usePressFailure();
  const opened = async (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setChoices(null);
    const res = await fetch(`${endpoint}?models=1`).then(readReply<ModelChoices>, () => null);
    setChoices(res?.ok ? res.data : "failed");
  };
  const set = async (model: string | null) => {
    setOpen(false);
    setChanging(true);
    try {
      const res = await saying("Couldn't change the model", send({ body: { model } }));
      if (res.ok) await onChanged();
    } finally {
      setChanging(false);
    }
  };
  const settings = choices && choices !== "failed" && choices.settings ? `Same as Settings (${choices.settings})` : "Same as Settings";
  return (
    <>
      <DropdownMenu open={open} onOpenChange={(next) => void opened(next)}>
        <DropdownMenuTrigger render={<Button variant="link" size="xs" className="px-0 text-primary" disabled={changing} focusableWhenDisabled />}>
          {changing ? "Changing…" : "Model…"}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          {choices === null && <DropdownMenuItem disabled>Loading models…</DropdownMenuItem>}
          {choices === "failed" && <DropdownMenuItem disabled>Couldn&apos;t read the seat&apos;s models</DropdownMenuItem>}
          {choices && choices !== "failed" && (
            <>
              <DropdownMenuItem disabled={current === null} onClick={() => void set(null)}>
                {settings}
              </DropdownMenuItem>
              {choices.models.map((m) => (
                <DropdownMenuItem key={m.id} disabled={m.id === current} onClick={() => void set(m.id)}>
                  <span className="flex flex-col">
                    <span>{m.name}</span>
                    {m.name.toLowerCase() !== m.id.toLowerCase() && <span className="text-xs text-muted-foreground">{m.id}</span>}
                  </span>
                </DropdownMenuItem>
              ))}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <PressRefusal as="span" line={failure} className="min-w-0" />
    </>
  );
}

function ChangeAccount({
  send,
  current,
  same,
  options,
  onChanged,
}: {
  send: Sender;
  current: string | null;
  same: string;
  options: { id: string; name: string }[];
  onChanged: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  // The menu closes at the pick, so its trigger reads Changing… and locks until afk answers (AFK-4644).
  const [changing, setChanging] = useState(false);
  const { failure, saying } = usePressFailure();
  const set = async (accountId: string | null) => {
    setOpen(false);
    setChanging(true);
    try {
      const res = await saying("Couldn't change the account", send({ body: { accountId } }));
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
          <DropdownMenuItem disabled={current === null} onClick={() => void set(null)}>
            {same}
          </DropdownMenuItem>
          {options.map((a) => (
            <DropdownMenuItem key={a.id} disabled={a.id === current} onClick={() => void set(a.id)}>
              {a.name}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <PressRefusal as="span" line={failure} className="min-w-0" />
    </>
  );
}
