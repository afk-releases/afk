"use client";

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { Virtualizer } from "virtua";
import Markdown from "./Markdown";
import { isStoredResult, STORED_LINE } from "@/lib/stored-line";
import { heldLine } from "@/lib/held-line";
import { momentDayWords } from "@/lib/moment-words";
import { ModelPicker, NO_MODEL_LABEL, noModelLabel, useAutoGrow } from "./SessionChrome";
import { AttachMenu, AttachmentTray, SentAttachments, useAttachments } from "./Attachments";
import { useDraft } from "./useDraft";
import { cardDraftPrefix, cardDraftsGone, clearDraft, draftKeys } from "@/lib/drafts";
import { Button } from "@/components/ui/button";
import type { KiroCatalogueNote } from "@/lib/kiro-catalogue";
import { effortLevelsOf, sameRows, useLiveSession, type LiveSessionView } from "@/lib/session-client";
import { useDelayed } from "@/lib/client-data";
import Loading, { ReadFailed } from "./Loading";
import { cardSlot } from "@/lib/panel-slot";
import { useStoredCards, type StoredAnswer } from "@/lib/stored-cards-client";
import type { CardPress } from "@/lib/card-press";
import { atEnd, nextPinned, type ScrollView } from "@/lib/scroll-pin";
import {
  agendaFrom,
  agendaIsLive,
  asRecord,
  consentMessage,
  denialAuthorisable,
  denialIsOutage,
  denialReason,
  toolDisplayName,
  toolHeaderParts,
  researchView,
  type ResearchView,
  wikiView,
  type WikiView,
  toolInContent,
  COMMAND_TOOL,
  QUESTIONS_TOOL,
  DRAFTED_TODO_CARD,
  commandOutcome,
  type CommandRecord,
  publishedDesign,
  type Agenda,
  type Denial,
  type Item,
} from "@/lib/transcript";
import { CARD_ANSWERS, COMMAND_ANSWERS } from "@/lib/domain/cards";
import { type SessionReader } from "@/lib/domain/delivery-chains";
import { type Actor } from "@/lib/domain/jobs";
import { CONVERSATION_KEPT_DAYS } from "@/lib/domain/sessions";
import { Eye, LoaderCircle } from "lucide-react";
import { GO_AHEAD_CHECK_LABEL, type GrillView } from "@/lib/grill";
import type { AskQuestionSpec } from "@/lib/question-types";
import { PersonAvatar } from "./PersonAvatar";
import { questionFooter } from "@/lib/question-footer";
import { useYou } from "./you-context";
import { PERSON_TEXT, personColour } from "@/lib/person-colour";
import { continuesRun, gapBetween, stampText, type Said } from "@/lib/bubbles";
import CommandCard, { liveCommandInput } from "./CommandCard";
import { AssignWork, useKeptOwner } from "./OwnerLine";
import RefText from "./RefText";
import { groupOfCard } from "@/lib/card-groups";
import { Chevron, EditDiff, editCounts } from "./PermissionBody";
import { complete as answerComplete, toggle as toggleLabel } from "@/lib/answer-form";
import type { RoleScope } from "@/lib/domain/jobs";
import { useWrite, useWriter } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { ScrollRegion } from "./ScrollRegion";
import { usePageWaits } from "./usePageWaits";
import { useStartMargin } from "./windowed";
import {
  AnsweredBy,
  CARD_BUTTON,
  CARD_BUTTON_PRIMARY,
  CARD_FAILED,
  CARD_GONE,
  DecisionStrip,
  GrillCard,
  PermissionCard,
  QuestionBlock,
  isTextField,
  opensOpen,
} from "./QuestionCard";

/* ---------- working spinner (glyphs + verbs from the extension) ---------- */

const SPINNER_FRAMES = ["·", "✢", "*", "✶", "✻", "✽", "✽", "✻", "✶", "*", "✢", "·"];

const VERBS = [
  "Accomplishing", "Actioning", "Baking", "Brewing", "Calculating", "Cerebrating",
  "Churning", "Clauding", "Coalescing", "Cogitating", "Computing", "Concocting",
  "Considering", "Contemplating", "Cooking", "Crafting", "Creating", "Crunching",
  "Deliberating", "Determining", "Doing", "Envisioning", "Finagling", "Forging",
  "Generating", "Hatching", "Ideating", "Incubating", "Inferring", "Manifesting",
  "Marinating", "Mulling", "Musing", "Noodling", "Percolating", "Pondering",
  "Pontificating", "Processing", "Puzzling", "Reticulating", "Ruminating",
  "Scheming", "Simmering", "Smooshing", "Spelunking", "Stewing", "Synthesizing",
  "Thinking", "Tinkering", "Transmuting", "Unfurling", "Vibing", "Whirring",
  "Wibbling", "Working", "Wrangling",
];
const MAX_VERB_LEN = Math.max(...VERBS.map((v) => v.length));

function randomVerb(): string {
  return VERBS[Math.floor(Math.random() * VERBS.length)];
}

/**
 * The spinner under a turn in flight. A compaction reads as one (AFK-480):
 * `running` holds the verb on Compacting, since the rotation is the model
 * thinking and this is the CLI summarising; `queued` keeps the turn's own
 * verbs and says the press took, beside them.
 */
/** Who the session's words name as at work: Claude on Claude Code, "the agent" on another engine (AFK-6741). */
function agentName(engine: "claude" | "kiro" | null): string {
  return engine === "kiro" ? "The agent" : "Claude";
}

function WorkingRow({ compaction, engine }: { compaction: "asked" | "queued" | "running" | null; engine: "claude" | "kiro" | null }) {
  const [frame, setFrame] = useState(0);
  // A fixed first verb: a random one is rendered twice, on the server and on
  // hydration, and the two disagree. The rotation below starts at 2s.
  const [verb, setVerb] = useState("Working");

  useEffect(() => {
    const t = setInterval(() => setFrame((f) => (f + 1) % SPINNER_FRAMES.length), 120);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    // Verb rotates at 2s, 3s, 5s, then every 5s — the extension's schedule.
    const delays = [2000, 3000, 5000];
    let step = 0;
    let t: ReturnType<typeof setTimeout>;
    const tick = () => {
      setVerb(randomVerb());
      step += 1;
      t = setTimeout(tick, delays[Math.min(step, delays.length - 1)]);
    };
    t = setTimeout(tick, delays[0]);
    return () => clearTimeout(t);
  }, []);

  // Right-padded to the longest verb so the row never reflows.
  const label = ((compaction === "running" ? "Compacting" : verb) + "...").padEnd(
    MAX_VERB_LEN + 3,
  );
  return (
    <div className="flex items-center gap-1.5 h-[1.85em] mt-1 pl-[30px]">
      <span
        aria-hidden
        className="inline-block w-[1.5em] text-center font-mono text-primary"
        style={{ fontSize: "1.35em" }}
      >
        {SPINNER_FRAMES[frame]}
      </span>
      <span className="text-sm font-medium whitespace-pre">{label}</span>
      {compaction === "queued" && (
        <span className="text-xs text-muted-foreground">compaction queued</span>
      )}
      <span className="sr-only">
        {compaction === "running" ? `${agentName(engine)} is compacting the conversation` : `${agentName(engine)} is working`}
      </span>
    </div>
  );
}

/* ---------- shared bits ---------- */

function SendIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 19V5M5 12l7-7 7 7" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
    </svg>
  );
}

/* ---------- tool rendering ---------- */

/**
 * What a person opened in the transcript's rows, by row id and part
 * (AFK-14903). Only the rows near the screen are drawn, so a row scrolled out
 * of the window unmounts, and mounts again as it was left. The panel holds
 * one for each session it shows.
 */
const RowsOpen = createContext<Map<string, boolean> | null>(null);

/** A row's own open state, kept by `key` while the row is out of the window; a row with no id keeps it only while mounted. */
function useRowOpen(key: string | null): [boolean, Dispatch<SetStateAction<boolean>>] {
  const kept = useContext(RowsOpen);
  const [open, setOpen] = useState(() => (key !== null && kept?.get(key)) || false);
  useEffect(() => {
    if (key === null || !kept) return;
    if (open) kept.set(key, true);
    else kept.delete(key);
  }, [kept, key, open]);
  return [open, setOpen];
}

/** The key a row's part is kept under, or null for a row with no id. */
function partKey(id: string | undefined, part: string): string | null {
  return id === undefined ? null : `${id}:${part}`;
}

/** Grid row with the extension's IN/OUT label + 60px mask-fade clip. */
function ToolBodyRow({ label, text, error, openKey }: { label: string; text: string; error?: boolean; openKey: string | null }) {
  const [expanded, setExpanded] = useRowOpen(openKey);
  const long = text.length > 250 || text.split("\n").length > 3;
  const shown = text.length > 6000 && !expanded ? text.slice(0, 6000) + "\n…" : text;
  return (
    <div className="grid grid-cols-[2.4rem_1fr] border-t border-border first:border-t-0 p-1">
      <div className="px-1.5 py-1 font-mono text-3xs uppercase text-muted-foreground select-none">{label}</div>
      <pre
        onClick={long ? () => setExpanded((e) => !e) : undefined}
        title={long ? (expanded ? "Click to collapse" : "Click to expand") : undefined}
        className={`min-w-0 px-1 py-1 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-words ${
          long ? "cursor-pointer" : ""
        } ${expanded || !long ? "max-h-[400px] overflow-y-auto" : "cc-clip"} ${error ? "text-destructive" : ""}`}
      >
        {shown}
      </pre>
    </div>
  );
}

interface TodoEntry {
  content?: string;
  status?: string;
}

/** The todos a TodoWrite call carries, for the list and for its collapsed summary. */
function todoItems(input: unknown): TodoEntry[] {
  const todos = asRecord(input).todos;
  return Array.isArray(todos) ? (todos as TodoEntry[]) : [];
}

