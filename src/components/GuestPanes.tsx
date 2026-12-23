"use client";

import { useRef, useState, type ReactNode, type RefObject } from "react";
import { format } from "date-fns/format";
import { ListChecks, MessageCircleQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { RadioList } from "@/components/ui/radio-list";
import { Textarea } from "@/components/ui/textarea";
import { useDetail } from "@/lib/client-data";
import type { LeanInboxItem } from "@/lib/domain/activity";
import type { GuestAsk } from "@/lib/guest-ask";
import InboxWhyChip from "./InboxWhyChip";
import Loading from "./Loading";
import PressRefusal from "./PressRefusal";
import Markdown from "./Markdown";
import { AskFindingBanner, AskOutcomes, AskSentBackLine, AskSteps, pressDone, type AskDrafts, type AskFinding } from "./AskPane";
import { useOwnWriter, useWrite } from "./useWrite";
import { StateControl } from "./AskState";
import type { PersonState } from "@/lib/domain/person-state";

/* ---------------------------------------------------------------------------
 * A Guest's panes (AFK-14304, the Guest design a023f000 version 3): an Ask
 * assigned to them and a question that names them, each as their own item
 * and nothing past it. The Ask reads `GET /api/todos/<id>/guest`, which
 * sends it whole beside the title and product of the work waiting on it as
 * plain words; its presses are Done, Can't do this… and where they stand on
 * it, Not started or On it (AFK-14300), alone. A question is
 * its words and options, as the Inbox sent them, and its answer.
 * ------------------------------------------------------------------------- */

/** The pane's frame: the back on a phone, the product's name as plain words, then the card. */
function Frame({ back, place, children }: { back?: ReactNode; place: string | null; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
        {place && <p className="px-1 text-xs text-muted-foreground">{place}</p>}
        <article className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 pt-3 pb-4">{children}</article>
      </div>
    </div>
  );
}

/** An Ask assigned to a Guest: its steps, Done when, Done and Can't do this…, and what it unblocks as plain words. Its ref is plain text: a Guest has no todo page. */
export function GuestAskPane({ item, onActed, back }: { item: LeanInboxItem; onActed: () => Promise<unknown> | void; back?: ReactNode }) {
  const id = item.key.startsWith("ask:") ? item.key.slice(4) : "";
  const { data, failure } = useDetail<GuestAsk>(`/api/todos/${encodeURIComponent(id)}/guest`);
  const writer = useOwnWriter();
  const [finding, setFinding] = useState<AskFinding | null>(null);
  const [checking, setChecking] = useState(false);
  const drafts = useRef<AskDrafts>({});
  if (!data) return <Frame back={back} place={item.product?.name ?? null}><Loading failure={failure} name="This Ask" /></Frame>;
  const todo = data.todo;
  const open = todo.state === "open";
  async function done() {
    setChecking(true);
    try {
      const found = await pressDone(writer, todo, false, drafts.current);
      setFinding(found);
      if (!found) await onActed();
    } finally {
      setChecking(false);
    }
  }
  return (
    <Frame back={back} place={data.product}>
      <div className="flex flex-wrap items-center gap-2">
        <ListChecks aria-hidden className="size-3.5 text-person-teal" />
        <span className="font-mono text-2xs text-muted-foreground">{todo.ref}</span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">Ask</span>
        {/* Why it is theirs, as their Inbox row says it: a Guest's item is always theirs (AFK-14974). */}
        {!item.settled && item.why && <InboxWhyChip why={item.why} />}
      </div>
      <h2 className="text-[15px] font-medium leading-snug">{todo.title}</h2>
      <p className="text-2xs text-muted-foreground">
        Filed by {item.from.lead} on {format(new Date(todo.createdAt), "d MMM")}
      </p>
      {todo.body && <Markdown>{todo.body}</Markdown>}
      {open && <AskSentBackLine todo={todo} />}
      <GuestAskSteps todo={todo} settled={!!item.settled} read={data.person ?? null} ask={{ drafts, finding, setFinding, checking, done }} />
      <GuestUnblocks unblocks={data.unblocks} hidden={data.hidden} />
    </Frame>
  );
}

/**
 * A Guest's own Ask's steps, headed by where they stand on it (AFK-14300):
 * Not started or On it, as the pane read it or a press here last wrote it,
 * with Can't do this… in its menu; what Done found; and Done and Can't do
 * this… beneath.
 */
function GuestAskSteps({ todo, settled, read, ask }: { todo: GuestAsk["todo"]; settled: boolean; read: PersonState | null; ask: { drafts: RefObject<AskDrafts>; finding: AskFinding | null; setFinding: (f: AskFinding | null) => void; checking: boolean; done: () => Promise<void> } }) {
  const writer = useOwnWriter();
  const [held, setHeld] = useState<{ from: PersonState | null; person: PersonState | null } | null>(null);
  const [sendBackAt, setSendBackAt] = useState(0);
  const person = held?.from === read ? held.person : read;
  const live = todo.state === "open" && !settled;
  const send = live ? writer("PATCH", `/api/todos/${encodeURIComponent(todo.id)}`, todo.productId) : null;
  const control = <StateControl todo={todo} person={person} mode="guest" send={send} onSaved={(p) => setHeld({ from: read, person: p })} onSendBack={() => setSendBackAt(Date.now())} />;
  return (
    <>
      <AskSteps todo={todo} onFinding={ask.setFinding} drafts={ask.drafts} finding={ask.finding} answerable={!settled} state={todo.state === "open" ? { control } : undefined} />
      {todo.state === "open" && ask.finding && <AskFindingBanner finding={ask.finding} closing={false} onCloseAnyway={() => void ask.done()} />}
      {live && <AskOutcomes todo={todo} busy={ask.checking} onDone={() => void ask.done()} guest sendBackAt={sendBackAt} />}
    </>
  );
}

/** What an Ask unblocks, to a Guest: each title and product as plain words, never a link, and a count of what they can't be told of. */
function GuestUnblocks({ unblocks, hidden }: { unblocks: GuestAsk["unblocks"]; hidden: number }) {
  if (unblocks.length === 0 && hidden === 0) return null;
  return (
    <section aria-label="Unblocks" className="flex flex-col gap-1 border-t border-border pt-2.5">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">Unblocks · {unblocks.length + hidden}</p>
      <ul className="flex flex-col gap-1 text-sm">
        {unblocks.map((w, i) => (
          <li key={i}>
            {w.title} <span className="text-muted-foreground">· {w.product}</span>
          </li>
        ))}
        {hidden > 0 && <li className="text-xs text-muted-foreground">{hidden === 1 ? "And a piece of work you can't open" : `And ${hidden} pieces of work you can't open`}</li>}
      </ul>
    </section>
  );
}

/** A question that names a Guest: its words and options, and Send. It names nothing of the session that asked it. */
export function GuestQuestionPane({ item, onActed, back }: { item: LeanInboxItem; onActed: () => Promise<unknown> | void; back?: ReactNode }) {
  const q = item.question;
  const send = useWrite("POST", `/api/questions/${encodeURIComponent(q?.id ?? "")}/answer`, null, { own: true });
  const [picked, setPicked] = useState<string[]>([]);
  const [other, setOther] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!q) return null;
  const choose = (label: string, on: boolean) => setPicked((was) => (q.multiSelect ? (on ? [...was, label] : was.filter((l) => l !== label)) : on ? [label] : []));
  const ready = picked.length > 0 && (!picked.includes(OTHER) || other.trim() !== "");
  async function answer() {
    if (!send || !ready) return;
    setSending(true);
    setError(null);
    const res = await send({ body: { labels: picked, otherText: picked.includes(OTHER) ? other.trim() : null } });
    if (!res.ok) {
      setSending(false);
      return setError(res.line);
    }
    // Sending… stands until the Inbox's read after it lands, which takes the question away.
    try {
      await onActed();
    } finally {
      setSending(false);
    }
  }
  const labels = [...q.options.map((o) => o.label), OTHER];
  return (
    <Frame back={back} place={item.client?.name ?? null}>
      <div className="flex flex-wrap items-center gap-2">
        <MessageCircleQuestion aria-hidden className="size-3.5 text-muted-foreground" />
        <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">Question</span>
        {/* Why it is theirs, as their Inbox row says it: a Guest's item is always theirs (AFK-14974). */}
        {!item.settled && item.why && <InboxWhyChip why={item.why} />}
      </div>
      {q.header && <p className="text-2xs uppercase tracking-wide text-muted-foreground">{q.header}</p>}
      <h2 className="text-[15px] font-medium leading-snug whitespace-pre-wrap">{q.question}</h2>
      {!item.settled && (
        <>
          {q.multiSelect ? (
            <div className="flex flex-col gap-2">
              {labels.map((l) => (
                <Label key={l} className="flex min-h-11 items-center gap-2.5 text-sm font-normal lg:min-h-8">
                  <Checkbox checked={picked.includes(l)} onCheckedChange={(on) => choose(l, on === true)} />
                  {l}
                </Label>
              ))}
            </div>
          ) : (
            <RadioList label="Your answer" options={labels} value={picked[0] ?? ""} onChange={(v) => choose(v, true)} />
          )}
          {q.options.map((o) => o.description && picked.includes(o.label) && <p key={o.label} className="text-xs text-muted-foreground">{o.description}</p>)}
          {picked.includes(OTHER) && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="guest-own-answer">Your own answer</Label>
              <Textarea id="guest-own-answer" rows={3} value={other} onChange={(e) => setOther(e.target.value)} />
            </div>
          )}
          <PressRefusal line={error} />
          <div className="flex justify-end">
            <Button onClick={() => void answer()} disabled={!send || !ready || sending} focusableWhenDisabled>
              {sending ? "Sending…" : "Send"}
            </Button>
          </div>
        </>
      )}
    </Frame>
  );
}

/** The choice that takes your own words. */
const OTHER = "Other";
