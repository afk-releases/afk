"use client";

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { Lock, Pause, Play } from "lucide-react";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { ClipMark } from "@/lib/domain/demo-deck";
import type { JourneyRecordingLine } from "@/lib/domain/journeys";
import { foldTunnels, harLeftOut, prettyBody, readHar, tunnelErrorWords, tunnelSummary, tunnelWords, type HttpExchangeView, type TunnelFold } from "@/lib/http-exchanges";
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
 * playhead, with the clip's own scrubber and step ticks. The step list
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
  const exchanges = recording.http ? <HttpExchanges src={recording.http} steps={recording.steps} time={time} /> : null;
  if (recording.clip) {
    return (
      <div className="flex flex-col gap-3">
        <ClipPlayer ref={ref} src={recording.clip} durationMs={recording.durationMs ?? 0} marks={marks} label={label} onTime={report} />
        {exchanges}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <TimelinePlayer ref={ref} durationMs={recording.durationMs ?? 0} marks={marks} onTime={report}>
        {recording.terminal ? <TerminalScreen src={recording.terminal} steps={recording.steps} time={time} label={label} /> : null}
      </TimelinePlayer>
      {exchanges}
    </div>
  );
}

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

/**
 * An http journey's exchanges, under the step each ran in, the one under way
 * at the playhead marked. Each opens to its headers and bodies, JSON laid out.
 * The HTTPS connections to one host in one group fold into one row, under way
 * while any of them is (AFK-13854).
 */
function HttpExchanges({ src, steps, time }: { src: string; steps: JourneyRecordingLine["steps"]; time: number }) {
  const har = useText(src);
  if (har === null) return <p className="text-sm text-muted-foreground">Opening the HTTP exchanges…</p>;
  if (typeof har !== "string") return <ReadFailed failure={har.failure} name="This recording's HTTP exchanges" />;
  const exchanges = readHar(har);
  const leftOut = harLeftOut(har);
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
                    <Exchange e={row.exchange} current={row.i === current} />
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

/** One exchange's row: its summary, opening to its headers and bodies. */
function Exchange({ e, current }: { e: HttpExchangeView; current: boolean }) {
  return (
    <details className={rowClass(current)}>
      <summary className="flex min-h-11 cursor-pointer flex-wrap content-center items-baseline gap-x-2 font-mono text-xs lg:min-h-6">
        {KIND_WORD[e.kind] && <span className="font-sans text-muted-foreground">{KIND_WORD[e.kind]}</span>}
        <span className="font-semibold">{e.method}</span>
        <span className="min-w-0 break-all">{e.url}</span>
        <span className={e.status >= 400 || e.status === 0 ? "text-destructive" : "text-muted-foreground"}>
          {e.status === 0 ? (e.error ?? "no response") : `${e.status} ${e.statusText}`}
        </span>
        <span className="ml-auto text-muted-foreground">{e.ms} ms</span>
      </summary>
      <div className="mt-2 flex flex-col gap-2 pb-1">
        <Message title="Request" headers={e.request.headers} body={e.request.body} size={e.request.size} cut={e.request.cut} />
        <Message title="Response" headers={e.response.headers} body={e.response.body} size={e.response.size} cut={e.response.cut} />
      </div>
    </details>
  );
}

function Message({ title, headers, body, size, cut }: { title: string; headers: { name: string; value: string }[]; body: string | null; size: number; cut?: string }) {
  // A 204 with no headers says all it has in its summary line.
  if (headers.length === 0 && !body && size === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{title}</span>
      {headers.length > 0 && <pre className="rounded-md bg-muted/40 p-2 font-mono text-xs break-all whitespace-pre-wrap">{headers.map((h) => `${h.name}: ${h.value}`).join("\n")}</pre>}
      {body ? (
        <ScrollRegion label={`${title} body`} className="max-h-64 overflow-auto rounded-md bg-muted/40">
          <pre className="p-2 font-mono text-xs break-all whitespace-pre-wrap">{prettyBody(body)}</pre>
        </ScrollRegion>
      ) : null}
      {body && cut && <span className="text-xs text-muted-foreground">{`${cut}.`}</span>}
      {body ? null : size > 0 ? (
        <span className="text-xs text-muted-foreground">{size} bytes, not text</span>
      ) : null}
    </div>
  );
}
