"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cardPress, type CardPress } from "./card-press";
import { EFFORT_LEVELS } from "./domain/effort";
import type { SessionEvent } from "./domain/chrome-status";
import type { HereView, SessionReader } from "./domain/delivery-chains";
import type { EffortLevel } from "./domain/effort";
import type { SessionStatus } from "./domain/sessions";
import type { AttachmentUpload } from "./attachments";
import { Transcript, type Item, type SessionState, type SessionTail } from "./transcript";
import { useIdle } from "./idle-client";
import { checkBuild, checksBuild, useBehindBuild } from "./build-client";
import { failureLine } from "./client-data";
import type { GrillView } from "./grill";
import type { KiroCatalogueNote } from "./kiro-catalogue";
import type { Sender, Writer } from "./write-gate";

/**
 * The browser's half of the session protocol — the mirror of `LiveSession` in
 * `session-manager.ts`, which owns the same conversation on the server. That
 * class talks to the SDK; this hook talks to the six endpoints under
 * `/api/sessions/[id]` that expose it, and hands a view the conversation as
 * state.
 *
 * Everything about the wire lives here. A host component renders what this
 * returns and owns nothing but its own widgets — the composer's text, the
 * scroll position, which card has focus.
 *
 * Writes go through its caller's `Writer` (`useWriter`, AFK-2771), at the
 * session's own scope as the stream's reader frame names it, so each is sent,
 * and offered, only where the route manifest's need is met there. The reads do not: a transcript is an `EventSource`,
 * and the model read is a conditional one-shot, made again only until it
 * answers, rather than a poll, so neither fits `useDetail`. Each keeps a
 * failure of its own instead (AFK-8504): the stream opens again after a
 * failed reply, and says why while it has shown nothing.
 */

/** Subset of the SDK's ModelInfo the picker needs. */
export interface ModelOption {
  value: string;
  /** canonical wire id an alias resolves to, e.g. "sonnet" → "claude-sonnet-5" */
  resolvedModel?: string;
  displayName: string;
  description: string;
  /** absent or false — every model but Haiku reports it — hides the effort dial */
  supportsEffort?: boolean;
  /** which levels this model takes; absent means all five */
  supportedEffortLevels?: EffortLevel[];
}

/**
 * Which effort levels one model takes, weakest first — the browser's copy of
 * `effortLevelsFor` in `model-catalogue.ts`, reading the same catalogue rows
 * the picker was already given. Empty is what hides the dial.
 *
 * The two agree on the rule that matters, including the empty-catalogue
 * exemption: no catalogue means the CLI could not be asked, so a stored level
 * is still named rather than being made to look unset.
 */
export function effortLevelsOf(
  models: ModelOption[],
  model: string | null,
): EffortLevel[] {
  if (models.length === 0) return [...EFFORT_LEVELS];
  const info = models.find((m) => m.value === model || m.resolvedModel === model);
  if (!info?.supportsEffort) return [];
  const offered = info.supportedEffortLevels;
  if (!offered) return [...EFFORT_LEVELS];
  return EFFORT_LEVELS.filter((level) => offered.includes(level));
}

/**
 * Outcome of `send`. `revived` says the message woke a dead session — the
 * host's own view of the session list is a poll of the server, so it wants to
 * hear about it rather than wait one out.
 */
export interface SendResult {
  ok: boolean;
  error?: string;
  revived?: boolean;
}

/**
 * The model and context reads race `LiveSession.start`, whose Query does not
 * exist for the first moments of a session; on replay of a dead one, `init`
 * arrives just before `detached` does. Deferring a tick lets the cleanup
 * cancel the request in both cases rather than sticking an empty answer.
 */
const REPLAY_DEFER_MS = 300;

/**
 * How long a read that failed waits before it is made again (AFK-8504): the
 * transcript's stream once the browser has closed it for good, and the model
 * read. One second, doubling with each failure in a row, to half a minute.
 */
export const REOPEN_FIRST_MS = 1_000;
export const REOPEN_MAX_MS = 30_000;
const reopenAfter = (fails: number) => Math.min(REOPEN_MAX_MS, REOPEN_FIRST_MS * 2 ** fails);

