"use client";

import { useRef, useState, type ReactNode } from "react";
import { format } from "date-fns/format";
import { isToday } from "date-fns/isToday";
import { isYesterday } from "date-fns/isYesterday";
import { Check, ChevronLeft, ChevronRight, CornerUpRight, ExternalLink, Minus, X } from "lucide-react";
import { assetHref } from "@/lib/assets";
import { useDetail } from "@/lib/client-data";
import { assemblyState, milestoneNumber, slideKindName, type ClipMark, type DeckFeedback, type DeckSummary, type SlideKind, type SlideAnswer, type SlideOutcome, type StagePayload, type StageSlide, type SlideAmendment, type SlideQuestion } from "@/lib/domain/demo-deck";
import { type Actor } from "@/lib/domain/jobs";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { Sender } from "@/lib/write-gate";
import PressRefusal from "./PressRefusal";
import { usePressFailure } from "./usePressFailure";
import { useRecordedPress } from "./useRecordedPress";
import { useWrite } from "./useWrite";
import { ImageViewer } from "./ImageViewer";
import ClipPlayer, { clipTime, type ClipPlayerHandle } from "./ClipPlayer";
import { PinnedDesign } from "./DesignCard";
import { useYou } from "./you-context";
import { PERSON_TEXT, personColour } from "@/lib/person-colour";
import RefText from "./RefText";
import SlideJourneys from "./SlideJourneys";
import { ScrollRegion } from "./ScrollRegion";
import Loading from "./Loading";

/**
 * The demo's slides (AFK-379, AFK-372's *The stage*), self-serve since
 * AFK-521 (adr/0051): the user moves through the deck at their own pace with
 * its arrows and numbered slide strip, answers, and is moved on at once,
 * while the product manager works through the answers behind them in the
 * conversation beside it. There is no presenter to follow, so forward is
 * uncapped.
 *
 * The deck's `currentSlideId` is the user's place, written by the sittings
 * route as they move (`/sittings/place`), so Rejoin returns them to it and
 * the demo cue clears on it. The stage moves on the press rather than on
 * that write's nudge, and the write catches up. Every write here is
 * product-scoped and needs no live session: the answer is stored first, then
 * handed to the product manager, or wakes one (`sitting.ts`).
 *
 * Mounted beside the product manager's transcript by `Explorations.tsx`'s
 * `StageSession` — this component owns only the slide side of that split.
 */
export default function Stage({ productId }: { productId: string }) {
  const pid = encodeURIComponent(productId);
  const { data, failure } = useDetail<StagePayload>(`/api/products/${pid}/decks`);
  // A Viewer reads the demo (AFK-1267): moving through it is their own, never
  // the sitting's place, and they answer, finish and leave feedback nowhere.
  const place = useWrite("POST", `/api/products/${pid}/sittings/place`, productId);
  const deck = data?.current ?? null;
  const slides = deck?.slides ?? [];
  const currentId = deck?.currentSlideId ?? null;
  const move = useSlideMove(currentId, place);

  // Never blank while /decks is out, nor for good where it fails (AFK-9051):
  // its empty state names a kick-off, so the failure does too.
  if (!data) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <Loading failure={failure} name="The kick-off" />
      </div>
    );
  }

  if (!deck) {
    return (
      <div className="flex h-full flex-col overflow-y-auto p-4">
        <EmptyStage />
        <PastDecks decks={data.past.filter((d) => d.id !== data.current?.id)} />
      </div>
    );
  }

  // A deck still being prepared is not shown as a demo yet (AFK-447): the
  // stage lists what it holds so far rather than opening a slide nothing can
  // answer. A joined preparation the user has started moving through
  // (AFK-448) is a demo under way, so the first move hands back to the view below.
  if (assemblyState(deck).state === "assembling" && currentId === null) {
    return (
      <div className="flex h-full flex-col overflow-y-auto">
        <PreparingStage slides={slides} waiting={deck.waiting} />
        <PastDecks decks={data.past.filter((d) => d.id !== data.current?.id)} />
      </div>
    );
  }

  const placeId = move.shown;
  const viewing = slides.find((s) => s.id === placeId) ?? slides[0] ?? null;
  const index = viewing ? slides.indexOf(viewing) : -1;
  const asked = slides.findIndex((s) => s.askedAt !== null);
  // The deck's last slide, as the sitting counts it: a withdrawn one after it is not.
  const lastIndex = slides.findLastIndex((s) => s.outcome !== "withdrawn");

  function moveTo(to: number) {
    const target = slides[to];
    if (!target || target.id === viewing?.id) return;
    move.press(target.id);
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      {asked !== -1 && (
        <AskedBar n={asked + 1} showing={asked === index} onGo={() => moveTo(asked)} />
      )}
      {viewing && (
        <SlideProgress
          slides={slides}
          index={index}
          onMove={moveTo}
        />
      )}
      <PressRefusal line={move.failure} className="px-4 pt-2" />
      <div className="flex flex-1 flex-col gap-4 p-4">
        {viewing ? (
          <Slide
            key={viewing.id}
            slide={viewing}
            productId={productId}
            milestone={milestoneNumber(slides, viewing.id)}
            rethink={data.past.some((d) => d.id !== deck.id && d.heldAt !== null)}
            onAnswered={() => moveTo(index + 1)}
            onward={index === lastIndex ? (deck.endReachedAt ? "finished" : "finish") : index < slides.length - 1 ? "next" : null}
          />
        ) : (
          <EmptyStage />
        )}
      </div>
      <DemoFeedback productId={productId} feedback={data.feedback} />
      <PastDecks decks={data.past.filter((d) => d.id !== data.current?.id)} />
    </div>
  );
}

