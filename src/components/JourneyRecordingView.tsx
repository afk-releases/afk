"use client";

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { ArrowRight, ChevronRight, Lock, Pause, Play } from "lucide-react";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { ClipMark } from "@/lib/domain/demo-deck";
import type { JourneyRecordingLine } from "@/lib/domain/journeys";
import {
  endpointOf,
  exchangeParts,
  foldTunnels,
  harLeftOut,
  prettyBody,
  readHar,
  readJsonRpc,
  rpcOutcome,
  rpcServers,
  tunnelErrorWords,
  tunnelSummary,
  tunnelWords,
  type ExchangePart,
  type HttpExchangeView,
  type RpcCall,
  type TunnelFold,
} from "@/lib/http-exchanges";
import { CAST_HEIGHT, CAST_WIDTH, castEvents, castTextBySteps, plainText } from "@/lib/terminal-cast";
import { Button } from "@/components/ui/button";
import ClipPlayer, { clipTime, Scrubber, type ClipPlayerHandle } from "./ClipPlayer";
import { fontStack, theme } from "./TerminalView";
import { ScrollRegion } from "./ScrollRegion";
import { ReadFailed } from "./Loading";
import { useReadOnce } from "@/lib/client-data";

/**
 * A journey's recording, whatever it recorded (AFK-1865): a browser's clip
 * plays in `ClipPlayer`; a terminal plays as its re-timed cast, in a
 * terminal, or reads as text step by step; HTTP lists each request and
 * response under its step, the one under way marked as it plays. A terminal
 * or an HTTP-only recording has no video, so `TimelinePlayer` keeps its
 * playhead, with the clip's own scrubber and step ticks; an HTTP-only one's
 * screen shows the exchange at the playhead (AFK-13855). The step list
 * beside it seeks here through `ref`, as it does a clip.
 */