export interface LiveSessionView {
  items: Item[];
  /**
   * A long session's newest rows, sent ahead of its transcript (AFK-15279):
   * what the panel draws until the first `state` frame brings `items`, and
   * empty from then on. Only for drawing: whatever reads the conversation
   * reads `items`, which hold nothing part-way.
   */
  tail?: readonly Item[];
  /**
   * `Transcript.version` as of `items`: it moves on every event but a
   * streamed delta. A scan over `items` that reads nothing a delta changes
   * keys on this rather than on `items`, which is new every frame a message
   * streams (AFK-730).
   */
  itemsVersion: number;
  status: SessionStatus;
  /** wire id reported by the transcript's init event, e.g. "claude-opus-5" */
  model: string | null;
  /** What the session ran on, from its init (AFK-6741): Kiro or Claude Code, null before an init. */
  engine: "claude" | "kiro" | null;
  /**
   * What the platform spawned the CLI with. `model` is the better answer
   * where there is one, but there is none until the session has had a turn.
   */
  startedOn: string | null;
  models: ModelOption[];
  /**
   * What the platform's catalogue says of a Kiro seat (AFK-8555), as an
   * ended session reads it from `/api/settings/models`: the picker's unset
   * words on a session that never said which engine it ran on (AFK-8599).
   * Null on Claude Code's catalogue, or before that read.
   */
  kiro: KiroCatalogueNote | null;
  /** the picker's value — an entry in `models`, which `model` may be an alias of */
  selectedModel: string | null;
  /**
   * How hard this conversation is trying, or null for the CLI's own default.
   * Unlike the model there is no init message to reconcile against: the
   * platform's record, moved by `effort_changed`, is the whole of it.
   */
  effort: EffortLevel | null;
  /** percent of context left before auto-compact, once a turn has finished */
  contextRemaining: number | null;
  /**
   * Where a compaction is (AFK-480): `asked` from the press until the
   * session reports it (AFK-5923); `queued` behind the turn in front of
   * it, `running` while the CLI reports it, null otherwise. The pie reads it
   * to stop taking presses, and the working row to say so.
   */
  compaction: "asked" | "queued" | "running" | null;
  /**
   * The raw counts behind `contextRemaining` — `Transcript.usage` — for the
   * details pane's context bar (AFK-231). Zeros until the first turn reports.
   */
  usage: Transcript["usage"];
  /** Secrets this session's history gave up (AFK-994): the placeholders in it. */
  redactions: number;
  /**
   * Who has this session open now (AFK-1038), each with their role at its
   * scope: the stream's `here` frames. Empty until the first arrives.
   */
  here: HereView[];
  /**
   * What you may do in this session (AFK-1039), as its stream says once it
   * opens: whether you steer it, your role at its scope and that scope's
   * name. A Viewer's message box is a line saying why instead. Null until
   * the stream says.
   */
  reader?: SessionReader | null;
  /**
   * The conversation itself is still on its way — the stream's `state` frame
   * has not landed. Distinct from `busy`, which is the session working; this
   * is the browser catching up with it.
   */
  loading: boolean;
  /**
   * Whether the stream's first `state` frame has come (AFK-9115). Distinct
   * from `!loading`, which also holds with nothing read for a page opened
   * hidden or behind the build, and once a first open fails: until this,
   * `status` is only the default, so nothing reads it as the session's.
   */
  heard: boolean;
  /**
   * Why the stream couldn't be opened, in `failureLine`'s words, while no
   * `state` frame has come (AFK-8504). The stream opens again by itself, and
   * the first frame clears it; a failure after one says nothing, since the
   * reopen mends it.
   */
  failure: string | null;
  /**
   * Whether the server has said what the effort dial is on: false until a
   * model read answers or the transcript replays a change, so a failed read
   * claims no Auto (AFK-8504).
   */
  effortKnown: boolean;
  /** the server no longer has a live process for this conversation */
  detached: boolean;
  /** detached, but a recorded CLI session id means sending can resume it */
  resumable: boolean;
  /**
   * Why an exploration can't be resumed (AFK-2460): its newest turn is older
   * than Claude Code keeps a conversation, or Claude Code lost it. Null for
   * anything else, which says only "transcript only".
   */
  unresumable: "too_old" | "lost" | null;
  /** live and working right now */
  busy: boolean;
  /** live: still attached, and not finished or failed */
  live: boolean;
  /** busy or waiting on a human — either way, the turn is not over */
  active: boolean;
  /** the one unresolved human-facing permission request, if any */
  pendingPermission: Extract<Item, { kind: "permission" }> | null;
  /**
   * The session's question queue (AFK-111), or null when there is nothing to
   * answer. State the session owns and every viewer renders, so a grill
   * picked up on another device is on the question you left it on.
   */
  grill: GrillView | null;
  send: (text: string, attachments?: AttachmentUpload[]) => Promise<SendResult>;
  /** Start again a conversation a restart took before its first turn, with the message that opened it (AFK-5904). */
  startAgain: () => Promise<SendResult>;
  interrupt: () => void;
  compact: () => void;
  /** Stop was pressed and the session hasn't reported stopping yet (AFK-5923). */
  stopping: boolean;
  /**
   * What became of a Stop or Compact press the session didn't take, for the
   * composer's line: afk's failure words, or that afk took it and the session
   * hasn't reported back (AFK-5923); or why a model or effort pick failed
   * (AFK-10827). Null once the session reports.
   */
  pressLine: string | null;
  changeModel: (value: string) => Promise<void>;
  /** Turn the dial on this conversation; null hands it back to the CLI. */
  changeEffort: (value: EffortLevel | null) => Promise<void>;
  /**
   * Answer the card, saying what became of the press (`CardPress`). `gone`
   * means the server no longer held it (AFK-703): the card has been taken
   * down here, and the caller says so.
   */
  resolvePermission: (
    requestId: string,
    allow: boolean,
    message?: string,
    updatedInput?: Record<string, unknown>,
  ) => Promise<CardPress>;
  /**
   * Answer the question on offer — the text names which, so a stale card
   * loses. False means it did not land: the session had moved on, or the
   * write failed, and either way the card must not stay locked on it.
   */
  /**
   * The press, and where it was refused (AFK-1040: not the owner), why.
   * `gone` where the question was no longer on offer (AFK-13834): it is taken
   * down, and the panel says so in afk's words.
   */
  answerQuestion: (question: string, labels: string[], otherText?: string) => Promise<{ ok: boolean; error?: string; gone?: true }>;
  /** Turn the questions down: the human is replying in their own words. `gone` as for an answer. */
  declineQuestions: () => Promise<{ gone: boolean }>;
  /**
   * Whether this reader may write to the session (AFK-2771): its message
   * route's need at the session's scope, the reader frame's once it has
   * come, the page's before.
   */
  steers: boolean;
}

