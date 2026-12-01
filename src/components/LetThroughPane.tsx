"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, CircleX, CornerDownRight, DoorOpen } from "lucide-react";
import { RefPill } from "./RefText";
import RefText from "./RefText";
import { RedirectSheet } from "./RedirectSheet";
import { REDIRECT_SEND } from "./JourneyPane";
import { STILL_REDIRECT } from "./StillPane";
import { ScrollRegion } from "./ScrollRegion";
import { useYou } from "./you-context";
import { useWrite } from "./useWrite";
import { Button } from "@/components/ui/button";
import { useCompactViewport, useDetail } from "@/lib/client-data";
import { ReadFailed } from "./Loading";
import { inboxTime, settledLine } from "@/lib/inbox-format";
import type { InboxItem } from "@/lib/domain/activity";
import type { LetThroughPanePayload } from "@/lib/domain/journeys";

/* ---------------------------------------------------------------------------
 * A failure to let through (AFK-5870), drawn as design 8c722a28: the Do on
 * a todo asks to land without an Accept of a journey's recording, or of its
 * still, that failed in its place for a reason outside its branch.
 *
 * - **The head** is the journey pane's, or the still pane's for a still,
 *   with Open journey → (Open <ref> →) and the meta "failed <time> at
 *   <sha>".
 * - **What failed** says the cause, where in the run it failed, and the
 *   run's last lines, scrolled to their end.
 * - **Why the Do asks** is the Do's words, its refs as pills.
 * - **Let through…** and **Redirect…** sit along the foot. Both open the
 *   Inbox's words sheet and need words: a let-through's reason is recorded
 *   on the landing, and a Redirect's words go to the Do.
 *
 * Settled, the pane ends with its History line in place of the foot.
 * ------------------------------------------------------------------------- */

/** Where in the run it failed, as the line under the cause says it. */
export function failedWhere(failedStep: string | null, error: string | null): string {
  const step = failedStep ? /^(\d+)\.\s*(.*)$/.exec(failedStep) : null;
  if (step) return step[2] ? `At step ${step[1]}, ${step[2]}` : `At step ${step[1]}`;
  const first = (error ?? "").split("\n")[0].trim();
  if (first.endsWith("(it passed):")) return "After the test passed";
  if (first.endsWith("(it timed out):")) return "The run timed out";
  return "Before its first step";
}

const head = "text-2xs font-medium tracking-wide text-muted-foreground uppercase";

