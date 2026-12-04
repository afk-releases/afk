"use client";

import { useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, Check, CornerDownRight } from "lucide-react";
import { clipTime, type ClipPlayerHandle } from "./ClipPlayer";
import JourneyRecordingView from "./JourneyRecordingView";
import RefChip from "./RefChip";
import { RefPill } from "./RefText";
import { journeyDay } from "./JourneyStanding";
import { RedirectSheet } from "./RedirectSheet";
import { useYou } from "./you-context";
import { useWrite } from "./useWrite";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useCompactViewport, useDetail } from "@/lib/client-data";
import { ReadFailed } from "./Loading";
import { inboxTime } from "@/lib/inbox-format";
import { keptWords, recordedLine, recordedWhy } from "@/lib/journey-words";
import type { InboxItem } from "@/lib/domain/activity";
import type { JourneyPagePayload, JourneyRecordingLine, JourneyRedirectTo, JourneyStepMark } from "@/lib/domain/journeys";

/* ---------------------------------------------------------------------------
 * A changed journey's Inbox pane (AFK-1862, P7 of AFK-1826's plan), drawn as
 * boards 3, 5 and 6 of design 47b3a725: *Inbox: a changed journey to accept*,
 * *A changed journey, on a phone* and *Redirect at a step, on a phone*.
 *
 * - **The head** says it is the product's journey, its title, its roles,
 *   when and at which commit it was recorded and when it was last accepted,
 *   with *Open journey*: at the side at a desk, and under the title on a
 *   phone, 44pt.
 * - **The recording** plays with a tick per step, peach on the steps that
 *   changed since the recording last accepted.
 * - **Changed since you accepted** lists the todos that landed naming it
 *   since.
 * - **The steps** each say "Changed since you accepted" or "Added since you
 *   accepted" where they did, play from where they start, and at a desk
 *   offer *Redirect here* on the row under the pointer.
 * - **Accept and Redirect** sit along the foot, 44pt on a phone. Each is a
 *   person's press alone. Redirect opens the shared sheet at the step,
 *   whose button reads *Send to the product manager*, or *Start an
 *   exploration* where the product manager is off.
 *
 * The pane reads the journey's own page route, so its recording is always
 * the newest, and a press names the recording it showed. A todo's recording
 * before it lands (AFK-5505) is read by its id, says which todo it is for,
 * and its Redirect goes to that todo's Do.
 * ------------------------------------------------------------------------- */

/** "today", else "on 14 Oct". */
function onDay(at: string): string {
  const day = journeyDay(at);
  return day === "today" ? day : `on ${day}`;
}

/** What a mark says under its step. */
const MARK_WORD: Record<Exclude<JourneyStepMark, null>, string> = {
  changed: "Changed since you accepted",
  added: "Added since you accepted",
};

/** The send button's words, and the line under the sheet's title, by where the words go. */
export const REDIRECT_SEND: Record<JourneyRedirectTo, { send: string; what: string }> = {
  product_manager: {
    send: "Send to the product manager",
    what: "The product manager turns this into work. The journey comes back to you once it's recorded again.",
  },
  exploration: {
    send: "Start an exploration",
    what: "An exploration starts with the journey, this recording, the step and your words. The journey comes back to you once it's recorded again.",
  },
  do: {
    send: "Send to the Do",
    what: "The Do on this todo hears the step and your words, fixes the branch and records the journey again. It comes back to you then, before the todo lands.",
  },
};

/**
 * Redirect at a step: the shared sheet (`RedirectSheet`), with the step
 * picker and the chosen step's time and title above the words.
 */
