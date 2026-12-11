"use client";

import { useState } from "react";
import Link from "next/link";
import { Check } from "lucide-react";
import { type LeanInboxItem, type ParkedWhy, type ParkedAhead, type ParkedError } from "@/lib/domain/activity";
import { aheadOnCardParts, aheadOnRevive, type CardPart } from "@/lib/park-ahead-words";
import { useWriter } from "./useWrite";
import { useInboxReadOnly } from "./inbox-read-only";
import { failureOf } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import Markdown from "./Markdown";
import { Button } from "@/components/ui/button";

/**
 * A stuck session with none on record to show (a parked Do whose session
 * is gone): what it last said, then its actions.
 */
export function StuckBody({ item, onActed }: { item: LeanInboxItem; onActed: () => void }) {
  const s = item.stuck!;
  // A session that ended holding a loose end shows the loose end (AFK-304).
  const quoted = s.finding?.text ?? s.lastSaid;
  return (
    <>
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">
          {s.why === "holding" ? "The loose end it took over" : "What it last said"}
        </h3>
        {quoted ? (
          <blockquote className="rounded-md border border-border bg-background px-3 py-2.5 text-sm leading-normal">
            <Markdown>{quoted}</Markdown>
          </blockquote>
        ) : (
          <p className="text-sm text-muted-foreground">Nothing in words.</p>
        )}
        {s.stopped ? (
          <StoppedLine stopped={s.stopped} />
        ) : (
          <p className="text-xs leading-normal text-muted-foreground">{s.parkedBy ? PARKED_BODY[s.parkedBy] : STUCK_AFTER[s.why]}</p>
        )}
        {s.ahead && <AheadLine ahead={s.ahead} />}
      </div>
      <StuckPresses item={item} onActed={onActed} />
    </>
  );
}

/** A stuck pane's presses, which give way in a pane its reader only reads (AFK-13843). */
function StuckPresses({ item, onActed }: { item: LeanInboxItem; onActed: () => void }) {
  if (useInboxReadOnly() !== null) return null;
  return <StuckActions item={item} onActed={onActed} withOpen />;
}

/**
 * What a parked Do's park left ahead of main (AFK-7028): each branch tip
 * short, with the whole hash in its title, and long branch names wrapping
 * rather than pushing the pane past a phone's width.
 */
export function AheadLine({ ahead }: { ahead: ParkedAhead }) {
  return (
    <p className="text-xs leading-normal [overflow-wrap:anywhere]">
      {aheadOnCardParts(ahead).map((p: CardPart, i) =>
        typeof p === "string" ? (
          <span key={i}>{p}</span>
        ) : (
          <span key={i} className="font-mono" title={p.head}>
            {p.head.slice(0, 7)}
          </span>
        ),
      )}
    </p>
  );
}

/**
 * A stuck session's *Revive* and *End it*: in its session pane's header,
 * and under its last words where there is no session to show. Revive starts
 * it again where it stopped, with a line saying it had stopped; End it ends
 * the session and, for a Do, takes its todo off Activity with no stop, so
 * it keeps its place (AFK-5675).
 */
