"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, Check, CornerDownRight } from "lucide-react";
import { ImageViewer } from "./ImageViewer";
import { RedirectSheet } from "./RedirectSheet";
import { useYou } from "./you-context";
import { useWrite } from "./useWrite";
import { Button } from "@/components/ui/button";
import { useCompactViewport, useDetail } from "@/lib/client-data";
import { ReadFailed } from "./Loading";
import PressRefusal from "./PressRefusal";
import { inboxTime } from "@/lib/inbox-format";
import type { InboxItem } from "@/lib/domain/activity";
import type { JourneyRedirectTo, StillPanePayload } from "@/lib/domain/journeys";

/* ---------------------------------------------------------------------------
 * A todo's still in the Inbox (AFK-1866, P8 of AFK-1826's plan), drawn as
 * board 4 of design 47b3a725, *Inbox: a still to accept*: the same
 * acceptance as a changed journey's, with one frame.
 *
 * - **The head** says it is the product's still, the todo's title, when and
 *   at which commit it was taken, after which todo landed, with *Open* the
 *   todo: at the side at a desk, and under the title on a phone, 44pt.
 * - **The Still line** the todo's criteria named, then **the screenshot**
 *   the product's own test took on a copy pinned to the landed commit.
 * - **Accept and Redirect** sit along the foot, 44pt on a phone. Each is a
 *   person's press alone. Redirect opens the shared sheet, whose button reads
 *   *Send to the product manager*, or *Start an exploration* where the
 *   product manager is off, or *Send to the Do* for a still taken before
 *   its todo lands (AFK-5505).
 * ------------------------------------------------------------------------- */

/** The send button's words, and the line under the sheet's title, by where the words go. */
export const STILL_REDIRECT: Record<JourneyRedirectTo, { send: string; what: string }> = {
  product_manager: {
    send: "Send to the product manager",
    what: "The product manager turns this into work on that screen.",
  },
  exploration: {
    send: "Start an exploration",
    what: "An exploration starts with this still, the todo and your words.",
  },
  do: {
    send: "Send to the Do",
    what: "The Do on this todo hears your words, fixes the branch and takes the still again before the todo lands.",
  },
};

