"use client";

import type { QuestionFooter } from "@/lib/question-footer";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { CardPress } from "@/lib/card-press";
import Markdown, { InlineMarkdown } from "./Markdown";
import { asRecord, agendaCount, holderName, str, toolHeaderParts, DRAFTED_TODO_CARD, type Agenda, type Item } from "@/lib/transcript";
import type { SettledAnswer } from "@/lib/domain/cards";
import type { Actor } from "@/lib/domain/jobs";
import type { GrillView } from "@/lib/grill";
import { PinnedDesign } from "./DesignCard";
import { PersonAvatar } from "./PersonAvatar";
import { useYou } from "./you-context";
import { PERSON_TEXT, personColour } from "@/lib/person-colour";
import { parseDesignLink } from "@/lib/design-ref";
import { NO_OPS_MANAGER_LINE, OPS_UNREACHED_LINE, WALL_LABEL, isAskWall } from "@/lib/walls";
import ApprovalLines from "./ApprovalLines";
import {
  EMPTY_FORM,
  OTHER,
  answerOf,
  answerText,
  complete as answerComplete,
  optionLabels,
  pick,
  summaryOf,
  typeOther,
  type Answer,
  type AnswerForm,
} from "@/lib/answer-form";
import { PermissionBody, permissionFooter, permissionHeader } from "./PermissionBody";
import RefText from "./RefText";
import { ScrollRegion, isScrollRegion } from "./ScrollRegion";
import { useDraft } from "./useDraft";
import { questionDraftKey, readDraft, writeDraft } from "@/lib/drafts";

/* ---------- the question cards ---------- */

/** Fields that swallow keystrokes — never take focus from one, or a key. */
export function isTextField(el: Element | EventTarget | null): boolean {
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
}

/**
 * A permission card arrives unsolicited, and this app puts the session beside
 * the rest of itself — so the card can land while the human is mid-sentence in
 * another pane, whose in-place editors save and close on blur. It claims focus
 * only when nothing is interrupted by taking it: no focus at all, or a
 * non-text element inside its own panel. One shot — it never comes back for it.
 */
function focusIsIdle(panel: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (!active || active === document.body) return true;
  if (isTextField(active)) return false;
  return !!panel?.contains(active);
}

/**
 * One question entry, as the tool's input carries it. `recommended` is
 * `ask_questions`' own flag (AFK-102) — the option the session premised its
 * speculative successors on. AskUserQuestion has no such field (the CLI spells
 * it into the label text), so on that path it is simply always absent.
 */
export interface AskQuestion {
  question: string;
  header?: string;
  options: { label: string; description?: string; recommended?: boolean }[];
  multiSelect?: boolean;
  /** A picture of what it is about (AFK-535): a path on the session's machine, linked through `imageHref`. */
  image?: string;
  /** The afk design it is about, pinned (AFK-848): its still and Open design. */
  design?: string;
  /** A design canvas it is about (AFK-535): an old question's, from before afk held designs. */
  canvas_url?: string;
  /** It hands the user an act (AFK-566): the wall is named above the question, and its reply answers in one click. */
  hand?: { wall: string; why?: string };
  /** The asker's product has no ops manager (AFK-566): said beside the wall. */
  opsOff?: boolean;
  /** It was for the ops manager, which couldn't be reached (AFK-824): said above the question. */
  opsUnreached?: boolean;
}

/**
 * The footer buttons both cards end on. Lifted out of `PermissionCard` because
 * the two drifted: the grill card's Answer was drawn plain, so the button that
 * sends your answer looked like one more option to pick (AFK-104).
 */
export const CARD_BUTTON =
  "w-full min-h-11 text-left rounded px-2 py-1.5 text-sm outline-none cursor-pointer transition-colors lg:min-h-0";
/** What a press on a card the server no longer holds is told (AFK-703). */
export const CARD_GONE = "That was no longer waiting on you, so nothing was answered. If the session still needs you, it will ask again.";
/** What a press that never reached the server, or that it failed, is told (AFK-1566). */
export const CARD_FAILED = "That answer didn't go through. Try again.";
export const CARD_BUTTON_PRIMARY = "bg-primary text-primary-foreground font-bold";
const CARD_BUTTON_PLAIN = "shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] hover:brightness-110";
/** Picture and Canvas under a question: a line of link text whose box is 44pt each way below lg (AFK-3575). */
const SMALL_LINK = "inline-flex min-h-11 min-w-11 items-center underline underline-offset-2 lg:min-h-0 lg:min-w-0";

/**
 * One question drawn in full: header chip, the question, its options and the
 * "Other" free-type. The form both cards share — `PermissionCard` steps a
 * whole AskUserQuestion batch through it, `GrillCard` serves its queue one at
 * a time — so an option row can never drift between the two.
 *
 * Every text node in here wraps (`break-words`). Questions, options and their
 * descriptions carry paths, URLs and identifiers, and one unbreakable token
 * used to run past the option's background and hand the card's body a
 * sideways scrollbar — that body is `overflow-y-auto`, and CSS promotes the
 * other axis to `auto` with it (AFK-108).
 *
 * Sessions write markdown here — backticks in a third of questions, line
 * breaks in a fifth — and a link is only worth writing if it can be followed
 * (AFK-146: a design's refine question arrived with its canvas URL as dead
 * text). So the question is markdown in full. An option is a `<button>`, and
 * nothing interactive may sit inside one, so its label and description are
 * markdown inline: a link there reads as one, and a click on it picks the
 * option.
 *
 * A single-select question's options are a radio group, and keep what that
 * role promises (AFK-10910): the group is one Tab stop, the picked option or
 * the first where none is, and ↑/↓ from an option pick the option they reach,
 * wrapping at the ends, so Enter there sends the option focus is on. An
 * arrow onto Other shows its box and leaves focus on the option, so the
 * arrows keep walking; Enter on Other while its box is blank goes into the
 * box. A multi-select question's checkboxes are a Tab stop each, and the
 * card's own keys walk them.
 */