export default function JourneyRecordingView({
  recording,
  marks,
  label,
  onTime,
  ref,
}: {
  recording: JourneyRecordingLine;
  marks: ClipMark[];
  label: string;
  onTime: (ms: number) => void;
  ref?: Ref<ClipPlayerHandle>;
}) {
  const [time, setTime] = useState(0);
  const report = (ms: number) => {
    setTime(ms);
    onTime(ms);
  };
  const durationMs = recording.durationMs ?? 0;
  if (screenOf(recording) === "http") {
    return <HttpOnly ref={ref} src={recording.http!} recording={recording} marks={marks} label={label} onTime={report} time={time} />;
  }
  const exchanges = recording.http ? <HttpExchangesFrom src={recording.http} steps={recording.steps} time={time} /> : null;
  if (recording.clip) {
    return (
      <div className="flex flex-col gap-3">
        <ClipPlayer ref={ref} src={recording.clip} durationMs={durationMs} marks={marks} label={label} onTime={report} />
        {exchanges}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <TimelinePlayer ref={ref} durationMs={durationMs} marks={marks} onTime={report}>
        {recording.terminal ? <TerminalScreen src={recording.terminal} steps={recording.steps} time={time} label={label} /> : null}
      </TimelinePlayer>
      {exchanges}
    </div>
  );
}

/** An HTTP-only recording: its screen shows the readable exchange at the playhead, above its list (AFK-13855). */
function HttpOnly({
  src,
  recording,
  marks,
  label,
  onTime,
  time,
  ref,
}: {
  src: string;
  recording: JourneyRecordingLine;
  marks: ClipMark[];
  label: string;
  onTime: (ms: number) => void;
  time: number;
  ref?: Ref<ClipPlayerHandle>;
}) {
  const har = useText(src);
  const read = useMemo(() => (typeof har === "string" ? readExchanges(har) : null), [har]);
  return (
    <div className="flex flex-col gap-3">
      <TimelinePlayer ref={ref} durationMs={recording.durationMs ?? 0} marks={marks} onTime={onTime}>
        {read ? <ExchangeScreen read={read} time={time} label={label} /> : null}
      </TimelinePlayer>
      <HttpExchanges har={har} read={read} steps={recording.steps} time={time} />
    </div>
  );
}

/** A recording's exchanges, each with its JSON-RPC call where it reads as one, and its servers. */
interface ReadExchanges {
  exchanges: HttpExchangeView[];
  calls: (RpcCall | null)[];
  servers: { key: string; name: string; address: string }[];
  leftOut: string | null;
}

function readExchanges(har: string): ReadExchanges {
  const exchanges = readHar(har);
  return { exchanges, calls: exchanges.map((e) => readJsonRpc(e)), servers: rpcServers(exchanges), leftOut: harLeftOut(har) };
}

const serverName = (read: ReadExchanges, url: string) => {
  const key = endpointOf(url).key;
  return read.servers.find((s) => s.key === key)?.name ?? endpointOf(url).host;
};

/** A server's name, on every row and on the screen: a small mono pill, so it reads as a name and not a status. */
function Chip({ name }: { name: string }) {
  return <span className="shrink-0 rounded-sm border border-border bg-secondary px-1.5 font-mono text-2xs leading-5 text-foreground">{name}</span>;
}

/**
 * The player's screen for an HTTP-only recording: the readable exchange at
 * the playhead, or before it has played the first, its Request beside its
 * Response at desk and stacked below lg. One height while it plays, so the
 * list beneath never jumps.
 */
function ExchangeScreen({ read, time, label }: { read: ReadExchanges; time: number; label: string }) {
  const readable = read.exchanges.flatMap((e, i) => (e.kind === "tunnel" ? [] : [i]));
  const i = readable.reduce((at, j) => (read.exchanges[j].offsetMs <= time ? j : at), readable[0] ?? -1);
  if (i === -1) {
    return (
      <div className="flex h-[300px] items-center justify-center bg-background p-4 text-sm text-muted-foreground lg:h-[262px]">No exchange afk could read</div>
    );
  }
  const e = read.exchanges[i];
  const call = read.calls[i];
  return (
    <div aria-label={`${label}: the exchange at the playhead`} role="group" className="flex h-[300px] min-h-0 flex-col bg-background lg:h-[262px]">
      <div className="flex shrink-0 items-baseline gap-2 border-b border-border px-3 py-1.5 font-mono text-xs">
        <Head e={e} call={call} read={read} />
        <span className="ml-auto shrink-0 text-muted-foreground">
          <span className="hidden lg:inline">{e.status === 0 ? "" : `${e.status} · `}</span>
          {e.ms} ms
        </span>
      </div>
      <Parts e={e} call={call} screen />
    </div>
  );
}

/** What names an exchange: a call's server, method and tool; anything else, its kind, method and URL. */
function Head({ e, call, read }: { e: HttpExchangeView; call: RpcCall | null; read: ReadExchanges }) {
  if (!call) {
    return (
      <>
        {KIND_WORD[e.kind] && <span className="font-sans text-muted-foreground">{KIND_WORD[e.kind]}</span>}
        <span className="font-semibold">{e.method}</span>
        <span className="min-w-0 truncate">{e.url}</span>
      </>
    );
  }
  return (
    <>
      <Chip name={serverName(read, e.url)} />
      <span className="min-w-0 truncate text-muted-foreground">{call.batch ? "batch" : call.method}</span>
      {call.tool && <span className="min-w-0 truncate font-semibold">{call.tool}</span>}
    </>
  );
}

/** An exchange's Request and Response: side by side at desk, stacked below lg; on the screen, each part scrolls inside it. */
function Parts({ e, call, screen = false }: { e: HttpExchangeView; call: RpcCall | null; screen?: boolean }) {
  const { request, response } = exchangeParts(e, call);
  const grid = screen ? "grid min-h-0 flex-1 grid-rows-2 divide-y divide-border lg:grid-cols-2 lg:grid-rows-1 lg:divide-x lg:divide-y-0" : "grid gap-2 lg:grid-cols-2 lg:gap-3";
  return (
    <div className={grid}>
      <Part title="Request" part={request} cut={e.request.cut} scroll={screen} />
      <Part title="Response" part={response} cut={e.response.cut} scroll={screen} />
    </div>
  );
}

function Part({ title, part, cut, scroll }: { title: string; part: ExchangePart; cut?: string; scroll: boolean }) {
  const note = cut ? <span className="text-xs text-muted-foreground">{`${cut}.`}</span> : null;
  if (scroll) {
    return (
      <div className="flex min-h-0 min-w-0 flex-col gap-1">
        <PartHead title={title} caption={part.caption} className="px-3 pt-2" />
        <ScrollRegion label={`${title}, at the playhead`} className="min-h-0 flex-1 overflow-auto px-3 pb-2">
          <PartText part={part} />
          {note}
        </ScrollRegion>
      </div>
    );
  }
  // An opened row's part with nothing in it says nothing, as a 204's Response didn't.
  if ([part.text, part.caption, note].every((x) => !x)) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <PartHead title={title} caption={part.caption} />
      {part.words || part.error ? (
        <PartText part={part} />
      ) : (
        <ScrollRegion label={`${title} ${part.caption ?? "body"}`} className="max-h-64 overflow-auto rounded-md bg-muted/40 p-2">
          <PartText part={part} />
        </ScrollRegion>
      )}
      {note}
    </div>
  );
}