export function JourneyRedirectSheet({
  open,
  onClose,
  title,
  steps,
  step,
  onStep,
  to,
  onSend,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  steps: JourneyRecordingLine["steps"];
  /** The step chosen, from 1. */
  step: number;
  onStep: (step: number) => void;
  to: JourneyRedirectTo;
  onSend: (step: number, words: string) => Promise<string | null>;
}) {
  const chosen = steps[step - 1];
  return (
    <RedirectSheet
      open={open}
      onClose={onClose}
      title={`Redirect: ${title}`}
      what={REDIRECT_SEND[to].what}
      placeholder="What isn't right?"
      send={REDIRECT_SEND[to].send}
      onSend={(words) => onSend(step, words)}
      lead={
        <div className="flex flex-col gap-2">
          <Select items={steps.map((_, i) => ({ value: String(i + 1), label: `At step ${i + 1}` }))} value={String(step)} onValueChange={(v) => onStep(Number(v))}>
            <SelectTrigger className="w-full" aria-label="Which step">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {steps.map((_, i) => (
                <SelectItem key={i} value={String(i + 1)}>
                  At step {i + 1}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {chosen && (
            <div className="rounded-md bg-muted px-3 py-2 text-sm">
              <p className="font-mono text-2xs text-muted-foreground">{clipTime(chosen.offsetMs)}</p>
              <p>{chosen.title}</p>
            </div>
          )}
        </div>
      }
    />
  );
}

export function JourneyPane({
  item,
  readOnly,
  onActed,
  back,
}: {
  item: Pick<InboxItem, "product" | "journey">;
  readOnly: boolean;
  onActed: () => void;
  back?: ReactNode;
}) {
  const productId = item.product!.id;
  const ref = item.journey!.ref;
  const base = `/api/products/${encodeURIComponent(productId)}/journeys/${encodeURIComponent(ref)}`;
  // A todo's recording before it lands is read by its id (AFK-5505), never as the journey's newest.
  const { data, missing, failure, refresh } = useDetail<JourneyPagePayload>(item.journey!.todoRef ? `${base}?recording=${encodeURIComponent(item.journey!.recording)}` : base);
  const accept = useWrite("POST", `${base}/accept`, productId);
  const redirect = useWrite("POST", `${base}/redirect`, productId);
  const compact = useCompactViewport();
  const you = useYou();
  const player = useRef<ClipPlayerHandle>(null);
  const [playhead, setPlayhead] = useState(0);
  const [sheet, setSheet] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);

  const recording = data?.recording ?? null;
  const review = data?.review ?? null;
  if (!data || !recording || !review) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
        {failure && !missing ? (
          <ReadFailed failure={failure} name="This journey" className="p-4" />
        ) : (
          <p className="p-4 text-sm text-muted-foreground">
            {missing ? "This journey is gone." : data ? "This journey has no recording to play." : "Opening the journey…"}
          </p>
        )}
      </div>
    );
  }

  const page = `/p/${encodeURIComponent(data.productSlug)}/journeys/${encodeURIComponent(data.ref)}`;
  const sha = recording.sha?.slice(0, 7) ?? null;
  const marks = recording.steps.map((s, i) => ({ step: i + 1, offsetMs: s.offsetMs, changed: review.marks[i] !== null && review.marks[i] !== undefined }));
  const current = recording.steps.reduce((at, s, i) => (s.offsetMs <= playhead ? i : at), -1);
  const live = !readOnly && review.answered === null;
  const who = (by: string | null) => (by && by === you?.name ? "you" : (by ?? "someone"));
  const acceptedBy = review.accepted ? who(review.accepted.by) : null;
  // Nothing was accepted before a first recording, so nothing changed it (AFK-3732).
  const first = !review.accepted && recordedWhy(recording.reasons).first;
  // This recording's own answer, once given, else the acceptance it is set against.
  const answeredLine =
    review.answered?.how === "accepted"
      ? `${who(review.answered.by)} accepted this recording ${inboxTime(review.answered.at)}`
      : review.answered
        ? `${who(review.answered.by)} redirected it ${inboxTime(review.answered.at)}`
        : review.accepted
          ? `${acceptedBy} accepted it ${onDay(review.accepted.at)}`
          : "not accepted yet";
  const meta = [data.roles.join(" and "), `recorded ${inboxTime(recording.at)}${sha ? ` at ${sha}` : ""}`, answeredLine].join(" · ");

  async function pressAccept() {
    if (!accept) return;
    setBusy(true);
    setSaid(null);
    const res = await accept<{ error?: string }>({ body: { recording: recording!.id } });
    if (!res.ok) {
      setBusy(false);
      setSaid(res.line);
      await refresh();
      return;
    }
    // Sending… stands until the journey is read back accepted.
    await refresh();
    setBusy(false);
    onActed();
  }

  async function sendRedirect(step: number, words: string): Promise<string | null> {
    if (!redirect) return "You can't redirect journeys on this product.";
    const res = await redirect<{ error?: string }>({ body: { recording: recording!.id, step, words } });
    if (!res.ok) return res.line;
    await refresh();
    onActed();
    return null;
  }

  const open = (
    <Link href={page} className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm text-primary hover:underline lg:min-h-0 lg:text-xs">
      Open journey <ArrowRight aria-hidden className="size-3.5 lg:size-3" />
    </Link>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <header className="flex flex-col gap-1">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{data.productName}</span> journey
              </p>
              <h2 className="text-lg leading-snug font-semibold">{data.title}</h2>
              {data.todo && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Recorded for <RefPill todoRef={data.todo.ref} /> before it lands: {data.todo.title}
                </p>
              )}
            </div>
            {!compact && open}
          </div>
          <p className="text-xs text-muted-foreground">{meta}</p>
          {compact && open}
        </header>

        {recording.clip || recording.terminal || recording.http ? (
          <JourneyRecordingView ref={player} recording={recording} marks={marks} label={`${data.title}, recorded`} onTime={setPlayhead} />
        ) : (
          <p className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">{keptWords(data.recordingsKept)}</p>
        )}

        <section aria-labelledby="journey-since">
          <h3 id="journey-since" className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
            {review.accepted ? `Changed since ${acceptedBy === "you" ? "you" : "it was"} accepted ${onDay(review.accepted.at)}` : first ? "First recording" : "What changed it"}
          </h3>
          {/* A first recording lists no todos: with nothing accepted they'd be every todo that ever named it, read as changes (AFK-3732). */}
          {first ? (
            <p className="mt-1.5 text-sm text-muted-foreground">There&apos;s no recording before it, so no step is marked changed.</p>
          ) : review.since.length > 0 ? (
            <ul className="mt-1.5 flex flex-col">
              {review.since.map((c) => (
                <li key={c.ref} className="flex min-h-11 items-start gap-2 py-1 text-sm lg:min-h-0">
                  <RefChip refId={c.ref} href={`/todos/${encodeURIComponent(c.ref)}`} className="mt-0.5" />
                  <span className="min-w-0 flex-1">{c.title}</span>
                  {c.closedAt && <span className="shrink-0 font-mono text-2xs text-muted-foreground">{inboxTime(c.closedAt)}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1.5 text-sm text-muted-foreground">{recordedLine(recording.reasons) ?? "No todo naming it has landed since."}</p>
          )}
        </section>

        <section aria-labelledby="journey-pane-steps">
          <h3 id="journey-pane-steps" className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
            Steps
          </h3>
          <ol className="mt-1.5 flex flex-col">
            {recording.steps.map((s, i) => {
              const mark = review.marks[i] ?? null;
              return (
                <li key={`${i}:${s.title}`} className={`group relative rounded ${i === current ? "bg-muted" : ""}`}>
                  <button
                    type="button"
                    aria-current={i === current ? "step" : undefined}
                    onClick={() => player.current?.playFrom(s.offsetMs)}
                    className="flex min-h-11 w-full items-start gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-muted lg:min-h-0"
                  >
                    <span className="w-4 shrink-0 text-right font-mono text-2xs leading-5 text-muted-foreground">{i + 1}</span>
                    <span className="min-w-0 flex-1">
                      {s.title}
                      {mark && <span className="block text-xs text-warning">{MARK_WORD[mark]}</span>}
                    </span>
                    <span className="shrink-0 font-mono text-2xs leading-5 text-muted-foreground">{clipTime(s.offsetMs)}</span>
                  </button>
                  {live && redirect && !compact && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="absolute top-1 right-12 hidden h-6 px-2 text-xs group-focus-within:flex group-hover:flex"
                      onClick={() => setSheet(i + 1)}
                    >
                      <CornerDownRight aria-hidden /> Redirect here
                    </Button>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
        {said && <p role="alert" className="text-xs text-destructive">{said}</p>}
      </div>

      {!readOnly && review.answered && (
        <p className="shrink-0 border-t border-border px-4 py-3 text-xs text-muted-foreground">
          {review.answered.how === "accepted"
            ? `Accepted ${inboxTime(review.answered.at)}${sha ? `, as recorded at ${sha}` : ""}.`
            : `Redirected ${inboxTime(review.answered.at)}${data.todo ? `, sent to ${data.todo.ref}'s Do` : ""}. It comes back to you once it's recorded again.`}
        </p>
      )}
      {live && accept && (
        <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {compact ? (
            <>
              <Button variant="outline" className="min-h-11 flex-1" disabled={busy || !redirect} onClick={() => setSheet(1)}>
                <CornerDownRight aria-hidden /> Redirect…
              </Button>
              <Button className="min-h-11 flex-1" disabled={busy} onClick={() => void pressAccept()}>
                <Check aria-hidden /> Accept
              </Button>
            </>
          ) : (
            <>
              <Button disabled={busy} onClick={() => void pressAccept()}>
                <Check aria-hidden /> {busy ? "Sending…" : "Accept"}
              </Button>
              <Button variant="outline" disabled={busy || !redirect} onClick={() => setSheet(1)}>
                <CornerDownRight aria-hidden /> Redirect…
              </Button>
              <p className="min-w-48 flex-1 text-xs text-muted-foreground">
                {sha ? `Accept records ${sha} as the version you saw.` : "Accept records this recording as the one you saw."}
              </p>
            </>
          )}
        </footer>
      )}

      <JourneyRedirectSheet
        open={sheet !== null}
        onClose={() => setSheet(null)}
        title={data.title}
        steps={recording.steps}
        step={sheet ?? 1}
        onStep={setSheet}
        to={review.redirectTo}
        onSend={sendRedirect}
      />
    </div>
  );
}
