"use client";

import { useState, type ReactNode } from "react";
import { format } from "date-fns/format";
import { ArrowRight, Check, ChevronLeft, ChevronRight, CornerDownRight, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCompactViewport, useDetail } from "@/lib/client-data";
import { ReadFailed } from "./Loading";
import { designPagePath } from "@/lib/design-ref";
import { inboxTime } from "@/lib/inbox-format";
import { PLACE_NEXT_WARNING_DAYS, type InboxItem, type PlaceNext, type PlaceNextRow, type ProposalState } from "@/lib/domain/activity";
import { useAppStatus } from "./StatusProvider";
import { BoardStill } from "./ProposalPane";
import { RedirectSheet } from "./RedirectSheet";
import { useWrite } from "./useWrite";
import { NOTE_MAX } from "@/lib/typed-bounds";

/* ---------------------------------------------------------------------------
 * What to place next's Inbox pane (AFK-1952, boards *Inbox: What to place
 * next* and *What to place next, on a phone* of AFK-1909's design). The
 * run-out, then the list in order, each row Ready, Placed, or waiting on its
 * proposal, which links to that proposal's item; then, at a desk, the
 * Roadmap as drawn with *Open the drawing*. On a phone the drawing sits
 * behind *Open the Roadmap*. Place in this order and Redirect sit along the
 * foot, 44pt on a phone; each is a person's press alone (`notAPersonRefusal`).
 * ------------------------------------------------------------------------- */

interface Board {
  file: string;
  title: string;
  frame: string;
}

type RowStatus = "ready" | "placed" | "waits" | "settled";

interface RowView extends PlaceNextRow {
  position: number;
  epic: { ref: string; title: string } | null;
  proposal: { id: string; title: string; state: ProposalState } | null;
  status: RowStatus;
}

interface PlaceNextDetail {
  placeNext: PlaceNext;
  rows: RowView[];
  boards: Board[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** How a row's chip reads. */
function chipOf(row: RowView): { label: string; className: string } {
  switch (row.status) {
    case "ready":
      return { label: "Ready", className: "bg-success/15 text-success" };
    case "placed":
      return { label: "Placed", className: "bg-muted text-muted-foreground" };
    case "waits":
      return row.proposal?.state === "accepted"
        ? { label: "Accepted, being filed", className: "bg-primary-soft text-primary" }
        : { label: "Proposal ready for you", className: "bg-warning/15 text-warning" };
    case "settled":
      return { label: row.proposal ? `Proposal ${row.proposal.state}` : "Gone", className: "bg-muted text-muted-foreground" };
  }
}

/** The run-out banner: when, at what pace, and a bar of the warning's days still left. */
function RunOut({ placeNext, now }: { placeNext: PlaceNext; now: number }) {
  const at = placeNext.runOutAt ? new Date(placeNext.runOutAt) : null;
  const left = at ? Math.max(0, at.getTime() - now) / DAY_MS : 0;
  const share = Math.min(1, left / PLACE_NEXT_WARNING_DAYS);
  const days = Math.round(left);
  return (
    <section aria-label="When placed work runs out" className="flex items-center gap-3 rounded-lg bg-warning/10 px-3 py-2.5">
      <p className="min-w-0 flex-1 text-sm">
        {at ? (
          <>
            Placed work runs out around <span className="font-medium text-warning">{format(at, "d MMM")}</span>
            {placeNext.perDay && placeNext.perDay > 0 ? `, at about $${Math.round(placeNext.perDay)} a day.` : "."}
          </>
        ) : (
          "Placed work no longer runs out at this pace."
        )}
      </p>
      {at && (
        <span
          role="meter"
          aria-label="Days of placed work left"
          aria-valuemin={0}
          aria-valuemax={PLACE_NEXT_WARNING_DAYS}
          aria-valuenow={Math.min(PLACE_NEXT_WARNING_DAYS, days)}
          aria-valuetext={days === 1 ? "about 1 day left" : `about ${days} days left`}
          className="hidden h-1.5 w-32 shrink-0 overflow-hidden rounded-full bg-muted sm:block"
        >
          <span className="block h-full rounded-full bg-warning" style={{ width: `${Math.round(share * 100)}%` }} />
        </span>
      )}
    </section>
  );
}

export function PlaceNextPane({
  item,
  readOnly,
  onActed,
  back,
}: {
  item: Pick<InboxItem, "product" | "placeNext">;
  readOnly: boolean;
  onActed: () => void;
  back?: ReactNode;
}) {
  const productId = item.product!.id;
  const id = item.placeNext!.id;
  const base = `/api/products/${encodeURIComponent(productId)}/place-next/${encodeURIComponent(id)}`;
  const { data, missing, failure, refresh } = useDetail<PlaceNextDetail>(base);
  const answer = useWrite("POST", `${base}/answer`, productId);
  const compact = useCompactViewport();
  const slug = useAppStatus()?.nav?.clients.flatMap((c) => c.products).find((p) => p.id === productId)?.slug;
  const [page, setPage] = useState(0);
  const [sheet, setSheet] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [now] = useState(() => Date.now());

  if (!data) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
        {failure && !missing ? (
          <ReadFailed failure={failure} name="This What to place next" className="p-4" />
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{missing ? "This What to place next is gone." : "Opening What to place next…"}</p>
        )}
      </div>
    );
  }