/** A part's title, and its caption beside it. */
function PartHead({ title, caption, className = "" }: { title: string; caption: string | null; className?: string }) {
  return (
    <span className={`flex items-baseline gap-2 ${className}`}>
      <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{title}</span>
      {caption && <span className="text-2xs text-muted-foreground">{caption}</span>}
    </span>
  );
}

/** A part's text: words where nothing readable answered, an error in red as the server worded it, anything else laid out. */
function PartText({ part }: { part: ExchangePart }) {
  if (!part.text) return null;
  if (part.error) return <p className="text-sm break-words whitespace-pre-wrap text-destructive">{part.text}</p>;
  if (part.words) return <p className="text-sm text-muted-foreground">{part.text}</p>;
  return <pre className="font-mono text-xs break-all whitespace-pre-wrap">{part.text}</pre>;
}

/** What a recording plays on its screen: its clip, its terminal, or, with neither, the HTTP exchange at the playhead. */
const screenOf = (r: JourneyRecordingLine) => (r.clip ? "clip" : r.terminal ? "terminal" : r.http ? "http" : "none");

const SPEEDS = [1, 1.5, 2] as const;

/** A playhead with no video under it: play, pause, the time, speed and the clip's scrubber, around what follows it. */
function TimelinePlayer({
  durationMs,
  marks,
  onTime,
  children,
  ref,
}: {
  durationMs: number;
  marks: ClipMark[];
  onTime: (ms: number) => void;
  children: React.ReactNode;
  ref?: Ref<ClipPlayerHandle>;
}) {
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const at = useRef(0);
  const length = Math.max(durationMs, 1);

  function report(ms: number) {
    at.current = ms;
    setTime(ms);
    onTime(ms);
  }

  useEffect(() => {
    if (!playing) return;
    let id = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const next = at.current + (now - last) * speed;
      last = now;
      if (next >= length) {
        report(length);
        setPlaying(false);
        return;
      }
      report(next);
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
    // `report` only sets state and calls the parent's setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, speed, length]);

  function seek(ms: number) {
    report(Math.min(Math.max(ms, 0), length));
  }

  function toggle() {
    if (!playing && at.current >= length) report(0);
    setPlaying(!playing);
  }

  useImperativeHandle(ref, () => ({
    playFrom(ms: number) {
      seek(ms);
      setPlaying(true);
    },
  }));

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-border">
      {children}
      <div className="flex shrink-0 flex-col gap-1 bg-card px-3 pt-2 pb-1 text-xs text-muted-foreground">
        <Scrubber fraction={Math.min(time / length, 1)} length={length} time={time} marks={marks} onSeek={seek} />
        <div className="flex items-center gap-1">
          <Button size="icon-sm" aria-label={playing ? "Pause" : "Play"} onClick={toggle}>
            {playing ? <Pause /> : <Play />}
          </Button>
          <span className="px-1.5 font-mono tabular-nums">
            {clipTime(time)} / {clipTime(length)}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto font-mono"
            onClick={() => setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length])}
          >
            {/* Named by the speed it shows, then what it is (AFK-6858). */}
            {speed}×{" "}
            <span className="sr-only">playback speed</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * A file a recording serves as text, fetched once; null until it arrives, and
 * where it couldn't be read, why, in `failureLine`'s words, read again one
 * try at a time, backing off to the minute (AFK-8509, AFK-9351). A 404 is a
 * failure too: the recording names the file.
 */
function useText(src: string): string | null | { failure: string } {
  const { data, failure } = useReadOnce<string>(src, { text: true, none: () => false });
  return data ?? (failure !== null ? { failure } : null);
}

/**
 * A terminal journey's cast, drawn as the terminal showed it at the playhead,
 * or read as text: each step's command and what it printed.
 */
function TerminalScreen({ src, steps, time, label }: { src: string; steps: JourneyRecordingLine["steps"]; time: number; label: string }) {
  const cast = useText(src);
  const [asText, setAsText] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const written = useRef({ upTo: -1, index: 0 });
  const [ready, setReady] = useState(false);
  const events = useMemo(() => (typeof cast === "string" ? castEvents(cast) : []), [cast]);
  // As tall as the cast ever fills, up to the terminal it was recorded in: a short journey isn't drawn in a tall box.
  const rows = useMemo(() => Math.min(CAST_HEIGHT, Math.max(6, plainText(events.map((e) => e.data).join("")).split("\n").length + 1)), [events]);

  useEffect(() => {
    if (asText || typeof cast !== "string") return;
    let disposed = false;
    let instance: Terminal | null = null;
    void (async () => {
      const { Terminal: Xterm } = await import("@xterm/xterm");
      if (disposed || !host.current) return;
      instance = new Xterm({ theme: theme(), fontFamily: fontStack(), fontSize: 12, lineHeight: 1, cols: CAST_WIDTH, rows, disableStdin: true, cursorBlink: false, scrollback: 2_000 });
      instance.open(host.current);
      term.current = instance;
      written.current = { upTo: -1, index: 0 };
      setReady(true);
    })();
    return () => {
      disposed = true;
      instance?.dispose();
      term.current = null;
      setReady(false);
    };
  }, [cast, asText, rows]);

  // Write what the terminal showed up to the playhead: onward from where it got to, or from the start after a seek back.
  useEffect(() => {
    const t = term.current;
    if (!t || !ready) return;
    // Before it has played, the terminal shows where the journey ends, as a clip shows a frame, never an empty box.
    if (time === 0 && written.current.upTo === -1) {
      t.write(events.map((e) => e.data).join(""));
      written.current = { upTo: Infinity, index: events.length };
      return;
    }
    if (time < written.current.upTo) {
      t.reset();
      written.current = { upTo: -1, index: 0 };
    }
    let i = written.current.index;
    let chunk = "";
    while (i < events.length && events[i].at <= time) chunk += events[i++].data;
    if (chunk) t.write(chunk);
    written.current = { upTo: time, index: i };
  }, [time, ready, events]);

  if (cast !== null && typeof cast !== "string") return <ReadFailed failure={cast.failure} name="This recording's terminal" className="p-4" />;
  const texts = typeof cast === "string" ? castTextBySteps(cast, steps) : [];
  return (
    <div className="flex flex-col bg-background">
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
        <span>Terminal</span>
        <Button variant="ghost" size="sm" aria-pressed={asText} onClick={() => setAsText(!asText)}>
          {asText ? "Play it" : "Read as text"}
        </Button>
      </div>
      {asText ? (
        <ScrollRegion label="Terminal, as text" className="max-h-[32rem] overflow-auto rounded-sm p-3">
          <ol className="flex flex-col gap-3">
          {steps.map((s, i) => (
            <li key={i} className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                {i + 1}. {s.title}
              </span>
              <ScrollRegion as="pre" label={`${i + 1}. ${s.title}`} className="overflow-x-auto rounded-md bg-muted/40 p-2 font-mono text-xs whitespace-pre">
                {texts[i] || " "}
              </ScrollRegion>
            </li>
          ))}
          </ol>
        </ScrollRegion>
      ) : (
        <ScrollRegion label={`${label}: terminal`} className="overflow-x-auto rounded-sm p-2">
          {cast === null && <p className="p-2 text-sm text-muted-foreground">Opening the terminal…</p>}
          <div ref={host} />
        </ScrollRegion>
      )}
    </div>
  );
}

/** Its kind, where it isn't a plain request: the product's own webhook. HTTPS passed through unread folds into a row of its own. */
const KIND_WORD: Record<HttpExchangeView["kind"], string | null> = { request: null, webhook: "Webhook", tunnel: null };

/** The list of a recording with a clip or a terminal for its screen, which reads the exchanges itself. */
function HttpExchangesFrom({ src, steps, time }: { src: string; steps: JourneyRecordingLine["steps"]; time: number }) {
  const har = useText(src);
  const read = useMemo(() => (typeof har === "string" ? readExchanges(har) : null), [har]);
  return <HttpExchanges har={har} read={read} steps={steps} time={time} />;
}

/**
 * An http journey's exchanges, under the step each ran in, the one under way
 * at the playhead marked. A JSON-RPC call names its server, its call and its
 * outcome, and each server's address shows once above the list (AFK-13855).
 * Each opens to its Request and Response, with its headers and whole
 * messages folded beneath. The HTTPS connections to one host in one group
 * fold into one row, under way while any of them is (AFK-13854).
 */
function HttpExchanges({ har, read, steps, time }: { har: string | null | { failure: string }; read: ReadExchanges | null; steps: JourneyRecordingLine["steps"]; time: number }) {
  if (har === null) return <p className="text-sm text-muted-foreground">Opening the HTTP exchanges…</p>;
  if (typeof har !== "string") return <ReadFailed failure={har.failure} name="This recording's HTTP exchanges" />;
  if (!read) return null;
  const { exchanges, leftOut } = read;
  const current = exchanges.reduce((at, e, i) => (e.offsetMs <= time ? i : at), -1);
  const groups: { title: string; items: { e: HttpExchangeView; i: number }[] }[] = [
    { title: "Before the first step", items: [] },
    ...steps.map((s, i) => ({ title: `${i + 1}. ${s.title}`, items: [] as { e: HttpExchangeView; i: number }[] })),
  ];
  exchanges.forEach((e, i) => groups[e.step === null ? 0 : Math.min(e.step + 1, groups.length - 1)].items.push({ e, i }));
  return (
    <section aria-label="HTTP exchanges" className="flex flex-col gap-3">
      <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">HTTP</h3>
      {exchanges.length === 0 && <p className="text-sm text-muted-foreground">No HTTP went through afk&apos;s proxy.</p>}
      {leftOut && <p className="text-xs text-muted-foreground">{`${leftOut}.`}</p>}
      {read.servers.length > 0 && (
        <ul aria-label="Servers" className="flex flex-col gap-1 text-sm lg:flex-row lg:flex-wrap lg:gap-x-4">
          {read.servers.map((s) => (
            <li key={s.key} className="flex min-w-0 items-baseline gap-2">
              <Chip name={s.name} />
              <span className="min-w-0 break-all text-muted-foreground">{s.address}</span>
            </li>
          ))}
        </ul>
      )}
      {groups
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <div key={g.title} className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{g.title}</span>
            <ul className="flex flex-col gap-1">
              {foldTunnels(g.items).map((row) =>
                "tunnels" in row ? (
                  <li key={row.i}>
                    <Tunnels fold={row.tunnels} current={row.tunnels.members.includes(current)} />
                  </li>
                ) : (
                  <li key={row.i}>
                    <Exchange e={row.exchange} call={read.calls[row.i]} read={read} current={row.i === current} />
                  </li>
                ),
              )}
            </ul>
          </div>
        ))}
    </section>
  );
}