type Press = "stop" | "compact";

/** How long a Stop or Compact afk took waits for the session to report it (AFK-5923). */
export const UNHEARD_MS = 15_000;

/** What the composer says when that wait runs out. */
export const UNHEARD: Record<Press, string> = {
  stop: "afk took Stop, but the session hasn't reported stopping yet. Pressing it again sends another.",
  compact: "afk took Compact, but the session hasn't reported compacting yet. Pressing it again sends another.",
};

/** Whether two lists hold the same row objects, in order: a row an event changed is a new one. */
export function sameRows(shown: readonly Item[], rows: readonly Item[]): boolean {
  return shown.length === rows.length && shown.every((row, i) => row === rows[i]);
}

/** Whether two readings of the context's use say the same. */
function sameUsage(a: Transcript["usage"], b: Transcript["usage"]): boolean {
  return a.totalTokens === b.totalTokens && a.contextWindow === b.contextWindow && a.maxOutputTokens === b.maxOutputTokens;
}

/**
 * Whether this document is actually on screen. The transcript stream is
 * gated on it, which is what makes an open stream mean "someone is looking
 * at this session" — the signal `notifySessionBlocked` uses to decide
 * whether a blocked session is worth pushing to your phone.
 */
function useVisible(): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState === "visible");
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  return visible;
}

/** The statuses of a session at work. */
const WORKING: ReadonlySet<SessionStatus> = new Set(["running", "starting", "compacting"]);

/** Where a live session's compaction is: `LiveSessionView.compaction`. */
function compactionOf(status: SessionStatus, queued: boolean, asked: boolean): LiveSessionView["compaction"] {
  if (status === "compacting") return "running";
  if (queued) return "queued";
  return asked ? "asked" : null;
}

const NO_ROWS: readonly Item[] = [];

/** Hand `take` each `name` frame's data as it parses, and pass over one that doesn't. */
function onFrame<T>(es: EventSource, name: string, take: (data: T) => void): void {
  es.addEventListener(name, (e) => {
    try {
      take(JSON.parse((e as MessageEvent).data) as T);
    } catch {}
  });
}