export function LetThroughPane({
  item,
  readOnly,
  onActed,
  back,
}: {
  item: Pick<InboxItem, "product" | "letThrough" | "settled">;
  readOnly: boolean;
  onActed: () => void;
  back?: ReactNode;
}) {
  const productId = item.product!.id;
  const base = `/api/products/${encodeURIComponent(productId)}/let-throughs/${encodeURIComponent(item.letThrough!.id)}`;
  const { data, missing, failure, refresh } = useDetail<LetThroughPanePayload>(base);
  const answer = useWrite("POST", base, productId);
  const compact = useCompactViewport();
  const you = useYou();
  const tail = useRef<HTMLElement | null>(null);
  const [sheet, setSheet] = useState<"let_through" | "sent_back" | null>(null);

  // The run's last lines open scrolled to their end, where the cause is.
  useEffect(() => {
    if (tail.current) tail.current.scrollTop = tail.current.scrollHeight;
  }, [data?.error]);

  if (!data) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
        {failure && !missing ? (
          <ReadFailed failure={failure} name="This failure" className="p-4" />
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{missing ? "This failure is gone." : "Opening the failure…"}</p>
        )}
      </div>
    );
  }

  const sha = data.sha.slice(0, 7);
  const shaEl = <span title={data.sha}>{sha}</span>;
  const journey = data.journey;
  const title = journey?.title ?? data.todo.title;
  const live = !readOnly && data.open && data.answered === null;
  const cause = data.cause ? `${data.cause.charAt(0).toUpperCase()}${data.cause.slice(1)}` : "It failed, and said nothing of why";
  const lines = (data.error ?? "").split("\n");
  const causeAt = lines.map((l) => l.trim().startsWith("[afk]")).lastIndexOf(true);
  const settled = item.settled ? settledLine(item.settled, you?.id ?? null) : null;

  async function send(how: "let_through" | "sent_back", words: string): Promise<string | null> {
    if (!answer) return "You can't answer this on this product.";
    const res = await answer<{ error?: string }>({ body: { answer: how, words } });
    if (!res.ok) return res.data?.error ?? "It wasn't sent, and afk gave no reason.";
    await refresh();
    onActed();
    return null;
  }

  const open = (
    <Link
      href={journey ? journey.href : `/todos/${encodeURIComponent(data.todo.ref)}`}
      className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm text-primary hover:underline lg:min-h-0 lg:text-xs"
    >
      {journey ? "Open journey" : `Open ${data.todo.ref}`} <ArrowRight aria-hidden className="size-3.5 lg:size-3" />
    </Link>
  );

  const letWhat =
    data.kind === "journey"
      ? `${data.todo.ref} lands without an Accept of this journey, and the landing records your name and reason.${data.gatesAccepted ? " Before production, a recording of the journey that passes still needs an Accept, or an Override on Releases." : ""}`
      : `${data.todo.ref} lands without an Accept of this still, and the landing records your name and reason.`;
  const redirectWords = data.kind === "journey" ? REDIRECT_SEND.do : STILL_REDIRECT.do;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <header className="flex flex-col gap-1">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{data.productName}</span> {data.kind}
              </p>
              <h2 className="text-lg leading-snug font-semibold">{title}</h2>
              {journey && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Recorded for <RefPill todoRef={data.todo.ref} /> before it lands: {data.todo.title}
                </p>
              )}
            </div>
            {!compact && open}
          </div>
          <p className="text-xs text-muted-foreground">
            failed {data.endedAt ? `${inboxTime(data.endedAt)} ` : ""}at {shaEl}
            {!journey && `, before ${data.todo.ref} lands`}
          </p>
          {compact && open}
        </header>

        {!journey && data.line && <p className="text-sm">{data.line}</p>}

        <section aria-labelledby="let-through-failed" className="flex flex-col gap-2">
          <h3 id="let-through-failed" className={head}>
            What failed
          </h3>
          <div className="flex items-start gap-2">
            <CircleX aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
            <div className="min-w-0">
              <p className="text-sm break-words">{cause}</p>
              <p className="text-xs text-muted-foreground">{failedWhere(data.failedStep, data.error)}</p>
            </div>
          </div>
          {data.error && (
            <>
              <p className="text-xs text-muted-foreground">The run&apos;s last lines</p>
              <ScrollRegion
                as="pre"
                ref={tail}
                label="The run's last lines"
                className="max-h-32 overflow-auto rounded-md border border-border px-2.5 py-1.5 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-all max-lg:max-h-60"
              >
                {lines.map((l, i) => (
                  <span key={i} className={i === causeAt ? "text-destructive" : undefined}>
                    {l}
                    {i < lines.length - 1 ? "\n" : ""}
                  </span>
                ))}
              </ScrollRegion>
            </>
          )}
        </section>

        <section aria-labelledby="let-through-why" className="flex flex-col gap-1.5">
          <div className="flex items-baseline gap-3">
            <h3 id="let-through-why" className={`${head} min-w-0 flex-1`}>
              Why the Do on {data.todo.ref} asks
            </h3>
            <span className="shrink-0 text-xs text-muted-foreground">asked {inboxTime(data.askedAt)}</span>
          </div>
          <p className="text-sm whitespace-pre-wrap">
            <RefText text={data.askedWords} />
          </p>
        </section>
      </div>

      {settled && (
        <p className="shrink-0 border-t border-border px-4 py-3 text-xs text-muted-foreground">
          <RefText text={settled} />
          {/[.!?]$/.test(settled) ? "" : "."}
        </p>
      )}
      {live && answer && (
        <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {compact ? (
            <>
              <Button variant="outline" className="min-h-11 flex-1" onClick={() => setSheet("sent_back")}>
                <CornerDownRight aria-hidden /> Redirect…
              </Button>
              <Button className="min-h-11 flex-1" onClick={() => setSheet("let_through")}>
                <DoorOpen aria-hidden /> Let through…
              </Button>
            </>
          ) : (
            <>
              <Button onClick={() => setSheet("let_through")}>
                <DoorOpen aria-hidden /> Let through…
              </Button>
              <Button variant="outline" onClick={() => setSheet("sent_back")}>
                <CornerDownRight aria-hidden /> Redirect…
              </Button>
              <p className="min-w-48 flex-1 text-xs text-muted-foreground">Letting it through records your name and reason on the landing of {data.todo.ref}.</p>
            </>
          )}
        </footer>
      )}

      <RedirectSheet
        open={sheet === "let_through"}
        onClose={() => setSheet(null)}
        title={`Let through: ${title}`}
        what={letWhat}
        placeholder="Why can it land without one?"
        send="Let through"
        icon={DoorOpen}
        wordsName="Why it can land"
        busyWord="Letting through…"
        onSend={(words) => send("let_through", words)}
      />
      <RedirectSheet
        open={sheet === "sent_back"}
        onClose={() => setSheet(null)}
        title={`Redirect: ${title}`}
        what={redirectWords.what}
        placeholder="What isn't right?"
        send={redirectWords.send}
        onSend={(words) => send("sent_back", words)}
      />
    </div>
  );
}