function TodoList({ input, ...rest }: { input: unknown } & React.HTMLAttributes<HTMLUListElement>) {
  const todos = todoItems(input);
  if (todos.length === 0) return null;
  return (
    <ul {...rest} className="mt-2 flex flex-col gap-1 py-1">
      {todos.map((t, i) => {
        const done = t.status === "completed";
        const active = t.status === "in_progress";
        return (
          <li key={i} className="flex items-start gap-2 text-sm">
            <span className="mt-0.5 inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center rounded-[2px] border border-border bg-secondary text-[0.7em] leading-none">
              {done ? "✓" : active ? "✽" : ""}
            </span>
            <span className={done ? "line-through text-muted-foreground" : active ? "" : "text-muted-foreground"}>{t.content ?? ""}</span>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * What the collapsed row says in place of the detail it is hiding. Only the
 * tools whose header alone would undersell them need one: TodoWrite's header
 * is a bare "Update Todos", and an Edit's is just the filename.
 */
function collapsedSummary(name: string, input: unknown): string {
  if (name === "TodoWrite") {
    const todos = todoItems(input);
    if (todos.length === 0) return "";
    const done = todos.filter((t) => t.status === "completed").length;
    const current = todos.find((t) => t.status === "in_progress")?.content;
    return `${done}/${todos.length}${current ? ` · ${current}` : ""}`;
  }
  if (name === "Edit") {
    const { added, removed } = editCounts(input);
    return added || removed ? `+${added} −${removed}` : "";
  }
  return "";
}

/**
 * What a refused row needs from the panel to offer Authorise (AFK-164). The
 * texts the human has sent are how a press is seen to have landed: the row
 * reads "Authorised" off the transcript, so a reload and every other viewer
 * agree with the tab that pressed it.
 */
interface AuthoriseChannel {
  sent: ReadonlySet<string>;
  /** Null when the session can take no message — a transcript and nothing more. */
  send: ((text: string) => Promise<boolean>) | null;
}

function BlockedIcon() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" className="shrink-0">
      <circle cx="12" cy="12" r="9" />
      <path d="M5.7 5.7l12.6 12.6" />
    </svg>
  );
}

function OutageIcon() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" className="shrink-0">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5.5" />
      <path d="M12 16.5h.01" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

/**
 * The line a refused call carries under its header: why auto mode said no,
 * and — where consent can change that — the one press that gives it. Outside
 * the phone's collapsible detail on purpose: a block is the news, not the
 * small print, and a collapsed row still has to say it and offer the press.
 * An outage is peach, a judgement red.
 */
function DenialLine({
  item,
  denial,
  authorise,
}: {
  item: Extract<Item, { kind: "tool" }>;
  denial: Denial;
  authorise?: AuthoriseChannel;
}) {
  const [pending, setPending] = useState(false);
  const offer = denialAuthorisable(denial);
  const consent = offer ? consentMessage(item.name, item.input) : "";
  const authorised = offer && !!authorise?.sent.has(consent);
  const outage = denialIsOutage(denial);
  const send = authorise?.send;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
      <span className={`flex items-center gap-1.5 text-xs ${outage ? "text-warning" : "text-destructive"}`}>
        {outage ? <OutageIcon /> : <BlockedIcon />}
        {denialReason(denial)}
      </span>
      {authorised ? (
        <span className="flex items-center gap-1 text-xs text-success">
          <CheckIcon />
          Authorised
        </span>
      ) : (
        offer &&
        send && (
          // Stays locked from the press until the echo turns it into
          // "Authorised"; a send that never landed gives the press back.
          <Button
            variant="outline"
            size="xs"
            title={consent}
            disabled={pending}
            onClick={async () => {
              setPending(true);
              if (!(await send(consent))) setPending(false);
            }}
          >
            Authorise
          </Button>
        )
      )}
    </div>
  );
}

function ToolRow({
  item,
  active,
  authorise,
}: {
  item: Extract<Item, { kind: "tool" }>;
  active: boolean;
  authorise?: AuthoriseChannel;
}) {
  // Below `lg` the row starts as its header line and this opens the detail;
  // at `lg` and up the media query stops honouring it and the detail is
  // always there, which is why the toggle is the only thing keyed to state.
  const [open, setOpen] = useRowOpen(partKey(item.id, "detail"));
  const pending = item.result === undefined;
  // Extension rule: a tool with no result that is no longer live = failure.
  const dot = item.isError
    ? "cc-dot-failure"
    : pending
      ? active
        ? "cc-dot-progress"
        : "cc-dot-failure"
      : "cc-dot-success";
  const { title, secondary, mono, href, internal } = toolHeaderParts(
    item.name,
    item.input,
    item.isError ? undefined : item.result,
  );
  const inContent = item.name === "Edit" ? null : toolInContent(item.name, item.input);
  const isTodo = item.name === "TodoWrite";
  const isEdit = item.name === "Edit";
  // A Questions row whose answers are drawn as rows of their own shows no
  // OUT (AFK-1323): the raw result would repeat them.
  // A research call's answer is drawn as research output, not as the raw OUT (AFK-1007).
  const research = item.isError ? null : researchView(item.name, item.result);
  // A wiki call's text is drawn as text from outside, not as the raw OUT (AFK-9816).
  const wiki = item.isError ? null : wikiView(item.name, item.result);
  // A call through afk-tool that stored what it asked (AFK-7504): the line
  // under the row says so, and the OUT holds the rest.
  const stored = !item.isError && isStoredResult(item.result);
  const out = stored ? (item.result ?? "").slice(STORED_LINE.length).trimStart() : item.result;
  const showOut = out !== undefined && out !== "" && !item.answered && !research && !wiki;
  const hasBodies = !isTodo && (inContent !== null || showOut);
  const hasDetail = isTodo || isEdit || hasBodies || research !== null || wiki !== null;
  const summary = collapsedSummary(item.name, item.input);
  // Spread onto every block the phone hides, rather than onto a wrapper: a
  // wrapper would collapse these blocks' top margins and shift desktop.
  const detail = { "data-cc-detail": "", ...(open ? { "data-cc-open": "" } : {}) };
  return (
    <div className={`cc-row ${dot}${item.shell ? " cc-in-shell" : ""}`}>
      <div
        onClick={hasDetail ? () => setOpen((o) => !o) : undefined}
        className="flex items-start gap-1"
      >
        <div className="min-w-0 flex-1 text-sm break-words max-lg:line-clamp-1 lg:line-clamp-2">
          <span className="font-bold mr-1">{title}</span>
          {href ? (
            // Its own click, not the row's: opening the page must not also
            // fold the detail away behind it on a phone.
            <a
              href={href}
              {...(internal ? {} : { target: "_blank", rel: "noreferrer" })}
              onClick={(e) => e.stopPropagation()}
              className={`text-primary text-[0.85em] break-all underline ${mono ? "font-mono" : ""}`}
            >
              {secondary}
            </a>
          ) : (
            <span className={`text-muted-foreground text-[0.85em] break-all ${mono ? "font-mono" : ""}`}>{secondary}</span>
          )}
          {summary && (
            <span className="text-muted-foreground text-[0.85em] font-mono lg:hidden">{summary}</span>
          )}
        </div>
        {hasDetail && (
          // No handler of its own — the click bubbles to the header, so the
          // whole line is the touch target while this stays the affordance
          // and the keyboard way in. `lg:hidden` takes it out of the
          // accessibility tree entirely on desktop, where it would be lying.
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} ${title} detail`}
            data-usage={open ? "Hide detail" : "Show detail"}
            className="cc-toggle -my-2 -mr-1 flex h-11 w-11 shrink-0 items-center justify-center text-muted-foreground lg:hidden"
          >
            <Chevron />
          </button>
        )}
      </div>
      {item.name === COMMAND_TOOL && <CommandOutcomeLine result={out} isError={!!item.isError} />}
      {stored && <p className="mt-0.5 text-xs text-muted-foreground">{STORED_LINE}</p>}
      {!item.isError && <PublishedDesignStill name={item.name} result={item.result} />}
      {item.denial && <DenialLine item={item} denial={item.denial} authorise={authorise} />}
      {isTodo && <TodoList {...detail} input={item.input} />}
      {isEdit && <EditDiff {...detail} input={item.input} />}
      {research && <ResearchOutput detail={detail} view={research} />}
      {wiki && <WikiOutput detail={detail} view={wiki} />}
      {hasBodies && (
        <div {...detail} className="mt-2 mr-2 rounded-[5px] border border-border bg-card overflow-hidden">
          {inContent !== null && <ToolBodyRow label="IN" text={inContent} openKey={partKey(item.id, "in")} />}
          {showOut && (
            <ToolBodyRow label="OUT" text={out ?? ""} error={item.isError} openKey={partKey(item.id, "out")} />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * What a research call brought back (AFK-1007), under its row: marked as
 * research output from the open web, so it never reads as the session's own
 * reasoning, then the answer, its sources, and each fetch the research
 * session made. A refused request says why nothing left.
 */
export function ResearchOutput({ view, detail }: { view: ResearchView; detail: Record<string, string> }) {
  return (
    <div {...detail} className="mt-2 mr-2 rounded-[5px] border border-border bg-card px-3 py-2 text-sm" data-research-output="">
      <p className="text-xs text-muted-foreground">
        {view.status === "refused"
          ? "Research refused before it left"
          : view.status === "failed"
            ? "Research output · it failed"
            : "Research output · from the open web, untrusted"}
      </p>
      {view.reason && <p className="mt-1 text-xs break-words text-warning">{view.reason}</p>}
      {view.answer && (
        <div className="mt-1.5 break-words">
          <Markdown>{view.answer}</Markdown>
        </div>
      )}
      {view.sources.length > 0 && (
        <div className="mt-2">
          <p className="text-xs font-bold">Sources</p>
          <ul className="mt-0.5 flex flex-col gap-0.5">
            {view.sources.map((s, i) => (
              <li key={i} className="text-xs break-all">
                <a href={s.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="text-primary underline">
                  {s.title || s.url}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
      {view.fetches.length > 0 && (
        <div className="mt-2">
          <p className="text-xs font-bold">What it fetched</p>
          <ul className="mt-0.5 flex flex-col gap-0.5">
            {view.fetches.map((f, i) => (
              <li key={i} className="flex gap-1.5 text-xs">
                <span aria-hidden className={f.ok ? "text-success" : f.ok === null ? "text-muted-foreground" : "text-warning"}>{f.ok ? "✓" : f.ok === null ? "?" : "✗"}</span>
                <span className="sr-only">{f.ok ? "fetched" : f.ok === null ? "no outcome recorded" : "failed"}</span>
                <span className="shrink-0 text-muted-foreground">{f.kind}</span>
                <span className="font-mono break-all text-muted-foreground">{f.target}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * What a wiki call brought back (AFK-9816), under its row: marked as text
 * from the client's wiki, untrusted, so it never reads as the session's own
 * reasoning, then the pages a search found, or the page read whole with the
 * pages under it, its markdown rendered with every link in it drawn as its
 * label alone (AFK-10318), or a file attached to a page as plain text, said
 * where it was cut (AFK-10338).
 */
export function WikiOutput({ view, detail }: { view: WikiView; detail: Record<string, string> }) {
  return (
    <div {...detail} className="mt-2 mr-2 rounded-[5px] border border-border bg-card px-3 py-2 text-sm" data-wiki-output="">
      <p className="text-xs text-muted-foreground">{view.head}</p>
      {view.results && view.results.length === 0 && <p className="mt-1 text-xs text-muted-foreground">No pages found.</p>}
      {view.results && view.results.length > 0 && (
        <ul className="mt-1.5 flex flex-col gap-1.5">
          {view.results.map((r, i) => (
            <li key={i} className="break-words">
              <p className="text-xs">
                <WikiLink url={r.url}>{r.title}</WikiLink>
                <span className="text-muted-foreground"> · {r.space}{r.changedAt && ` · changed ${momentDayWords(r.changedAt)}`}</span>
              </p>
              {r.excerpt && <p className="text-xs text-muted-foreground">{r.excerpt}</p>}
            </li>
          ))}
        </ul>
      )}
      {view.page && (
        <div className="mt-1.5 break-words">
          <p className="text-xs font-bold">
            <WikiLink url={view.page.url}>{view.page.title}</WikiLink>
            <span className="font-normal text-muted-foreground"> · {view.page.space}{pageWhen(view.page) && ` · ${pageWhen(view.page)}`}</span>
          </p>
          {view.page.text && (
            <div className="mt-1">
              <Markdown plainLinks>{view.page.text}</Markdown>
            </div>
          )}
          {view.page.children.length > 0 && (
            <div className="mt-2">
              <p className="text-xs font-bold">Pages under it</p>
              <ul className="mt-0.5 flex flex-col gap-0.5">
                {view.page.children.map((c, i) => (
                  <li key={i} className="text-xs text-muted-foreground">
                    {c}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {view.attachment && (
        <div className="mt-1.5 break-words">
          <p className="text-xs font-bold">
            {view.attachment.name}
            <span className="font-normal text-muted-foreground">
              {" "}
              · on {view.attachment.page} · {view.attachment.space}
            </span>
          </p>
          {view.attachment.text && <p className="mt-1 whitespace-pre-wrap text-xs">{view.attachment.text}</p>}
          {view.attachment.cutAt !== null && (
            <p className="mt-1 text-xs text-muted-foreground">
              Cut at {view.attachment.cutAt.toLocaleString("en-GB")} characters: read on with <code className="font-mono">from: {view.attachment.cutAt}</code>.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** "version 12, changed 14 Mar 2026" on a page's title line (AFK-10335), worded here from the ISO time; empty on a row stored before. */
function pageWhen(page: { version: number | null; changedAt: string }): string {
  return [page.version !== null && `version ${page.version}`, page.changedAt && `changed ${momentDayWords(page.changedAt)}`].filter(Boolean).join(", ");
}

function WikiLink({ url, children }: { url: string; children: ReactNode }) {
  if (!url) return <>{children}</>;
  return (
    <a href={url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="text-primary underline">
      {children}
    </a>
  );
}

/**
 * The still of a design a `publish_design` call put in afk, under its row
 * (AFK-846), opening the design at the version it published. Nothing where
 * no still was rendered: the row's own link still opens it.
 */
function PublishedDesignStill({ name, result }: { name: string; result?: string }) {
  const design = publishedDesign(name, result);
  if (!design?.still) return null;
  return (
    <a href={design.href} onClick={(e) => e.stopPropagation()} className="mt-1.5 block w-full max-w-80">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={design.still} alt={design.title} className="design-still hover:border-primary" />
    </a>
  );
}

/**
 * What became of a command card, under its row (AFK-276).
 *
 * The row above says which command; this says whether you ran it and what you
 * said about it — which is the whole of what the session was told, so the
 * transcript shows exactly that and no more. Read off the result, so it needs
 * nothing kept anywhere.
 */
function CommandOutcomeLine({ result, isError }: { result?: string; isError: boolean }) {
  const outcome = commandOutcome(result, isError);
  if (!outcome) return null;
  // Where the ops manager took it (AFK-7220), in place of whether you ran it.
  if (outcome.route) {
    return (
      <div className="mt-0.5 flex flex-col gap-0.5">
        <p className={`text-xs ${outcome.route === "refused" ? "text-warning" : "text-muted-foreground"}`}>{COMMAND_ROUTE_LINE[outcome.route]}</p>
        {outcome.answer && <p className="text-xs break-words text-muted-foreground italic">{outcome.answer}</p>}
      </div>
    );
  }
  return (
    <div className="mt-0.5 flex flex-col gap-0.5">
      <p className={`text-xs ${outcome.ran ? "text-success" : "text-warning"}`}>
        {outcome.ran ? "✓ You said Done" : "You didn't run it"}
      </p>
      {/* A paste keeps its lines (AFK-6414): it is what the command printed, not a remark. */}
      {outcome.said && (
        <p className="text-xs break-words whitespace-pre-wrap text-muted-foreground">{outcome.said}</p>
      )}
    </div>
  );
}

/** Each place a command routed to the ops manager can stand (AFK-7220), as the line under its row says it. */
const COMMAND_ROUTE_LINE: Record<NonNullable<CommandRecord["route"]>, string> = {
  with_ops: "With the ops manager",
  placed: "The ops manager placed it in your Inbox",
  answered: "The ops manager answered it from a route it holds",
  sourced: "The ops manager sourced a tool or identity for it",
  own: "The ops manager handed it back as this session's own act",
  refused: "Refused: it gave no why_yours or tried",
};

/* ---------- composer footer widgets ---------- */

/**
 * The context pie, which is also the compact button. While a compaction is
 * queued or running (AFK-480) a press does nothing — the server would refuse
 * it anyway — and the pie pulses and says which, so a press mid-turn is seen
 * to have taken rather than pressed again. From the press until the session
 * reports it, the pie already reads Compacting… (AFK-5923).
 */
function ContextPie({
  remaining,
  compaction,
  onCompact,
}: {
  remaining: number;
  compaction: "asked" | "queued" | "running" | null;
  onCompact: () => void;
}) {
  const [hover, setHover] = useState(false);
  const used = 100 - remaining;
  const pending =
    compaction === "asked"
      ? "Compacting…"
      : compaction === "queued"
      ? "Compaction queued — it runs when this turn ends."
      : compaction === "running"
        ? "Compacting the conversation…"
        : null;
  // Extension behaviour: icon-only button, % in tooltip/hover popup, arc
  // quantized into three severity steps by used-% (<62.5 / <87 / ≥87).
  const level = used < 62.5 ? 50 : used < 87 ? 75 : 99;
  const circumference = 2 * Math.PI * 6;
  return (
    <div className="relative">
      <button
        onClick={pending ? undefined : onCompact}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        // aria-disabled rather than disabled: a disabled button fires no
        // mouseenter, and the hover card is where it says why.
        aria-disabled={pending !== null}
        title={pending ?? `${Math.round(used)}% context used — click to compact`}
        aria-label={
          pending ??
          `${Math.round(remaining)}% of context remaining until auto-compact. Click to compact now.`
        }
        className={`flex h-11 w-11 items-center justify-center rounded-[5px] text-muted-foreground lg:h-[26px] lg:w-[26px] ${
          pending ? "cursor-default" : "hover:bg-card"
        }`}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" className={pending ? "animate-pulse" : undefined}>
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.15" strokeWidth="1.5" />
          <circle
            cx="8"
            cy="8"
            r="6"
            fill="none"
            stroke="var(--primary)"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeDasharray={`${(level / 100) * circumference} ${circumference}`}
            transform="rotate(-90 8 8)"
          />
        </svg>
      </button>
      {hover && (
        <div className="pointer-events-none absolute bottom-full left-0 z-20 mb-2 min-w-[200px] rounded-lg border border-border bg-secondary p-3 shadow-lg">
          <p className="text-xs">{Math.round(remaining)}% of context remaining until auto-compact.</p>
          <p className="mt-1 text-2xs text-muted-foreground">{pending ?? "Click to compact now."}</p>
        </div>
      )}
    </div>
  );
}

/* ---------- component ---------- */

type SessionPanelProps = {
  sessionId: string;
  /**
   * Fires when a message revived a dead session. The host's session list is a
   * 5s poll of the server's view, so without this its dot sits on the old
   * status for up to a poll while the transcript is already working.
   */
  onRevived?: () => void;
  /**
   * The session's stream, where the host already holds it (AFK-231): the
   * Explorations screen folds the same transcript into its details pane, and
   * one session gets one stream. Absent, the panel opens its own. A host
   * passes it always or never — the two are different components.
   */
  live?: LiveSessionView;
  /**
   * The transcript and nothing to write with (AFK-763): a settled Inbox
   * item's pane, where nothing is waiting on you.
   */
  readOnly?: boolean;
  /**
   * Mounted on the session's own page, not in the Inbox pane (AFK-886): a
   * stored card answered here is the user's act in this session, and its
   * next question holds live. The Inbox leaves it off, where an answer is
   * triage (AFK-588).
   */
  ownPage?: boolean;
};

/**
 * Memoised (AFK-730): the pages around a panel refetch on every nudge, and a
 * refetch that changes nothing the panel was handed must not re-render it.
 */
/**
 * A Viewer's message box (AFK-1039), as drawn on *A Viewer reads a session*:
 * they can read the session and not steer it, and the line says so and what
 * they are where, and who owns it (AFK-1040), or nobody yet.
 */
function ViewerLine({ reader }: { reader: SessionReader | null }) {
  return (
    <div className="flex shrink-0 items-start gap-3 rounded-lg border border-border bg-card px-3.5 py-3" data-viewer-line>
      <Eye className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-sm">You can read this session, but not steer it.</p>
        {reader && (
          <p className="text-xs text-muted-foreground">
            {reader.role ? `You're a ${reader.role}${reader.where ? ` on ${reader.where}` : ""}.` : "You hold no role here."}
            {reader.owner !== undefined && ` The session owner is ${reader.owner ? reader.owner.name : "nobody yet"}.`}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The line above an exploration's message box once Claude Code can't resume
 * it (AFK-2460): too old, or lost for another reason, such as a cell move.
 */
const UNRESUMABLE_LINE: Record<"too_old" | "lost", string> = {
  too_old: `Too old to resume — Claude Code stores a conversation for ${CONVERSATION_KEPT_DAYS} days`,
  lost: "Claude Code no longer has this conversation",
};

/**
 * The lost line on Kiro (AFK-8599). There is no too-old one: the hub keeps
 * a Kiro conversation's store (`kiro-store.ts`), so no age cuts it
 * (AFK-9143), and a session afk calls too old held a Claude Code handle.
 */
const KIRO_LOST_LINE = "Kiro no longer has this conversation";

/**
 * How long the transcript's scroller must be still before a person's scroll
 * is over (AFK-9618). Longer than the gaps between a trackpad's momentum
 * wheel events or a smooth key scroll's frames, short enough that layout a
 * moment after a person lets go is read as layout.
 */
const STILL_MS = 250;

/**
 * How recent a resize must be for a scroll event to count it as the layout
 * that moved the view (AFK-9618). WebKit's late event arrives a frame or two
 * after the growth; a resize long before, that moved nothing, says nothing of
 * a script's move up now.
 */
const LAYOUT_MS = 100;

/**
 * Whether the panel speaks of Kiro (AFK-8599): the session said it ran
 * there, or never said which and the platform's catalogue is a Kiro seat's.
 */
function onKiro(engine: "claude" | "kiro" | null, kiro: KiroCatalogueNote | null): boolean {
  return engine === "kiro" || (engine === null && kiro !== null);
}

const SessionPanel = memo(function SessionPanel(props: SessionPanelProps) {
  return props.live ? (
    <SessionPanelView {...props} live={props.live} />
  ) : (
    <OwnStreamPanel {...props} />
  );
});
export default SessionPanel;

function OwnStreamPanel(props: SessionPanelProps) {
  const live = useLiveSession(props.sessionId, useWriter());
  return <SessionPanelView {...props} live={live} />;
}

function SessionPanelView({
  sessionId,
  onRevived,
  live: liveView,
  readOnly = false,
  ownPage = false,
}: SessionPanelProps & { live: LiveSessionView }) {
  const {
    items,
    itemsVersion,
    status,
    model,
    engine,
    startedOn,
    models,
    kiro,
    selectedModel,
    effort,
    effortKnown,
    contextRemaining,
    compaction,
    redactions,
    loading,
    heard,
    failure,
    detached,
    resumable,
    unresumable,
    busy,
    live,
    active,
    pendingPermission,
    grill,
    send: sendMessage,
    interrupt,
    compact,
    stopping,
    pressLine,
    changeModel,
    changeEffort,
    resolvePermission: resolveCard,
    answerQuestion,
    declineQuestions,
  } = liveView;

  const [sendError, setSendError] = useState<string | null>(null);
  /**
   * What a card's press came to, said under the card where it went wrong
   * (AFK-1566), and handed back so the card knows whether to stay locked. A
   * press on a card the server no longer holds says so (AFK-703), one that
   * failed says to try again, and one refused for who pressed, on an approval
   * card, says who may (AFK-1041). Without the line a press would look like it
   * did nothing at all.
   */
  const sayPress = (press: CardPress): CardPress => {
    if (press === "gone") setSendError(CARD_GONE);
    else if (press === "failed") setSendError(CARD_FAILED);
    else if (typeof press === "object") setSendError(press.refused);
    return press;
  };
  const resolvePermission = (...args: Parameters<typeof resolveCard>): Promise<CardPress> => {
    setSendError(null);
    return resolveCard(...args).then(sayPress);
  };
  /** The box's words, which the box alone draws (AFK-14902): read here only at a card's arrival and at a send. */
  const [box] = useState(boxText);
  /**
   * The box's draft (AFK-3092), one per session wherever its panel is
   * mounted, so its own page and the Inbox pane share it. A restored draft
   * is a draft: a card already up when it arrives folds, as it would for
   * words typed (`opensOpen`).
   */
  const draftKey = `session:${sessionId}`;
  const draft = useDraft(draftKey, (kept) => {
    box.set(kept.text);
    if (!opensOpen(kept.text)) setFoldState((f) => ({ ...f, folded: true }));
  });
  const type = (text: string) => {
    box.set(text);
    draft.save(text);
  };
  const files = useAttachments(draftKey);

  /**
   * Whether to say we are waiting. Only with nothing to show — a tab coming
   * back from an hour hidden is also loading, but it is loading on top of a
   * transcript that is already on screen, and announcing it there would be a
   * banner over work you can already read.
   */
  const waiting = useDelayed(loading && items.length === 0);

  /**
   * The stored cards (AFK-588): questions, commands and proposals this
   * session raised in a turn the user did not start, waiting off the session
   * rather than holding it, and answered by id through the one hook.
   */
  const writer = useWriter();
  const storedCards = useStoredCards(sessionId, { here: ownPage, writer, scope: liveView.reader?.scope ?? null });
  /**
   * Which card owns the bottom of the panel, decided in one place (AFK-1108):
   * the live card on the permission slot, else a held grill tail, else the
   * head stored card, else the queued line (AFK-626) — and a routed live
   * question stepped aside under a stored card (AFK-1283, AFK-1564).
   * An `ask_questions` call rides the permission slot but is drawn by
   * `GrillCard` from the session's own queue (AFK-102, AFK-111), which can
   * outlive the call while the session re-plans; `request_command` (AFK-276)
   * rides it too and is drawn by `CommandCard`.
   */
  const slot = cardSlot({
    pending: pendingPermission,
    grill,
    stored: storedCards.stored,
    queued: storedCards.queued,
  });
  /**
   * A card's kept draft goes once this panel shows the card no longer
   * waiting (AFK-3092), here or answered elsewhere, judged only on what has
   * loaded (`cardDraftsGone`).
   */
  // As JSON, so the effect below runs on what changed rather than on each new array.
  const storedIds = storedCards.loaded ? JSON.stringify(storedCards.stored.map((c) => c.id)) : null;
  const liveQuestions = JSON.stringify(grill ? [grill.current.question, ...grill.upcoming.map((u) => u.question)] : []);
  const settledQuestions = JSON.stringify(grill ? grill.settled.map((a) => a.question) : []);
  const hasItems = items.length > 0;
  const pendingCard = pendingPermission
    ? `${pendingPermission.toolName === QUESTIONS_TOOL ? "q" : "c"}${pendingPermission.requestId}`
    : null;
  useEffect(() => {
    const prefix = cardDraftPrefix(sessionId);
    const gone = cardDraftsGone(sessionId, draftKeys(prefix), {
      stored: storedIds === null ? null : (JSON.parse(storedIds) as string[]),
      // A hidden tab or a page behind the build stops loading with nothing read: only a transcript counts.
      liveLoaded: !loading && hasItems,
      pending: pendingCard ? { requestId: pendingCard.slice(1), question: pendingCard[0] === "q" } : null,
      questions: JSON.parse(liveQuestions) as string[],
      settled: JSON.parse(settledQuestions) as string[],
    });
    for (const key of gone) clearDraft(key);
  }, [sessionId, storedIds, loading, hasItems, pendingCard, liveQuestions, settledQuestions]);
  const grillSettled = grill?.settled ?? [];
  const [asideFolded, setAsideFolded] = useState(true);
  /**
   * The question this browser has answered but not yet seen the session move
   * past. The queue lives on the session now, so the card locks rather than
   * guessing what comes next — see the answer in flight, then the next
   * question, and never a press that appeared to do nothing.
   */
  const [submitted, setSubmitted] = useState<string | null>(null);
  const submitting = submitted !== null && submitted === grill?.current?.question;
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  /** true while the view is following the bottom (see `nextPinned`) */
  const pinnedRef = useRef(true);
  /** where the last scroll event left it, so the next one has a direction and a size to compare */
  const lastViewRef = useRef<ScrollView>({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
  /** when the content or the scroller was last resized, so a scroll event can tell whether layout just moved it */
  const resizedAtRef = useRef(-Infinity);
  /**
   * A person's scroll (AFK-9618): their input on the transcript makes the
   * scroll theirs until the scroller has been still for `STILL_MS`, or, for a
   * press on it (its scrollbar), until the press ends. While it lasts the
   * panel writes nothing to `scrollTop`: iOS loses a write mid-gesture and
   * cuts a flick's coast short (AFK-1823).
   */
  const personRef = useRef<{ held: boolean; still: ReturnType<typeof setTimeout> | null }>({
    held: false,
    still: null,
  });
  const personScrolling = () => personRef.current.held || personRef.current.still !== null;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<{ index: number | null; draft: string }>({ index: null, draft: "" });

  /**
   * Which request the fold below belongs to, and whether it is folded. A card
   * decides once, when it arrives — open, unless you were mid-draft. Adjusted
   * during render rather than in an effect so the card never paints folded
   * first. A fold you chose yourself sticks: the id has not changed, so
   * nothing re-decides it.
   */
  // One id for the whole grill, not one per question: a fold you chose while
  // answering sticks across the queue rather than springing open per answer.
  // A grill out with the todo's origin is its own card (AFK-178): it arrives
  // folded, since nothing needs you yet, and opens afresh the moment it comes
  // back to you. A stored card is one too (AFK-763): it waits on you, so it
  // opens where it is drawn, the Inbox's pane among them, and each question
  // of a batch re-decides as it reaches the head.
  const cardId = slot.id;
  const [foldState, setFoldState] = useState<{ id: string | null; folded: boolean }>({
    id: null,
    folded: true,
  });
  if (cardId !== foldState.id) {
    setFoldState({
      id: cardId,
      folded: !cardId || cardId === "grill-routed" || !opensOpen(box.get()),
    });
  }
  const folded = foldState.folded;
  /**
   * An open command card (AFK-6414): its header and footer, the step after
   * the run and Done among them, must stay whole, so the transcript's floor
   * yields to 15% of the panel, and below `lg` to nothing, as an open permission
   * card's does: on a 375x667 phone the paste ask, Done, the box and the links
   * row need more than 85% of the panel. The card takes the rest, scrolling its own
   * body, so the ask above Done takes room from the body and Done stays
   * put. Folded, or any other card, keeps 35%.
   */
  const commandOpen = !folded && (slot.kind === "command" || slot.kind === "stored-command");
  /**
   * An open permission card, live or stored, a drafted loose end among them
   * (AFK-1555, AFK-8965): below `lg` the transcript's floor yields to nothing,
   * as a command card's does, since its question line and a footer of Yes, No
   * and the box for what to do instead left its body nothing on a phone under
   * about 700 high. From `lg` it keeps 35%.
   */
  const permissionOpen = !folded && (slot.kind === "permission" || slot.kind === "stored-proposal");

  /** Set when `Reply in your own words instead` denies: focus the composer as
   * soon as the resolution lands and it comes back. */
  const [claimComposer, setClaimComposer] = useState(false);

  // Refs so the global Escape handler never closes over stale state.
  // A live card holds Escape, the grill's held tail included (it can be up
  // with no pending permission at all); a stored card does not (AFK-1108).
  const holdsEscapeRef = useRef(false);
  holdsEscapeRef.current = slot.holdsEscape;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const interruptRef = useRef(interrupt);
  interruptRef.current = interrupt;

  // Follow the bottom while the user is there ("pinned"); stop the moment
  // they scroll up. Instant, not smooth — smooth scrolls get cancelled by
  // rapid stream events and land short. The ResizeObserver catches height
  // that arrives after the event (streaming text growth, markdown/mermaid
  // rendering, images) which `items.length` alone never sees.
  useEffect(() => {
    if (!pinnedRef.current || personScrolling()) return;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items, status, pendingPermission]);

  // Both ends of the pin move. The content grows under it (streaming text,
  // markdown and mermaid rendering late, images) — and the scroller itself
  // shrinks when a card opens below, which changes nothing about the content
  // and so would slip past an observer watching only that. AFK-38: opening a
  // card took 400px off the viewport and left the transcript showing the
  // middle of a paragraph, with the rows you were reading behind the card.
  useEffect(() => {
    const content = contentRef.current;
    const el = scrollerRef.current;
    if (!content || !el) return;
    const ro = new ResizeObserver(() => {
      resizedAtRef.current = performance.now();
      if (pinnedRef.current && !personScrolling()) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Who moved the view (AFK-9618): a person's input on the transcript marks
  // the scroll theirs, and each scroll event while it is keeps it so, a
  // phone's coast after a flick included, which sends no touch events. Once
  // the scroller has been still a moment it is nobody's again, and a pinned
  // view catches up with what arrived meanwhile.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const person = personRef.current;
    const settle = () => {
      person.still = null;
      if (!person.held && pinnedRef.current) el.scrollTop = el.scrollHeight;
    };
    const touch = () => {
      if (person.still !== null) clearTimeout(person.still);
      person.still = setTimeout(settle, STILL_MS);
    };
    const press = () => {
      person.held = true;
      touch();
    };
    const release = () => {
      if (!person.held) return;
      person.held = false;
      touch();
    };
    const opts = { passive: true };
    for (const t of ["wheel", "touchstart", "touchmove", "keydown"] as const) el.addEventListener(t, touch, opts);
    el.addEventListener("pointerdown", press, opts);
    // Heard on the window, so a press let go outside the transcript still ends.
    window.addEventListener("pointerup", release, opts);
    window.addEventListener("pointercancel", release, opts);
    const onScroll = () => {
      if (personScrolling()) touch();
    };
    el.addEventListener("scroll", onScroll, opts);
    return () => {
      for (const t of ["wheel", "touchstart", "touchmove", "keydown"] as const) el.removeEventListener(t, touch);
      el.removeEventListener("pointerdown", press);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      el.removeEventListener("scroll", onScroll);
      if (person.still !== null) clearTimeout(person.still);
      person.still = null;
      person.held = false;
    };
  }, []);

  // Plain Escape interrupts, unless a permission card is up (it handles its
  // own). The listener is on the document, so it also hears the rest of the
  // app: Escape inside a text field out there belongs to that field — an
  // in-place editor cancelling an edit must not interrupt the session. Inside
  // this panel it still interrupts, composer included, as the CLI does.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.defaultPrevented || e.isComposing) return;
      if (isTextField(e.target) && !rootRef.current?.contains(e.target as Node)) return;
      if (holdsEscapeRef.current) return;
      if (busyRef.current) interruptRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  /**
   * Speaking to the session puts you back at its end (AFK-155). The pin only
   * ever came back by scrolling down to it, so a reader who had wandered up
   * sent a message and watched nothing happen: the echo and the reply both
   * landed below the fold. Called on the press rather than on the echo — the
   * view answers at once, and the pin carries it the rest of the way as the
   * message and the reply arrive. A send that fails leaves you at the end
   * with your words back in the composer, which costs nothing.
   */
  const followEnd = useCallback(() => {
    pinnedRef.current = true;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  /** A stored card's answer, by id: what the server refused for who pressed is said (AFK-1040, AFK-1041). */
  const answerStored = (id: string, answer: StoredAnswer): Promise<CardPress> => {
    setSendError(null);
    return storedCards.answer(id, answer).then(sayPress);
  };
  /** A stored proposal's Accept or Decline (AFK-891), with any reason typed beside Decline. */
  const answerStoredProposal = (id: string, accept: boolean, reason?: string) => {
    followEnd();
    return answerStored(id, { labels: [accept ? CARD_ANSWERS.accept : CARD_ANSWERS.decline], ...(reason ? { note: reason } : {}) });
  };

  // How long this page keeps its reader waiting (AFK-14906): an opening, and each key in the box.
  usePageWaits({ sessionId, loading, items, scrollerRef, inputRef });
  // A message on its way (AFK-4707): Send reads Sending… and locks until afk
  // answers. The ref is the lock itself, set before React redraws, so an Enter
  // pressed in the same frame as the click still finds it.
  const [sending, setSending] = useState(false);
  const delivering = useRef(false);

  useEffect(() => {
    if (!claimComposer || pendingPermission) return;
    setClaimComposer(false);
    inputRef.current?.focus();
  }, [claimComposer, pendingPermission]);

  async function send() {
    const text = box.get().trim();
    // One message at a time: a second press while the first is out sends
    // nothing, so a slow revive behind it can't be doubled (AFK-4707).
    if (!text || delivering.current) return;
    followEnd();
    const attachments = files.uploads();
    box.set("");
    setSendError(null);
    historyRef.current = { index: null, draft: "" };
    delivering.current = true;
    setSending(true);
    const res = await sendMessage(text, attachments).finally(() => {
      delivering.current = false;
      setSending(false);
    });
    if (!res.ok) {
      setSendError(res.error ?? "message could not be delivered");
      box.set(text);
      // The chips stay put on a failure — undelivered means unsent, and a
      // retry should not need the files finding again. The kept draft was
      // never cleared, so it is there for a return after leaving too.
      return;
    }
    // Accepted: the draft goes now, even where the box has left the screen.
    clearDraft(draftKey, text);
    files.clear();
    if (res.revived) onRevived?.();
  }

  /**
   * Read back out of the transcript rather than held anywhere: the strip is
   * as current as the last `set_agenda` call, which is what makes it survive
   * a replay and a revive with no state to rebuild.
   */
  // Keyed on the version rather than `items`, which is new every streamed
  // frame: no delta touches a `set_agenda` call (AFK-730).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const agenda = useMemo(() => agendaFrom(items), [itemsVersion]);
  /** Gone once the questioning is over — a grill that has ended is not
      something to go on looking at through three hours of building. The rule
      is `agendaIsLive`, and everything that reads an agenda reads this, so
      the strip, the card's header position and its submit label all agree. */
  const liveAgenda = agenda && agendaIsLive(agenda, active) ? agenda : null;

  /**
   * The strip's view of an `ask_questions` grill: settled rows are the real
   * questions and answers (from the transcript plus the ones awaiting
   * delivery), upcoming rows are the held queue, and the session's estimate
   * covers what lies beyond it. Alive exactly while a question is on screen —
   * between a resolve and its refill the honest display is the spinner.
   */
  const grillAgenda = useMemo<Agenda | null>(() => {
    if (!grill) return null;
    return {
      decisions: [
        ...grill.settled.map((a) => ({ decision: a.question, answer: a.answer })),
        { decision: grill.current.question },
        ...grill.upcoming.map((u) => ({ decision: u.question })),
      ],
      settled: grill.settled.length,
      current: grill.settled.length,
      added: [],
      spokenSince: false,
    };
  }, [grill]);

  const userTexts = useMemo(
    () => items.filter((i): i is Extract<Item, { kind: "user" }> => i.kind === "user").map((i) => i.text),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [itemsVersion],
  );

  // Read through a ref so a host passing a fresh arrow each render does not
  // make `authorise` new, and with it every refused row (AFK-730).
  const onRevivedRef = useRef(onRevived);
  onRevivedRef.current = onRevived;

  /**
   * What a refused tool row needs to offer Authorise (AFK-164): what has
   * been said, and a way to say more — which a session gone for good has not.
   * A send like the composer's in every way but the composer: it follows the
   * end, surfaces a failure in the same place, and revives an ended session.
   */
  const authorise = useMemo<AuthoriseChannel>(
    () => ({
      sent: new Set(userTexts),
      send:
        detached && !resumable
          ? null
          : async (text: string) => {
              followEnd();
              setSendError(null);
              const res = await sendMessage(text);
              if (!res.ok) {
                setSendError(res.error ?? "message could not be delivered");
                return false;
              }
              if (res.revived) onRevivedRef.current?.();
              return true;
            },
    }),
    [userTexts, detached, resumable, followEnd, sendMessage],
  );

  /** Start again on a first turn a restart took (AFK-5904): the composer's send, with the message that opened it. */
  const startAgainSend = liveView.startAgain;
  const startAgain = useCallback(async (): Promise<string | null> => {
    followEnd();
    const res = await startAgainSend();
    if (!res.ok) return res.error ?? "afk could not start it again";
    if (res.revived) onRevivedRef.current?.();
    return null;
  }, [followEnd, startAgainSend]);

  /** Up/Down through past prompts, stashing the in-progress draft. */
  function cycleHistory(dir: -1 | 1): boolean {
    const h = historyRef.current;
    if (dir === -1) {
      if (userTexts.length === 0) return false;
      if (h.index === null) {
        h.draft = box.get();
        h.index = userTexts.length - 1;
      } else if (h.index > 0) {
        h.index -= 1;
      } else {
        return true; // already at the oldest; swallow the key
      }
      box.set(userTexts[h.index]);
      return true;
    }
    if (h.index === null) return false;
    if (h.index < userTexts.length - 1) {
      h.index += 1;
      box.set(userTexts[h.index]);
    } else {
      h.index = null;
      box.set(h.draft);
    }
    return true;
  }

  function insertNewline() {
    const el = inputRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    type(el.value.slice(0, start) + "\n" + el.value.slice(end));
    requestAnimationFrame(() => {
      el.selectionStart = el.selectionEnd = start + 1;
    });
  }

  function onInputKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
      return;
    }
    if (e.key.toLowerCase() === "j" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      insertNewline();
      return;
    }
    const el = e.currentTarget;
    if (e.key === "ArrowUp" && el.selectionStart === 0 && el.selectionEnd === 0) {
      if (cycleHistory(-1)) e.preventDefault();
    } else if (e.key === "ArrowDown" && el.selectionStart === el.value.length) {
      if (cycleHistory(1)) e.preventDefault();
    }
  }

  // Group consecutive assistant/tool/thinking rows so the timeline connector
  // joins them and clips at the group edges, like the extension. Keyed by
  // each row's id, so a row keeps its place, and its own state, as rows
  // around it are replaced.
  const groups = useMemo(() => {
    const out: RowGroup[] = [];
    // People's messages run together (AFK-1038): one person's, with nothing
    // between and no gap, are one stack of bubbles; a gap earns a time. Their
    // answers to the session's questions are their words too (AFK-1323), and
    // run with them, except where answers given elsewhere start or stop:
    // the run says beneath it where they were given.
    let lastSaid: Said | null = null;
    let lastStamp: string | null = null;
    items.forEach((item, idx) => {
      const key = item.id ?? String(idx);
      const timeline = item.kind === "text" || item.kind === "thinking" || item.kind === "tool";
      const last = out[out.length - 1];
      if (item.kind === "user" || item.kind === "answer") {
        const said: Said = { personId: item.person?.id ?? null, at: item.at ?? null };
        const gap = gapBetween(lastSaid, said);
        const stamp = gap && said.at ? stampText(said.at, lastStamp) : null;
        if (stamp) lastStamp = said.at;
        const sameWhere = last?.group === "run" && whereOf(last.items[last.items.length - 1]) === whereOf(item);
        if (last?.group === "run" && lastSaid && sameWhere && continuesRun(lastSaid, said)) last.items.push(item);
        else out.push({ group: "run", key: `r${key}`, items: [item], stamp });
        lastSaid = said;
      } else if (timeline && last?.group === true) last.items.push(item);
      else if (timeline) out.push({ group: true, key: `g${key}`, items: [item] });
      else out.push({ group: false, key: `s${key}`, item });
    });
    return out;
  }, [items]);

  // An open card owns the bottom of the panel on its own — a card and a
  // composer competing for a phone's last 250px is what this whole change is
  // about. Folded, the bar sits above a live composer: sometimes the answer to
  // a question is a sentence rather than one of the options. Every card the
  // fold belongs to counts (AFK-875): a stored card and a command card own
  // the bottom exactly as a permission card or a live grill does.
  const cardUp = slot.ownsBottom;
  // A Viewer reads and can't type (AFK-1039): the box is a line saying why.
  // Until the stream's reader frame arrives, or where it never does, the
  // sight at the page's scope says so (AFK-1267).
  const viewer = liveView.reader ? liveView.reader.steers === false : !liveView.steers;
  // Whose its cards are (AFK-1132), for a reader who can't answer them: the
  // stream's reader frame, moved at once by an Assign… from here and again
  // by the frame the assignment sends, keyed on the owner's id (AFK-13841).
  const reader = liveView.reader;
  const you = useYou();
  const { shown: cardOwner, keep } = useKeptOwner(reader?.owner ?? null);
  const reassign = reader?.scope && cardOwner ? (
    <AssignWork owner={cardOwner} scope={reader.scope} endpoint={`/api/sessions/${encodeURIComponent(sessionId)}/owner`} onChanged={keep} />
  ) : null;
  /**
   * What a question's footer says to this reader (AFK-13842): the person it
   * names, whether it was asked live and who is in the turn decide it, as
   * the answer routes do. Nothing where the stream hasn't said who reads.
   */
  const waitingOnFor = (to: Actor | null | undefined, live: boolean, inTurn: readonly string[] = []) => {
    if (!reader) return null;
    const footer = questionFooter({ you: you?.id ?? null, steers: reader.steers !== false, owner: cardOwner, ref: reader.ownerRef ?? null, to, live, inTurn });
    if (!footer.line) return null;
    return { ...footer, reassign: footer.locked && footer.person ? reassign : null };
  };
  // Assign… beside Answer for one who can answer it (AFK-13843): the same owner route as the foot's, drawn only where the card presses.
  const ownerAssign =
    reader?.scope && reader.steers !== false ? (
      <AssignWork owner={cardOwner} scope={reader.scope} endpoint={`/api/sessions/${encodeURIComponent(sessionId)}/owner`} onChanged={keep} />
    ) : null;
  const cardFoot = (to: Actor | null | undefined, live: boolean, inTurn?: readonly string[]) => ({ waitingOn: waitingOnFor(to, live, inTurn), assign: ownerAssign });
  // Until the stored cards are read, the slot may be a stored question's, not
  // the composer's (AFK-8507): Loading… stands there, and a first read that
  // failed says so above the composer.
  const storedUnread = !storedCards.read && slot.kind === "none";
  const storedLoading = storedUnread && storedCards.failure === null;
  // Nor is the composer drawn before the stream's first frame (AFK-9115): a
  // live card from it may own the slot, and until it says, nothing knows
  // whether the session is working, ended or resumable. Loading… stands
  // there; while a failed first open stands, nothing does, and the
  // transcript's own line says why.
  const streamUnheard = !readOnly && !viewer && !heard;
  const showComposer = !readOnly && !viewer && (!cardUp || folded) && !storedLoading && heard;
  // A session parked on a card is stoppable too (AFK-817): Stop turns the
  // card down as not run and interrupts the turn, where End was the only
  // way out of a card nobody could answer.
  // Not while a message is out: Send holds the button, reading Sending…, until afk answers (AFK-4707).
  // The box decides, from its own words (`SendOrStop`).

  /** The live question's card, held in the panel or stepped aside (AFK-1283). */
  const liveGrillCard = (g: GrillView, cardFolded: boolean, onToggleFold: () => void) => (
    <GrillCard
      sessionId={sessionId}
      draftKey={cardDraftPrefix(sessionId)}
      grill={g}
      answered={g.settled.length}
      submitting={submitting}
      {...cardFoot(g.current.toPerson, true, g.inTurn)}
      onAnswer={(labels, otherText) => {
        const question = g.current.question;
        followEnd();
        setSubmitted(question);
        // A press that did not land unlocks the card rather than
        // leaving it saying "Sending…" at a session that never heard.
        setSendError(null);
        void answerQuestion(question, labels, otherText).then(({ ok, error, gone }) => {
          if (!ok) setSubmitted((s) => (s === question ? null : s));
          // Refused for who pressed (AFK-1040): who may answer it. Or no longer
          // on offer, so the card is gone, said in afk's words (AFK-13834).
          if (gone) setSendError(CARD_GONE);
          else if (error) setSendError(error);
        });
      }}
      panelRef={rootRef}
      folded={cardFolded}
      onToggleFold={onToggleFold}
      onAbandon={() => {
        followEnd();
        setSendError(null);
        void declineQuestions().then(({ gone }) => gone && setSendError(CARD_GONE));
        setClaimComposer(true);
      }}
    />
  );

  const toggleFold = () => setFoldState((f) => ({ ...f, folded: !f.folded }));
  /** The one card the slot holds (AFK-1108). */
  const slotCard = (() => {
    switch (slot.kind) {
      case "none":
        return null;
      case "grill":
        return liveGrillCard(slot.grill, folded, toggleFold);
      case "permission": {
        const card = slot.card;
        return (
          <PermissionCard
            key={card.requestId}
            item={card}
            draftKey={`${cardDraftPrefix(sessionId)}${card.requestId}`}
            gateKey={groupOfCard(card.toolName, card.input) ? `live:${sessionId}:${card.requestId}` : null}
            panelRef={rootRef}
            folded={folded}
            agenda={liveAgenda}
            onToggleFold={toggleFold}
            onResolve={(requestId, allow, message, updatedInput) => {
              followEnd();
              return resolvePermission(requestId, allow, message, updatedInput);
            }}
            onReplyInstead={(requestId) => {
              followEnd();
              setClaimComposer(true);
              return resolvePermission(requestId, false);
            }}
          />
        );
      }
      case "command": {
        const card = slot.card;
        return (
          <CommandCard
            key={card.requestId}
            requestId={card.requestId}
            draftKey={`${cardDraftPrefix(sessionId)}${card.requestId}`}
            input={liveCommandInput(card.input)}
            folded={folded}
            onToggleFold={toggleFold}
            onResolve={(requestId, ran, note) => {
              followEnd();
              return resolvePermission(requestId, true, undefined, { ran, ...(note ? { note } : {}) });
            }}
          />
        );
      }
      case "stored-question": {
        const head = slot.head;
        return (
          <GrillCard
            key={head.id}
            sessionId={sessionId}
            draftKey={`${cardDraftPrefix(sessionId)}stored:${head.id}:`}
            grill={slot.grill}
            answered={0}
            submitting={storedCards.sending === head.id}
            imageHref={`/api/questions/${head.id}/image`}
            {...cardFoot(head.toPerson, false)}
            chain={{
              at: head.batch?.at ?? 1,
              of: head.batch?.of ?? 1,
              settled: head.batch?.settled ?? [],
              asker: head.asker ?? "",
            }}
            onAnswer={(labels, otherText) => void answerStored(head.id, { labels, otherText })}
            panelRef={rootRef}
            folded={folded}
            onToggleFold={toggleFold}
          />
        );
      }
      case "stored-command": {
        const id = slot.head.id;
        return (
          <CommandCard
            key={id}
            // Keyed off the stored card, with no live call behind it: the
            // shell it was placed in is found again by this id (AFK-890).
            requestId={`stored:${id}`}
            draftKey={`${cardDraftPrefix(sessionId)}stored:${id}`}
            input={slot.command}
            folded={folded}
            onToggleFold={toggleFold}
            onResolve={(_requestId, ran, note) => {
              followEnd();
              return answerStored(id, { labels: [ran ? COMMAND_ANSWERS.ran : COMMAND_ANSWERS.notRun], ...(note ? { note } : {}) });
            }}
          />
        );
      }
      case "stored-proposal": {
        const { head, proposal } = slot;
        return (
          <PermissionCard
            key={head.id}
            item={{
              kind: "permission",
              requestId: `stored:${head.id}`,
              toolName: proposal.tool,
              // A draft the origin sent on carries its line (AFK-1162).
              input:
                proposal.tool === DRAFTED_TODO_CARD && head.forwardedBy
                  ? { ...proposal.proposal, passedOn: { by: head.forwardedBy, why: head.why } }
                  : proposal.proposal,
            }}
            draftKey={`${cardDraftPrefix(sessionId)}stored:${head.id}`}
            panelRef={rootRef}
            folded={folded}
            agenda={null}
            onToggleFold={toggleFold}
            gateKey={groupOfCard(proposal.tool, proposal.proposal) ? `card:${head.id}` : null}
            onResolve={(_requestId, allow, message) => answerStoredProposal(head.id, allow, message)}
            // With no live call behind it, replying instead is a Decline.
            onReplyInstead={() => answerStoredProposal(head.id, false)}
          />
        );
      }
      case "queued":
        return <p className="px-2 py-1 text-xs text-muted-foreground">{slot.line}</p>;
    }
  })();

  return (
    <div
      ref={rootRef}
      className="flex h-full flex-col overflow-hidden"
      {...files.dropTargetProps}
    >
      {/* The floor under the transcript is the point: an open card may take
          most of the panel, but never all of it.

          A share of the *panel*, not of the viewport, and that distinction
          started mattering the day the terminal drawer landed (AFK-276): the
          drawer takes 330px off the page, so on a 900px screen this panel is
          ~410px while `35dvh` still read 315 — 76% of what there was, leaving
          a card 36px and clipping its buttons away. A percentage of a parent
          whose height is definite (`h-full`, all the way up) is the same
          intent, measured against the thing it is actually a share of.

          Except below `lg` under an open permission card (AFK-1555,
          AFK-8965) or command card (AFK-6414): there the floor left the card
          its header and footer and no body, or cut its footer off. The card
          may take the panel up to its own cap; folding it brings the
          transcript back. */}
      <div className={`relative ${permissionOpen ? "min-h-0 lg:min-h-[35%]" : commandOpen ? "min-h-0 lg:min-h-[15%]" : "min-h-[35%]"} flex-1 overflow-hidden [container-type:size]`}>
        {/* A region a keyboard scrolls while it overflows (AFK-8965). Under
            44px, where a card has squeezed it, it shows nothing past the fade
            at its foot, so it hides, by visibility to keep its scroll place,
            and no Tab stop sits out of sight. */}
        <ScrollRegion
          ref={scrollerRef}
          label="Transcript"
          onScroll={(e) => {
            const el = e.currentTarget;
            const person = personScrolling();
            pinnedRef.current = nextPinned(pinnedRef.current, lastViewRef.current, el, {
              person,
              resized: performance.now() - resizedAtRef.current < LAYOUT_MS,
            });
            // Layout moved a pinned view up: back to the end it was following.
            if (pinnedRef.current && !person && !atEnd(el)) el.scrollTop = el.scrollHeight;
            lastViewRef.current = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
          }}
          className="h-full overflow-y-auto [scrollbar-gutter:stable] px-5 pt-4 pb-10 [@container(height<44px)]:invisible"
        >
          <div ref={contentRef} className="cc-transcript mx-auto max-w-[820px]">
            {waiting && (
              <p className="mb-2 px-2 py-1 text-xs italic text-muted-foreground">
                Loading transcript…
              </p>
            )}
            {/* A first open that failed says why (AFK-8504), and the stream opens again by itself. */}
            {failure !== null && items.length === 0 && (
              <ReadFailed
                failure={failure}
                name="This transcript"
                then="The transcript shows here once a later read brings it."
                className="mb-2 px-2 py-1 text-xs"
              />
            )}
            {detached && (
              <p className="mb-2 px-2 py-1 text-xs italic text-muted-foreground">
                {resumable
                  ? "Session is no longer live — send a message to resume it"
                  : unresumable
                    ? unresumable === "lost" && onKiro(engine, kiro)
                      ? KIRO_LOST_LINE
                      : UNRESUMABLE_LINE[unresumable]
                    : "Session is no longer live — transcript only"}
              </p>
            )}
            {/* AFK-994: why placeholders appear, said once, only where there are any. */}
            {redactions > 0 && (
              <p className="mb-2 px-2 py-1 text-xs text-muted-foreground" data-testid="redactions">
                {redactions === 1 ? "1 secret redacted" : `${redactions} secrets redacted`}
              </p>
            )}
            {/* Override is a Member's (AFK-1267): a Viewer reads the origin's answer. */}
            <TranscriptRows groups={groups} scrollerRef={scrollerRef} sessionId={sessionId} active={active} authorise={authorise} live={live && !viewer} scope={liveView.reader?.scope ?? null} startAgain={readOnly || viewer ? null : startAgain} />
            {busy && !slot.parked && <WorkingRow compaction={compaction} engine={engine} />}
          </div>
        </ScrollRegion>
        {/* Fade under the composer, like the extension's message gradient. */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-b from-transparent to-background" />
      </div>

      <div className="flex min-h-0 flex-col px-4 pb-3">
        {/* A Viewer reads the cards and answers none (AFK-1039): the server refuses them anyway. */}
        <div inert={viewer || undefined} className="mx-auto flex w-full min-h-0 max-w-[680px] flex-col gap-1.5">
          {grillAgenda && !slot.aside ? (
            <DecisionStrip agenda={grillAgenda} beyond={grill?.estimate ?? 0} />
          ) : (
            liveAgenda && <DecisionStrip agenda={liveAgenda} />
          )}
          {slotCard}
          {(storedLoading || (streamUnheard && failure === null)) && <Loading className="px-2 py-1 text-xs" />}
          {storedUnread && storedCards.failure !== null && (
            <ReadFailed failure={storedCards.failure} name="What this session asked you" className="px-2 py-1 text-xs" />
          )}
          {slot.aside && liveGrillCard(slot.aside, asideFolded, () => setAsideFolded((f) => !f))}
          {(sendError || pressLine || files.error) && (
            <p role="alert" className="px-2 text-xs text-destructive">{sendError ?? pressLine ?? files.error}</p>
          )}
          {viewer && !readOnly && <ViewerLine reader={liveView.reader ?? null} />}
          {showComposer && (
            <MessageBox
              box={box}
              inputRef={inputRef}
              pendingPermission={pendingPermission}
              tray={<AttachmentTray drafts={files.drafts} onRemove={files.remove} />}
              onType={type}
              onKeyDown={onInputKeyDown}
              onPaste={files.onPaste}
              placeholder={boxPlaceholder(liveView)}
              disabled={detached && !resumable}
              tools={
                <>
                  <AttachMenu
                    disabled={detached && !resumable}
                    onFiles={files.addFiles}
                  />
                  {contextRemaining !== null && contextRemaining < 50 && (
                    <ContextPie
                      remaining={contextRemaining}
                      compaction={compaction}
                      onCompact={compact}
                    />
                  )}
                  <ModelPicker
                    models={models}
                    selected={selectedModel}
                    fallbackLabel={model ?? startedOn ?? (onKiro(engine, kiro) ? noModelLabel(kiro ?? { defaultFamily: null }) : NO_MODEL_LABEL)}
                    disabled={detached || models.length === 0}
                    onChange={changeModel}
                    // The dial the model's own catalogue row offers — which
                    // is why a mid-turn switch to Haiku takes the row away
                    // with it (AFK-116).
                    effort={{
                      levels: effortLevelsOf(models, selectedModel),
                      selected: effort,
                      // Until the session's own read says, the row claims no rung (AFK-8507).
                      known: effortKnown,
                      onChange: changeEffort,
                    }}
                    // Since AFK-118 a switch here is exactly what it says and
                    // nothing more. It used to become the platform default,
                    // which is how a fortnight of work ended up on a model
                    // somebody picked once to get one turn unstuck. Effort
                    // was built to the same rule.
                    info="This conversation only — the defaults in Settings stay put."
                  />
                </>
              }
              press={{ active, sending, stopping, onStop: interrupt, onSend: send }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------- the message box ---------- */

/**
 * The message box's words (AFK-14902), kept by the panel so they outlive
 * the box while a card owns the bottom, and drawn by the box alone, so a
 * key renders nothing else of the panel.
 */
type BoxText = { get: () => string; set: (text: string) => void; subscribe: (heard: () => void) => () => void };

function boxText(): BoxText {
  let text = "";
  const listeners = new Set<() => void>();
  return {
    get: () => text,
    set: (next) => {
      if (next === text) return;
      text = next;
      for (const heard of listeners) heard();
    },
    subscribe: (heard) => {
      listeners.add(heard);
      return () => {
        listeners.delete(heard);
      };
    },
  };
}

/** What the empty box says, by where the session is. */
function boxPlaceholder({ detached, resumable, unresumable, busy, engine }: LiveSessionView): string {
  if (detached) {
    if (resumable) return "Session ended — sending resumes it";
    return unresumable === "too_old" ? "Too old to resume" : "Session is no longer live";
  }
  if (busy) return "Queue another message…";
  return engine === "kiro" ? "Ask the agent…" : "Ask Claude…";
}

/** What Send or Stop reads, whether its press is out, and its glyph. */
const PRESS_FACES = {
  stop: { label: "Stop", title: "Stop (Esc)", out: false, stops: true, icon: <StopIcon /> },
  stopping: { label: "Stopping…", title: "Stopping…", out: true, stops: true, icon: <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> },
  send: { label: "Send", title: "Send (Enter)", out: false, stops: false, icon: <SendIcon /> },
  sending: { label: "Sending…", title: "Sending…", out: true, stops: false, icon: <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> },
};

type BoxPress = { active: boolean; sending: boolean; stopping: boolean; onStop: () => void; onSend: () => void };

/**
 * Stop while the turn is out and the box is empty (a session parked on a
 * card is stoppable too, AFK-817), and Send otherwise; but never Stop while
 * a message is out, since Send holds the button until afk answers (AFK-4707).
 */
function pressFace(press: BoxPress, empty: boolean): keyof typeof PRESS_FACES {
  if (press.sending) return "sending";
  if (!press.active || !empty) return "send";
  return press.stopping ? "stopping" : "stop";
}

/**
 * Send while its message is out turns to the spinning glyph and Sending…,
 * and locks (AFK-4707); Stop does the same as Stopping… until the session
 * reports (AFK-5923).
 */
function SendOrStop({ empty, disabled, press }: { empty: boolean; disabled: boolean; press: BoxPress }) {
  const face = pressFace(press, empty);
  const { label, title, out, stops, icon } = PRESS_FACES[face];
  return (
    <button
      onClick={stops ? press.onStop : press.onSend}
      disabled={disabled || out || (face === "send" && empty)}
      aria-label={label}
      title={title}
      className="flex h-11 w-11 items-center justify-center rounded-[5px] bg-primary text-primary-foreground hover:brightness-110 active:brightness-90 disabled:cursor-not-allowed disabled:opacity-40 lg:h-[26px] lg:w-[26px]"
    >
      {icon}
    </button>
  );
}

/**
 * The message box (AFK-14902): its words, the attachment tray, the tools
 * beneath (attach, the context pie, the model picker) and Send or Stop. It
 * alone hears the words, so a key renders it and none of the transcript;
 * the tray and tools come drawn, and a key leaves them as they are.
 */
function MessageBox({
  box,
  inputRef,
  pendingPermission,
  tray,
  tools,
  placeholder,
  disabled,
  onType,
  onKeyDown,
  onPaste,
  press,
}: {
  box: BoxText;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  pendingPermission: unknown;
  tray: ReactNode;
  tools: ReactNode;
  placeholder: string;
  disabled: boolean;
  onType: (text: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (e: React.ClipboardEvent) => void;
  press: BoxPress;
}) {
  const input = useSyncExternalStore(box.subscribe, box.get, box.get);
  useAutoGrow(inputRef, input, pendingPermission);
  // `shrink-0` so a squeezed column takes it out of the card rather
  // than out of both: the card scrolls its own body and keeps its
  // buttons, where a shrunken composer only loses rows of a
  // textarea that grows back the moment you type.
  return (
    <div className="shrink-0">
      <div className="cc-composer rounded-lg border border-border bg-secondary shadow-sm transition-[border-color,box-shadow]">
        {tray}
        <textarea
          ref={inputRef}
          value={input}
          onChange={(e) => onType(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={placeholder}
          disabled={disabled}
          rows={1}
          className="block w-full resize-none bg-transparent px-3.5 py-2.5 text-sm leading-normal outline-none placeholder:text-muted-foreground disabled:opacity-40"
        />
        <div className="flex items-center gap-1 border-t border-border px-1.5 py-1">
          {tools}
          <div className="flex-1" />
          <SendOrStop empty={input.trim().length === 0} disabled={disabled} press={press} />
        </div>
      </div>
    </div>
  );
}

/* ---------- row renderers ---------- */

/** A run of the transcript's rows: the agent's timeline, a run of people's messages, or a row alone. */
type RowGroup =
  | { group: true; key: string; items: Item[] }
  | { group: false; key: string; item: Item }
  | { group: "run"; key: string; items: RunItem[]; stamp: string | null };

/**
 * What the window draws one at a time (AFK-14903): a row of the timeline on
 * its own, since one stretch of the agent's work can run to hundreds of rows,
 * with where it sits in its stretch for the line that joins them; a run of
 * people's messages; or a row alone.
 */
type DrawnRow =
  | { group: true; key: string; item: Item; first: boolean; last: boolean }
  | Exclude<RowGroup, { group: true }>;

function drawnRows(groups: RowGroup[]): DrawnRow[] {
  return groups.flatMap((g): DrawnRow[] =>
    g.group === true
      ? g.items.map((item, i) => ({ group: true, key: `${g.key}.${item.id ?? i}`, item, first: i === 0, last: i === g.items.length - 1 }))
      : [g],
  );
}

/** The class that joins a timeline row to the rows beside it in its stretch, as the extension's connector does. */
function stretchClass(first: boolean, last: boolean): string {
  return `cc-group${first ? " cc-group-start" : ""}${last ? " cc-group-end" : ""}`;
}

/**
 * The transcript's rows, of which only those near the screen are drawn
 * (AFK-14903): the earlier ones as a person scrolls up to them, from the fold
 * already here. What a person opened in a row is kept for it while it is out
 * of the window.
 */
function TranscriptRows({
  groups,
  scrollerRef,
  sessionId,
  active,
  authorise,
  live,
  scope,
  startAgain,
}: {
  groups: RowGroup[];
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  sessionId: string;
  active: boolean;
  authorise: AuthoriseChannel;
  live: boolean;
  scope: RoleScope | null;
  startAgain: (() => Promise<string | null>) | null;
}) {
  // Below the lines above the rows, whose height virtua must know.
  const listRef = useRef<HTMLDivElement>(null);
  const startMargin = useStartMargin(listRef, scrollerRef);
  // One for each session shown.
  const rowsOpen = useMemo(() => new Map<string, boolean>(), [sessionId]);
  const rows = useMemo(() => drawnRows(groups), [groups]);
  return (
    <div ref={listRef}>
      <RowsOpen.Provider value={rowsOpen}>
        {/* One for each session, so another's rows take none of its measures. */}
        <Virtualizer key={sessionId} data={rows} scrollRef={scrollerRef} startMargin={startMargin}>
          {(g) =>
            g.group === "run" ? (
              <PeopleRun key={g.key} items={g.items} stamp={g.stamp} sessionId={sessionId} />
            ) : g.group ? (
              // Each row carries its id, so the newest is found by it (AFK-14906).
              <div key={g.key} className={stretchClass(g.first, g.last)} data-row={g.item.id}>
                <TimelineRow
                  item={g.item}
                  active={active}
                  // Only a refused row reads it, so only a refused row is handed
                  // it: a new channel then re-renders those and nothing else.
                  authorise={g.item.kind === "tool" && g.item.denial ? authorise : undefined}
                />
              </div>
            ) : (
              // In a box of no layout of its own, so a row that draws nothing still carries its id (AFK-14906).
              <div key={g.key} className="contents" data-row={g.item.id}>
                <SoloRow item={g.item} live={live} sessionId={sessionId} scope={scope} startAgain={startAgain} />
              </div>
            )
          }
        </Virtualizer>
      </RowsOpen.Provider>
    </div>
  );
}

const TimelineRow = memo(function TimelineRow({
  item,
  active,
  authorise,
}: {
  item: Item;
  active: boolean;
  authorise?: AuthoriseChannel;
}) {
  if (item.kind === "text") {
    // Markdown from the first token, so the block keeps its size and spacing
    // when it lands (AFK-757). Re-parsing per frame costs 0.3–3ms at the
    // longest messages seen; AFK-730's batching to one render a frame and
    // memoised finished rows are what keep that cheap.
    return (
      <div className={`cc-row cc-md ${item.streaming ? "cc-dot-progress" : "cc-dot-success"}`}>
        <Markdown streaming={item.streaming}>{item.text}</Markdown>
      </div>
    );
  }
  if (item.kind === "thinking") {
    return <ThinkingRow item={item} />;
  }
  if (item.kind === "tool") {
    return <ToolRow item={item} active={active} authorise={authorise} />;
  }
  return null;
});

/** A thinking block, folded until a person opens it. */
function ThinkingRow({ item }: { item: Extract<Item, { kind: "thinking" }> }) {
  const [open, setOpen] = useRowOpen(partKey(item.id, "open"));
  return (
    <div className={`cc-row ${item.streaming ? "cc-dot-progress" : "cc-dot-success"}`}>
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="inline-flex min-h-11 cursor-pointer select-none list-none items-center gap-1 text-sm text-muted-foreground hover:text-foreground lg:min-h-0 [&::-webkit-details-marker]:hidden">
          {item.streaming ? "Thinking..." : "Thinking"}
          <Chevron />
        </summary>
        <div className="cc-md mt-1 text-muted-foreground">
          <Markdown streaming={item.streaming}>{item.text}</Markdown>
        </div>
      </details>
    </div>
  );
}

/** Who an answer's row names: afk's go-ahead check by its label (AFK-10942), any other answerer as the answer recorded it. */
function answererName(item: Extract<Item, { kind: "origin_answer" }>): string {
  return item.check ? GO_AHEAD_CHECK_LABEL : item.origin;
}

/** The origin's answer, struck through once overridden, beside the override. */
function AnswerOverridden({ answer, overridden }: { answer: string; overridden: string | null }) {
  return (
    <>
      <span className={overridden ? "line-through" : "text-foreground"}>{answer}</span>
      {overridden && (
        <>
          {" "}
          · you overrode it → <span className="text-foreground">{overridden}</span>
        </>
      )}
    </>
  );
}

/**
 * An answer the todo's origin gave this session (AFK-178): who, the question,
 * what it picked and why — and, while the session is live, Override, which
 * opens the question's own options where the row stands. The answer is the
 * origin's and the row says so, because the user did not give it and is the
 * one who can take it back.
 */
function OriginAnswerRow({
  item,
  live,
  sessionId,
  scope,
}: {
  item: Extract<Item, { kind: "origin_answer" }>;
  live: boolean;
  sessionId: string;
  scope: RoleScope | null;
}) {
  // Overriding an answer is a Member's of the session's scope, as the route's need says.
  const override = useWrite("POST", `/api/sessions/${sessionId}/override`, scope);
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState<string[]>([]);
  const [other, setOther] = useState("");
  const [sending, setSending] = useState(false);
  // The override as afk's answer words it, drawn until the stream's event carries it.
  const [overrode, setOverrode] = useState<string | null>(null);
  const overridden = item.overridden ?? overrode;
  // A refused override reads under its press, in the open box (AFK-11246).
  const { failure, saying } = usePressFailure();
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const q = item.question;
  const complete = answerComplete({ labels: sel, otherText: other });

  function toggle(label: string) {
    if (sending) return;
    setSel((current) => toggleLabel(current, label, q.multiSelect));
  }

  async function send() {
    if (!complete || sending || !override) return;
    setSending(true);
    const res = await saying("Override failed", override<{ answer: string }>({ body: { question: q.question, labels: sel, otherText: other } }));
    // Sending… gives way, in one render, to the row naming the override afk recorded.
    setSending(false);
    if (res.ok) {
      setOverrode(res.data.answer);
      setOpen(false);
    }
  }

  return (
    <div className="px-2 py-1 text-xs text-muted-foreground">
      <p className="break-words">
        <span className="font-bold text-foreground">{answererName(item)}</span> answered ·{" "}
        <span>{q.header ?? q.question}</span> →{" "}
        <AnswerOverridden answer={item.answer} overridden={overridden} />
        {live && override && !overridden && !open && (
          <>
            {" "}
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="underline underline-offset-2 outline-none hover:text-foreground focus-visible:text-foreground"
            >
              Override
            </button>
          </>
        )}
      </p>
      {item.why && <p className="break-words italic">{item.why}</p>}
      {open && (
        <div className="mt-1.5 rounded-lg border border-border bg-secondary p-2.5 text-foreground">
          <QuestionBlock
            q={q}
            sel={sel}
            other={other}
            locked={sending}
            onToggle={toggle}
            onOther={setOther}
            optionRefs={optionRefs}
          />
          <div className="mt-2 flex flex-col gap-2">
            <button
              type="button"
              onClick={() => void send()}
              disabled={!complete || sending}
              className={`${CARD_BUTTON} ${CARD_BUTTON_PRIMARY} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {sending ? "Sending…" : `Override ${item.origin}'s answer`}
            </button>
            <PressRefusal line={failure} />
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="self-center py-1 text-xs text-muted-foreground underline underline-offset-2 outline-none hover:text-foreground focus-visible:text-foreground"
            >
              Keep {item.origin}&rsquo;s answer
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The follow-ups an answer against the recommendation dropped from a stored
 * batch (AFK-761), struck through with what each assumed: muted, beneath the
 * answers, because they are nobody's words (AFK-1323).
 */
/**
 * A conversation a restart took before its first turn, which afk could not
 * start again itself (AFK-5904): why, and one press that starts it again with
 * the message that opened it. A later start withdraws the press.
 */
function StartAgainRow({
  item,
  startAgain,
}: {
  item: Extract<Item, { kind: "start_again" }>;
  startAgain: (() => Promise<string | null>) | null;
}) {
  const [pressing, setPressing] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  async function press() {
    if (!startAgain || pressing) return;
    setPressing(true);
    setFailed(null);
    const why = await startAgain().finally(() => setPressing(false));
    setFailed(why);
  }
  return (
    <div className="my-1 rounded-lg border border-border px-3 py-2 text-xs text-muted-foreground" data-testid="start-again">
      <p>
        The first message went unanswered: {item.why}. afk could not start the session again by itself, since {item.again}.
      </p>
      {item.offered && startAgain && (
        <Button size="xs" variant="outline" className="mt-1.5" onClick={() => void press()} disabled={pressing} focusableWhenDisabled>
          {pressing && <LoaderCircle className="animate-spin" aria-hidden />}
          {pressing ? "Starting again…" : "Start again"}
        </Button>
      )}
      {failed && (
        <p className="mt-1 text-destructive" role="alert">
          {failed}
        </p>
      )}
    </div>
  );
}

function DroppedAnswersRow({ item }: { item: Extract<Item, { kind: "dropped_answers" }> }) {
  return (
    <div className="px-2 py-1 text-xs text-muted-foreground">
      {item.dropped.map((d, i) => (
        <p key={i} className="break-words">
          <span className="line-through">{d.title}</span> · dropped{d.reason ? `: ${d.reason}.` : "."}
        </p>
      ))}
    </div>
  );
}

type UserItem = Extract<Item, { kind: "user" }>;
type AnswerItem = Extract<Item, { kind: "answer" }>;
/** A row of a person's run: something they said, or their answer to a question (AFK-1323). */
type RunItem = UserItem | AnswerItem;

/** Where a run's row was given, other than here (AFK-1323). */
function whereOf(item: RunItem): AnswerItem["where"] {
  return item.kind === "answer" ? item.where : undefined;
}

const WHERE_NOTE: Record<NonNullable<AnswerItem["where"]>, string> = {
  inbox: "In the Inbox",
  sitting: "At the sitting",
};

/**
 * A person's answer inside their bubble (AFK-1323): the question quoted in
 * full, its header above it, then the answer. A chosen option is italic, with
 * "(recommended)" after it where it was; words typed into Other are upright,
 * on their own line, so a chosen answer reads differently from a written one.
 */
function AnswerBody({ item }: { item: AnswerItem }) {
  return (
    <>
      <span className="bub-quote">
        {item.header && <span className="block text-2xs font-medium leading-snug">{item.header}</span>}
        <span className="block text-xs leading-snug text-muted-foreground"><RefText text={item.question} /></span>
      </span>
      {item.labels.length > 0 && (
        <em className="block">
          {item.labels.join(", ")}
          {item.recommended ? " (recommended)" : ""}
        </em>
      )}
      {item.typed && <span className="block"><RefText text={item.typed} /></span>}
    </>
  );
}


/**
 * One person's run of messages (AFK-1038), as the multi-user design draws
 * them, iMessage's look: yours on the right in dark mauve; anyone else's on
 * the left on surface0 (AFK-1323), their name in their colour above the first and their avatar
 * beside the last; the last with a tail. A time above where a gap opened.
 * Every message names who said it, a one-person conversation included, for
 * whoever opens the session later. A row from before people were named was
 * a Mac's one person's: yours on a Mac, and unnamed on a hub. A person's
 * answers to the session's questions are bubbles in their run too, each
 * quoting its question (AFK-1323), with where they were given beneath.
 */
const PeopleRun = memo(function PeopleRun({
  items,
  stamp,
  sessionId,
}: {
  items: RunItem[];
  stamp: string | null;
  sessionId: string;
}) {
  const you = useYou();
  const where = whereOf(items[items.length - 1]);
  const person = items[0].person ?? null;
  const mine = person ? person.id === you?.id : !you?.signOut;
  const colour = person ? personColour(person.id) : null;
  return (
    <div className="py-1" data-row={items[items.length - 1].id}>
      {stamp && <p className="py-2 text-center text-2xs text-muted-foreground">{stamp}</p>}
      <div className={`flex flex-col ${mine ? "items-end" : "items-start"}`}>
        {!mine && (
          <span className={`mb-0.5 ml-10 text-2xs ${colour ? PERSON_TEXT[colour] : "text-muted-foreground"}`}>
            {person?.name ?? "Someone, before names were kept"}
          </span>
        )}
        <div className={`flex w-full items-end gap-2 ${mine ? "justify-end pr-2" : "pl-0"}`}>
          {!mine && (person ? <PersonAvatar name={person.name} id={person.id} size="sm" /> : <span className="size-6 shrink-0" />)}
          <div className={`flex min-w-0 flex-1 flex-col gap-0.5 ${mine ? "items-end" : "items-start"}`}>
            {items.map((item, i) => {
              const tail = i === items.length - 1;
              if (item.kind === "answer") {
                const said = item.header ?? item.question;
                return (
                  <div
                    key={item.id ?? i}
                    className={`bub text-sm ${mine ? "bub-mine" : "bub-theirs"} ${tail ? "bub-tail" : ""}`}
                  >
                    <span className="sr-only">
                      {mine ? `You answered ${said}: ` : `${person?.name ?? "Someone"} answered ${said}: `}
                    </span>
                    <AnswerBody item={item} />
                  </div>
                );
              }
              return <UserBubble key={item.id ?? i} item={item} mine={mine} tail={tail} who={person?.name ?? "Someone"} sessionId={sessionId} />;
            })}
          </div>
        </div>
        {where && (
          <span className={`mt-0.5 text-2xs text-muted-foreground ${mine ? "pr-2" : "ml-10"}`}>{WHERE_NOTE[where]}</span>
        )}
      </div>
    </div>
  );
},
// The run's array is new every frame, its rows are not (AFK-14902): it renders again only when one of its rows is a new object.
(a, b) =>
  a.stamp === b.stamp && a.sessionId === b.sessionId && sameRows(a.items, b.items),
);

/**
 * One message a person typed, as a bubble in their run, with the line afk
 * draws beneath one held for the turn's end (AFK-13833): its own line, as
 * the transcript draws such lines, in the words the UX manager wrote.
 */
function UserBubble({ item, mine, tail, who, sessionId }: { item: UserItem; mine: boolean; tail: boolean; who: string; sessionId: string }) {
  // Slash commands render monospace at .9em, like the extension.
  const slash = item.text.startsWith("/");
  return (
    <>
      <div className={`bub text-sm ${mine ? "bub-mine" : "bub-theirs"} ${tail ? "bub-tail" : ""} ${slash ? "font-mono text-[0.9em]" : ""}`}>
        <span className="sr-only">{mine ? "You: " : `${who}: `}</span>
        {/* Attachments sit at the top of the bubble, above the words
            that came with them — the extension's order. */}
        {item.attachments && item.attachments.length > 0 && (
          <SentAttachments sessionId={sessionId} attachments={item.attachments} />
        )}
        <RefText text={item.text} />
      </div>
      {item.held && <HeldNote held={item.held} />}
    </>
  );
}

/** The line beneath a message held for the turn's end (AFK-13833), in red once it can't be sent. */
function HeldNote({ held }: { held: NonNullable<UserItem["held"]> }) {
  const refused = held.state.state === "refused";
  return (
    <span role="status" className={`px-1 text-2xs ${refused ? "text-destructive" : "text-muted-foreground"}`}>
      {heldLine(held.state, held.names)}
    </span>
  );
}

/** How much of a long prompt the clamped box lays out: wake prompts run to tens of thousands of characters. */
const PROMPT_CLAMPED_CHARS = 3000;

/**
 * A prompt afk wrote into the session (AFK-7380): a wake's, or a Do's opening
 * line. Nobody typed it, so it is no person's bubble, and no timeline row
 * either, since a dot would make afk's words read as the agent's work: the
 * extension's own prompt box, under *afk's prompt* and its time. Clamped at
 * six lines, with Show all only where the clamp hides some of it, and opened
 * while a link inside has keyboard focus. While the clamp hides some of it,
 * its fenced blocks draw no Copy (AFK-10864), which would copy lines the
 * reader can't see.
 */
function PromptRow({ item }: { item: Extract<Item, { kind: "prompt" }> }) {
  const [all, setAll] = useRowOpen(partKey(item.id, "all"));
  const [overflows, setOverflows] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const cut = !all && item.text.length > PROMPT_CLAMPED_CHARS;
  const shown = cut ? item.text.slice(0, PROMPT_CLAMPED_CHARS) : item.text;
  useEffect(() => {
    const el = box.current;
    if (!el || all) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [all, shown]);
  const hides = !all && (cut || overflows);
  return (
    <div className="flex flex-col items-start py-1">
      <p className="px-2 pb-0.5 text-xs italic text-muted-foreground">
        afk&apos;s prompt{item.at && ` · ${stampText(item.at, null)}`}
      </p>
      <div className="max-w-[85%] rounded-[6px] border border-border bg-secondary px-1.5 py-1 text-sm text-muted-foreground">
        <div
          ref={box}
          data-testid="prompt-text"
          className={
            all
              ? ""
              : `max-h-[6lh] overflow-hidden has-[:focus-visible]:max-h-none ${
                  hides ? "[mask-image:linear-gradient(to_bottom,#000_calc(100%_-_1lh),transparent)] has-[:focus-visible]:[mask-image:none]" : ""
                }`
          }
        >
          <Markdown copy={!hides}>{shown}</Markdown>
        </div>
      </div>
      {(hides || all) && (
        <Button
          variant="link"
          size="xs"
          className="px-2 text-muted-foreground"
          onClick={() => setAll((a) => !a)}
        >
          {all ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  );
}

const SoloRow = memo(function SoloRow({
  item,
  live,
  sessionId,
  scope,
  startAgain,
}: {
  item: Item;
  live: boolean;
  sessionId: string;
  /** The session's scope, from its stream's reader frame: where its writes' needs are read. */
  scope: RoleScope | null;
  /** Start again on a lost first turn, or null where this reader can't write; resolves to what went wrong, or null. */
  startAgain: (() => Promise<string | null>) | null;
}) {
  if (item.kind === "start_again") {
    return <StartAgainRow item={item} startAgain={startAgain} />;
  }
  if (item.kind === "origin_answer") {
    return <OriginAnswerRow item={item} live={live} sessionId={sessionId} scope={scope} />;
  }
  if (item.kind === "interrupt") {
    return <p className="py-1 text-sm italic text-muted-foreground">{item.text}</p>;
  }
  if (item.kind === "prompt") {
    return <PromptRow item={item} />;
  }
  if (item.kind === "info") {
    return (
      <p className="px-2 py-1 text-xs italic text-muted-foreground">
        <RefText text={item.text} />
        {item.sent && ` · sent ${stampText(item.sent, new Date().toISOString())}`}
        {item.by && (
          <>
            {" "}
            <AnsweredBy by={item.by} />
          </>
        )}
      </p>
    );
  }
  if (item.kind === "dropped_answers") {
    return <DroppedAnswersRow item={item} />;
  }
  if (item.kind === "error") {
    return (
      <p className="my-1 rounded-lg border border-destructive bg-destructive-soft px-3 py-2 text-xs text-destructive">
        {item.text}
      </p>
    );
  }
  if (item.kind === "permission") {
    if (item.replaced) {
      return (
        <p className="px-2 py-0.5 text-2xs italic text-muted-foreground">
          <span className="font-mono">{toolDisplayName(item.toolName)}</span> asked again after afk restarted
        </p>
      );
    }
    if (item.allow === undefined && item.gone && item.stored) {
      return (
        <p className="px-2 py-0.5 text-2xs italic text-muted-foreground">
          <span className="font-mono">{toolDisplayName(item.toolName)}</span> waited with nobody here, so it moved to
          your Inbox, where you can still answer it
        </p>
      );
    }
    if (item.allow === undefined && item.gone) {
      return (
        <p className="px-2 py-0.5 text-2xs italic text-muted-foreground">
          <span className="font-mono">{toolDisplayName(item.toolName)}</span> went unanswered, and can&apos;t be answered now
        </p>
      );
    }
    if (item.allow !== undefined) {
      return (
        <p className="px-2 py-0.5 text-2xs text-muted-foreground">
          <span className={`mr-1 ${item.allow ? "text-success" : "text-destructive"}`}>
            {item.allow ? "✓" : "✗"}
          </span>
          {item.allow ? "allowed" : "denied"}{" "}
          <span className="font-mono">{toolDisplayName(item.toolName)}</span>
          {item.by && (
            <>
              {" "}by <AnsweredBy by={item.by} />
            </>
          )}
          {!item.allow && item.denyMessage && <span className="italic"> — {item.denyMessage}</span>}
        </p>
      );
    }
    if (!live) {
      return (
        <p className="px-2 py-0.5 text-2xs text-muted-foreground italic">
          permission request for <span className="font-mono">{toolDisplayName(item.toolName)}</span>{" "}
          unresolved (session gone)
        </p>
      );
    }
    return null; // pending + live renders as the card above the composer
  }
  return null;
});
