"use client";

import { useState } from "react";
import { CircleCheck } from "lucide-react";
import type { GateState } from "@/lib/domain/delivery-chains";
import type { Todo } from "@/lib/domain/todos";
import type { ClickOp, SettingsWords, SettingsWrite } from "@/lib/domain/click-ops";
import { useDetail } from "@/lib/client-data";
import { clickOpApproverWords, clickOpGateKey } from "@/lib/click-op";
import { settingsRequest, settingsScope } from "@/lib/settings-call";
import { momentNearWords, momentWords } from "@/lib/moment-words";
import { Button } from "@/components/ui/button";
import { ApprovalCount } from "./ApprovalLines";
import ReadingWords from "./ReadingWords";
import { pressDone } from "./AskPane";
import { useWrite, useWriter } from "./useWrite";
import { useYou } from "./you-context";
import PressRefusal from "./PressRefusal";

/**
 * A click op on afk's own Settings (AFK-10224, the click ops design's
 * desk-settings board): the pane leads with what will be true once it is
 * done and who or what the change reaches before and after, each worded by
 * afk's code from the write and the store as they stand now
 * (`settings-click-op.ts`), never from the filer's words; then where on
 * Settings it changes and its undo.
 *
 * Approve is a vote on the click op's gate, as on any click op. Once the
 * gate has its approvals, this browser sends the one call itself
 * (`settings-call.ts`), as the approver's own press on Settings, so the
 * route's own checks and its record apply; then it presses Done, which
 * closes the click op only once the store holds the change. A refused call
 * leaves it approved, with *Make the change* to send it again. There is no
 * Do it myself: Approve is already the person's own act.
 */

interface Payload {
  on: boolean;
  settings: SettingsWords | null;
}

interface GatePayload extends GateState {
  you: { id: string; name: string; as: { asRole: string; asSource: string } | null; approved: boolean } | null;
}

/** Before and after, a row a line: kept plain, added with +, taken off with −. */
function SettingsDiff({ words }: { words: SettingsWords }) {
  return (
    <div role="group" aria-label={`${words.diffLabel}, before and after`} className="overflow-hidden rounded-md border bg-background font-mono text-xs">
      {words.rows.map((row) => (
        <div
          key={`${row.change}:${row.text}`}
          className={`flex gap-2 px-3 py-1 ${row.change === "added" ? "bg-success-soft text-success" : row.change === "removed" ? "bg-destructive-soft text-destructive line-through" : ""}`}
        >
          <span className="w-3 shrink-0 text-center" {...(row.change === "kept" ? { "aria-hidden": true } : { "aria-label": row.change === "added" ? "added" : "taken off" })}>
            {row.change === "added" ? "+" : row.change === "removed" ? "−" : ""}
          </span>
          <span className="min-w-0 break-words">{row.text}</span>
        </div>
      ))}
    </div>
  );
}

/** What it states: the effect, before and after, where it changes and its undo. */
export function SettingsFacts({ clickOp, words, heading }: { clickOp: ClickOp; words: SettingsWords | null; heading: string }) {
  return (
    <section aria-label={heading} className="flex flex-col gap-2">
      <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">{heading}</h3>
      <p className="text-sm leading-relaxed">{words?.effect ?? clickOp.effect}</p>
      {words && words.rows.length > 0 && (
        <>
          <p className="text-xs text-foreground">{words.diffLabel}</p>
          <SettingsDiff words={words} />
        </>
      )}
      <p className="text-xs text-muted-foreground">afk words this from the change itself.</p>
      <dl className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm max-sm:grid-cols-[5rem_minmax(0,1fr)]">
        <dt className="text-xs leading-5 text-muted-foreground">Changes</dt>
        <dd className="min-w-0 break-words">{words?.changes ?? clickOp.reach}</dd>
        <dt className="text-xs leading-5 text-muted-foreground">Undo</dt>
        <dd className="min-w-0 break-words">{words?.undo ?? clickOp.undo}</dd>
      </dl>
    </section>
  );
}