/**
 * Where the user just moved, ahead of the write's nudge: the stage follows
 * the press, a press afk only records (AFK-11245), and the store's place
 * catches up. A refusal puts the stage back on the sitting's place. A
 * Viewer, with no sender, moves through the deck alone.
 */
function useSlideMove(currentId: string | null, place: Sender | null) {
  const send = place && ((slide: string | null) => place({ body: { slide } }));
  return useRecordedPress(currentId, send, "Couldn't move to that slide");
}

/**
 * The product manager asked about a slide in the conversation (AFK-521,
 * `ask_about_slide`): the user is usually slides ahead, so the stage says
 * which, and takes them there. The first such slide, where several are.
 */
function AskedBar({ n, showing, onGo }: { n: number; showing: boolean; onGo: () => void }) {
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-info-soft px-4 py-2 text-xs text-info"
    >
      <span>The product manager asked about slide {n}. Answer in the conversation.</span>
      {!showing && (
        <Button variant="outline" size="xs" className="ml-auto" onClick={onGo}>
          Go to slide {n}
        </Button>
      )}
    </div>
  );
}

/**
 * "Slide 7 of 54" (AFK-410), counting every slide, notes included, with the
 * arrows, and since AFK-521 the numbered slide strip: an answered slide
 * shows its mark, an unanswered one its number, the one showing is ringed,
 * and one the product manager asked about carries a dot. Forward is
 * uncapped — there is no presenter to stop at. The strip is left off a
 * phone, where the arrows remain.
 */
function SlideProgress({
  slides,
  index,
  onMove,
}: {
  slides: StageSlide[];
  index: number;
  onMove: (to: number) => void;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-4 pt-3 text-xs text-muted-foreground">
      <div className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Previous slide"
          disabled={index <= 0}
          onClick={() => onMove(index - 1)}
        >
          <ChevronLeft />
        </Button>
        <span className="tabular-nums">
          Slide {index + 1} of {slides.length}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Next slide"
          disabled={index >= slides.length - 1}
          onClick={() => onMove(index + 1)}
        >
          <ChevronRight />
        </Button>
      </div>
      <nav aria-label="Slides" className="hidden flex-wrap gap-1 lg:flex">
        {slides.map((slide, i) => (
          <SlideChip key={slide.id} slide={slide} n={i + 1} showing={i === index} onPick={() => onMove(i)} />
        ))}
      </nav>
    </div>
  );
}

/** One slide in the strip (AFK-521): its mark once answered, its number until then. */
function SlideChip({
  slide,
  n,
  showing,
  onPick,
}: {
  slide: StageSlide;
  n: number;
  showing: boolean;
  onPick: () => void;
}) {
  const outcome = slide.outcome;
  const tone = showing
    ? "border-2 border-primary bg-primary/15 font-semibold text-foreground"
    : outcome === "accepted"
      ? "bg-success-soft text-success"
      : outcome === "rejected"
        ? "bg-destructive-soft text-destructive"
        : outcome === "redirected"
          ? "bg-info-soft text-info"
          : outcome === "noted" || outcome === "withdrawn"
            ? "bg-muted text-muted-foreground"
            : "border border-border text-muted-foreground";
  const asked = slide.askedAt ? ", the product manager asked about it" : "";
  return (
    <button
      type="button"
      onClick={onPick}
      data-usage="Pick a slide"
      aria-current={showing ? "true" : undefined}
      className={`relative inline-flex h-[26px] min-w-[26px] cursor-pointer items-center justify-center rounded-md px-1.5 tabular-nums hover:bg-muted ${tone}`}
    >
      {/* Named by what it shows, its number or its glyph's word, and only then the rest (AFK-6858). */}
      {showing || outcome === null ? (
        <>
          {n}
          <span className="sr-only">
            : {slideKindName(slide.kind)}, {showing ? "showing now" : "unanswered"}
            {asked}
          </span>
        </>
      ) : (
        <>
          {outcome === "accepted" ? (
            <Check className="size-3" aria-hidden />
          ) : outcome === "rejected" ? (
            <X className="size-3" aria-hidden />
          ) : outcome === "redirected" ? (
            <CornerUpRight className="size-3" aria-hidden />
          ) : (
            <Minus className="size-3" aria-hidden />
          )}
          <span className="sr-only">
            {outcome[0].toUpperCase() + outcome.slice(1)}: slide {n}, {slideKindName(slide.kind)}
            {asked}
          </span>
        </>
      )}
      {slide.askedAt && (
        <span aria-hidden className="absolute -right-0.5 -top-0.5 size-2 rounded-full border-2 border-background bg-info" />
      )}
    </button>
  );
}