  const p = data.placeNext;
  const open = p.state === "open" && !readOnly;
  const redrawing = open && p.redirects.at(-1)?.version === p.version;
  // On a phone the drawing sits behind Open the Roadmap; at a desk the link opens the product's Plan (AFK-3592), the drawing being on the pane.
  const drawingHref = p.designId && p.designVersion ? designPagePath(p.designId, p.designVersion) : null;
  const roadmapHref = compact && drawingHref ? drawingHref : slug ? `/p/${encodeURIComponent(slug)}/plan` : "/plan";
  const ready = data.rows.filter((r) => r.status === "ready");
  const waits = data.rows.filter((r) => r.status === "waits" && r.proposal?.state === "open");
  const boards = data.boards;
  const at = Math.min(page, Math.max(0, boards.length - 1));
  const board = boards[at];
  const drawnAt = p.designVersion ? ` · the Roadmap as drawn, version ${p.designVersion}` : "";

  async function send(outcome: "placed" | "redirected", words: string): Promise<string | null> {
    if (!answer) return "You can't place work on this product.";
    const res = await answer<{ error?: string; refused?: string[] }>({ body: { outcome, ...(words ? { note: words } : {}) } });
    if (!res.ok) return res.line;
    await refresh();
    onActed();
    return res.data?.refused?.length ? `Not placed: ${res.data.refused.join("; ")}` : null;
  }

  async function place() {
    setBusy(true);
    setSaid(await send("placed", ""));
    setBusy(false);
  }