export function QuestionBlock({
  q,
  sel,
  other,
  onToggle,
  onOther,
  optionRefs,
  locked = false,
  imageHref,
}: {
  q: AskQuestion;
  sel: string[];
  other: string;
  onToggle: (label: string) => void;
  onOther: (text: string) => void;
  optionRefs: React.RefObject<(HTMLButtonElement | null)[]>;
  /** The answer is in flight: nothing moves, and the choice stays lit. */
  locked?: boolean;
  /** Where the question's picture is served (AFK-535), on a card that can serve one. */
  imageHref?: string;
}) {
  const picture = q.image && imageHref;
  const design = parseDesignLink(q.design);
  const radio = useRadioKeys({ q, sel, other, onToggle, optionRefs });

  return (
    <div>
      {q.hand && isAskWall(q.hand.wall) && (
        <div className="mb-1 text-xs">
          <p className="font-semibold text-warning">Wall · {WALL_LABEL[q.hand.wall]}</p>
          {q.hand.why && <p className="break-words text-muted-foreground">{q.hand.why}</p>}
          {q.opsOff && <p className="break-words text-muted-foreground">{NO_OPS_MANAGER_LINE}</p>}
        </div>
      )}
      {q.opsUnreached && <p className="mb-1 break-words text-xs text-muted-foreground">{OPS_UNREACHED_LINE}</p>}
      {q.header && (
        <span className="mb-1 inline-block rounded bg-card px-1.5 py-0.5 text-3xs uppercase tracking-wide break-words text-muted-foreground">
          {q.header}
        </span>
      )}
      <div className="mb-1.5 font-bold [&_.prose-doc>:first-child]:mt-0 [&_.prose-doc>:last-child]:mb-0">
        <Markdown>{q.question}</Markdown>
      </div>
      {design && (
        <div className="mb-1.5">
          <PinnedDesign
            link={design}
            open="Open design"
            stillClassName="design-still-card"
            linkClassName="text-xs underline underline-offset-2"
          />
        </div>
      )}
      {(picture || q.canvas_url) && (
        <p className="mb-1.5 flex flex-wrap gap-x-3 text-xs">
          {picture && (
            <a href={imageHref} target="_blank" rel="noreferrer" className={SMALL_LINK}>
              Picture
            </a>
          )}
          {q.canvas_url && (
            <a href={q.canvas_url} target="_blank" rel="noreferrer" className={SMALL_LINK}>
              Canvas
            </a>
          )}
        </p>
      )}
      <div className="flex flex-col gap-1" role={q.multiSelect ? "group" : "radiogroup"} onKeyDown={radio.onKeyDown}>
        {optionLabels(q).map((label, oi) => {
          const chosen = sel.includes(label);
          const option = q.options.find((o) => o.label === label);
          const description = option?.description;
          return (
            <button
              key={label}
              type="button"
              ref={(el) => {
                optionRefs.current[oi] = el;
              }}
              role={q.multiSelect ? "checkbox" : "radio"}
              aria-checked={chosen}
              tabIndex={radio.tabIndexOf(oi)}
              disabled={locked}
              onClick={() => onToggle(label)}
              className={`w-full min-h-11 rounded px-2 py-1.5 text-left text-sm outline-none transition-colors lg:min-h-0 disabled:cursor-not-allowed ${
                chosen
                  ? "bg-primary-soft shadow-[inset_0_0_0_1px_var(--primary)]"
                  : "shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] hover:bg-card focus-visible:bg-card"
              }`}
            >
              <span className="flex items-center gap-2">
                <span className="w-3 shrink-0 text-2xs tabular-nums text-muted-foreground">
                  {oi < 9 ? oi + 1 : ""}
                </span>
                <span className="min-w-0 flex-1 break-words">
                  {option ? <InlineMarkdown>{label}</InlineMarkdown> : label}
                </span>
                {option?.recommended && (
                  <span className="shrink-0 text-3xs uppercase tracking-wide text-muted-foreground">
                    recommended
                  </span>
                )}
                {chosen && <span className="shrink-0 text-primary">✓</span>}
              </span>
              {description && (
                <span className="block pl-5 text-2xs break-words text-muted-foreground">
                  <InlineMarkdown>{description}</InlineMarkdown>
                </span>
              )}
            </button>
          );
        })}
        {sel.includes("Other") && (
          <input
            ref={radio.otherRef}
            autoFocus={radio.otherTakesFocus}
            value={other}
            disabled={locked}
            onChange={(e) => onOther(e.target.value)}
            placeholder="Type your answer…"
            className="min-h-11 w-full rounded border border-primary bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground lg:min-h-0"
          />
        )}
      </div>
    </div>
  );
}

/** Whether a key is one of the arrows a radio group walks. */
function isArrow(key: string): boolean {
  return key === "ArrowDown" || key === "ArrowUp";
}

/** Where an arrow from the option at `at` of `count` lands: the next or the one before, wrapping at the ends. */
function wrapStep(at: number, count: number, key: string): number {
  return (at + (key === "ArrowDown" ? 1 : -1) + count) % count;
}

/** Focuses an option an arrow reached, and shows it in the box that scrolls around it, or in the page where none does. */
function focusOption(el: HTMLElement) {
  el.focus({ preventScroll: true });
  const scroller = el.parentElement?.closest<HTMLElement>("[data-scroll-region]");
  if (scroller) showInScroller(el, scroller);
  else el.scrollIntoView?.({ block: "nearest" });
}

/**
 * A single-select question's radio group keys (AFK-10910), as `QuestionBlock`
 * wears them: one Tab stop, the picked option or the first where none is;
 * ↑/↓ from an option pick the option they reach, and stop there, so the
 * card's own walk doesn't take the same press; Other's box takes focus as it
 * appears unless an arrow picked Other; and Enter on a picked Other whose box
 * is blank goes into the box, since a blank Other sends nothing. A
 * multi-select question's checkboxes are left a Tab stop each.
 */
