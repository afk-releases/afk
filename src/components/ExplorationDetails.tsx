"use client";

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import { formatDistanceStrict } from "date-fns/formatDistanceStrict";
import { isToday } from "date-fns/isToday";
import { ChevronRight, ExternalLink, PanelRightClose } from "lucide-react";
import type { SpendFigure } from "@/lib/domain/chrome-status";
import type { HereView } from "@/lib/domain/delivery-chains";
import type { DocTouch } from "@/lib/domain/documents";
import type { DocWhere, ExplorationDetails, YieldEpicGroup } from "@/lib/domain/route-contracts";
import type { CellSized, Exploration } from "@/lib/domain/sessions";
import type { EpicProgress, ExplorationYield } from "@/lib/domain/todos";
import { wokenByWords } from "@/lib/domain/activity";
import { formatUsd, spendRest } from "@/lib/spend-format";
import { asksWords } from "@/lib/size-words";
import { useDetail } from "@/lib/client-data";
import type { LiveSessionView } from "@/lib/session-client";
import { agendaCount, agendaFrom, designsFrom, type Item } from "@/lib/transcript";
import { hiddenLine } from "@/lib/hidden-line";
import { DesignRow } from "./AttachedDesigns";
import { Button } from "@/components/ui/button";
import { SessionStatusDot } from "./SessionChrome";
import { relativeTime } from "./relative-time";
import EpicPill from "./EpicPill";
import EpicBar from "./EpicBar";
import RefChip from "./RefChip";
import { cn } from "@/lib/utils";
import Loading, { ReadFailed } from "./Loading";
import { PersonAvatar } from "./PersonAvatar";
import { useYou } from "./you-context";
import OwnerLine from "./OwnerLine";
import RefText from "./RefText";

/**
 * Whether a host's read of the session's row has answered, and why its first
 * read failed while it has none (AFK-4652), as a host hands `SessionHeader`
 * `loaded` and `failure`.
 */
export type RowRead = { loaded: boolean; failure: string | null };

/**
 * What the pane reads of a session's stream: its rows as of the last event
 * that was not a streamed delta, and the figures Vitals and Here now show.
 */
export type DetailsLive = Pick<
  LiveSessionView,
  "items" | "itemsVersion" | "loading" | "here" | "model" | "startedOn" | "models" | "usage" | "status" | "engine" | "failure" | "heard"
>;

/**
 * The pane's view of a stream, a new object only where something it shows
 * moved (AFK-14902): a frame that only grows a row renders no Details.
 */
export function useDetailsLive(live: LiveSessionView): DetailsLive {
  const { items, itemsVersion, loading, here, model, startedOn, models, usage, status, engine, failure, heard } = live;
  return useMemo(
    () => ({ items, itemsVersion, loading, here, model, startedOn, models, usage, status, engine, failure, heard }),
    // `itemsVersion`, not `items`: no delta touches what the pane scans (AFK-730).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [itemsVersion, loading, here, model, startedOn, models, usage, status, engine, failure, heard],
  );
}

/** A prompt longer than this is clamped behind Show all. */
const PROMPT_CLAMP_CHARS = 280;

/**
 * An exploration's details pane (AFK-231, drawn by AFK-218): what the selected
 * exploration is and what it has made, in a column beside its chat.
 *
 * The sections run in the canvas's order — Vitals, Prompt, Agenda, Designs,
 * Yield, Documents, Trust it changed — and are always open. A section with
 * nothing in it is not drawn, except Yield, which says so.
 *
 * **Two sources, kept apart.** Vitals, Prompt, Agenda and the claude.ai half of
 * Designs are folds of the transcript, handed down as the same
 * `LiveSessionView` the chat renders, so one session has one stream. Yield,
 * Documents, Trust and afk's own designs (AFK-846) are the store's, from
 * `/api/sessions/[id]/details`, read on the app's poll — a filed todo's state
 * is moved by other sessions, which this transcript never sees — and again
 * the moment a platform tool call lands here, so its own filing is instant.
 */