  // What Place in this order does, in the foot's line.
  const willDo = [
    ready.length > 0 ? `${ready.map((r) => r.epic?.ref).filter(Boolean).join(", ")} ${ready.length === 1 ? "is" : "are"} placed now.` : "Nothing is ready to place yet.",
    waits.length > 0 ? `The other ${waits.length === 1 ? "one goes in" : `${waits.length} go in`} when you accept ${waits.length === 1 ? "the proposal" : "the proposals"}.` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <header className="flex flex-col gap-1">
          <div className="flex items-start justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{item.product?.name} product manager</span> Plan
            </p>
            <a href={roadmapHref} {...(roadmapHref === drawingHref ? { target: "_blank", rel: "noreferrer" } : {})} className="inline-flex min-h-11 shrink-0 items-center gap-1 text-xs text-primary hover:underline lg:min-h-0">
              {roadmapHref === drawingHref ? (
                <>
                  Open the Roadmap <ExternalLink aria-hidden className="size-3" />
                </>
              ) : (
                <>
                  Open the Plan <ArrowRight aria-hidden className="size-3" />
                </>
              )}
            </a>
          </div>
          <h2 className="text-lg leading-snug font-medium">What to place next</h2>
          <p className="text-xs text-muted-foreground">
            {p.preparedAt ? `Prepared ${inboxTime(p.preparedAt)}` : "Being prepared"}
            {p.version > 1 ? ", after your redirect" : ""}
            {drawnAt}
            {p.state !== "open" ? ` · ${p.state}` : ""}
          </p>
        </header>

        <RunOut placeNext={p} now={now} />

        <section aria-labelledby="place-next-list" className="flex flex-col gap-2">
          <h3 id="place-next-list" className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
            Next, in this order
          </h3>
          <ol className="flex flex-col rounded-lg border border-border">
            {data.rows.map((row) => {
              const chip = chipOf(row);
              const title = row.epic?.title ?? row.proposal?.title ?? "Gone";
              return (
                <li key={row.position} className="flex gap-3 border-b border-border px-3 py-3 last:border-b-0">
                  <span className="w-4 shrink-0 pt-0.5 text-right text-xs text-muted-foreground">{row.position}</span>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    {/* On a phone the chip goes under the title, as the phone board draws it. */}
                    <div className={compact ? "flex flex-col items-start gap-1" : "flex flex-wrap items-start gap-x-2 gap-y-1"}>
                      <span className={`min-w-0 text-sm font-medium break-words ${compact ? "" : "flex-1"}`}>
                        {title}
                        {row.epic && <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">{row.epic.ref}</span>}
                      </span>
                      {row.status === "waits" && row.proposal?.state === "open" ? (
                        <a
                          href={`?item=${encodeURIComponent(`proposal:${row.proposal.id}`)}`}
                          className={`inline-flex min-h-11 items-center rounded-md px-2 text-2xs font-medium hover:underline lg:min-h-0 sm:py-0.5 ${chip.className}`}
                        >
                          {chip.label}
                        </a>
                      ) : (
                        <span className={`rounded-md px-2 py-0.5 text-2xs font-medium ${chip.className}`}>{chip.label}</span>
                      )}
                    </div>
                    <p className="text-[13px] text-muted-foreground">{row.line}</p>
                    <p className="text-2xs text-muted-foreground">Milestone: {row.milestone}</p>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>

        {!compact && (
          <section aria-labelledby="place-next-drawing" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <h3 id="place-next-drawing" className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                The Roadmap, as drawn
              </h3>
              {p.designId && p.designVersion && (
                <a href={designPagePath(p.designId, p.designVersion)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
                  Open the drawing <ExternalLink aria-hidden className="size-3" />
                </a>
              )}
            </div>
            {p.designId && p.designVersion ? (
              <>
                <BoardStill designId={p.designId} version={p.designVersion} board={board} label="The Roadmap" />
                {boards.length > 1 && (
                  <div className="flex items-center gap-2 text-xs">
                    <Button variant="ghost" size="icon" className="size-8" aria-label="Previous board" disabled={at === 0} onClick={() => setPage(at - 1)}>
                      <ChevronLeft aria-hidden />
                    </Button>
                    <span className="min-w-0 flex-1">
                      <span className="font-medium">{at + 1} of {boards.length}</span> <span className="text-muted-foreground">{board?.title}</span>
                    </span>
                    <Button variant="ghost" size="icon" className="size-8" aria-label="Next board" disabled={at >= boards.length - 1} onClick={() => setPage(at + 1)}>
                      <ChevronRight aria-hidden />
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">The product manager hasn&apos;t drawn the Roadmap yet.</p>
            )}
          </section>
        )}

        {p.redirects.length > 0 && (
          <section aria-label="Your redirects" className="flex flex-col gap-2">
            <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">You redirected</h3>
            {p.redirects.map((r, i) => (
              <div key={i} className="ml-8 flex flex-col items-end gap-1">
                <div className="rounded-2xl rounded-br-sm bg-primary/15 px-3 py-2 text-sm">
                  <p className="flex items-center gap-1 text-xs text-primary">
                    <CornerDownRight aria-hidden className="size-3" />
                    Redirected version {r.version}
                  </p>
                  <p className="whitespace-pre-wrap">{r.note}</p>
                </div>
                <span className="text-2xs text-muted-foreground">You · {inboxTime(r.at)}</span>
              </div>
            ))}
          </section>
        )}
        {said && <p role="alert" className="text-xs text-destructive">{said}</p>}
      </div>

      {redrawing && (
        <p className="shrink-0 border-t border-border px-4 py-3 text-xs text-muted-foreground">
          You redirected it. The product manager is rewriting the Roadmap, and this item comes back with the new list.
        </p>
      )}
      {open && !redrawing && answer && (
        <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {compact ? (
            <>
              <Button variant="outline" className="min-h-11 min-w-min flex-1" disabled={busy} onClick={() => setSheet(true)}>
                <CornerDownRight aria-hidden /> Redirect…
              </Button>
              <Button className="min-h-11 min-w-min flex-[1.4]" disabled={busy} onClick={() => void place()}>
                <Check aria-hidden /> {busy ? "Placing…" : "Place in this order"}
              </Button>
            </>
          ) : (
            <>
              <Button disabled={busy} onClick={() => void place()}>
                <Check aria-hidden /> {busy ? "Placing…" : "Place in this order"}
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => setSheet(true)}>
                <CornerDownRight aria-hidden /> Redirect…
              </Button>
              <p className="min-w-48 flex-1 text-xs text-muted-foreground">{willDo}</p>
            </>
          )}
        </footer>
      )}

      <RedirectSheet
        open={sheet}
        onClose={() => setSheet(false)}
        title="Redirect: What to place next"
        what="The product manager rewrites the Roadmap where your words change it, redraws it, and this item refreshes with the new list."
        placeholder="What should change"
        send="Send to the product manager"
        onSend={(words) => send("redirected", words)}
        most={NOTE_MAX}
      />
    </div>
  );
}