const rowClass = (current: boolean) => `rounded-md border px-2 py-1 ${current ? "border-primary bg-accent" : "border-border"}`;

/** The HTTPS connections afk passed through unread to one host, as one row: where they went and what they carried. */
function Tunnels({ fold, current }: { fold: TunnelFold; current: boolean }) {
  const error = tunnelErrorWords(fold);
  return (
    <details className={rowClass(current)}>
      <summary className="flex min-h-11 cursor-pointer flex-wrap content-center items-baseline gap-x-2 text-xs lg:min-h-6">
        <Lock aria-hidden className="size-3 self-center text-muted-foreground" />
        <span className="min-w-0 break-all">HTTPS to {fold.host}</span>
        {/* Below lg the summary takes a line of its own, under the host, as a phone draws it. */}
        <span className="order-last basis-full pl-5 text-muted-foreground lg:order-none lg:basis-auto lg:pl-0">{tunnelSummary(fold)}</span>
        <span className="ml-auto text-muted-foreground">not decrypted</span>
      </summary>
      <div className="mt-2 flex flex-col gap-1 pb-1 text-xs">
        <p>{tunnelWords(fold)}</p>
        {error && <p className="text-destructive">{error}</p>}
      </div>
    </details>
  );
}

/** One exchange's row: its summary, opening to its Request and Response, with its headers and whole messages folded beneath. */
function Exchange({ e, call, read, current }: { e: HttpExchangeView; call: RpcCall | null; read: ReadExchanges; current: boolean }) {
  return (
    <details className={rowClass(current)}>
      {call ? <CallSummary e={e} call={call} read={read} /> : <PlainSummary e={e} />}
      <div className="mt-2 flex flex-col gap-2 pb-1">
        <Parts e={e} call={call} />
        <details className="group/whole">
          <summary className="flex min-h-11 cursor-pointer items-center gap-1 text-xs text-muted-foreground lg:min-h-6">
            <ChevronRight aria-hidden className="size-3 transition-transform group-open/whole:rotate-90" />
            Headers and whole messages
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            <Message title="Request" headers={e.request.headers} body={e.request.body} size={e.request.size} cut={e.request.cut} />
            <Message title="Response" headers={e.response.headers} body={e.response.body} size={e.response.size} cut={e.response.cut} messages={call?.stream ? call.messages : null} />
          </div>
        </details>
      </div>
    </details>
  );
}