export function StuckActions({ item, onActed, withOpen = false }: { item: LeanInboxItem; onActed: () => unknown; withOpen?: boolean }) {
  const s = item.stuck!;
  const [busy, setBusy] = useState<"revive" | "end" | "let-go" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Revive and End it are a Member's (AFK-1267), as the routes' needs say: a Viewer gets Open session alone.
  const writer = useWriter();
  const at = item.product?.id;
  const sessionWrite = (route: string) => (s.sessionId ? writer("POST", `/api/sessions/${encodeURIComponent(s.sessionId)}/${route}`, at) : null);
  const steers = writer("DELETE", `/api/todos/${encodeURIComponent(item.ref ?? "-")}/activity`, at) !== null;
  const revivable = steers && s.sessionId !== null && (s.why === "parked" || s.why === "stalled" || s.why === "holding");
  const endable = steers && stuckEndable(s);
  // A finding it holds can be let go of without waking it (AFK-304): filed
  // by hand, say, or no longer worth anything.
  const releasable = steers && s.why === "holding" && s.sessionId !== null;
  if (!revivable && !endable && !releasable && !withOpen) return null;
  const afterHint = releasable
    ? "Let it go clears it here without waking the session."
    : s.todoId
      ? s.placed
        ? "End it takes the todo off Activity, and the sweep starts it again where it stands in the order."
        : "End it takes the todo off Activity, open: nothing starts it until it is placed."
      : "End it ends the session.";

  async function letGo() {
    setBusy("let-go");
    setError(null);
    const send = sessionWrite("let-go");
    if (!send) return setBusy(null);
    const res = await send<{ error?: string }>({ body: {} });
    if (!res.ok) setError(res.line);
    await onActed();
    setBusy(null);
  }

  async function revive() {
    setBusy("revive");
    setError(null);
    const send = sessionWrite("message");
    if (!send) return setBusy(null);
    const res = await send<{ error?: string }>({
      body: { text: reviveLine(s) },
    });
    if (!res.ok) setError(res.line);
    await onActed();
    setBusy(null);
  }

  async function end() {
    setBusy("end");
    setError(null);
    const endSend = endsSession(s) ? sessionWrite("end") : null;
    if (endSend) await endSend({ body: {} });
    const off = item.ref ? writer("DELETE", `/api/todos/${encodeURIComponent(item.ref)}/activity?stop=false`, at) : null;
    if (s.todoId && off) {
      // With no stop (AFK-5675): the todo keeps its place, and the sweep starts it again.
      setError(failureOf(`Could not take ${item.ref} off Activity`, await off()));
    }
    await onActed();
    setBusy(null);
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {revivable && (
          <Button size={withOpen ? "default" : "sm"} onClick={revive} disabled={busy !== null}>
            {busy === "revive" ? "Reviving…" : "Revive"}
          </Button>
        )}
        {withOpen && s.href && (
          <Link href={s.href} className={`inline-flex h-8 items-center rounded-lg border border-border px-3 text-sm font-medium hover:bg-muted ${revivable ? "" : "border-primary"}`}>
            Open session
          </Link>
        )}
        {endable && (
          <Button size={withOpen ? "default" : "sm"} variant="outline" onClick={end} disabled={busy !== null}>
            {busy === "end" ? "Ending…" : "End it"}
          </Button>
        )}
        {releasable && (
          <Button size={withOpen ? "default" : "sm"} variant="outline" onClick={letGo} disabled={busy !== null}>
            {busy === "let-go" ? "Letting go…" : "Let it go"}
          </Button>
        )}
        {!withOpen && (
          <span className="text-2xs text-muted-foreground">
            {revivable ? "Revive starts it again where it stopped. " : ""}
            {afterHint}
          </span>
        )}
      </div>
      {withOpen && (
        <p className="text-xs leading-normal text-muted-foreground">
          {revivable ? "Revive starts it again where it stopped, with a line saying it had stopped. " : ""}
          {afterHint}
        </p>
      )}
      <PressRefusal line={error} />
    </>
  );
}

/** Whether End it shows on a stuck item: one with a session to end or a todo to take off Activity. */
function stuckEndable(s: NonNullable<LeanInboxItem["stuck"]>): boolean {
  return endsSession(s) || s.todoId !== null;
}

/**
 * Whether End it ends the item's session: a live one, or an exploration
 * that ended asking you, which stays here until a reply or End it
 * (AFK-13839).
 */
function endsSession(s: NonNullable<LeanInboxItem["stuck"]>): boolean {
  return s.live || (s.why === "asking" && s.sessionId !== null);
}