export default function ClickOpSettings({ todo, steers }: { todo: Todo & { clickOp: ClickOp & { settings: SettingsWrite } }; steers: boolean }) {
  const you = useYou();
  const writer = useWriter();
  const clickOp = todo.clickOp;
  const request = settingsRequest(clickOp.settings);
  // The person's own press on Settings: drawn only where the route's need is met for them.
  const call = useWrite(request.method, request.path, settingsScope(clickOp.settings, todo.productId));
  const send = useWrite("POST", `/api/todos/${encodeURIComponent(todo.ref)}/approve`, todo.productId);
  const read = useDetail<Payload>(`/api/todos/${encodeURIComponent(todo.ref)}/click-op`);
  const gate = useDetail<GatePayload>(`/api/gates?key=${encodeURIComponent(clickOpGateKey({ id: todo.id, clickOp }))}`, { pollMs: clickOp.approved ? null : 5000 });
  const [approvedNow, setApprovedNow] = useState<ClickOp["approved"]>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const approved = clickOp.approved ?? approvedNow;
  const on = read.data?.on ?? null;
  const words = read.data?.settings ?? null;
  const reading = gate.data === null && gate.failure === null;
  const mayApprove = steers && send !== null && call !== null && (gate.failure !== null || gate.data?.you?.as != null);
  const youApproved = gate.data?.you?.approved ?? false;
  const mine = approved !== null && (approvedNow !== null || approved.by.id === you?.id);
  const heading = !approved ? "Once it's done" : mine ? "What you approved" : "What was approved";

  /** Send the one call from this browser, then close the click op through the store's end state. */
  async function makeChange() {
    if (!call) return;
    const res = await call<{ error?: string }>({ body: request.body });
    if (!res.ok) {
      setRefused(`Settings refused the change: ${res.line}`);
      return;
    }
    const finding = await pressDone(writer, todo);
    if (finding) setRefused(finding.message);
    // Making the change… stands until the click op's read lands (AFK-11246).
    await read.refresh();
  }

  async function approve() {
    if (!send) return;
    setBusy(true);
    setRefused(null);
    try {
      const res = await send<{ error?: string; todo?: Todo; waiting?: string }>({ body: { hash: clickOp.hash } });
      if (!res.ok) {
        setRefused(res.line);
        return;
      }
      if (res.data.waiting) {
        setWaiting(res.data.waiting);
        return;
      }
      if (res.data.todo?.clickOp?.approved) setApprovedNow(res.data.todo.clickOp.approved);
      await makeChange();
    } finally {
      setBusy(false);
    }
  }

  async function again() {
    setBusy(true);
    setRefused(null);
    try {
      await makeChange();
    } finally {
      setBusy(false);
    }
  }

  const by = approved ? (mine ? "you" : approved.by.name) : null;
  return (
    <div className="mt-2 flex flex-col gap-3">
      {approved && (
        <p role="status" className="flex items-start gap-2 rounded-md bg-info-soft px-3 py-2.5 text-sm text-info">
          <CircleCheck aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <span className="font-semibold">Approved</span> by {by} <span title={momentWords(approved.at)}>at {momentNearWords(approved.at)}</span>.
            {todo.state === "open" && " afk's Settings doesn't hold the change yet."}
          </span>
        </p>
      )}
      <SettingsFacts clickOp={clickOp} words={words} heading={heading} />
      {todo.state === "open" && (
        <div className="flex flex-col gap-2">
          <div role="group" aria-label="What you can do with this click op" className="flex flex-wrap items-center gap-2">
            {approved ? (
              steers && call && (
                <Button className="max-sm:min-h-11 max-sm:flex-1" disabled={busy} onClick={() => void again()}>
                  {busy ? "Making the change…" : "Make the change"}
                </Button>
              )
            ) : on === false ? (
              <p className="text-sm text-muted-foreground">Click ops are off on this AFK</p>
            ) : mayApprove ? (
              <Button className="max-sm:min-h-11 max-sm:flex-1" disabled={busy || youApproved || reading} onClick={() => void approve()}>
                {busy ? "Approving…" : "Approve"}
              </Button>
            ) : reading ? (
              <ReadingWords inline>Who may approve it is still being read.</ReadingWords>
            ) : (
              <p className="text-sm text-muted-foreground">Waiting for {clickOpApproverWords(clickOp)}</p>
            )}
            {!approved && gate.data && <ApprovalCount gate={gate.data} />}
          </div>
          {!approved && mayApprove && on !== false && (
            <p className="text-xs leading-normal text-muted-foreground">Approve makes this one change on afk&apos;s Settings, from your browser. Nothing signs in.</p>
          )}
          {!approved && on === false && <p className="text-xs leading-normal text-muted-foreground">afk takes a click op only once an Admin at All clients turns Click ops on in Settings.</p>}
          {!approved && (waiting || youApproved) && (
            <p className="text-xs leading-normal text-muted-foreground">
              You approved it. {waiting ?? (gate.data ? `${gate.data.approvals.length} of ${gate.data.needed} approved` : "")}: it waits for another {clickOpApproverWords(clickOp).replace(/^a /, "")}, whose Approve makes the change.
            </p>
          )}
          <PressRefusal line={refused} />
        </div>
      )}
    </div>
  );
}
