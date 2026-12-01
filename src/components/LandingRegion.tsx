"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, CircleX, Clock, LoaderCircle, MessageSquare } from "lucide-react";
import type { LandingView } from "@/lib/domain/chrome-status";
import { useDetail } from "@/lib/client-data";
import { onceClosed } from "@/lib/answers-queued";
import { journeyWhen } from "@/lib/journey-steps";
import { minutesWords } from "@/lib/landing-words";
import { bandLine, endedShort, headline } from "@/lib/landing-page-words";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import Loading from "./Loading";
import RefText from "./RefText";
import LandingList from "./LandingList";
import { StepOutput } from "./LandingPage";
import { useSecondTick } from "./LandingStep";
import { PullLink } from "./PullLanding";
import { pullBand } from "@/lib/pull-landing-words";

/**
 * Activity's right-hand region while a card's Do sleeps on its landing
 * (AFK-4953, Part 3 of AFK-4930's plan), as the design's `activity` board
 * draws it: the landing's state and time, the count done with the time left
 * or the checks waiting for room, its branch, Open the landing, its steps as
 * a list, and the selected step's output under them. A press on a row selects
 * it here at every width; the landing's own page has the graph, and a phone's
 * output screens.
 *
 * It reads `GET /api/landings/[id]` as the page does: every 5 s, and once a
 * minute when the page is idle, with only the times ticking in between. The
 * card's queued reason and the needs holding its Do (AFK-2787) are the
 * board's, handed in, so a failed landing says when its Do wakes.
 */
export default function LandingRegion({ landingId, reason, heldBy = null }: { landingId: string; reason: string | null; heldBy?: string[] | null }) {
  const [asked, setAsked] = useState<string | null>(null);
  const { data, missing, failure } = useDetail<{ landing: LandingView }>(`/api/landings/${encodeURIComponent(landingId)}${asked ? `?step=${encodeURIComponent(asked)}` : ""}`, {
    pollMs: 5000,
  });
  const now = useSecondTick();
  // The step the read opened on unasked: once landed, the check that ended last.
  const firstPick = useRef<string | null>(null);
  if (data && !asked && data.landing.output) firstPick.current = data.landing.output.step;
  if (!data) return missing ? <p className="p-3 text-sm text-muted-foreground">This landing is no longer on the record.</p> : <Loading failure={failure} className="p-3 text-sm" />;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3 text-sm [scrollbar-gutter:stable]">
      <RegionBody view={data.landing} now={now} asked={asked} onSelect={setAsked} reason={reason} heldBy={heldBy} firstPick={firstPick.current} />
    </div>
  );
}

/** The region under its read, so a test draws each state from a view. */
export function RegionBody({
  view,
  now,
  asked,
  onSelect,
  reason,
  heldBy = null,
  firstPick = null,
}: {
  view: LandingView;
  now: number;
  asked: string | null;
  onSelect: (step: string) => void;
  reason: string | null;
  heldBy?: string[] | null;
  /** The step the read opened on unasked, which a landed region names as the last check to end. */
  firstPick?: string | null;
}) {
  const selected = (asked && view.steps.some((s) => s.id === asked) ? asked : null) ?? view.output?.step ?? null;
  // A landing through a pull request says where GitHub has got to, once afk has pushed (AFK-10415).
  const pulled = view.pull ? pullBand(view, view.pull, now, (iso) => journeyWhen(iso, now), false) : null;
  const line = pulled ? pulled.line : bandLine(view, now, (iso) => journeyWhen(iso, now), false);
  const ahead = view.queue?.ahead ?? [];
  const short = endedShort(view.state) || view.state === "conflict";
  const title = pulled ? pulled.headline : view.state === "running" ? `Landing on ${view.repo}${view.startedAt ? ` · ${minutesWords(now - Date.parse(view.startedAt))}` : ""}` : headline(view, now);
  return (
    <>
      <div className="flex items-start gap-2">
        <h2 className="flex min-w-0 flex-1 items-center gap-1.5 font-semibold">
          <Mark state={view.state} tone={pulled?.tone ?? null} />
          <span className="min-w-0">{title}</span>
        </h2>
        <Link href={`/landings/${encodeURIComponent(view.id)}`} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0 max-lg:min-h-11")}>
          Open the landing
          <ArrowRight aria-hidden />
        </Link>
      </div>
      {(line || ahead.length > 0) && (
        <p className="mt-0.5 text-xs">
          {line}
          {ahead.length > 0 && (
            <>
              {line ? " · " : ""}
              <RefText
                text={`${ahead[0].ref} is ${ahead[0].state === "running" ? "landing" : "next"}${
                  ahead.length > 1
                    ? `, then ${ahead
                        .slice(1)
                        .map((a) => a.ref)
                        .join(", then ")}`
                    : ""
                }`}
              />
            </>
          )}
        </p>
      )}
      <p className="mt-0.5 font-mono text-2xs break-all text-muted-foreground">
        {view.branch} · {view.headSha.slice(0, 7)}
        {view.pull && (
          <>
            {` · push ${pulled ? view.pull.push : view.pull.push + 1} · `}
            <PullLink pull={view.pull} short />
          </>
        )}
      </p>
      {short && view.doSleeps && (
        <p className="mt-2 text-xs">
          {heldBy && heldBy.length > 0
            ? `The Do wakes with this output ${onceClosed(heldBy)}.`
            : `The Do wakes with this output when a slot is free${reason ? `. ${reason.charAt(0).toUpperCase()}${reason.slice(1)}` : ""}.`}
        </p>
      )}
      <LandingList steps={view.steps} now={now} selected={selected} onSelect={onSelect} className="mt-3" />
      {view.state === "queued" && !view.steps.some((s) => s.stage === "checks") && <p className="mt-2 px-2 text-xs text-muted-foreground">Checks show here once the landing starts.</p>}
      <StepOutput
        view={view}
        now={now}
        selected={selected}
        lastToEnd={(view.state === "landed" || view.state === "nothing") && selected !== null && selected === firstPick}
        boxed
        className="mt-3"
      />
    </>
  );
}

function Mark({ state, tone }: { state: LandingView["state"]; tone: "wait" | "running" | "done" | "back" | "failed" | null }) {
  if (tone === "wait") return <Clock aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  if (tone === "running") return <LoaderCircle aria-hidden className="size-3.5 shrink-0 text-primary" />;
  if (tone === "done") return <Check aria-hidden className="size-3.5 shrink-0 text-success" />;
  if (tone === "back") return <MessageSquare aria-hidden className="size-3.5 shrink-0 text-warning" />;
  if (state === "queued") return <Clock aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  if (state === "running") return <LoaderCircle aria-hidden className="size-3.5 shrink-0 text-primary" />;
  if (state === "landed" || state === "nothing") return <Check aria-hidden className="size-3.5 shrink-0 text-success" />;
  return <CircleX aria-hidden className="size-3.5 shrink-0 text-destructive" />;
}