function useRadioKeys({
  q,
  sel,
  other,
  onToggle,
  optionRefs,
}: {
  q: AskQuestion;
  sel: string[];
  other: string;
  onToggle: (label: string) => void;
  optionRefs: React.RefObject<(HTMLButtonElement | null)[]>;
}) {
  const labels = optionLabels(q);
  const stop = q.multiSelect ? null : Math.max(0, labels.findIndex((l) => sel.includes(l)));
  const otherRef = useRef<HTMLInputElement | null>(null);
  const arrowed = useRef(false);
  useEffect(() => {
    arrowed.current = false;
  });

  /** Whether Enter on the option at `at` goes into Other's box. */
  function intoBox(at: number): boolean {
    if (labels[at] !== OTHER || other.trim()) return false;
    return sel.includes(OTHER);
  }

  function arrow(at: number, key: string) {
    const to = wrapStep(at, labels.length, key);
    const next = optionRefs.current[to];
    if (!next) return;
    focusOption(next);
    if (sel.includes(labels[to])) return;
    arrowed.current = labels[to] === OTHER;
    onToggle(labels[to]);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    const at = stop === null ? -1 : optionRefs.current.indexOf(e.target as HTMLButtonElement);
    if (at === -1 || at >= labels.length) return;
    const box = e.key === "Enter" && intoBox(at);
    if (!box && !isArrow(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (box) otherRef.current?.focus();
    else arrow(at, e.key);
  }

  return {
    onKeyDown,
    tabIndexOf: (oi: number) => (stop === null || oi === stop ? undefined : -1),
    otherRef,
    otherTakesFocus: !arrowed.current,
  };
}

/**
 * Whether a card should open rather than fold when it arrives. A question you
 * cannot read is a question you cannot answer, so the card opens — the fold is
 * there for when the transcript above it is what you need, and that is your
 * call to make (AFK-50).
 *
 * The one exception is a composer you are already typing into: opening the
 * card takes it off screen mid-sentence. The draft is not lost — it comes back
 * with the composer when you fold — but having it vanish under your fingers is
 * an interruption the card has not earned.
 */
export function opensOpen(draft: string): boolean {
  return draft.trim().length === 0;
}

function ChevronUp() {
  return (
    <svg className="shrink-0" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 10l4-4 4 4" />
    </svg>
  );
}

function ChevronDown() {
  return (
    <svg className="shrink-0" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

/* ---------- what both cards share (AFK-1099) ---------- */

/**
 * The bar a card folds to. CommandCard's folded bar wears it too, so the
 * three can't drift apart.
 */
export const FOLDED_BAR =
  "flex h-17 min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg border border-[#cba6f773] bg-secondary px-3 text-left outline-none transition-colors hover:brightness-110 focus:border-primary lg:h-13";

/**
 * A card's answers, question by question, keyed by question text: `GrillCard`
 * stays mounted across its queue and `PermissionCard` steps back and forth
 * through a batch, so a selection belongs to its question, not to a
 * position. The rules are `answer-form.ts`'s.
 *
 * With `draftPrefix`, each question's Other answer is kept as a draft under
 * the card (AFK-3092), keyed by question text as the form is, and a kept one
 * comes back for each of `questions` not yet typed into, with Other picked so
 * it shows.
 */
function useAnswerForm(draftPrefix: string | null = null, questions: AskQuestion[] = []) {
  const [form, setForm] = useState<AnswerForm>(EMPTY_FORM);
  const asked = JSON.stringify(questions.map((q) => q.question));
  useEffect(() => {
    if (!draftPrefix) return;
    setForm((f) =>
      questions.reduce((next, q) => {
        if (next.otherText[q.question]) return next;
        const kept = readDraft(questionDraftKey(draftPrefix, q.question))?.text;
        if (!kept) return next;
        const picked = (next.selections[q.question] ?? []).includes(OTHER) ? next : pick(next, q, OTHER);
        return typeOther(picked, q, kept);
      }, f),
    );
    // `asked` stands for `questions`, which is new each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftPrefix, asked]);
  return {
    answer: (q: AskQuestion): Answer => answerOf(form, q),
    complete: (q: AskQuestion) => answerComplete(answerOf(form, q)),
    toggle: (q: AskQuestion, label: string) => setForm((f) => pick(f, q, label)),
    typeOther: (q: AskQuestion, text: string) => {
      if (draftPrefix) writeDraft(questionDraftKey(draftPrefix, q.question), text);
      setForm((f) => typeOther(f, q, text));
    },
  };
}

/**
 * Claims the keyboard for a card that has just arrived, once per `key`, and
 * only where `focusIsIdle` says nothing is interrupted by taking it. Checked
 * when the timer fires, not when it was set: what the human is doing 300ms
 * from now is what matters. A null key claims nothing.
 */
function useIdleFocus(
  panelRef: React.RefObject<HTMLDivElement | null>,
  containerRef: React.RefObject<HTMLDivElement | null>,
  key: string | null = "",
) {
  useEffect(() => {
    if (key === null) return;
    const t = setTimeout(() => {
      if (focusIsIdle(panelRef.current)) containerRef.current?.focus({ preventScroll: true });
    }, 300);
    return () => clearTimeout(t);
  }, [key, panelRef, containerRef]);
}

/**
 * A new question is new content in the same scroller, and a scroller keeps
 * its offset across a render — so the question after a long one would arrive
 * already scrolled past its own first line. Instant, and either direction.
 */
function useScrollToTop(scrollerRef: React.RefObject<HTMLDivElement | null>, key: unknown) {
  useEffect(() => {
    const el = scrollerRef.current;
    if (el) el.scrollTop = 0;
  }, [scrollerRef, key]);
}

/**
 * Whether a key is a region's own (AFK-2225): with focus on a box that scrolls
 * on its own, the card's scroller or one inside it (a code block in a
 * question, a permission's command), the arrows scroll it
 * rather than walk the options, so a keyboard reaches its end. Anywhere else
 * on the card they walk the options as ever.
 */
function regionsKey(e: React.KeyboardEvent): boolean {
  return (e.key === "ArrowUp" || e.key === "ArrowDown") && isScrollRegion(e.target);
}

/**
 * Whether an open card takes Enter where it was pressed (AFK-10853): on its
 * own frame, on one of a question's options, or on a box inside it that
 * scrolls, which takes focus only while what it holds overflows, so whether
 * Enter answers never hangs on a question's length. Every other link or
 * button inside it — the title row, a link in the text, Yes and No, a
 * Change row — gets its own Enter, as a role promises. A portal the card
 * opens is outside its DOM, so nothing there is the card's.
 */
function cardsEnter(e: React.KeyboardEvent, options: readonly (HTMLElement | null)[]): boolean {
  const target = e.target;
  if (target === e.currentTarget) return true;
  if (!(target instanceof HTMLElement) || !e.currentTarget.contains(target)) return false;
  return options.includes(target) || isScrollRegion(target);
}

/** Scrolls the card's own scroller just enough to show what the pick moved to, and nothing outside it, so the transcript stays put (AFK-2225). */
function showInScroller(el: HTMLElement, scroller: HTMLElement | null) {
  if (!scroller?.contains(el)) return;
  const box = scroller.getBoundingClientRect();
  const at = el.getBoundingClientRect();
  if (at.top < box.top) scroller.scrollTop -= box.top - at.top;
  else if (at.bottom > box.bottom) scroller.scrollTop += Math.min(at.bottom - box.bottom, at.top - box.top);
}

/**
 * A question card's keys. Open: Escape folds — a question is a question, not
 * a refusal, so Escape puts it away and the bar is still there when you are
 * ready — digits pick the numbered options of the question on screen, Enter
 * submits where the card takes it (`cardsEnter`), ↑/↓ walk the options
 * (from a single-select question's option, its radio group's own arrows
 * pick as they go: `QuestionBlock`), and any text field swallows the lot.
 * Folded: Enter or Space opens, and a digit reaches past the fold — the
 * options are numbered and you already know which one you want — picking it
 * and opening the card.
 */
function useCardKeys({
  question,
  optionRefs,
  scrollerRef,
  onPick,
  onSubmit,
  onFold,
  folded,
}: {
  /** The question on screen, whose options the digits pick. */
  question: AskQuestion | null | undefined;
  optionRefs: React.RefObject<(HTMLButtonElement | null)[]>;
  /** The card's scroller, which a pick moved past its fold scrolls into sight. */
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  onPick: (label: string) => void;
  onSubmit: () => void;
  onFold: () => void;
  /** What a digit on the folded bar picks, where that is not the open card's question. */
  folded?: { question: AskQuestion | null | undefined; onPick: (label: string) => void };
}) {
  /** ↑/↓ walk the options of the question on screen, focusing without picking. */
  function moveOption(delta: number) {
    const opts = optionRefs.current.filter(Boolean) as HTMLButtonElement[];
    if (opts.length === 0) return;
    const at = opts.indexOf(document.activeElement as HTMLButtonElement);
    const next = at === -1 ? (delta > 0 ? 0 : opts.length - 1) : at + delta;
    const pick = opts[Math.max(0, Math.min(opts.length - 1, next))];
    if (!pick) return;
    pick.focus({ preventScroll: true });
    showInScroller(pick, scrollerRef.current);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      onFold();
      return;
    }
    if (isTextField(document.activeElement)) return;
    if (/^[1-9]$/.test(e.key)) {
      const label = question && optionLabels(question)[Number(e.key) - 1];
      if (!label) return;
      e.preventDefault();
      onPick(label);
      return;
    }
    if (e.key === "Enter") {
      if (!cardsEnter(e, optionRefs.current)) return;
      e.preventDefault();
      onSubmit();
      return;
    }
    if (e.key === "ArrowDown") { e.preventDefault(); moveOption(1); }
    if (e.key === "ArrowUp") { e.preventDefault(); moveOption(-1); }
  }

  function onFoldedKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onFold();
      return;
    }
    const q = folded ? folded.question : question;
    if (q && /^[1-9]$/.test(e.key)) {
      const label = optionLabels(q)[Number(e.key) - 1];
      if (!label) return;
      e.preventDefault();
      (folded ? folded.onPick : onPick)(label);
      onFold();
    }
  }

  return { onKeyDown, onFoldedKeyDown };
}

/**
 * A question card's frame, folded or open. Folded, it is one bar that counts
 * and names the subject; open, a header row that folds it, over the card's
 * own body. The two cards differ only in what they put in it.
 */
function CardFrame({
  folded,
  containerRef,
  onToggleFold,
  onKeyDown,
  onFoldedKeyDown,
  dot,
  bar,
  openTitle,
  openTitleId,
  position,
  children,
}: {
  folded: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  onToggleFold: () => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  onFoldedKeyDown: (e: React.KeyboardEvent) => void;
  /** The status dot's classes. */
  dot: string;
  /** What the folded bar says; its title heads the open card too. */
  bar: { title: ReactNode; subject: ReactNode; action: ReactNode };
  /** What the open card's header row says instead of the bar's title, where it differs (AFK-1555). */
  openTitle?: ReactNode;
  /** An id for the open card's title, so what the card holds can be named by it. */
  openTitleId?: string;
  /** Where you are, beside the open card's title. */
  position?: string | null;
  children: ReactNode;
}) {
  if (folded) {
    return (
      <div
        ref={containerRef}
        tabIndex={0}
        onKeyDown={onFoldedKeyDown}
        onClick={onToggleFold}
        role="button"
        aria-expanded={false}
        className={FOLDED_BAR}
      >
        <span className={dot} />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-bold">{bar.title}</span>
          <span className="truncate text-xs text-muted-foreground">{bar.subject}</span>
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1 text-sm font-bold text-primary">
          {bar.action}
          <ChevronUp />
        </span>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="flex max-h-[60dvh] min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-secondary p-2.5 outline-none focus-within:border-primary/60 lg:max-h-[62vh]"
    >
      <button
        type="button"
        onClick={onToggleFold}
        aria-expanded
        className="-mx-2.5 -mt-2.5 mb-1 flex h-11 shrink-0 items-center gap-2 px-2.5 text-left outline-none hover:brightness-110 lg:h-7"
      >
        <span className={dot} />
        <span id={openTitleId} className="truncate text-sm font-bold">{openTitle ?? bar.title}</span>
        {position && <span className="shrink-0 text-2xs text-muted-foreground">{position}</span>}
        <span className="ml-auto shrink-0 text-primary">
          <ChevronDown />
        </span>
      </button>
      {children}
    </div>
  );
}

/**
 * What the folded bar and the open card's header row both say: one line that
 * counts, one that names the subject, and a word for the button.
 */
function cardSummary(
  item: Extract<Item, { kind: "permission" }>,
  questions: AskQuestion[],
): { count: string; subject: string; action: string } {
  // A drafted loose end (AFK-1162) asks nobody's permission: filing it is the user's call.
  if (item.toolName === DRAFTED_TODO_CARD) {
    return { count: "A loose end to file", subject: str(asRecord(item.input).title), action: "Review" };
  }
  if (item.toolName !== "AskUserQuestion") {
    const { title, secondary } = toolHeaderParts(item.toolName, item.input);
    return {
      count: "Claude needs permission",
      subject: [title, secondary].filter(Boolean).join(" · "),
      action: "Review",
    };
  }
  const headers = questions.map((q) => q.header).filter((h): h is string => !!h);
  return {
    count: questions.length === 1 ? "Claude asked a question" : `Claude asked ${questions.length} questions`,
    subject: headers.length > 0 ? headers.join(" · ") : (questions[0]?.question ?? ""),
    action: "Answer",
  };
}

/* ---------- the decision inventory (AFK-65) ---------- */

/**
 * What a grill has left to settle, above the question you are answering.
 *
 * Questions arrive one at a time and always will — a later one genuinely
 * depends on an earlier answer — so the only way to know how far through you
 * are is for the session to say what it means to ask before it starts. It
 * declares the list with `set_agenda`, and this is that list: settled, being
 * asked, still to come.
 *
 * The count wears a tilde because the list is allowed to move. An answer that
 * opens a branch adds a decision and an answer that closes one removes
 * several, and a number that pretended otherwise would be worse than none.
 *
 * AFK-71's design drew this sharing a border with the question card and asked
 * for that to be looked at rather than trusted. Looked at, it is wrong: the
 * card takes a mauve border while it has focus, which is exactly while you
 * are answering, so a joined strip is a grey box welded to a mauve one. Its
 * own card, in the stack's own gap, says the same thing and survives the
 * card being folded, absent, or a permission prompt instead of a question.
 */
export function DecisionStrip({
  agenda,
  beyond = 0,
}: {
  agenda: Agenda;
  /** Questions expected past the listed ones — an ask_questions estimate. */
  beyond?: number;
}) {
  const [open, setOpen] = useState(false);
  const count =
    beyond > 0
      ? `${agenda.settled} of ~${agenda.decisions.length + beyond}`
      : agendaCount(agenda);
  const added = new Set(agenda.added);
  // Pips are a glance, not a count — past a screenful they stop reading as
  // anything and the number beside them is doing the work.
  const PIPS = 14;
  const pips = agenda.decisions.slice(0, PIPS);

  return (
    <div className="shrink-0 rounded-lg border border-border bg-card">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-2 px-2.5 text-left outline-none hover:brightness-110 lg:h-[30px] lg:min-h-0"
      >
        <span className="shrink-0 text-xs font-bold">Decisions</span>
        <span className="flex min-w-0 items-center gap-1 overflow-hidden" aria-hidden>
          {pips.map((d, i) => (
            <span
              key={`${i}-${d.decision}`}
              className={`size-1.5 shrink-0 rounded-full ${
                d.answer
                  ? "bg-success"
                  : i === agenda.current
                    ? "bg-warning"
                    : added.has(d.decision)
                      ? "border border-dashed border-primary"
                      : "border border-border"
              }`}
            />
          ))}
          {agenda.decisions.length > PIPS && (
            <span className="text-2xs text-muted-foreground">+{agenda.decisions.length - PIPS}</span>
          )}
        </span>
        <span className="ml-auto shrink-0 text-2xs text-muted-foreground">{count}</span>
        <span className="shrink-0 text-muted-foreground">{open ? <ChevronUp /> : <ChevronDown />}</span>
      </button>
      {agenda.added.length > 0 && (
        <p className="px-2.5 pb-1.5 text-2xs break-words text-primary">
          + {agenda.added.join(" · ")} — opened by your last answer
        </p>
      )}
      {open && (
        <ScrollRegion label="Decisions" className="max-h-[30dvh] overflow-y-auto border-t border-border px-1.5 py-1.5">
        <ol className="flex flex-col gap-0.5">
          {agenda.decisions.map((d, i) => {
            const asking = i === agenda.current;
            return (
              <li
                key={`${i}-${d.decision}`}
                className={`rounded px-1.5 py-1 ${asking ? "bg-warning-soft" : ""}`}
              >
                <div className="flex items-baseline gap-1.5">
                  <span className={`shrink-0 text-2xs ${d.answer ? "text-success" : "opacity-0"}`}>✓</span>
                  <span
                    className={`min-w-0 flex-1 text-2xs uppercase tracking-wide break-words ${
                      d.answer || asking ? "" : "text-muted-foreground"
                    }`}
                  >
                    {d.decision}
                  </span>
                  {asking && <span className="shrink-0 text-2xs text-warning">asking now</span>}
                </div>
                {d.answer && (
                  <p className="pl-[1.4em] text-xs break-words text-muted-foreground">{d.answer}</p>
                )}
              </li>
            );
          })}
        </ol>
        </ScrollRegion>
      )}
    </div>
  );
}

export function PermissionCard({
  item,
  panelRef,
  folded,
  agenda,
  onToggleFold,
  onResolve,
  onReplyInstead,
  gateKey,
  draftKey = null,
}: {
  item: Extract<Item, { kind: "permission" }>;
  /** Where the card keeps its typed text (AFK-3092): its reason, and each question's Other under it. */
  draftKey?: string | null;
  /** An approval card's gate (AFK-1041): its approver lines, under the change. */
  gateKey?: string | null;
  /** The panel this card belongs to — the bounds of "focus was already here". */
  panelRef: React.RefObject<HTMLDivElement | null>;
  folded: boolean;
  /** The grill's declared decisions, where the session has declared any. */
  agenda: Agenda | null;
  onToggleFold: () => void;
  /**
   * Send the answer. The card locks from the press, the pressed button
   * reading "Sending…", and stays locked where the press was `sent`: it is
   * on its way out of the slot, which takes it down (AFK-1566). Anything
   * else unlocks it; the panel says what went wrong.
   */
  onResolve: (
    requestId: string,
    allow: boolean,
    message?: string,
    updatedInput?: Record<string, unknown>,
  ) => Promise<CardPress>;
  /** Deny, and put the cursor in the composer once it comes back. */
  onReplyInstead: (requestId: string) => Promise<CardPress>;
}) {
  const [reason, setReason] = useState("");
  /** A kept reason reopens a drafted loose end's box, without taking the keyboard to it. */
  const restoredReason = useRef(false);
  const reasonDraft = useDraft(draftKey, (kept) => {
    if (!kept.text) return;
    setReason(kept.text);
    if (item.toolName === DRAFTED_TODO_CARD) {
      restoredReason.current = true;
      setDeclining(true);
    }
  });
  const typeReason = (text: string) => {
    setReason(text);
    reasonDraft.save(text);
  };
  /** Which way the card was pressed, while that press is in flight or on its way out. */
  const [pressed, setPressed] = useState<"yes" | "no" | null>(null);
  const locked = pressed !== null;
  const press = (which: "yes" | "no", send: () => Promise<CardPress>) => {
    if (locked) return;
    setPressed(which);
    void send().then((result) => {
      if (result === "sent") return;
      setPressed(null);
      // The pressed button was disabled under the focus; give the keys back.
      containerRef.current?.focus({ preventScroll: true });
    });
  };
  const [focus, setFocus] = useState(0); // 0 = Yes, 1 = No, 2 = reason box
  /**
   * A drafted loose end (AFK-1555) keeps its reason box out of the way until
   * No is pressed: on a phone the three stacked controls left the draft, the
   * thing being decided, two lines. No opens the box; "Don't file" sends it.
   */
  const drafted = item.toolName === DRAFTED_TODO_CARD;
  const [declining, setDeclining] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  /** The card's own scroller — the question body, not the transcript. */
  const scrollerRef = useRef<HTMLDivElement>(null);
  // A permission's body, or a drafted loose end's, is named by its header (AFK-2225).
  const headerId = useId();

  // AskUserQuestion renders as the question form itself, not a proceed?
  // prompt — answers ride back in updatedInput as {questions, answers}
  // (answers: question text → comma-joined labels, "Other" → typed text),
  // mirroring the extension.
  const isQuestion = item.toolName === "AskUserQuestion";
  const questions = useMemo<AskQuestion[]>(() => {
    if (!isQuestion) return [];
    const qs = asRecord(item.input).questions;
    return Array.isArray(qs) ? (qs as AskQuestion[]) : [];
  }, [isQuestion, item.input]);
  const form = useAnswerForm(draftKey ? `${draftKey}:` : null, questions);
  /** Which question is on screen. One question never steps; 2+ do. */
  const [step, setStep] = useState(0);

  const summary = cardSummary(item, questions);
  const footer = isQuestion ? null : permissionFooter(item.toolName, item.input);

  const answersComplete = !isQuestion || (questions.length > 0 && questions.every(form.complete));
  const current = questions[step];
  const stepComplete = !isQuestion || (!!current && form.complete(current));
  const lastStep = step === questions.length - 1;

  useIdleFocus(panelRef, containerRef);

  // Folding swaps one focusable element for another. Carry focus across only
  // when it was already in here — and never scroll doing it, or the fold
  // would move the transcript it exists to reveal.
  const carryFocus = useRef(false);
  useEffect(() => {
    if (!carryFocus.current) return;
    carryFocus.current = false;
    containerRef.current?.focus({ preventScroll: true });
  }, [folded]);

  // Per step: `Change` puts you back at the top of the question you returned to as well.
  useScrollToTop(scrollerRef, step);

  const toggleFold = useCallback(() => {
    carryFocus.current = !!containerRef.current?.contains(document.activeElement);
    onToggleFold();
  }, [onToggleFold]);

  const allow = () => {
    if (!isQuestion) {
      press("yes", () => onResolve(item.requestId, true));
      return;
    }
    if (!answersComplete) return;
    const answers: Record<string, string> = {};
    for (const q of questions) answers[q.question] = answerText(form.answer(q));
    press("yes", () =>
      onResolve(item.requestId, true, undefined, {
        questions: asRecord(item.input).questions,
        answers,
      }),
    );
  };
  const deny = () => press("no", () => onResolve(item.requestId, false, reason.trim() || undefined));
  /** No: a drafted loose end asks why first; every other card declines at once. */
  const no = () => {
    if (!drafted) return deny();
    setDeclining(true);
    setFocus(2);
  };
  useEffect(() => {
    if (declining && restoredReason.current) {
      restoredReason.current = false;
      return;
    }
    if (declining) reasonRef.current?.focus();
  }, [declining]);

  /** The one primary button: advance the stepper, or submit. */
  function advance() {
    if (!stepComplete || locked) return;
    if (isQuestion && !lastStep) goToStep(step + 1);
    else allow();
  }

  /**
   * Moving between questions hands the keyboard back to the card. The button
   * you pressed is about to be disabled (the next question has no answer yet),
   * and a browser that blurs it would take the digit shortcuts with it.
   */
  function goToStep(next: number) {
    if (locked) return;
    setStep(next);
    requestAnimationFrame(() => containerRef.current?.focus({ preventScroll: true }));
  }

  /**
   * Where you are, in the header. An agenda counts decisions and is the
   * better answer where there is one: the card's own stepper counts the
   * questions of a single call, which has been more than one twelve times in
   * the platform's life. With no agenda it is that stepper, unchanged.
   */
  const position = agenda
    ? `decision ${Math.min(agenda.current + 1, agenda.decisions.length)} of ~${agenda.decisions.length}`
    : questions.length > 1
      ? `${step + 1} of ${questions.length}`
      : null;

  /** What is still coming after this card, from the agenda. */
  const leftAfter = agenda ? agenda.decisions.length - agenda.current - 1 : 0;
  const submitLabel = agenda
    ? leftAfter > 0
      ? `Answer — ${leftAfter} left after this`
      : "Answer — the last one"
    : questions.length <= 1
      ? "Submit answer"
      : "Submit answers";
  const primaryLabel = !isQuestion ? "Yes" : lastStep ? submitLabel : "Next";

  function moveFocus(next: number) {
    const clamped = Math.max(0, Math.min(drafted && !declining ? 1 : 2, next));
    setFocus(clamped);
    if (clamped === 2) reasonRef.current?.focus();
    else containerRef.current?.focus({ preventScroll: true });
  }

  // A digit on the folded bar picks from the batch's first question. Never
  // on a permission (no question): saying yes to a command you have not read
  // is not a shortcut.
  const keys = useCardKeys({
    question: isQuestion ? current : null,
    optionRefs,
    scrollerRef,
    onPick: (label) => {
      if (!locked) form.toggle(current, label);
    },
    onSubmit: advance,
    onFold: toggleFold,
    folded: {
      question: isQuestion ? questions[0] : null,
      onPick: (label) => {
        if (locked) return;
        setStep(0);
        form.toggle(questions[0], label);
      },
    },
  });

  function onKeyDown(e: React.KeyboardEvent) {
    // A press in flight holds every key but the fold's, which on a question
    // is Escape: what the card would send is already on its way.
    // Enter is held only where the card would take it, so a link still opens.
    if (locked && !(isQuestion && e.key === "Escape")) {
      if (e.key === "Escape" || /^[1-9]$/.test(e.key) || (e.key === "Enter" && cardsEnter(e, optionRefs.current))) e.preventDefault();
      return;
    }
    if (regionsKey(e)) return;
    if (isQuestion) {
      keys.onKeyDown(e);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      deny();
      return;
    }
    // Any text field swallows shortcuts; Enter in the reason box sends it.
    if (isTextField(document.activeElement)) {
      if (document.activeElement === reasonRef.current && e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        deny();
      }
      return;
    }
    if (e.key === "1") { e.preventDefault(); allow(); return; }
    if (e.key === "2") { e.preventDefault(); no(); return; }
    if (e.key === "Enter") {
      if (!cardsEnter(e, optionRefs.current)) return;
      e.preventDefault();
      (focus === 0 ? allow : no)();
      return;
    }
    if (e.key === "ArrowDown") { e.preventDefault(); moveFocus(focus + 1); }
    if (e.key === "ArrowUp") { e.preventDefault(); moveFocus(focus - 1); }
  }

  return (
    <CardFrame
      folded={folded}
      containerRef={containerRef}
      onToggleFold={toggleFold}
      onKeyDown={onKeyDown}
      onFoldedKeyDown={keys.onFoldedKeyDown}
      dot="size-2.5 animate-pulse shrink-0 rounded-full bg-warning"
      bar={{ title: summary.count, subject: summary.subject, action: summary.action }}
      openTitle={drafted ? permissionHeader(item.toolName, item.input) : undefined}
      openTitleId={drafted ? headerId : undefined}
      position={isQuestion ? position : null}
    >
      {!isQuestion && !drafted && (
        <p id={headerId} className="shrink-0 font-bold text-sm mb-1">{permissionHeader(item.toolName, item.input)}</p>
      )}
      {item.reason && !isQuestion && (
        <p className="shrink-0 text-2xs text-muted-foreground italic mb-1.5">escalated — {item.reason}</p>
      )}
      <ScrollRegion
        ref={scrollerRef}
        label="Question"
        labelledBy={isQuestion ? undefined : headerId}
        className="mb-2 min-h-0 flex-1 overflow-y-auto"
      >
        {isQuestion ? (
          questions.length === 0 ? (
            <p className="font-bold text-sm">No questions provided</p>
          ) : (
            <div className="flex flex-col gap-3">
              {questions.map((q, qi) => {
                // The one on screen is drawn in full; any other that has been
                // answered collapses to its row, in question order, so a
                // `Change` never shuffles the ones around it. Unanswered
                // questions you have not reached are not drawn at all.
                if (qi !== step) {
                  if (!form.complete(q)) return null;
                  const chosen = summaryOf(form.answer(q));
                  return (
                    <button
                      key={q.question}
                      type="button"
                      disabled={locked}
                      onClick={() => goToStep(qi)}
                      className="flex h-8 w-full shrink-0 items-center gap-2 rounded px-1 text-left outline-none hover:bg-card lg:h-6.5"
                    >
                      <span className="shrink-0 text-success">✓</span>
                      {q.header && (
                        // Shrinkable and truncating, not `shrink-0`: a header
                        // may run to 20 characters (AFK-105) and the answer
                        // beside it is what the row is for.
                        <span className="min-w-0 truncate text-3xs uppercase tracking-wide text-muted-foreground">
                          {q.header}
                        </span>
                      )}
                      <span className="truncate text-xs">{chosen}</span>
                      <span className="ml-auto shrink-0 text-2xs text-primary underline underline-offset-2">
                        Change
                      </span>
                    </button>
                  );
                }
                return (
                  <QuestionBlock
                    key={q.question}
                    q={q}
                    sel={form.answer(q).labels}
                    other={form.answer(q).otherText}
                    locked={locked}
                    onToggle={(label) => form.toggle(q, label)}
                    onOther={(text) => form.typeOther(q, text)}
                    optionRefs={optionRefs}
                  />
                );
              })}
            </div>
          )
        ) : (
          <>
            <PermissionBody toolName={item.toolName} input={item.input} gateKey={gateKey} />
            {gateKey && <ApprovalLines gateKey={gateKey} />}
          </>
        )}
      </ScrollRegion>
      {footer && <p className="mb-2 shrink-0 text-2xs text-muted-foreground">{footer}</p>}
      {drafted ? (
        <div className="flex shrink-0 flex-col gap-2">
          <div className="flex gap-2">
            <button
              onClick={allow}
              onFocus={() => setFocus(0)}
              disabled={locked}
              className={`${CARD_BUTTON} flex-1 ${focus === 0 ? CARD_BUTTON_PRIMARY : CARD_BUTTON_PLAIN} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {pressed === "yes" ? "Sending…" : "Yes"}
            </button>
            <button
              onClick={no}
              onFocus={() => setFocus(1)}
              disabled={locked}
              aria-expanded={declining}
              className={`${CARD_BUTTON} flex-1 ${focus === 1 ? CARD_BUTTON_PRIMARY : CARD_BUTTON_PLAIN} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {/* Escape declines at once, with the box still shut: say so on No. */}
              {pressed === "no" && !declining ? "Sending…" : "No"}
            </button>
          </div>
          {declining && (
            <div className="flex items-start gap-2">
              <textarea
                ref={reasonRef}
                value={reason}
                onChange={(e) => typeReason(e.target.value)}
                onFocus={() => setFocus(2)}
                disabled={locked}
                placeholder={`Why not? It's written into ${str(asRecord(item.input).from)}'s body`}
                rows={1}
                className={`field-sizing-content max-h-24 min-h-11 min-w-0 flex-1 resize-none rounded bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground lg:min-h-8 ${
                  focus === 2 ? "border border-primary" : "border border-transparent shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)]"
                } disabled:cursor-not-allowed disabled:opacity-50`}
              />
              <button
                onClick={deny}
                disabled={locked}
                className={`min-h-11 shrink-0 cursor-pointer rounded px-3 py-1.5 text-sm outline-none transition-colors lg:min-h-8 ${CARD_BUTTON_PLAIN} disabled:cursor-not-allowed disabled:opacity-50`}
              >
                {pressed === "no" ? "Sending…" : "Don’t file"}
              </button>
            </div>
          )}
        </div>
      ) : (
      <div className="flex shrink-0 flex-col gap-2">
        <button
          onClick={isQuestion ? advance : allow}
          onFocus={() => setFocus(0)}
          disabled={locked || (isQuestion && !stepComplete)}
          className={`${CARD_BUTTON} ${focus === 0 ? CARD_BUTTON_PRIMARY : CARD_BUTTON_PLAIN} disabled:cursor-not-allowed disabled:opacity-50`}
        >
          {pressed === "yes" ? "Sending…" : primaryLabel}
        </button>
        {isQuestion ? (
          // The deny path, worn down to a sentence: one control where `No` and
          // a reason box used to be two, because on a question "none of these"
          // is not a refusal, it is a different answer.
          <button
            onClick={() => press("no", () => onReplyInstead(item.requestId))}
            disabled={locked}
            className="self-center py-1 text-xs text-muted-foreground underline underline-offset-2 outline-none hover:text-foreground focus-visible:text-foreground disabled:cursor-not-allowed"
          >
            {pressed === "no" ? "Sending…" : "Reply in your own words instead"}
          </button>
        ) : (
          <>
            <button
              onClick={deny}
              onFocus={() => setFocus(1)}
              disabled={locked}
              className={`${CARD_BUTTON} ${focus === 1 ? CARD_BUTTON_PRIMARY : CARD_BUTTON_PLAIN} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {pressed === "no" ? "Sending…" : "No"}
            </button>
            <textarea
              ref={reasonRef}
              value={reason}
              disabled={locked}
              onChange={(e) => typeReason(e.target.value)}
              onFocus={() => setFocus(2)}
              placeholder="Tell Claude what to do instead"
              rows={1}
              className={`min-h-11 w-full resize-none rounded bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground lg:min-h-0 ${
                focus === 2 ? "border border-primary" : "border border-transparent shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)]"
              }`}
            />
          </>
        )}
      </div>
      )}
    </CardFrame>
  );
}


/** Whether the holder answers as itself, a standing role or afk's go-ahead check (AFK-666, AFK-10942): the person's answer overrules it. */
function answersAsItself(grill: GrillView): boolean {
  return !!grill.routedRole || !!grill.routedCheck;
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The pipelined question card (AFK-102): draws the front of the session's
 * question queue, one question at a time, each answer delivered the moment it
 * is given. The queue means the next question is usually already here — no
 * spinner between questions — and the session owns all of that (AFK-111);
 * this card only draws what it is told and posts the press back.
 *
 * `PermissionCard`'s question mode steps a batch and submits once at the
 * end; this one never steps, because there is nothing to hold back for. It
 * stays mounted across questions, so selection state is keyed by question
 * text and focus is re-claimed per question rather than per mount.
 */
export function GrillCard({
  sessionId,
  draftKey = null,
  grill,
  answered,
  submitting,
  onAnswer,
  panelRef,
  folded,
  onToggleFold,
  onAbandon,
  imageHref,
  chain,
  waitingOn,
  assign,
}: {
  sessionId: string;
  /** Where each question's Other answer is kept (AFK-3092), ending in a colon: `card:<session>:`, or a stored card's key under it. */
  draftKey?: string | null;
  grill: GrillView;
  /** An answer is in flight: the card locks with the choice still lit. */
  submitting: boolean;
  onAnswer: (labels: string[], otherText?: string) => void;
  /** Questions already settled this grill — the position's numerator. */
  answered: number;
  panelRef: React.RefObject<HTMLDivElement | null>;
  folded: boolean;
  onToggleFold: () => void;
  /**
   * The user is replying in words: flush the queue, claim the composer.
   * Absent on a stored card (AFK-588), which is answered on the card or not
   * at all: the session it came from has moved on.
   */
  onAbandon?: () => void;
  /** Where this question's picture is served; a stored card's is its own (AFK-588). */
  imageHref?: string;
  /**
   * A stored card's batch (AFK-761): its exact place in it, the answers
   * already given above it, and who resumes once it is answered. The count
   * is the batch's, not an estimate.
   */
  chain?: { at: number; of: number; settled: SettledAnswer[]; asker: string };
  /**
   * What its footer says to this reader (AFK-1132, AFK-13842's
   * `questionFooter`): whose it is and who may answer, said before a press,
   * as *A session two people are steering* draws it. Where a press would be
   * refused its options don't press, and anyone who steers at the
   * scope gets *Assign…* beside the words (AFK-13841).
   */
  waitingOn?: (QuestionFooter & { reassign: React.ReactNode }) | null;
  /** Assign… beside Answer, for a reader who can answer it (AFK-13843): hands the work on, as the foot's does for one who can't. */
  assign?: React.ReactNode;
}) {
  const q = grill.current;
  const form = useAnswerForm(draftKey, q ? [q] : []);
  const containerRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  /** The card's own scroller — the question body, not the transcript. */
  const scrollerRef = useRef<HTMLDivElement>(null);

  const { labels: sel, otherText: other } = q ? form.answer(q) : { labels: [], otherText: "" };
  const complete = !!q && form.complete(q);

  // Claim focus per question, not per mount — the card outlives each one.
  const questionKey = q?.question ?? null;
  useIdleFocus(panelRef, containerRef, questionKey || null);

  // Per question, for the same reason as `PermissionCard`'s stepper: the card
  // outlives the queue, so without this the next question opens wherever the
  // last one was left.
  useScrollToTop(scrollerRef, questionKey);

  const keys = useCardKeys({ question: q, optionRefs, scrollerRef, onPick: toggle, onSubmit: submit, onFold: onToggleFold });

  if (!q) return null;

  const leftAfter = chain ? chain.of - chain.at : grill.upcoming.length + grill.estimate;
  const total = answered + 1 + leftAfter;
  const position = chain ? `question ${chain.at} of ${chain.of}` : `question ${answered + 1} of ~${total}`;
  // On a card marked with what goes to the origin next (AFK-282), the button
  // counts what is still the user's rather than what is left overall: the
  // rest is the origin's, and the line above the question says so. The queue
  // is exact about that; the estimate is not, which is what the ~ is for.
  const originNext = grill.upcomingRoutedTo;
  const holder = grill.routedTo ? holderName(grill.routedTo, grill.routedRole) : "";
  const yoursLeft = originNext ? grill.upcoming.length - originNext.questions.length : leftAfter;
  const buttonLabel = originNext
    ? yoursLeft > 0
      ? `Answer — ~${yoursLeft} more for you`
      : "Answer — your last one for now"
    : leftAfter > 0
      ? `Answer — ${chain ? "" : "~"}${leftAfter} left after this`
      : "Answer — the last one";
  // Under a stored card's Answer (AFK-761): what the next question assumed,
  // or, on the last, when the asker resumes.
  const chainLine = !chain
    ? null
    : leftAfter > 0
      ? q?.options.some((o) => o.recommended)
        ? "The next question assumes the recommended answer. Choose another and it's dropped."
        : null
      : `${chain.asker || "It"} resumes ${
          chain.of === 1 ? "with your answer" : `once, with ${chain.of === 2 ? "both answers" : `all ${chain.of} answers`}`
        }.`;

  function toggle(label: string) {
    if (!q || submitting || waitingOn?.locked) return;
    form.toggle(q, label);
  }

  function submit() {
    if (!q || !complete || submitting) return;
    onAnswer(sel, other);
    // The next question takes the keyboard the same way a step used to.
    requestAnimationFrame(() => containerRef.current?.focus({ preventScroll: true }));
  }

  return (
    <CardFrame
      folded={folded}
      containerRef={containerRef}
      onToggleFold={onToggleFold}
      onKeyDown={(e) => {
        if (!regionsKey(e)) keys.onKeyDown(e);
      }}
      onFoldedKeyDown={keys.onFoldedKeyDown}
      dot={`size-2.5 shrink-0 rounded-full ${grill.routedTo ? "bg-muted-foreground" : "animate-pulse bg-warning"}`}
      bar={{
        title: grill.routedTo ? `Asking ${holder}` : "Claude asked a question",
        subject: q.header ?? q.question,
        action: "Answer",
      }}
      position={position}
    >
      <ScrollRegion ref={scrollerRef} label="Question" className="mb-2 min-h-0 flex-1 overflow-y-auto">
        {/* Where the question is (AFK-178): out with the exploration that
            filed this todo, or back from it with its reason. */}
        {grill.sentOn && (
          <p className="mb-2 text-xs text-muted-foreground">
            {grill.sentOn.by} sent this on to {holder}
            {grill.sentOn.why ? `: ${grill.sentOn.why}` : "."}
          </p>
        )}
        {/* A role answers as itself, and its options are its own: the user's
            answer overrules it rather than taking anything back (AFK-666). */}
        {grill.routedTo &&
          (answersAsItself(grill) ? (
            <p className="mb-2 text-xs text-muted-foreground">
              {capitalise(holder)} is answering this. Answer it yourself only to overrule it.
            </p>
          ) : (
            <p className="mb-2 text-xs text-muted-foreground">
              {grill.routedTo} is answering this from its plan. Answer it yourself to take these
              questions back.
            </p>
          ))}
        {grill.forwarded && (
          <p className="mb-2 text-xs text-muted-foreground">
            {grill.forwarded.by} forwarded this to you
            {grill.forwarded.why ? `: ${grill.forwarded.why}` : "."}
          </p>
        )}
        {/* Where the questions behind this one go (AFK-282). Said before the
            card folds into *Asking AFK-182*, rather than as it happens under
            someone who is still reading this question. */}
        {/* The batch's answers so far, above the question they led to (AFK-761). */}
        {chain?.settled.map((s, i) => (
          <div
            key={`settled-${i}`}
            className="mb-2 flex min-w-0 items-baseline gap-2 rounded bg-secondary px-2 py-1 text-xs"
          >
            <span className="text-success" aria-hidden="true">
              ✓
            </span>
            <span className="shrink-0 text-muted-foreground">{s.title}</span>
            <span className="min-w-0 flex-1 truncate">{s.answer}</span>
            {s.recommended && (
              <span className="shrink-0 text-2xs uppercase tracking-wide text-muted-foreground">recommended</span>
            )}
            {s.by && <AnsweredBy by={s.by} />}
          </div>
        ))}
        {grill.upcomingRoutedTo && (
          <p className="mb-2 text-xs text-muted-foreground">
            {grill.upcomingRoutedTo.questions.length === 1
              ? "The question after this one goes"
              : `The ${grill.upcomingRoutedTo.questions.length} questions after this one go`}{" "}
            to {grill.upcomingRoutedTo.label}.
          </p>
        )}
        <QuestionBlock
          q={q}
          sel={sel}
          other={other}
          locked={submitting || !!waitingOn?.locked}
          onToggle={toggle}
          onOther={(text) => form.typeOther(q, text)}
          optionRefs={optionRefs}
          imageHref={imageHref ?? `/api/sessions/${sessionId}/question-image?q=${encodeURIComponent(q.question)}`}
        />
      </ScrollRegion>
      {waitingOn?.locked ? (
        <WaitingOnFooter {...waitingOn} />
      ) : (
      <div className="flex shrink-0 flex-col gap-2">
        <FooterLine footer={waitingOn} />
        <AnswerRow label={submitting ? "Sending…" : buttonLabel} disabled={!complete || submitting} onSubmit={submit} assign={assign} />
        {chainLine && <p className="self-center text-center text-xs text-muted-foreground"><RefText text={chainLine} /></p>}
        {onAbandon && (
          <button
            onClick={onAbandon}
            className="self-center py-1 text-xs text-muted-foreground underline underline-offset-2 outline-none hover:text-foreground focus-visible:text-foreground"
          >
            Reply in your own words instead
          </button>
        )}
      </div>
      )}
    </CardFrame>
  );
}

/** A card's Answer, with Assign… beside it where the reader may hand the work on (AFK-13843). */
function AnswerRow({ label, disabled, onSubmit, assign }: { label: string; disabled: boolean; onSubmit: () => void; assign?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <button onClick={onSubmit} disabled={disabled} className={`${CARD_BUTTON} ${CARD_BUTTON_PRIMARY} min-w-0 flex-1 disabled:cursor-not-allowed disabled:opacity-50`}>
        {label}
      </button>
      {assign && <span className="shrink-0">{assign}</span>}
    </div>
  );
}

/**
 * The foot of a card its reader can't answer (AFK-1132): "Waiting on Sam
 * Okafor, who owns SHOP-951.", or "Asked of Bo Lind. …" (AFK-13842). A press
 * would be refused anyway (ADR 0005, AFK-1040); this says so first.
 */
function WaitingOnFooter({ line, person, reassign }: QuestionFooter & { reassign: React.ReactNode }) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-border pt-2.5 text-xs text-muted-foreground">
      {person && <PersonAvatar name={person.name} id={person.id} size="xs" />}
      <span className="min-w-0 flex-1">
        <RefText text={line ?? ""} />
      </span>
      {reassign && <span className="shrink-0">{reassign}</span>}
    </div>
  );
}

/** Whose it is, above the options a reader other than its owner may press (AFK-13842): "For you, from Sam Okafor's SHOP-951." */
function FooterLine({ footer }: { footer: QuestionFooter | null | undefined }) {
  if (!footer?.line) return null;
  const { line, person } = footer;
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      {person && <PersonAvatar name={person.name} id={person.id} size="xs" />}
      <span className="min-w-0 flex-1">
        <RefText text={line} />
      </span>
    </div>
  );
}

/**
 * Who answered a card (AFK-1038): their name in their colour, or "you" for
 * the reader, so a transcript read later says who decided each.
 */
export function AnsweredBy({ by }: { by: { id: string; name: string } }) {
  const you = useYou();
  if (by.id === you?.id) return <span className="text-foreground">you</span>;
  return <span className={PERSON_TEXT[personColour(by.id)]}>{by.name}</span>;
}