function ExplorationDetailsPane({
  sessionId,
  row,
  rowRead,
  statusWord,
  live,
  todoRef,
  onClose,
  onOpenOwnDoc,
}: {
  sessionId: string;
  /** The list's row, once the list has it: a session just started has none yet. */
  row: Exploration | null;
  /** Whether the host's read of the row has answered: until it has, the status is unknown (AFK-8506). */
  rowRead: RowRead;
  statusWord: string;
  live: DetailsLive;
  /** A Do's todo: its ref heads the pane as the link to it (AFK-9314). */
  todoRef?: string;
  onClose: () => void;
  /** Open one of this exploration's own documents in the transcript's place. */
  onOpenOwnDoc: (docId: string) => void;
}) {
  const { data, failure, refresh } = useDetail<ExplorationDetails>(`/api/sessions/${sessionId}/details`);
  // The rows as of the last event that was not a streamed delta (AFK-730).
  // Every scan below reads prompts, tool calls and their results, none of
  // which a delta touches, so none of them runs again on a streaming frame.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const items = useMemo(() => live.items, [live.itemsVersion]);
  const platformCalls = useMemo(() => settledPlatformCalls(items), [items]);
  // The count the last read already covers: the mount's own read covers the
  // replay, so only a call that lands afterwards asks again.
  const seenCalls = useRef<number | null>(null);
  useEffect(() => {
    if (seenCalls.current === null || live.loading) {
      seenCalls.current = platformCalls;
      return;
    }
    if (platformCalls === seenCalls.current) return;
    seenCalls.current = platformCalls;
    void refresh();
  }, [platformCalls, live.loading, refresh]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-card">
      <div className="flex shrink-0 items-center gap-2 border-b border-border py-1.5 pl-3.5 pr-2">
        <span className="flex-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          Details
        </span>
        <Button variant="ghost" size="icon-xs" aria-label="Close details" title="Close details" onClick={onClose}>
          <PanelRightClose />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Vitals
          row={row}
          rowRead={rowRead}
          statusWord={statusWord}
          live={live}
          todoRef={todoRef}
          items={items}
          spend={data === null ? (failure === null ? "loading" : "failed") : (data.spend ?? null)}
          asks={data?.asks ?? null}
        />
        <HereNowSection here={live.here} />
        <Prompt row={row} items={items} />
        <AgendaSection items={items} />
        <DesignsSection items={items} details={data} />
        <YieldSection details={data} failure={failure} />
        <DocumentsSection details={data} onOpenOwnDoc={onOpenOwnDoc} />
      </div>
    </div>
  );
}

/** Memoised (AFK-14902): its host renders on every stream frame, and the pane only where what it shows moved. */
export default memo(ExplorationDetailsPane);

/**
 * How many platform tool calls have come back — the pane's cue that the store
 * may have moved. Any `harness` or `docs` call counts: a list of the ones that
 * write would be one more thing to keep in step with the tools, and a spare
 * read of one small route costs nothing.
 */
function settledPlatformCalls(items: Item[]): number {
  let n = 0;
  for (const item of items) {
    if (
      item.kind === "tool" &&
      item.result !== undefined &&
      (item.name.startsWith("mcp__harness__") || item.name.startsWith("mcp__docs__"))
    ) {
      n += 1;
    }
  }
  return n;
}