export function StillPane({
  item,
  readOnly,
  onActed,
  back,
}: {
  item: Pick<InboxItem, "product" | "still">;
  readOnly: boolean;
  onActed: () => void;
  back?: ReactNode;
}) {
  const productId = item.product!.id;
  const base = `/api/products/${encodeURIComponent(productId)}/stills/${encodeURIComponent(item.still!.id)}`;
  const { data, missing, failure, refresh } = useDetail<StillPanePayload>(base);
  const accept = useWrite("POST", `${base}/accept`, productId);
  const redirect = useWrite("POST", `${base}/redirect`, productId);
  const compact = useCompactViewport();
  const you = useYou();
  const [sheet, setSheet] = useState(false);
  const [viewing, setViewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);

  if (!data || !data.image) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
        {failure && !missing ? (
          <ReadFailed failure={failure} name="This still" className="p-4" />
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{missing ? "This still is gone." : data ? "This still has no screenshot." : "Opening the still…"}</p>
        )}
      </div>
    );
  }

  const sha = data.sha?.slice(0, 7) ?? null;
  // A commit reads as its short hash, the whole of it in its title.
  const shaEl = sha ? <span title={data.sha!}>{sha}</span> : null;
  const live = !readOnly && data.answered === null;
  const alt = data.line ? `The still: ${data.line}` : `The still ${data.todoRef} left`;
  const who = (by: string | null) => (by && by === you?.name ? "you" : (by ?? "someone"));
  const meta = (
    <>
      taken {data.takenAt ? inboxTime(data.takenAt) : ""}
      {shaEl && <> at {shaEl}</>}
      {/* A still taken before landing goes back to its Do (AFK-5505); one taken after, to the product's manager. */}
      {data.redirectTo === "do" ? `, before ${data.todoRef} lands` : `, after ${data.todoRef} landed`}
      {data.answered && ` · ${who(data.answered.by)} ${data.answered.how} it ${inboxTime(data.answered.at)}`}
    </>
  );

  async function pressAccept() {
    if (!accept) return;
    setBusy(true);
    setSaid(null);
    const res = await accept<{ error?: string }>({ body: {} });
    // Sending… stands until the still's read lands, the refusal's line with it (AFK-11246).
    if (!res.ok) {
      setSaid(res.line);
      await refresh();
      setBusy(false);
      return;
    }
    await refresh();
    setBusy(false);
    onActed();
  }

  async function sendRedirect(words: string): Promise<string | null> {
    if (!redirect) return "You can't redirect stills on this product.";
    const res = await redirect<{ error?: string }>({ body: { words } });
    if (!res.ok) return res.line;
    await refresh();
    onActed();
    return null;
  }

  const open = (
    <Link href={`/todos/${encodeURIComponent(data.todoRef)}`} className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm text-primary hover:underline lg:min-h-0 lg:text-xs">
      Open {data.todoRef} <ArrowRight aria-hidden className="size-3.5 lg:size-3" />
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
                <span className="font-medium text-foreground">{data.productName}</span> still
              </p>
              <h2 className="text-lg leading-snug font-semibold wrap-anywhere">{data.todoTitle}</h2>
            </div>
            {!compact && open}
          </div>
          <p className="text-xs text-muted-foreground">{meta}</p>
          {compact && open}
        </header>

        {data.line && <p className="text-sm">{data.line}</p>}

        <figure className="rounded-lg border border-border p-3">
          {/* The pane draws a desk still at about 40% of its size, so a click opens it full screen (AFK-4966). */}
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() => setViewing(true)}
            className="block w-full cursor-zoom-in rounded outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- a stored screenshot, served as it was taken */}
            <img src={data.image} alt={alt} className="mx-auto h-auto max-w-full rounded" />
          </button>
        </figure>
        <ImageViewer src={data.image} alt={alt} open={viewing} onClose={() => setViewing(false)} />

        {data.answered?.how === "redirected" && data.answered.words && (
          <p className="rounded-md bg-muted px-3 py-2 text-sm">
            {data.answered.words}
            {data.answered.session?.href && (
              <Link href={data.answered.session.href} className="ml-1 text-primary underline">
                The exploration it started
              </Link>
            )}
          </p>
        )}
        <PressRefusal line={said} />
      </div>

      {!readOnly && data.answered && (
        <p className="shrink-0 border-t border-border px-4 py-3 text-xs text-muted-foreground">
          {data.answered.how === "accepted"
            ? <>Accepted {inboxTime(data.answered.at)}{shaEl && <>, as taken at {shaEl}</>}.</>
            : `Redirected ${inboxTime(data.answered.at)}${data.answered.sentTo === "exploration" ? ", which started an exploration" : data.answered.sentTo === "do" ? ", sent to the Do" : ", sent to the product manager"}.`}
        </p>
      )}
      {live && accept && (
        <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {compact ? (
            <>
              <Button variant="outline" className="min-h-11 flex-1" disabled={busy || !redirect} onClick={() => setSheet(true)}>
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
              <Button variant="outline" disabled={busy || !redirect} onClick={() => setSheet(true)}>
                <CornerDownRight aria-hidden /> Redirect…
              </Button>
              <p className="min-w-48 flex-1 text-xs text-muted-foreground">{shaEl ? <>Accept records {shaEl} as the version you saw.</> : "Accept records this still as the one you saw."}</p>
            </>
          )}
        </footer>
      )}

      <RedirectSheet
        open={sheet}
        onClose={() => setSheet(false)}
        title={`Redirect: ${data.todoTitle}`}
        what={STILL_REDIRECT[data.redirectTo].what}
        placeholder="What isn't right?"
        send={STILL_REDIRECT[data.redirectTo].send}
        onSend={sendRedirect}
      />
    </div>
  );
}