function EmptyStage() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-sm text-muted-foreground">
      <p>No kick-off prepared yet.</p>
    </div>
  );
}

/**
 * A deck while the product manager is still preparing it (AFK-447, AFK-372's
 * *Prepare, then Start*): every slide so far as a row, with nothing to
 * present or answer. On 25 Sep a fresh deck holding fourteen slides carried
 * from the unstarted 12:00 one looked finished, and like that one — so the
 * bar says it is not ready, and each row says whether it was carried or is
 * new. No row for the slide being written: nothing records one. What
 * assembly held over for the next deck (AFK-458) is counted, not listed.
 */
function PreparingStage({ slides, waiting }: { slides: StageSlide[]; waiting: number }) {
  const carried = slides.filter((s) => s.carriedFromSlideId !== null).length;
  const journeys = slides.filter((s) => s.kind === "journey");
  const recorded = journeys.filter(hasClip).length;
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2.5">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-info-soft px-2 py-0.5 text-xs font-medium text-info">
          <span aria-hidden className="size-1.5 rounded-full bg-current motion-safe:animate-pulse" />
          Preparing · not ready to start
        </span>
        <span className="text-xs tabular-nums text-muted-foreground">
          {slides.length} {slides.length === 1 ? "slide" : "slides"} so far · {carried} carried,{" "}
          {slides.length - carried} new
          {journeys.length > 0 &&
            ` · ${recorded} of ${journeys.length} ${journeys.length === 1 ? "journey" : "journeys"} recorded`}
          {waiting > 0 && ` · ${waiting} held over for next time`}
        </span>
      </div>
      {slides.length > 0 ? (
        <ol className="flex flex-col gap-1.5 p-4">
          {slides.map((slide, i) => (
            <PreparingRow key={slide.id} slide={slide} n={i + 1} />
          ))}
        </ol>
      ) : (
        <p className="p-4 text-sm text-muted-foreground">No slides yet.</p>
      )}
      <p className="mt-auto shrink-0 border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
        The product manager is still preparing. Start the kick-off appears on the card, and in your Inbox, when
        it&apos;s ready.
      </p>
    </div>
  );
}

/**
 * One slide of a deck being prepared: carried ones dashed, with the deck they
 * came from; the rest marked new. A journey says whether its clip is
 * recorded, and how long it runs (AFK-520). Only a past deck's journey has a
 * clip: decks have recorded none since AFK-1853.
 */
function PreparingRow({ slide, n }: { slide: StageSlide; n: number }) {
  const carried = slide.carriedFromSlideId !== null;
  return (
    <li
      className={`flex items-center gap-2.5 rounded-md border px-2.5 py-1.5 text-sm ${
        carried ? "border-dashed border-border" : "border-border bg-card"
      }`}
    >
      <span className="w-5 shrink-0 text-right font-mono text-xs tabular-nums text-muted-foreground">{n}</span>
      <span className="w-16 shrink-0 font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
        {slideKindName(slide.kind)}
      </span>
      <span className="min-w-0 flex-1 truncate">{slide.title}</span>
      {slide.kind === "journey" &&
        (hasClip(slide) ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-success">
            recorded · <span className="font-mono tabular-nums">{clipTime(slide.clip!.durationMs)}</span>
          </span>
        ) : (
          <span className="shrink-0 text-[11px] text-muted-foreground">not recorded yet</span>
        ))}
      {slide.kind === "still" &&
        (slide.stillAssetId || slide.designStill ? (
          <span className="shrink-0 text-[11px] text-success">taken</span>
        ) : (
          <span className="shrink-0 text-[11px] text-muted-foreground">not taken yet</span>
        ))}
      {carried ? (
        <span className="shrink-0 whitespace-nowrap rounded border border-dashed border-border px-1.5 text-[11px] text-muted-foreground">
          carried{slide.carriedFrom && ` · ${format(new Date(slide.carriedFrom.at), "d MMM HH:mm")}`}
        </span>
      ) : (
        <span className="shrink-0 rounded bg-info-soft px-1.5 text-[11px] text-info">new</span>
      )}
    </li>
  );
}

