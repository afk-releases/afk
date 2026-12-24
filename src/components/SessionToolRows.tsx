"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import Markdown from "./Markdown";
import { isStoredResult, STORED_LINE } from "@/lib/stored-line";
import { momentDayWords } from "@/lib/moment-words";
import { Button } from "@/components/ui/button";
import {
  asRecord,
  consentMessage,
  denialAuthorisable,
  denialIsOutage,
  denialReason,
  toolHeaderParts,
  researchView,
  type ResearchView,
  wikiView,
  type WikiView,
  toolInContent,
  COMMAND_TOOL,
  commandOutcome,
  type CommandRecord,
  publishedDesign,
  type Denial,
  type Item,
} from "@/lib/transcript";
import { Chevron, EditDiff, editCounts } from "./PermissionBody";

/**
 * The transcript's tool rows: a tool call's row with its input and output,
 * and what a tool's result draws under it. SessionPanel.tsx draws them
 * through SessionTimelineRows.tsx.
 */

/* ---------- tool rendering ---------- */

/**
 * What a person opened in the transcript's rows, by row id and part
 * (AFK-14903). Only the rows near the screen are drawn, so a row scrolled out
 * of the window unmounts, and mounts again as it was left. The panel holds
 * one for each session it shows.
 */
export const RowsOpen = createContext<Map<string, boolean> | null>(null);

/** A row's own open state, kept by `key` while the row is out of the window; a row with no id keeps it only while mounted. */
export function useRowOpen(key: string | null): [boolean, Dispatch<SetStateAction<boolean>>] {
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
export function partKey(id: string | undefined, part: string): string | null {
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
export interface AuthoriseChannel {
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

export function ToolRow({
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