const STUCK_AFTER: Record<NonNullable<LeanInboxItem["stuck"]>["why"], string> = {
  parked: "Then the turn ended with nothing scheduled to bring it back.",
  stalled: "Then it stalled, and nothing will move it without you.",
  asking: "It is waiting on your answer in the conversation.",
  permission: "It is holding a permission prompt in the conversation.",
  talking: "You are talking to it.",
  holding: "It ended before asking you or filing it.",
};

/** What came before a parked Do, where afk parked it from its rest (AFK-892, AFK-2973). */
const PARKED_BODY: Record<ParkedWhy, string> = {
  stalled: "Then it stalled, and afk parked it after ten minutes to give the slot back.",
  asking: "Then it was still asking you after afk asked it, and afk parked it after ten minutes to give the slot back.",
  waiting: "Then it waited an hour on a background task, and afk parked it to give the slot back. The task ended with it.",
  refused: "Then the cell gateway refused the session's token and failed every call from the pod, so afk parked the session at once. Revive starts it in a fresh pod with a new token.",
};

/**
 * A parked Do whose newest session stopped on an error (AFK-6041): what
 * happened, why afk left it where the store shows it, and the error's own
 * words, in the pane's header or, with no session on record, its body.
 */
export function StoppedLine({ stopped }: { stopped: ParkedError }) {
  return (
    <p className="text-xs leading-normal [overflow-wrap:anywhere]">
      {stoppedBody(stopped)} <span className="text-muted-foreground">The error:</span> “{stopped.message || "no message"}”
    </p>
  );
}

/** What a parked Do's error says happened (AFK-6041). */
function stoppedBody(e: ParkedError): string {
  if (!e.runner) return "It stopped on an error, and nothing will wake it.";
  if (e.again !== undefined) return `The runner died ${afterRevive(e.again)} after afk had revived the session, so afk didn't bring it back again.`;
  if (e.gaveUp) return "The runner died, and afk didn't bring the session back: no session could start in the 12 hours afk tries.";
  return "The runner died, and afk didn't bring the session back.";
}

/** How long after its revive a runner died again: seconds under a minute, else whole minutes. */
function afterRevive(seconds: number): string {
  if (seconds < 60) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** What Revive sends a stuck session, by why it stuck. */
function reviveLine(s: NonNullable<LeanInboxItem["stuck"]>): string {
  // What its park left ahead of main (AFK-7028) comes after why it stopped.
  return `${stoppedLine(s)}${s.ahead ? aheadOnRevive(s.ahead) : ""}`;
}

function stoppedLine(s: NonNullable<LeanInboxItem["stuck"]>): string {
  if (s.why === "holding") {
    const from = s.finding?.todo ? ` from ${s.finding.todo}` : "";
    return `Revived from the Inbox: you ended holding the loose end you took over${from}, with nothing filed and no card raised. Settle it now: file it, decline it with your reason in your plan, or put it to the user if it is theirs to decide.`;
  }
  if (s.stopped) {
    const said = s.stopped.message ? ` ("${s.stopped.message}")` : "";
    return s.stopped.runner
      ? `Revived from the Inbox: your runner died mid-turn${said}, and afk didn't bring you back, so whatever you were running stopped partway. Check what you were doing when it died, and what that left, before you carry on.`
      : `Revived from the Inbox: you stopped on an error${said}. Check what you were doing when it stopped, and what that left, before you carry on.`;
  }
  if (s.parkedBy === "refused") {
    return "Revived from the Inbox: afk parked you when your cell gateway refused your token, and you now run in a fresh pod with a new one. Pick up where you stopped.";
  }
  if (s.parkedBy === "waiting") {
    return "Revived from the Inbox: afk parked you after you had waited an hour on a background task, and the task ended with you. Check whether what it waited on happened, and pick up where you stopped.";
  }
  return s.why === "stalled"
    ? "Revived from the Inbox: you had stalled. Pick up where you stopped."
    : "Revived from the Inbox: your last turn ended with nothing scheduled to bring you back, so nothing would have woken you. Pick up where you stopped.";
}