function Slide({
  slide,
  productId,
  milestone,
  rethink,
  onAnswered,
  onward,
}: {
  slide: StageSlide;
  productId: string;
  /** A roadmap slide's place among the deck's milestones (AFK-12525); null on any other. */
  milestone: { n: number; of: number } | null;
  /** Whether this kick-off rethinks a roadmap an earlier one settled: Accept's caption says so (AFK-12525). */
  rethink: boolean;
  /** The answer was recorded: the stage moves on. */
  onAnswered: () => void;
  /** What sits where the outcome controls would on a slide that asks nothing (AFK-541). */
  onward: Onward | null;
}) {
  const [preview, setPreview] = useState(false);
  // Answering a slide is a Member's, as the route's need says.
  const steers = useWrite("POST", `/api/products/${encodeURIComponent(productId)}/sittings/answer`, productId) !== null;
  // A question slide asks nothing since AFK-1905 (its question is an Inbox
  // card): a past deck's reads as that sitting's record.
  const showsControls = steers && slide.kind !== "note" && slide.kind !== "question" && slide.outcome === null;
  const player = useRef<ClipPlayerHandle>(null);
  const [playhead, setPlayhead] = useState(0);
  const clip = slide.clipUrl && slide.clip ? slide.clip : null;
  const clipGone = slide.clip?.deletedAt != null;

  return (
    <div className="flex flex-1 flex-col gap-4">
      <SlideHead slide={slide} milestone={milestone} />

      {slide.points && slide.points.length > 0 && <PointList points={slide.points} />}

      {slide.kind === "roadmap" && <SlideJourneys journeys={slide.journeys ?? []} />}

      {slide.amendment && <AmendmentText amendment={slide.amendment} />}

      {slide.question && <QuestionText question={slide.question} />}

      {clip && slide.clipUrl && (
        <figure className="flex flex-col gap-1.5">
          <ClipPlayer
            ref={player}
            src={slide.clipUrl}
            durationMs={clip.durationMs}
            marks={clip.marks}
            label={`${slide.title}, recorded at rehearsal`}
            onTime={setPlayhead}
          />
          <figcaption className="text-xs text-muted-foreground">
            Recorded at rehearsal, {recordedWhen(clip.recordedAt)}, on this build. Setting up and tidying away are
            cut.
          </figcaption>
        </figure>
      )}

      {clipGone && <p className="text-xs text-muted-foreground">Recording no longer kept.</p>}

      {slide.steps &&
        slide.steps.length > 0 &&
        (clip ? (
          <StepList
            steps={slide.steps}
            current={stepAt(clip.marks, playhead)}
            marks={clip.marks}
            onPick={(ms) => player.current?.playFrom(ms)}
          />
        ) : (
          <StepList steps={slide.steps} current={null} />
        ))}

      {slide.design && (
        <PinnedDesign
          link={slide.design}
          open="Open the design"
          newTabMark
          stillClassName="design-still-stage"
          linkClassName="text-sm text-primary underline"
        />
      )}

      {!clip && slide.stillAssetId && (
        <>
          {/* A button, so Tab reaches the still and Enter or Space opens it (AFK-5021). */}
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() => setPreview(true)}
            className="w-fit max-w-full cursor-zoom-in rounded-lg outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- a store-backed asset, not a static import */}
            <img
              src={assetHref(slide.stillAssetId)}
              alt={slide.title}
              className="block max-h-[50vh] max-w-full rounded-lg border border-border object-contain"
            />
          </button>
          <ImageViewer src={assetHref(slide.stillAssetId)} alt={slide.title} open={preview} onClose={() => setPreview(false)} />
        </>
      )}

      {slide.canvasUrl && (
        <a href={slide.canvasUrl} target="_blank" rel="noreferrer" className="inline-flex w-fit items-center gap-1 text-sm text-primary underline">
          Open the canvas <ExternalLink aria-hidden className="size-3.5" />
        </a>
      )}

      {!showsControls && slide.outcome && <AnsweredChip outcome={slide.outcome} note={slide.note} by={slide.answeredBy} />}

      {!showsControls && steers && onward && (
        <OnwardControl onward={onward} slideId={slide.id} productId={productId} onNext={onAnswered} />
      )}

      {showsControls && (
        <OutcomeControls slideId={slide.id} kind={slide.kind} productId={productId} onAnswered={onAnswered} meanings={answerMeanings(slide, rethink)} />
      )}
    </div>
  );
}