/** A JSON-RPC call's summary: its server, method and tool, then what came of it, on a second line below lg. */
function CallSummary({ e, call, read }: { e: HttpExchangeView; call: RpcCall; read: ReadExchanges }) {
  const outcome = rpcOutcome(call, e);
  return (
    <summary className="flex min-h-11 cursor-pointer flex-wrap content-center items-baseline gap-x-2 font-mono text-xs lg:min-h-6 lg:flex-nowrap">
      <Chip name={serverName(read, e.url)} />
      <span className="min-w-0 shrink-0 text-muted-foreground">{call.batch ? "batch" : call.method}</span>
      {call.tool && <span className="min-w-0 shrink-0 font-semibold">{call.tool}</span>}
      <ArrowRight aria-hidden className="hidden size-3 shrink-0 self-center text-muted-foreground lg:block" />
      {/* Below lg the outcome takes a line of its own, under the call, as a phone draws it. */}
      <span className={`order-last min-w-0 basis-full truncate pl-5 font-sans lg:order-none lg:flex-1 lg:basis-auto lg:pl-0 ${outcome.error ? "text-destructive" : "text-muted-foreground"}`}>{outcome.text}</span>
      <span className="ml-auto shrink-0 text-muted-foreground">{e.ms} ms</span>
    </summary>
  );
}