function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2 border-b border-border p-3.5">
      <div className="flex items-baseline gap-2">
        <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {title}
        </h3>
        {aside && <span className="ml-auto text-xs text-muted-foreground">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

/* ---------- Here now ---------- */

/**
 * Who has this session open now (AFK-1038), each with a green dot and the
 * role they hold here, you among them. Viewers too, so nobody speaks without
 * knowing who is reading. Not drawn until the stream has said.
 */
function HereNowSection({ here }: { here: HereView[] }) {
  const you = useYou();
  if (here.length === 0) return null;
  return (
    <Section title={`Here now · ${here.length}`}>
      <ul className="flex flex-col gap-1.5">
        {here.map((p) => (
          <li key={p.id} className="flex min-w-0 items-center gap-2">
            <PersonAvatar name={p.name} id={p.id} size="md" here />
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-sm">
                {p.name}
                {p.id === you?.id ? " (you)" : ""}
              </span>
              {p.role && <span className="text-2xs text-muted-foreground">{p.role}</span>}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/* ---------- Vitals ---------- */

function Vitals({
  row,
  rowRead,
  statusWord,
  live,
  todoRef,
  items,
  spend,
  asks,
}: {
  row: Exploration | null;
  rowRead: RowRead;
  statusWord: string;
  live: DetailsLive;
  todoRef?: string;
  /** `live.items` as the scans read them — see the pane. */
  items: Item[];
  /**
   * What it has cost, from the store's half — null with nothing recorded;
   * `loading` until that read answers and `failed` where its first read did
   * (AFK-8506), which Yield's place says.
   */
  spend: SpendFigure | null | "loading" | "failed";
  /** What its cell was asked to give it, where it places by Kubernetes (AFK-2625). */
  asks: CellSized | null;
}) {
  const reported = live.model ?? live.startedOn;
  // The row that names the model, not the alias pointing at it: "default"
  // resolves to a real model too, and "Default (recommended)" says nothing.
  const option = reported
    ? (live.models.find((m) => m.value === reported) ??
      live.models.find((m) => m.resolvedModel === reported && m.value !== "default"))
    : undefined;
  const model = option?.displayName ?? reported;
  // The reader's own (AFK-1038): a row from before people were named was a
  // Mac's one person's, so it is yours on a Mac and nobody's on a hub.
  const you = useYou();
  const turns = useMemo(
    () => items.filter((i) => i.kind === "user" && (i.person ? i.person.id === you?.id : !you?.signOut)).length,
    [items, you],
  );
  const toolCalls = useMemo(() => items.filter((i) => i.kind === "tool").length, [items]);
  const { totalTokens, contextWindow } = live.usage;
  const context =
    contextWindow > 0 ? Math.min(100, Math.round((totalTokens / contextWindow) * 100)) : null;
  return (
    <section className="flex flex-col gap-2.5 border-b border-border p-3.5">
      {/* A Do's todo leads as the link to it at every width (AFK-9314),
          the way there where the page header's chip has given way; its 44pt
          box below `lg` keeps clear of the Model row by the margin. */}
      <div className={cn("flex min-w-0 items-center gap-2 text-sm", todoRef && "max-lg:my-1")}>
        {todoRef ? (
          <RefChip refId={todoRef} href={`/todos/${encodeURIComponent(todoRef)}`} />
        ) : (
          row?.ref && <RefChip refId={row.ref} />
        )}
        {/* No status, dot or word, until the host's read answers: the stream's default would read "starting" for any session (AFK-8506). */}
        {rowRead.loaded ? (
          <>
            <SessionStatusDot status={row?.status ?? live.status} rest={row?.rest} asks={row?.asks ?? 0} />
            <span>{statusWord}</span>
          </>
        ) : (
          <Loading inline failure={rowRead.failure} name="This session's status" />
        )}
        {row && (
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">
            {relativeTime(row.lastActivityAt)}
          </span>
        )}
      </div>
      <dl className="grid grid-cols-[5.25rem_1fr] gap-y-1.5 text-xs">
        {model && (
          <>
            <dt className="text-muted-foreground">Model</dt>
            <dd className="min-w-0 truncate">{model}</dd>
          </>
        )}
        {/* What it ran on, once its first turn says (AFK-6741). */}
        {live.engine && (
          <>
            <dt className="text-muted-foreground">Ran on</dt>
            <dd className="min-w-0 truncate">{live.engine === "kiro" ? "Kiro" : "Claude Code"}</dd>
          </>
        )}
        {row && (
          <>
            {/* Who owns it (AFK-1040): its questions go to them, and anyone
                who steers at its scope assigns it (AFK-13841). */}
            <dt className="text-muted-foreground">Owner</dt>
            <dd className="min-w-0">
              <OwnerLine
                owner={row.owner}
                scope={
                  row.scope ??
                  (row.altitude === "client" ? { kind: "client", id: row.attachId } : { kind: "product", id: row.attachId })
                }
                endpoint={`/api/sessions/${encodeURIComponent(row.id)}/owner`}
              />
            </dd>
          </>
        )}
        {row && (
          <>
            <dt className="text-muted-foreground">Started</dt>
            <dd>
              {startedAt(row.createdAt)} ·{" "}
              {formatDistanceStrict(new Date(row.lastActivityAt), new Date(row.createdAt))}
            </dd>
          </>
        )}
        {row?.wokenBy && (
          <>
            {/* The last question, loose end or review that woke it
                (AFK-1593), never a peer's message: who, and when. */}
            <dt className="text-muted-foreground">Woken by</dt>
            <dd className="min-w-0 truncate">
              <RefText text={wokenByWords(row.wokenBy)} />, at {wokenAt(row.wokenBy.at)}
            </dd>
          </>
        )}
        {/* Counted from the stream's first frame (`heard`, not `!loading`, which a hidden page reaches with nothing read: AFK-9115); while a failed first open stands the transcript says why, and no count can be given (AFK-8506). */}
        {live.failure === null && (
          <>
            <dt className="text-muted-foreground">Turns</dt>
            <dd>
              {!live.heard ? (
                <Loading inline />
              ) : (
                <>
                  {turns} yours · {toolCalls} tool {toolCalls === 1 ? "call" : "calls"}
                </>
              )}
            </dd>
          </>
        )}
        {spend === "loading" && (
          <>
            <dt className="text-muted-foreground">Spend</dt>
            <dd>
              <Loading inline />
            </dd>
          </>
        )}
        {spend && spend !== "loading" && spend !== "failed" && (
          <>
            <dt className="text-muted-foreground">Spend</dt>
            <dd>
              <span className="font-mono">{formatUsd(spend.costUsd)}</span>
              {spendRest(spend, { sessions: false }) && (
                <span className="text-muted-foreground"> · {spendRest(spend, { sessions: false })}</span>
              )}
            </dd>
          </>
        )}
        {asks && (
          <>
            <dt className="text-muted-foreground">Asks</dt>
            <dd className="min-w-0">{asksWords(asks)}</dd>
          </>
        )}
        {context !== null && (
          <>
            <dt className="text-muted-foreground">Context</dt>
            <dd className="flex items-center gap-2">
              <span
                role="meter"
                aria-label="Context used"
                aria-valuenow={context}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
              >
                <span className="block h-full bg-info" style={{ width: `${context}%` }} />
              </span>
              <span className="text-muted-foreground">{context}%</span>
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

function startedAt(iso: string): string {
  const d = new Date(iso);
  return isToday(d) ? `Today ${format(d, "HH:mm")}` : format(d, "d MMM HH:mm");
}

/** When it was woken: the time today, the day and time before. */
function wokenAt(iso: string): string {
  const d = new Date(iso);
  return isToday(d) ? format(d, "HH:mm") : format(d, "d MMM HH:mm");
}

/* ---------- Prompt ---------- */

function Prompt({ row, items }: { row: Exploration | null; items: Item[] }) {
  const [all, setAll] = useState(false);
  // An exploration a still's redirect started opens with afk's prompt (AFK-7380).
  const first = items.find((i): i is Extract<Item, { kind: "user" | "prompt" }> => i.kind === "user" || i.kind === "prompt");
  const prompt = first?.text ?? row?.prompt ?? null;
  if (!prompt) return null;
  const long = prompt.length > PROMPT_CLAMP_CHARS || prompt.split("\n").length > 6;
  return (
    <Section title="Prompt">
      <p
        className={`whitespace-pre-wrap wrap-anywhere text-sm ${long && !all ? "line-clamp-6" : ""}`}
      >
        {prompt}
      </p>
      {long && (
        <Button
          variant="link"
          size="xs"
          className="self-start px-0 text-muted-foreground"
          onClick={() => setAll((a) => !a)}
        >
          {all ? "Show less" : "Show all"}
        </Button>
      )}
    </Section>
  );
}

/* ---------- Agenda ---------- */

function AgendaSection({ items }: { items: Item[] }) {
  const agenda = useMemo(() => agendaFrom(items), [items]);
  if (!agenda) return null;
  return (
    <Section title="Agenda" aside={agendaCount(agenda)}>
      <ul className="flex flex-col gap-1.5 text-sm">
        {agenda.decisions.map((d, i) => {
          const settled = Boolean(d.answer);
          const current = i === agenda.current;
          return (
            <li
              key={`${i}-${d.decision}`}
              className={`flex gap-2 ${current ? "" : "text-muted-foreground"}`}
            >
              <span aria-hidden className={settled ? "text-success" : current ? "text-primary" : ""}>
                {settled ? "✓" : current ? "●" : "○"}
              </span>
              <span className={`min-w-0 wrap-anywhere ${settled ? "line-through" : ""}`}>
                {d.decision}
              </span>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/* ---------- Designs ---------- */

/**
 * The designs the exploration drew (AFK-846), from the store: its drafts and
 * those since moved to the work it filed, each with its still and version,
 * opening afk's design page. A session from before designs were hosted in
 * afk published claude.ai pages instead; that transcript fold (AFK-232) is
 * kept beneath them, under "On claude.ai", as links out.
 */
function DesignsSection({ items, details }: { items: Item[]; details: ExplorationDetails | null }) {
  const older = useMemo(() => designsFrom(items), [items]);
  const stored = details?.designs ?? [];
  const hidden = details?.hidden?.designs ?? 0;
  if (stored.length === 0 && older.length === 0 && hidden === 0) return null;
  return (
    <Section title="Designs" aside={stored.length + older.length + hidden}>
      {stored.map((d) => (
        <DesignRow key={d.id} card={d} kept={d.kept} />
      ))}
      <HiddenNote n={hidden} noun={["design", "designs"]} />
      {older.length > 0 && (
        <>
          <p className="pt-1 text-2xs uppercase tracking-wide text-muted-foreground">On claude.ai</p>
          {older.map((d) => (
            <a
              key={d.url}
              href={d.url}
              target="_blank"
              rel="noreferrer"
              title={d.url}
              className="flex flex-col gap-0.5 rounded-lg border border-border bg-secondary px-2.5 py-2 hover:border-primary"
            >
              <span className="flex min-w-0 items-center gap-1 text-sm">
                <span className="truncate">{d.title}</span>
                <ExternalLink aria-hidden className="size-3 shrink-0 text-muted-foreground" />
              </span>
              <span className="text-2xs text-muted-foreground">
                {d.kind} · {d.publishes} {d.publishes === 1 ? "publish" : "publishes"}
                {d.lastPublishedAt && <> · {relativeTime(d.lastPublishedAt)}</>}
              </span>
            </a>
          ))}
        </>
      )}
    </Section>
  );
}

/* ---------- Yield ---------- */

/** "1 of 4 done · 1 in flight" — what the filed todos have come to. */
export function yieldLine(todos: ExplorationYield[]): string | null {
  if (todos.length === 0) return null;
  const done = todos.filter((r) => r.todo.state === "closed").length;
  const inFlight = todos.filter((r) => r.todo.state === "open" && r.live).length;
  return `${done} of ${todos.length} done${inFlight > 0 ? ` · ${inFlight} in flight` : ""}`;
}

/** One epic's block (AFK-1592): the group, and the todos it filed there, split open and closed. */
export interface YieldBlock {
  group: YieldEpicGroup;
  open: ExplorationYield[];
  closed: ExplorationYield[];
}

/**
 * The yield laid out by epic (AFK-1592): a block per epic the read sends, in
 * its order, each with the filed todos it holds, and the todos in no block
 * last. A block's refs resolve against `todos`, so a todo cut from the reader
 * is gone from its block too.
 */
export function yieldBlocks(
  details: Pick<ExplorationDetails, "todos" | "groups">,
): { blocks: YieldBlock[]; loose: ExplorationYield[] } {
  const byRef = new Map(details.todos.map((r) => [r.todo.ref, r]));
  const placed = new Set<string>();
  const blocks = (details.groups ?? []).map((group) => {
    const rows = group.filed.flatMap((ref) => byRef.get(ref) ?? []);
    for (const r of rows) placed.add(r.todo.ref);
    return {
      group,
      open: rows.filter((r) => r.todo.state === "open"),
      closed: rows.filter((r) => r.todo.state === "closed"),
    };
  });
  return { blocks, loose: details.todos.filter((r) => !placed.has(r.todo.ref)) };
}

/** "22 of 24 done · 2 open" — the whole epic, whoever filed it; null with no members yet. */
export function epicBlockLine(p: EpicProgress): string | null {
  if (p.members === 0) return null;
  return `${p.done} of ${p.members} done${p.open > 0 ? ` · ${p.open} open` : ""}`;
}

/** "filed here: 11 of 12 done" — this exploration's own share of the epic; null where it filed none. */
export function filedHereLine(block: Pick<YieldBlock, "open" | "closed">): string | null {
  const n = block.open.length + block.closed.length;
  return n === 0 ? null : `filed here: ${block.closed.length} of ${n} done`;
}

function YieldSection({ details, failure }: { details: ExplorationDetails | null; failure: string | null }) {
  // Where the store's first read failed, Yield's place says so, since Spend, Documents and afk's designs come with it (AFK-8506).
  if (!details && failure !== null) {
    return (
      <section className="border-b border-border p-3.5">
        <ReadFailed failure={failure} name="What this session made" />
      </section>
    );
  }
  if (!details) return null;
  const { created, todos } = details;
  const { blocks, loose } = yieldBlocks(details);
  const hidden = (details.hidden?.created ?? 0) + (details.hidden?.epics ?? 0) + (details.hidden?.todos ?? 0);
  const empty = created.length === 0 && blocks.length === 0 && todos.length === 0 && hidden === 0;
  return (
    <Section title="Yield" aside={yieldLine(todos)}>
      {empty ? (
        <p className="text-sm text-muted-foreground">Nothing yet.</p>
      ) : (
        <>
          {created.map((p) => (
            <Link
              key={p.id}
              href={`/products/${encodeURIComponent(p.id)}`}
              className="flex items-center gap-2 rounded-lg border border-border bg-secondary px-2.5 py-2 text-sm hover:border-primary"
            >
              <span className="text-2xs text-muted-foreground">product</span>
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
            </Link>
          ))}
          {blocks.map((block) => (
            <EpicBlock key={block.group.epic.ref} block={block} />
          ))}
          <HiddenNote n={hidden} />
          {loose.length > 0 && (
            <>
              {blocks.length > 0 && <p className="pt-1 text-xs text-muted-foreground">Not in an epic</p>}
              <YieldTodos rows={loose} />
            </>
          )}
          {(todos.length > 0 || blocks.length > 0) && (
            <div className="flex gap-3 text-2xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <StateDot state="done" />
                done
              </span>
              <span className="flex items-center gap-1.5">
                <StateDot state="flight" />
                in flight
              </span>
              <span className="flex items-center gap-1.5">
                <StateDot state="open" />
                open
              </span>
            </div>
          )}
        </>
      )}
    </Section>
  );
}

function YieldTodos({ rows }: { rows: ExplorationYield[] }) {
  return (
    <ul className="flex flex-col">
      {rows.map((row) => (
        <li key={row.todo.id} className="border-b border-border/50 last:border-b-0">
          <YieldTodo row={row} />
        </li>
      ))}
    </ul>
  );
}

/**
 * One epic in the yield (AFK-1592): its pill, title and ref, opening the
 * epic; a bar of the whole epic in the legend's colours; how far the epic
 * and this exploration's share of it have come; then the open todos it filed
 * there, and its closed ones folded behind `N done`.
 */
function EpicBlock({ block }: { block: YieldBlock }) {
  const [unfolded, setUnfolded] = useState(false);
  const { epic, progress } = block.group;
  const line = epicBlockLine(progress);
  const filed = filedHereLine(block);
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-secondary px-2.5 py-2">
      <Link href={epic.href} className="flex min-w-0 items-center gap-2 text-sm hover:text-primary">
        <EpicPill refId={epic.ref} label={epic.label} colour={epic.colour} title={epic.title} />
        <span className="min-w-0 flex-1 truncate">{epic.title}</span>
        {epic.label && <RefChip refId={epic.ref} icon={false} />}
      </Link>
      {progress.members > 0 && <EpicBar progress={progress} />}
      {(line || filed) && (
        <div className="flex flex-wrap gap-x-2 text-2xs text-muted-foreground">
          {line && <span>{line}</span>}
          {filed && <span className="ml-auto">{filed}</span>}
        </div>
      )}
      {block.open.length > 0 && <YieldTodos rows={block.open} />}
      {block.closed.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={unfolded}
            onClick={() => setUnfolded((u) => !u)}
            className="flex items-center gap-1 self-start py-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <ChevronRight aria-hidden className={`size-3 transition-transform ${unfolded ? "rotate-90" : ""}`} />
            {block.closed.length} done
          </button>
          {unfolded && <YieldTodos rows={block.closed} />}
        </>
      )}
    </div>
  );
}

type YieldState = "done" | "wont" | "flight" | "open";

function yieldState(row: ExplorationYield): YieldState {
  if (row.todo.state === "closed") return row.todo.outcome === "wont_do" ? "wont" : "done";
  return row.live ? "flight" : "open";
}

const STATE_WORD: Record<YieldState, string> = {
  done: "done",
  wont: "won't do",
  flight: "in flight",
  open: "open",
};

function StateDot({ state }: { state: YieldState }) {
  const fill =
    state === "done"
      ? "bg-success"
      : state === "flight"
        ? "bg-primary"
        : state === "wont"
          ? "bg-muted-foreground"
          : "border-[1.5px] border-muted-foreground";
  return <span aria-hidden className={`size-2 shrink-0 rounded-full ${fill}`} />;
}

function YieldTodo({ row }: { row: ExplorationYield }) {
  const state = yieldState(row);
  const closed = state === "done" || state === "wont";
  const body = (
    <>
      <StateDot state={state} />
      <span
        className={`min-w-0 flex-1 truncate ${closed ? "text-muted-foreground line-through" : ""}`}
      >
        {row.todo.title}
      </span>
      <RefChip refId={row.todo.ref} />
    </>
  );
  const title = `${row.todo.ref} · ${STATE_WORD[state]} · ${row.todo.title}`;
  const className = "flex items-center gap-2 px-0.5 py-1.5 text-sm";
  return row.href ? (
    <Link href={row.href} title={title} className={`${className} hover:text-primary`}>
      {body}
    </Link>
  ) : (
    <div title={title} className={className}>
      {body}
    </div>
  );
}

/* ---------- Documents ---------- */

/** "", " twice", " 3 times" — how a verb says a count, once being the verb alone. */
function times(n: number): string {
  return n === 1 ? "" : n === 2 ? " twice" : ` ${n} times`;
}

/** "written, edited twice" — what one session did to one document. */
export function docVerb(touch: Pick<DocTouch, "written" | "edits" | "moves">): string {
  const parts: string[] = [];
  if (touch.written) parts.push("written");
  if (touch.edits > 0) parts.push(`edited${times(touch.edits)}`);
  if (touch.moves > 0) parts.push(`moved${times(touch.moves)}`);
  return parts.join(", ");
}

/**
 * "1 draft · 1 plan · 1 record · 2 written · 1 edited" — each document counted
 * once: what this session keeps of its own by which kind it is (AFK-234,
 * AFK-1318, AFK-100),
 * and the rest by the most a session did to each, writing outranking editing
 * and editing outranking moving.
 */
export function documentsLine(
  touches: (Pick<DocTouch, "written" | "edits" | "moves"> & { where?: DocWhere })[],
): string | null {
  if (touches.length === 0) return null;
  const drafts = touches.filter((t) => t.where && ownKind(t.where) === "draft").length;
  const plans = touches.filter((t) => t.where && ownKind(t.where) === "plan").length;
  const records = touches.filter((t) => t.where && ownKind(t.where) === "record").length;
  const rest = touches.filter((t) => !(t.where && isOwn(t.where)));
  const written = rest.filter((t) => t.written).length;
  const edited = rest.filter((t) => !t.written && t.edits > 0).length;
  const moved = rest.length - written - edited;
  return [
    drafts > 0 && `${drafts} ${drafts === 1 ? "draft" : "drafts"}`,
    plans > 0 && `${plans} ${plans === 1 ? "plan" : "plans"}`,
    records > 0 && `${records} ${records === 1 ? "record" : "records"}`,
    written > 0 && `${written} written`,
    edited > 0 && `${edited} edited`,
    moved > 0 && `${moved} moved`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function Where({ where }: { where: DocWhere }) {
  switch (where.kind) {
    case "todo":
      return (
        <>
          <span>on {where.kind}</span>
          {where.ref && <RefChip refId={where.ref} />}
        </>
      );
    case "product":
    case "client":
      return (
        <span className="min-w-0 truncate">
          {where.kind} {where.name}
        </span>
      );
    case "session":
      return <span>on {where.own ? "this" : "an"} exploration</span>;
  }
}

/** A document this session keeps, any kind. */
function isOwn(where: DocWhere): boolean {
  return where.kind === "session" && where.own;
}

/** Which of its own a document is (AFK-1318): a draft, its plan, or a record; null where it isn't its own. */
function ownKind(where: DocWhere): "draft" | "plan" | "record" | null {
  if (where.kind !== "session" || !where.own) return null;
  return where.record ? "record" : where.plan ? "plan" : "draft";
}

/**
 * What this session wrote, edited or moved, wherever each document now lives
 * (AFK-233) — provenance the store records at the doc tools, so a document
 * written into a product's tree is as findable here as one on an epic.
 *
 * What it keeps of its own leads (AFK-234, AFK-100) and opens in the
 * transcript's place rather than by navigating: the link is kept for a new
 * tab, and a plain click only names the document in `?doc=`. A draft reads
 * *draft · on this exploration* in peach, because it is unfinished and the
 * colour is the ask; a plan reads *plan* and a record *record* in the muted
 * text the rest of the line is in (AFK-1318), because what its todos are
 * worked from and a finished account of the pass want naming, not chasing.
 */
function DocumentsSection({
  details,
  onOpenOwnDoc,
}: {
  details: ExplorationDetails | null;
  onOpenOwnDoc: (docId: string) => void;
}) {
  const hidden = details?.hidden?.documents ?? 0;
  if (!details || (details.documents.length === 0 && hidden === 0)) return null;
  return (
    <Section title="Documents" aside={documentsLine(details.documents)}>
      <HiddenNote n={hidden} noun={["document", "documents"]} />
      {details.documents.map((touch) => {
        const own = isOwn(touch.where);
        const kind = ownKind(touch.where);
        const body = (
          <>
            <span className="text-sm">{touch.doc.title}</span>
            <span className="flex min-w-0 items-center gap-x-1.5 text-2xs text-muted-foreground">
              {own ? (
                <span className={`shrink-0 font-medium ${kind === "draft" ? "text-warning" : ""}`}>
                  {kind}
                </span>
              ) : (
                <span className="shrink-0">{docVerb(touch)}</span>
              )}
              <span aria-hidden>·</span>
              <Where where={touch.where} />
            </span>
          </>
        );
        const className = "flex flex-col gap-0.5 py-1";
        return touch.href ? (
          <Link
            key={touch.doc.id}
            href={touch.href}
            className={`${className} hover:text-primary`}
            onClick={
              own
                ? (e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    onOpenOwnDoc(touch.doc.id);
                  }
                : undefined
            }
          >
            {body}
          </Link>
        ) : (
          <div key={touch.doc.id} className={className}>
            {body}
          </div>
        );
      })}
    </Section>
  );
}

/** What it made or touched on products you can't see, as one count that names none of it (AFK-1131). */
function HiddenNote({ n, noun }: { n: number; noun?: [string, string] }) {
  if (n === 0) return null;
  return <p className="py-1 text-sm text-muted-foreground">{hiddenLine(n, noun)}</p>;
}