/** A slide's title and line, under the eyebrow a milestone's slide carries (AFK-12525). */
function SlideHead({ slide, milestone }: { slide: StageSlide; milestone: { n: number; of: number } | null }) {
  return (
    <div className="flex flex-col gap-1">
      {milestone && (
        <p className="text-2xs font-semibold uppercase tracking-wide text-primary">
          Milestone {milestone.n} of {milestone.of}
        </p>
      )}
      <h2 className="text-lg font-semibold">{slide.title}</h2>
      <p className="text-sm text-muted-foreground"><RefText text={slide.line} /></p>
    </div>
  );
}

/**
 * Where a slide asks nothing — a note, or one already answered — what sits
 * in the outcome controls' place (AFK-541): Next, which moves on and records
 * an open note noted as moving past does; Finish on the last slide, which
 * records it and tells the product manager the user has reached the end; and
 * once the end is reached, a line saying the closing is under way.
 */
type Onward = "next" | "finish" | "finished";

function OnwardControl({
  onward,
  slideId,
  productId,
  onNext,
}: {
  onward: Onward;
  slideId: string;
  productId: string;
  onNext: () => void;
}) {
  const [sending, setSending] = useState(false);
  // A refusal reads under Finish until it is pressed again (AFK-11246).
  const { failure, saying } = usePressFailure();
  const pid = encodeURIComponent(productId);
  const send = useWrite("POST", `/api/products/${pid}/sittings/finish`, productId);
  // The stage's own read, which says the end is reached: Finishing… holds until it lands.
  const { refresh } = useDetail<StagePayload>(`/api/products/${pid}/decks`, { pollMs: null });

  async function finish() {
    if (!send) return;
    setSending(true);
    await saying("Couldn't finish the kick-off", send({ body: { slide: slideId } }));
    await refresh();
    setSending(false);
  }

  if (onward === "finished") {
    return (
      <p className="text-xs text-muted-foreground">
        That&apos;s the end. The product manager now puts the milestones on Plan and places the first one&apos;s work. Follow it in the conversation.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div>
        {onward === "next" ? (
          <Button size="sm" onClick={onNext}>
            Next
          </Button>
        ) : (
          <Button size="sm" disabled={sending} focusableWhenDisabled onClick={finish}>
            {sending ? "Finishing…" : "Finish"}
          </Button>
        )}
      </div>
      <PressRefusal line={failure} />
      {onward === "finish" && (
        <p className="text-xs text-muted-foreground">Finishing tells the product manager you&apos;ve reached the end, and it puts the milestones on Plan.</p>
      )}
    </div>
  );
}

/** Whether a slide has a clip to play: composed, and not yet deleted by the retention sweep. */
function hasClip(slide: StageSlide): boolean {
  return slide.clip !== null && slide.clip.deletedAt === null;
}

/** When a clip was recorded, as its caption says it: "06:41 today", "06:41 yesterday", "3 Oct, 06:41". */
function recordedWhen(at: string): string {
  const d = new Date(at);
  if (isToday(d)) return `${format(d, "HH:mm")} today`;
  if (isYesterday(d)) return `${format(d, "HH:mm")} yesterday`;
  return format(d, "d MMM, HH:mm");
}

/**
 * The step the playhead is in (AFK-520): the last whose mark it has
 * reached, 1-based; null before the first mark, where the list reads as the
 * plan. A step's visible change comes 0.8–1.1 s after its mark (AFK-517), so
 * the highlight leads the screen slightly, as the drive's did.
 */
export function stepAt(marks: ClipMark[], ms: number): number | null {
  let at: number | null = null;
  for (const m of [...marks].sort((a, b) => a.offsetMs - b.offsetMs)) {
    if (m.offsetMs <= ms) at = m.step;
    else break;
  }
  return at;
}

/**
 * An amendment slide's body (AFK-526): the exact edit of the Ops policy that
 * Accept writes, the text it replaces above what replaces it, as the policy
 * holds them — whitespace and all, so what is read is what is written.
 */
function AmendmentText({ amendment }: { amendment: SlideAmendment }) {
  return (
    <div className="flex flex-col gap-3 text-sm">
      <div className="flex flex-col gap-1">
        <p className="text-xs font-medium text-muted-foreground">
          {amendment.replaceAll ? "Replaces, everywhere it appears" : "Replaces"}
        </p>
        <ScrollRegion
          as="pre"
          label={amendment.replaceAll ? "Replaces, everywhere it appears" : "Replaces"}
          className="max-h-[30vh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-destructive/5 p-3 font-mono text-xs"
        >
          {amendment.oldString}
        </ScrollRegion>
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-xs font-medium text-muted-foreground">With</p>
        <ScrollRegion as="pre" label="With" className="max-h-[30vh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-primary/5 p-3 font-mono text-xs">
          {amendment.newString}
        </ScrollRegion>
      </div>
      <p className="text-xs text-muted-foreground">For <RefText text={amendment.trustRef} />.</p>
    </div>
  );
}

/**
 * A question slide's body (AFK-528): the Do's question as its card had it,
 * and why the role that had it first sent it on to the user.
 */
function QuestionText({ question }: { question: SlideQuestion }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-base font-medium whitespace-pre-wrap break-words"><RefText text={question.question} /></p>
      {question.why && (
        <p className="text-sm text-muted-foreground">
          {question.forwardedBy ? `${question.forwardedBy[0].toUpperCase()}${question.forwardedBy.slice(1)}: ` : ""}
          {question.why}
        </p>
      )}
    </div>
  );
}