/** Anything that isn't JSON-RPC keeps its kind, method, URL and status. */
function PlainSummary({ e }: { e: HttpExchangeView }) {
  return (
    <summary className="flex min-h-11 cursor-pointer flex-wrap content-center items-baseline gap-x-2 font-mono text-xs lg:min-h-6">
      {KIND_WORD[e.kind] && <span className="font-sans text-muted-foreground">{KIND_WORD[e.kind]}</span>}
      <span className="font-semibold">{e.method}</span>
      <span className="min-w-0 break-all">{e.url}</span>
      <span className={e.status >= 400 || e.status === 0 ? "text-destructive" : "text-muted-foreground"}>
        {e.status === 0 ? (e.error ?? "no response") : `${e.status} ${e.statusText}`}
      </span>
      <span className="ml-auto text-muted-foreground">{e.ms} ms</span>
    </summary>
  );
}

/** A body as sent, laid out: an event stream as its messages, each laid out. */
const asSent = (body: string | null, messages: unknown[] | null) =>
  messages?.length ? messages.map((m) => JSON.stringify(m, null, 2)).join("\n\n") : body ? prettyBody(body) : null;

/** A message whole, as sent: its headers, then its body laid out, or an event stream as its messages, each laid out. */
function Message({ title, headers, body, size, cut, messages = null }: { title: string; headers: { name: string; value: string }[]; body: string | null; size: number; cut?: string; messages?: unknown[] | null }) {
  // A 204 with no headers says all it has in its summary line.
  if (headers.length === 0 && !body && size === 0) return null;
  const laid = asSent(body, messages);
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{title}</span>
      {headers.length > 0 && <pre className="rounded-md bg-muted/40 p-2 font-mono text-xs break-all whitespace-pre-wrap">{headers.map((h) => `${h.name}: ${h.value}`).join("\n")}</pre>}
      {laid ? (
        <ScrollRegion label={`${title} body`} className="max-h-64 overflow-auto rounded-md bg-muted/40">
          <pre className="p-2 font-mono text-xs break-all whitespace-pre-wrap">{laid}</pre>
        </ScrollRegion>
      ) : null}
      {body && cut && <span className="text-xs text-muted-foreground">{`${cut}.`}</span>}
      {body ? null : size > 0 ? (
        <span className="text-xs text-muted-foreground">{size} bytes, not text</span>
      ) : null}
    </div>
  );
}