export function useLiveSession(sessionId: string, writer: Writer): LiveSessionView {
  const [items, setItems] = useState<Item[]>([]);
  const [tail, setTail] = useState(NO_ROWS);
  const [itemsVersion, setItemsVersion] = useState(0);
  const [status, setStatus] = useState<SessionStatus>("starting");
  const [model, setModel] = useState<string | null>(null);
  const [engine, setEngine] = useState<"claude" | "kiro" | null>(null);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [kiro, setKiro] = useState<KiroCatalogueNote | null>(null);
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<EffortLevel | null>(null);
  /**
   * Whether the server has told us what the dial is on. `effort` alone cannot
   * say: null is a value the dial genuinely holds (Auto), so without this the
   * seed below could not tell "not asked yet" from "asked, and it is Auto".
   */
  const [effortKnown, setEffortKnown] = useState(false);
  /** What the platform spawned this CLI with — see the catalogue fetch. */
  const [startedOn, setStartedOn] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [heard, setHeard] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [detached, setDetached] = useState(false);
  const [resumable, setResumable] = useState(false);
  const [unresumable, setUnresumable] = useState<"too_old" | "lost" | null>(null);
  /**
   * Derived from the stream by the transcript, not fetched — see
   * `Transcript.usage`. Held as state only so a reduce triggers a render,
   * exactly as `model` and `grillState` are.
   */
  const [contextRemaining, setContextRemaining] = useState<number | null>(null);
  const [usage, setUsage] = useState<Transcript["usage"]>(() => ({ ...new Transcript().usage }));
  const [grillState, setGrillState] = useState<GrillView | null>(null);
  const [compactQueued, setCompactQueued] = useState(false);
  /** Secrets this session's history gave up (AFK-994), as the transcript counts them. */
  const [redactions, setRedactions] = useState(0);
  const [here, setHere] = useState<HereView[]>([]);
  const [reader, setReader] = useState<SessionReader | null>(null);
  // The session's own scope, from the stream's reader frame; the page's until it comes.
  const at = reader?.scope ?? null;
  const sender = useCallback((method: string, route: string): Sender | null => writer(method, `/api/sessions/${sessionId}/${route}`, at), [writer, sessionId, at]);
  const steers = sender("POST", "message") !== null;
  const visible = useVisible();
  // And whether anybody is using it (AFK-3107): an idle page's stream says
  // so, and is relayed live without counting as anyone watching. Its first
  // input reopens the stream unmarked, which is a look, as being shown is.
  const idle = useIdle();
  // A page behind the server's build holds its stream shut (AFK-2875).
  const behind = useBehindBuild() !== null;
  const transcriptRef = useRef(new Transcript());
  const lastSeqRef = useRef(0);
  /** Whether this page has opened the stream before: a reopen checks the build first. */
  const openedRef = useRef(false);
  /** Whether a `state` frame has come since the page mounted: only before one does a failure say why. */
  const heardRef = useRef(false);
  /** Opens of the stream that failed in a row, for `reopenAfter`. */
  const failsRef = useRef(0);
  /** The transcript and version `itemsVersion` last counted. */
  const seenRef = useRef({ transcript: transcriptRef.current, version: 0, n: 0 });

  useEffect(() => {
    // No stream while hidden: the view isn't rendering anything, and holding
    // the connection open would tell the server a human is watching when one
    // isn't. A detached session stays connected (AFK-758): the stream follows
    // it to whatever process a revive or an adoption brings, and says so.
    if (!visible || behind) {
      setLoading(false);
      return;
    }
    // Opened at the last seq seen rather than at the top, so a tab hidden for
    // ten seconds is told about the handful of events it missed rather than
    // handed the whole transcript back.
    const streamUrl = (asIdle: boolean) => `/api/sessions/${sessionId}/stream?from=${lastSeqRef.current}${asIdle ? "&idle=1" : ""}`;
    /**
     * The stream, kept open (AFK-8504). The browser reconnects by itself only
     * after a dropped connection: a reply that isn't a 200 event stream, such
     * as the door's 503 while the hub restarts or the route's own 404, closes
     * the EventSource for good. So a close opens it again, from the last seq,
     * after `reopenAfter`. An EventSource error carries no status or body,
     * so before the first `state` frame the same URL is fetched once, as an
     * idle page's so it counts as nobody looking, and dropped at its headers:
     * its reply gives `failureLine`'s words for the panel.
     */
    const open = (): (() => void) => {
      let gone = false;
      let retry: ReturnType<typeof setTimeout> | undefined;
      const reopen = () => {
        const wait = reopenAfter(failsRef.current);
        failsRef.current += 1;
        if (!heardRef.current) {
          const probe = new AbortController();
          void fetch(streamUrl(true), { signal: probe.signal })
            .then((res) => {
              if (!res.ok) return failureLine(res);
              probe.abort();
              return null;
            }, (e: unknown) => failureLine(e))
            .then((line) => {
              if (gone || heardRef.current || line === null) return;
              setFailure(line);
              setLoading(false);
            });
        }
        retry = setTimeout(() => {
          if (!gone) close = connect(reopen);
        }, wait);
      };
      let close = connect(reopen);
      return () => {
        gone = true;
        clearTimeout(retry);
        close();
      };
    };
    const connect = (onClosed: () => void): (() => void) => {
      const es = new EventSource(streamUrl(idle));

      /**
       * Hand React whatever the transcript now says. `effortMoved` is passed
       * rather than read off the value, because the value cannot say: null is
       * what the transcript holds both before anything has moved the dial and
       * after somebody has moved it back to Auto. A replay whose last change
       * was a return to Auto has to reach the picker, and reading
       * `transcript.effort !== null` silently dropped it.
       */
      const sync = (effortMoved: boolean) => {
        const t = transcriptRef.current;
        // A new array of the same rows: only a row an event changed is a new
        // object, so a memoised row with nothing new skips its render. None
        // where no row moved, as for a status alone (AFK-14902).
        setItems((shown) => (sameRows(shown, t.items) ? shown : t.items.slice()));
        // Moved when the transcript did, or when a fold replaced it outright.
        if (t !== seenRef.current.transcript || t.version !== seenRef.current.version) {
          seenRef.current = { transcript: t, version: t.version, n: seenRef.current.n + 1 };
          setItemsVersion(seenRef.current.n);
        }
        setModel(t.model);
        setEngine(t.engine);
        if (effortMoved) {
          setEffort(t.effort);
          setEffortKnown(true);
        }
        setGrillState(t.grill);
        setCompactQueued(t.compactQueued);
        setRedactions(t.redactions);
        setContextRemaining(t.contextRemaining);
        // A copy only where a figure moved: a new object every frame renders whatever reads it (AFK-14902).
        setUsage((u) => (sameUsage(u, t.usage) ? u : { ...t.usage }));
      };

      /**
       * Fold a run of events and render once, however many there were — one
       * event off the live stream, or the whole catch-up in the `state` frame.
       * A catch-up must cost one render rather than one per event, which is
       * half of what AFK-139 was about; the fold on the server is the other.
       */
      const applyEvents = (events: SessionEvent[]) => {
        let effortMoved = false;
        let latestStatus: SessionStatus | null = null;
        for (const event of events) {
          if (event.seq <= lastSeqRef.current) continue;
          lastSeqRef.current = event.seq;
          if (event.type === "status") {
            latestStatus = (event.payload as { status: SessionStatus }).status;
          }
          if (event.type === "effort_changed") effortMoved = true;
          transcriptRef.current.apply(event);
        }
        if (latestStatus !== null) setStatus(latestStatus);
        sync(effortMoved);
      };

      // A long session's newest rows, ahead of the frame below, for a page showing nothing yet (AFK-15279).
      onFrame<SessionTail>(es, "tail", (t) => {
        if (!heardRef.current) setTail(t.items);
      });

      // The conversation as it stands, in one frame, before anything live
      // (AFK-139). A fold when the server judged us far enough behind to want
      // one, the events themselves when we were not.
      es.addEventListener("state", (e) => {
        // Flushed first: a reconnect's delta moves `lastSeqRef` past whatever
        // is still waiting for a frame, and `applyEvents` would then skip it.
        flushNow();
        const state: SessionState = JSON.parse((e as MessageEvent).data);
        if (state.kind === "delta") {
          applyEvents(state.events);
        } else {
          // Wholesale, private maps included: the fold may have cut mid-turn,
          // and what comes off the stream next has to land where it would have
          // had nothing cut at all.
          transcriptRef.current = Transcript.from(state.snapshot);
          lastSeqRef.current = state.seq;
          setStatus(state.status);
          sync(state.snapshot.effortReported);
        }
        heardRef.current = true;
        setHeard(true);
        setTail(NO_ROWS);
        failsRef.current = 0;
        setFailure(null);
        setLoading(false);
      });

      /**
       * The live stream, folded once a frame however many events arrive in it
       * (AFK-730). A streaming message is a delta per token, and rendering each
       * one on its own was a render of the whole panel per token. Whatever is
       * still waiting when the stream goes away is folded then, so a hidden
       * tab, which runs no frames, loses nothing.
       */
      let pending: SessionEvent[] = [];
      // Set before the frame is asked for, never from its id, so a frame that
      // runs at once still leaves the next event free to ask for another.
      let scheduled = false;
      let frame = 0;
      const flush = () => {
        scheduled = false;
        if (pending.length === 0) return;
        const events = pending;
        pending = [];
        applyEvents(events);
      };
      es.onmessage = (msg) => {
        pending.push(JSON.parse(msg.data) as SessionEvent);
        if (scheduled) return;
        scheduled = true;
        frame = requestAnimationFrame(flush);
      };
      const flushNow = () => {
        if (scheduled) cancelAnimationFrame(frame);
        flush();
      };
      es.addEventListener("detached", (e) => {
        flushNow();
        setDetached(true);
        let resumable = false;
        let why: "too_old" | "lost" | null = null;
        try {
          const data = JSON.parse((e as MessageEvent).data);
          resumable = Boolean(data.resumable);
          if (data.why === "too_old" || data.why === "lost") why = data.why;
        } catch {}
        setResumable(resumable);
        setUnresumable(resumable ? null : why);
        // Nothing can bring a process to a session that cannot resume, and the
        // server closes its end; anything else is held open for one.
        if (!resumable) es.close();
      });
      // Who has it open now (AFK-1038), whole each time it changes.
      onFrame<HereView[]>(es, "here", setHere);
      // What you may do here (AFK-1039): whether you steer it.
      onFrame<SessionReader>(es, "reader", setReader);
      // A process carries the session now: a revive, or an adoption after an
      // install. Its events follow on this same stream.
      es.addEventListener("attached", () => {
        setDetached(false);
        setResumable(false);
        setUnresumable(null);
      });
      es.onerror = () => {
        // A dropped connection the browser retries by itself; a closed one is ours to open again.
        if (es.readyState !== EventSource.CLOSED) return;
        flushNow();
        onClosed();
      };
      return () => {
        es.close();
        flushNow();
      };
    };
    // A stream opening again after the tab was away waits until the server is
    // known to run this page's build (AFK-2875): a page behind it reads
    // nothing more, its transcript included. The first open is the page's
    // own load, which the build it carries answers.
    const first = !openedRef.current;
    openedRef.current = true;
    if (first || !checksBuild()) return open();
    const held: { gone: boolean; close?: () => void } = { gone: false };
    void checkBuild().then((fresh) => {
      if (fresh && !held.gone) held.close = open();
    });
    return () => {
      held.gone = true;
      held.close?.();
    };
  }, [sessionId, visible, idle, behind]);

  // Ask once the session has a Query to ask — which is exactly "it has left
  // `starting`": start() assigns `this.q` and only then moves the status on,
  // and every path that leaves it null (a failed spec, a press that landed
  // first) parks on `starting` or `error`. Fetching on mount would race that
  // spawn, and the empty answer would stick.
  //
  // Not `model`, which is what this waited on before. That comes from the
  // CLI's `init`, and the CLI does not send one until it has a turn to run —
  // so a session nobody has spoken to never opened this gate at all, and sat
  // with an empty, disabled picker for as long as you left it. Its Query has
  // answered `supportedModels()` since the handshake. Detached sessions 410
  // here, and read the platform's catalogue instead — see below.
  const catalogueReady = status !== "starting" && status !== "error";
  useEffect(() => {
    if (!catalogueReady || detached) return;
    let cancelled = false;
    let fails = 0;
    // A read that fails is made again until one answers (AFK-8504), and
    // leaves the effort unknown meanwhile rather than claiming Auto.
    const again = () => {
      if (!cancelled) t = setTimeout(read, reopenAfter(fails++));
    };
    const read = () => {
      fetch(`/api/sessions/${sessionId}/model`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (cancelled) return;
          if (data === null || typeof data !== "object") return again();
          if (Array.isArray(data.models) && data.models.length > 0) {
            setModels(data.models);
          }
          if (typeof data.current === "string") setStartedOn(data.current);
          // Whatever it says, including null: this read is the answer, and
          // an `effort_changed` already replayed wins by having set it first.
          if (!effortKnownRef.current) {
            setEffort(data.effort ?? null);
            setEffortKnown(true);
          }
        })
        .catch(again);
    };
    let t = setTimeout(read, REPLAY_DEFER_MS);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [sessionId, catalogueReady, detached]);

  // A detached session has no Query to ask, but its picker still names the
  // model it ran on — by the catalogue's display name, as every other surface
  // does, not the raw wire id its transcript carries (AFK-403). The
  // platform's own catalogue answers that; the picker stays disabled, so
  // nothing here is offered for picking. Only fills an empty list: a session
  // that was live keeps the catalogue its own CLI gave.
  useEffect(() => {
    if (!detached || models.length > 0) return;
    let cancelled = false;
    fetch("/api/settings/models")
      .then((res) => (res.ok ? res.json() : { models: [] }))
      .then((data) => {
        if (cancelled) return;
        if (Array.isArray(data.models) && data.models.length > 0) {
          setModels(data.models);
        }
        setKiro(data.kiro ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [detached, models.length]);

  // Seed the picker from the model the session reports. The transcript's is
  // the better answer where there is one (init gives a wire id like
  // "claude-opus-5"; alias rows carry it as resolvedModel) — but before the
  // first turn there is no init, and `startedOn` is what the platform spawned
  // the CLI with, which is what it will run.
  useEffect(() => {
    const reported = model ?? startedOn;
    if (selectedModel !== null || !reported || models.length === 0) return;
    // The row that names the model before an alias pointing at it, as the
    // Details pane reads it: "default" resolves to a real model too, and
    // "Default (recommended)" would name nothing a detached session ran on.
    const match =
      models.find((m) => m.value === reported) ??
      models.find((m) => m.resolvedModel === reported && m.value !== "default");
    if (match) setSelectedModel(match.value);
  }, [model, startedOn, models, selectedModel]);

  // A message, or `again`: Start again on a first turn a restart took (AFK-5904).
  const postMessage = useCallback(
    async (body: { text: string; attachments?: AttachmentUpload[] } | { again: true }): Promise<SendResult> => {
      // A failure keeps its reply's words (the sender's `line`): a door's 504
      // then says the message may still have gone, and a retry is a choice
      // made knowing that (AFK-4707).
      const post = sender("POST", "message");
      if (!post) return { ok: false, error: "You can read this session, not write to it." };
      const res = await post<{ revived?: boolean; error?: string }>({ body });
      if (!res.ok) return { ok: false, error: res.line };
      const data = res.data;
      if (data.revived) {
        // The message revived a dead session: a new process now owns the
        // conversation, and the open stream has already followed it
        // (AFK-758). Show progress right away; the real status event
        // follows on that stream.
        setDetached(false);
        setStatus("starting");
      }
      return { ok: true, revived: Boolean(data.revived) };
    },
    [sender],
  );
  const send = useCallback(
    async (text: string, attachments?: AttachmentUpload[]): Promise<SendResult> => await postMessage({ text, attachments }),
    [postMessage],
  );
  const startAgain = useCallback(async (): Promise<SendResult> => await postMessage({ again: true }), [postMessage]);

  /**
   * Stop and Compact show at once that they were pressed (AFK-5923): Stopping…
   * and Compacting… hold from the press until the stream reports a new status
   * (or, for Compact, the compaction queued), or the write fails. A press
   * afk took that the stream never reports gives up after `UNHEARD_MS`, and
   * says so, so a second press is a choice made knowing the first went. A
   * press while one is out sends nothing. The generation tells a settled
   * press's late answer or timer from the next press's.
   */
  const [stopping, setStopping] = useState(false);
  const [compactAsked, setCompactAsked] = useState(false);
  const [pressLine, setPressLine] = useState<string | null>(null);
  const presses = useRef({ stop: { out: false, gen: 0 }, compact: { out: false, gen: 0 } });
  const pressTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const settle = useCallback((which: Press) => {
    const p = presses.current[which];
    p.out = false;
    p.gen += 1;
    (which === "stop" ? setStopping : setCompactAsked)(false);
  }, []);
  useEffect(() => {
    settle("stop");
    settle("compact");
    setPressLine(null);
  }, [status, settle]);
  useEffect(() => {
    if (compactQueued) settle("compact");
  }, [compactQueued, settle]);
  useEffect(() => {
    const timers = pressTimers.current;
    return () => {
      for (const t of timers) clearTimeout(t);
    };
  }, []);

  const press = useCallback(
    async (which: Press, post: Sender | null, body: unknown, unheard: string) => {
      const p = presses.current[which];
      if (!post || p.out) return;
      p.out = true;
      const gen = ++p.gen;
      (which === "stop" ? setStopping : setCompactAsked)(true);
      setPressLine(null);
      const res = await post<{ error?: string }>(body === undefined ? undefined : { body });
      const line = res.ok ? null : res.line;
      if (line !== null) {
        if (gen === p.gen) settle(which);
        setPressLine(line);
        return;
      }
      const t = setTimeout(() => {
        pressTimers.current.delete(t);
        if (gen !== p.gen) return;
        settle(which);
        setPressLine(unheard);
      }, UNHEARD_MS);
      pressTimers.current.add(t);
    },
    [settle],
  );

  const interrupt = useCallback(() => {
    void press("stop", sender("POST", "interrupt"), undefined, UNHEARD.stop);
  }, [sender, press]);

  /**
   * Compaction is a message like any other; only the composer differs. The
   * queued state is not set here but heard back off the stream, so every
   * open panel says it, not just the one that pressed: this one says
   * Compacting… until it does.
   */
  const compact = useCallback(() => {
    void press("compact", sender("POST", "message"), { text: "/compact" }, UNHEARD.compact);
  }, [sender, press]);

  // Read inside the catalogue fetch without making it a dependency: adding
  // `effortKnown` there would re-run the whole fetch the moment it flipped.
  const effortKnownRef = useRef(effortKnown);
  effortKnownRef.current = effortKnown;

  const changeEffort = useCallback(
    async (value: EffortLevel | null) => {
      const post = sender("POST", "model");
      if (!post) return;
      const previous = effort;
      setEffort(value);
      setEffortKnown(true);
      setPressLine(null);
      const res = await post({ body: { effort: value } });
      // A failed pick puts the old rung back and says why (AFK-10827).
      if (!res.ok) {
        setEffort(previous);
        setPressLine(res.line);
      }
    },
    [sender, effort],
  );

  const changeModel = useCallback(
    async (value: string) => {
      const post = sender("POST", "model");
      if (!post) return;
      const previous = selectedModel;
      setSelectedModel(value);
      setPressLine(null);
      const res = await post({ body: { model: value } });
      // A failed pick puts the old model back and says why (AFK-10827).
      if (!res.ok) {
        setSelectedModel(previous);
        setPressLine(res.line);
      }
    },
    [sender, selectedModel],
  );

  /**
   * The question a press found no longer on offer (AFK-13834): taken down, as
   * a gone permission is, until the session says anything new of its queue.
   * Held as the view pressed, so the same question asked again draws afresh.
   */
  const [goneGrill, setGoneGrill] = useState<GrillView | null>(null);

  const answerQuestion = useCallback(
    async (question: string, labels: string[], otherText?: string) => {
      const post = sender("POST", "answer");
      if (!post) return { ok: false, error: "You can read this session, not answer it." };
      const pressed = transcriptRef.current.grill;
      const res = await post<{ error?: string }>({ body: { question, labels, otherText } });
      if (questionGone(res.status)) {
        setGoneGrill(pressed);
        return { ok: false, gone: true as const };
      }
      // A failure says why in failureLine's words: a press refused for who made it (ADR 0005 as AFK-1040 amends
      // it), a door's 504, or a request that never reached afk (AFK-4706).
      return res.ok ? { ok: true } : { ok: false, error: res.line };
    },
    [sender],
  );

  const declineQuestions = useCallback(async () => {
    const pressed = transcriptRef.current.grill;
    const res = await sender("POST", "answer")?.({ body: { decline: true } });
    if (!res || !questionGone(res.status)) return { gone: false };
    setGoneGrill(pressed);
    return { gone: true };
  }, [sender]);

  /**
   * Cards the server said it no longer held (AFK-703). Nothing the stream
   * sends will close one, so it is taken down here rather than drawn again.
   */
  const [goneCards, setGoneCards] = useState<ReadonlySet<string>>(() => new Set());

  const resolvePermission = useCallback(
    async (
      requestId: string,
      allow: boolean,
      message?: string,
      updatedInput?: Record<string, unknown>,
    ) => {
      const post = sender("POST", "permission");
      if (!post) return "failed";
      const res = await post<{ error?: string }>({ body: { requestId, allow, message, updatedInput } });
      if (res.status === 409) {
        setGoneCards((g) => new Set(g).add(requestId));
        return "gone";
      }
      return cardPress(res);
    },
    [sender],
  );

  // `retrying` (AFK-96) is deliberately in none of the first two and in the
  // third, and adding it cost no edit here — which is the point of writing
  // these as inclusions and as exclusions of what is over.
  //
  // Not `busy`, because the composer has to stay open: taking over from a
  // session waiting out an outage must not need a stop pressed first, and
  // typing cancels the pending retry. Not `active` either, because nothing is
  // in flight — the turn is dead and the CLI is sitting behind a timer, so a
  // tool call the turn died on top of should read as the failure it was.
  // `live`, because the session is still working the todo it holds.
  //
  // `compacting` is in `busy`: it is a turn in flight that Stop can cut short
  // (AFK-480), and the composer queues behind it as it would behind any turn.
  //
  // None of the three before the stream's first frame (AFK-9115): `status` is
  // still its default `starting` then, and for good where the first open
  // fails, so a session read as working would draw a turn and Stop for any
  // session, an ended one included.
  const busy = heard && !detached && WORKING.has(status);
  const live = !detached && status !== "ended" && status !== "error";
  const active = busy || (heard && !detached && status === "awaiting_permission");

  const pendingPermission = useMemo(() => {
    // An unresolved request on a session that is gone can no longer be
    // answered — the transcript renders it as history instead.
    if (!live) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (
        item.kind === "permission" &&
        item.allow === undefined &&
        !item.replaced &&
        !item.gone &&
        !goneCards.has(item.requestId)
      ) {
        return item;
      }
    }
    return null;
    // `itemsVersion`, not `items`: a delta never adds or answers a card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemsVersion, live, goneCards]);

  // A queue on a session that is gone can no longer be answered — the same
  // rule the pending permission follows, and for the same reason.
  const grill = live && grillState !== goneGrill ? grillState : null;
  const compaction = live ? compactionOf(status, compactQueued, compactAsked) : null;

  // One object while nothing in it moved, so a host that re-renders for its
  // own reasons hands the panel the view it already drew.
  const view: LiveSessionView = {
    items,
    tail,
    itemsVersion,
    status,
    model,
    engine,
    startedOn,
    models,
    kiro,
    selectedModel,
    effort,
    contextRemaining,
    compaction,
    usage,
    redactions,
    here,
    reader,
    loading,
    heard,
    failure,
    effortKnown,
    detached,
    resumable,
    unresumable,
    busy,
    live,
    active,
    pendingPermission,
    grill,
    send,
    startAgain,
    interrupt,
    compact,
    stopping,
    pressLine,
    changeModel,
    changeEffort,
    resolvePermission,
    answerQuestion,
    declineQuestions,
    steers,
  };
  // The same view while nothing in it moved.
  return useMemo(() => view, Object.values(view));
}

/**
 * A press on a question the session no longer holds (AFK-13834): 409, it
 * moved on, or 410, no process holds the session at all.
 */
function questionGone(status: number): boolean {
  return status === 409 || status === 410;
}