/**
 * A slide's points (AFK-469): the bullets under the line that give someone
 * coming in cold the context — what they are looking at, why it matters,
 * what each term means. On a note they are its items.
 */
function PointList({ points }: { points: string[] }) {
  return (
    <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
      {points.map((point, i) => (
        <li key={i}><RefText text={point} /></li>
      ))}
    </ul>
  );
}

/**
 * A journey's steps, in order, with the one under way highlighted. With a
 * clip (AFK-520) the steps are its chapters: the highlight follows the
 * playhead through the marks, and each step with a mark is a button that
 * plays from it and shows where it falls. Without one — a journey whose
 * recording the retention sweep deleted, or a by-eye check's setup — the
 * list reads as the plan. Steps already passed are dimmed.
 */
function StepList({
  steps,
  current,
  marks,
  onPick,
}: {
  steps: string[];
  current: number | null;
  marks?: ClipMark[];
  onPick?: (ms: number) => void;
}) {
  return (
    <ol className="flex flex-col gap-0.5 text-sm">
      {steps.map((step, i) => {
        const n = i + 1;
        const state = current === null ? "plan" : n < current ? "done" : n === current ? "now" : "next";
        const tone =
          state === "now"
            ? "bg-primary/10 font-medium text-foreground"
            : state === "done"
              ? "text-muted-foreground"
              : "text-muted-foreground";
        const mark = marks?.find((m) => m.step === n);
        const body = (
          <>
            <span className="w-4 shrink-0 text-right tabular-nums">{n}</span>
            <span className="flex-1">{step}</span>
            {mark && <span className="shrink-0 font-mono text-xs text-muted-foreground">{clipTime(mark.offsetMs)}</span>}
          </>
        );
        return (
          <li key={i} aria-current={state === "now" ? "step" : undefined}>
            {mark && onPick ? (
              <button
                type="button"
                onClick={() => onPick(mark.offsetMs)}
                className={`flex min-h-11 w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1 text-left hover:bg-muted lg:min-h-0 ${tone}`}
              >
                {body}
              </button>
            ) : (
              <div className={`flex gap-2 rounded-md px-2 py-1 ${tone}`}>{body}</div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** A slide's outcome, and who gave it on the stage (AFK-1038): "Accepted by Sam Okafor", or "by you". */
function AnsweredChip({ outcome, note, by }: { outcome: SlideOutcome; note: string | null; by?: Actor | null }) {
  const you = useYou();
  const label = outcome === "noted" ? "Reported" : outcome[0].toUpperCase() + outcome.slice(1);
  return (
    <p className="text-xs text-muted-foreground">
      {label}
      {by && (
        <>
          {" "}by{" "}
          {by.id === you?.id ? (
            <span className="text-foreground">you</span>
          ) : (
            <span className={PERSON_TEXT[personColour(by.id)]}>{by.name}</span>
          )}
        </>
      )}
      {note ? ` — ${note}` : ""}
    </p>
  );
}

/**
 * What Redirect does with its line, by the kind of slide it is on (AFK-410)
 * — the same three cases `SITTING_RULES` tells the product manager to act on.
 */
function redirectMeaning(kind: SlideKind): string {
  if (kind === "amendment") return "Say what should change — the ops manager redrafts it for the next demo.";
  if (kind === "proposal") return "Say what should change — the product manager redraws the proposal.";
  return "Say what should change — it becomes a todo the product manager files.";
}

/**
 * What each of a slide's three answers does (AFK-410), by its kind: an
 * amendment's, a proposal's, a milestone's (AFK-12525) and any other's.
 */
function answerMeanings(slide: Pick<StageSlide, "kind" | "journeys">, rethink: boolean): Meanings {
  if (slide.kind === "roadmap") return milestoneMeanings((slide.journeys?.length ?? 0) > 0, rethink);
  const amendment = slide.kind === "amendment";
  return {
    accept: amendment
      ? "Writes it to the Ops policy, word for word."
      : slide.kind === "proposal"
        ? "As drawn. The product manager files the work, and it joins its milestone on Plan."
        : "As built. Anything you add becomes a todo of its own.",
    reject: amendment ? "Not this. The ops manager hears your line, and nothing is written." : "Not right. Say what fell short, or the product manager asks.",
    redirect: redirectMeaning(slide.kind),
  };
}

type Meanings = { accept: string; reject: string; redirect: string };

/**
 * What each answer on a milestone's roadmap slide does (AFK-12525), as the
 * design's captions say it: Accept adds its new journeys at once and puts the
 * milestone on Plan at Finish, or changes Plan's at a rethink; Reject adds no
 * journey; Redirect has the milestone redrawn with its journeys on a new slide.
 */
function milestoneMeanings(journeys: boolean, rethink: boolean): Meanings {
  const plan = rethink
    ? journeys
      ? "New journeys join Journeys now, being built, and changed ones are rewritten. Plan's milestone changes to match when you finish."
      : "Plan's milestone changes to match when you finish."
    : journeys
      ? "New journeys join Journeys now, being built, and the milestone joins Plan when you finish."
      : "The milestone joins Plan when you finish.";
  return {
    accept: `As drawn. ${plan} Anything you add becomes a todo of its own.`,
    reject: "Not right. Say what fell short, or the product manager asks. No journey is added.",
    redirect: "Say what should change. The product manager redraws the milestone and its journeys on a new slide for you to answer.",
  };
}

/**
 * Accept, Reject, Redirect — one optional line above all three, sent with
 * whichever is pressed (AFK-468), since an observation is not always a
 * rejection. Redirect alone needs the line. The answer is stored through the
 * sittings route whether or not the product manager is live, and the stage
 * moves on at once (AFK-521); the product manager hears it behind the user.
 * Each control says, beneath it, what pressing it does (AFK-410), in the
 * words `SITTING_RULES` holds the product manager to.
 */
function OutcomeControls({
  slideId,
  kind,
  productId,
  onAnswered,
  meanings,
}: {
  slideId: string;
  kind: SlideKind;
  productId: string;
  onAnswered: () => void;
  /** What each answer does, as the slide's kind says it (`answerMeanings`). */
  meanings: Meanings;
}) {
  const [line, setLine] = useState("");
  // The answer whose write is out: its press reads Accepting…, Rejecting… or Redirecting… until afk answers.
  const [sending, setSending] = useState<SlideAnswer | null>(null);
  // A refusal reads under the three answers until one is pressed again (AFK-11246); afk's answer moves the stage on.
  const { failure, saying } = usePressFailure();
  const said = line.trim();
  const answer = useWrite("POST", `/api/products/${encodeURIComponent(productId)}/sittings/answer`, productId);
  // The stage's own read, which carries the slide's outcome: the answer's word holds until it lands.
  const { refresh } = useDetail<StagePayload>(`/api/products/${encodeURIComponent(productId)}/decks`, { pollMs: null });

  async function send(outcome: SlideAnswer) {
    if (!answer) return;
    setSending(outcome);
    const res = await saying("Couldn't record that", answer({ body: { slide: slideId, outcome, note: said || null } }));
    if (res.ok) await refresh();
    setSending(null);
    if (res.ok) onAnswered();
  }

  return (
    <div className="flex flex-col gap-3">
      <Textarea
        value={line}
        onChange={(e) => setLine(e.target.value)}
        placeholder="Anything to add? Redirect needs it."
        rows={2}
      />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <ControlWithMeaning
          meaning={meanings.accept}
        >
          <Button size="sm" disabled={sending !== null} focusableWhenDisabled onClick={() => send("accepted")}>
            {sending === "accepted" ? "Accepting…" : "Accept"}
          </Button>
        </ControlWithMeaning>
        <ControlWithMeaning
          meaning={meanings.reject}
        >
          <Button variant="destructive" size="sm" disabled={sending !== null} focusableWhenDisabled onClick={() => send("rejected")}>
            {sending === "rejected" ? "Rejecting…" : "Reject"}
          </Button>
        </ControlWithMeaning>
        <ControlWithMeaning meaning={meanings.redirect}>
          <Button variant="outline" size="sm" disabled={sending !== null || !said} focusableWhenDisabled onClick={() => send("redirected")}>
            {sending === "redirected" ? "Redirecting…" : "Redirect"}
          </Button>
        </ControlWithMeaning>
      </div>
      <PressRefusal line={failure} />
      <p className="text-xs text-muted-foreground">
        {kind === "amendment"
          ? "Answering moves you to the next slide. The ops manager hears your answer."
          : "Answering moves you to the next slide. The product manager works through your answers behind you, and you can answer in the conversation instead."}
      </p>
    </div>
  );
}

function ControlWithMeaning({ meaning, children }: { meaning: string; children: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-1">
      {children}
      <p className="text-xs text-muted-foreground">{meaning}</p>
    </div>
  );
}

/**
 * Feedback about the demo itself (AFK-410): the pace, the order, what the
 * user wanted to see, anything not about one slide. Apart from the outcome
 * controls because it answers nothing on the deck; it is recorded on the
 * deck and reaches the product manager as an answer does (AFK-521), which
 * replies in the conversation. Lines already given this sitting are listed
 * beneath.
 */
function DemoFeedback({ productId, feedback }: { productId: string; feedback: DeckFeedback[] }) {
  const feedbackSend = useWrite("POST", `/api/products/${encodeURIComponent(productId)}/sittings/feedback`, productId);
  const steers = feedbackSend !== null;
  const [open, setOpen] = useState(false);
  const [line, setLine] = useState("");
  const [sending, setSending] = useState(false);
  // A refusal reads in the open box until it is sent again (AFK-11246).
  const { failure, saying } = usePressFailure();
  // The stage's own read, which lists the line sent: Sending… holds until it lands.
  const { refresh } = useDetail<StagePayload>(`/api/products/${encodeURIComponent(productId)}/decks`, { pollMs: null });

  async function send() {
    if (!feedbackSend) return;
    setSending(true);
    const res = await saying("Couldn't send that", feedbackSend({ body: { line: line.trim() } }));
    if (res.ok) {
      await refresh();
      setLine("");
      setOpen(false);
    }
    setSending(false);
  }

  return (
    <div className="flex shrink-0 flex-col gap-2 border-t border-border p-4">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-xs font-medium text-muted-foreground">Feedback on this kick-off</h3>
        <p className="text-xs text-muted-foreground">
          About the kick-off itself rather than one slide — the order, what&apos;s missing. The product manager answers it
          in the conversation.
        </p>
      </div>
      {feedback.length > 0 && (
        <ul className="flex flex-col gap-1 text-xs">
          {feedback.map((f) => (
            <li key={f.id}><RefText text={f.line} /></li>
          ))}
        </ul>
      )}
      {open ? (
        <div className="flex flex-col gap-2">
          <Textarea
            autoFocus
            value={line}
            onChange={(e) => setLine(e.target.value)}
            placeholder="What about this kick-off?"
            rows={2}
          />
          <div className="flex gap-2">
            <Button size="sm" disabled={sending || line.trim().length === 0} focusableWhenDisabled onClick={send}>
              {sending ? "Sending…" : "Send feedback"}
            </Button>
            <Button variant="ghost" size="sm" disabled={sending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
          <PressRefusal line={failure} />
        </div>
      ) : (
        steers && (
          <Button variant="outline" size="sm" className="w-fit" onClick={() => setOpen(true)}>
            Leave feedback
          </Button>
        )
      )}
    </div>
  );
}

/** The place's past-decks record (AFK-379): "held 23 Sep, twelve accepted, two redirected, one carried". */
function PastDecks({ decks }: { decks: DeckSummary[] }) {
  const [expanded, setExpanded] = useState(false);
  if (decks.length === 0) return null;
  const SHOWN = 5;
  const shown = expanded ? decks : decks.slice(0, SHOWN);

  return (
    <div className="shrink-0 border-t border-border p-4">
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">Past decks</h3>
      <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
        {shown.map((d) => (
          <li key={d.id}>{summaryLine(d)}</li>
        ))}
      </ul>
      {decks.length > SHOWN && !expanded && (
        <Button variant="ghost" size="xs" className="mt-1" onClick={() => setExpanded(true)}>
          Show all {decks.length}
        </Button>
      )}
    </div>
  );
}

export function summaryLine(d: DeckSummary): string {
  const when = d.heldAt
    ? format(new Date(d.heldAt), "d MMM")
    : null;
  const parts = [
    d.counts.accepted && `${d.counts.accepted} accepted`,
    d.counts.rejected && `${d.counts.rejected} rejected`,
    d.counts.redirected && `${d.counts.redirected} redirected`,
    d.counts.answered && `${d.counts.answered} answered`,
    d.counts.withdrawn && `${d.counts.withdrawn} withdrawn`,
    d.counts.waiting && `${d.counts.waiting} held over`,
    d.carriedCount && `${d.carriedCount} carried`,
  ].filter(Boolean);
  const held = when ? `held ${when}` : "not held";
  return parts.length > 0 ? `${held}, ${parts.join(", ")}` : held;
}
