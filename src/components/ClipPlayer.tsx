"use client";

import { useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent, type PointerEvent, type Ref } from "react";
import { Maximize, Minimize, Pause, Play, Volume2, VolumeX } from "lucide-react";
import type { ClipMark } from "@/lib/domain/demo-deck";
import { Button } from "@/components/ui/button";

/** What a slide asks of its player: jump to a step's mark and play from there. */
export interface ClipPlayerHandle {
  playFrom: (ms: number) => void;
}

const SPEEDS = [1, 1.5, 2] as const;

/**
 * Where Play opens the clip full screen rather than inline (AFK-520, settled
 * with AFK-515): a handheld screen in the phone layout. A clip is a 16:9
 * frame (AFK-553) that an upright phone shows too small to read, and full
 * screen turns with the device into landscape. A
 * narrow desktop window has a mouse and the full-screen button, so it plays
 * inline.
 */
const HANDHELD = "(max-width: 1023px) and (pointer: coarse)";

type Fullscreenable = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

/** `m:ss`, from milliseconds — the clip's own clock, which the step marks share. */
export function clipTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * A journey slide's recorded clip (AFK-520, the plan's part D): the
 * rehearsal's recording with afk's own controls — play, the time, mute and
 * volume, speed and full screen — and a tick on the scrubber where each
 * step begins. It never autoplays: the first frame waits for Play, so the
 * slide can be read first, and the sound is on, since a clip carries the
 * apps' own (the kitchen bell).
 *
 * `onTime` reports the playhead in ms, which is what the slide's step list
 * follows; `ref` lets a step seek here. The clip's length comes from the
 * slide (`durationMs`, measured when it was composed) until the file's own
 * metadata arrives.
 */
export default function ClipPlayer({
  src,
  durationMs,
  marks,
  label,
  onTime,
  ref,
}: {
  src: string;
  durationMs: number;
  marks: ClipMark[];
  label: string;
  onTime: (ms: number) => void;
  ref?: Ref<ClipPlayerHandle>;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const video = useRef<Fullscreenable>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(durationMs);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [fullscreen, setFullscreen] = useState(false);

  // Follow the playhead every frame while playing, so the scrubber glides and
  // the step highlight turns over on its mark; `timeupdate` alone fires about
  // four times a second.
  useEffect(() => {
    if (!playing) return;
    let id = 0;
    const tick = () => {
      const v = video.current;
      if (v) report(v.currentTime * 1000);
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
    // `report` is stable in effect: it only sets state and calls the parent's setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);

  useEffect(() => {
    const onChange = () => {
      const el = document.fullscreenElement;
      setFullscreen(el !== null && el === frame.current);
      // A video taken full screen on its own (a phone's Play, off iOS) has none
      // of afk's controls, so it shows the browser's own while it is.
      if (video.current) video.current.controls = el !== null && el === video.current;
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  function report(ms: number) {
    setTime(ms);
    onTime(ms);
  }

  function play() {
    const v = video.current;
    if (!v) return;
    if (window.matchMedia(HANDHELD).matches) enterVideoFullscreen(v);
    void v.play().catch(() => setPlaying(false));
  }

  function toggle() {
    const v = video.current;
    if (!v) return;
    if (v.paused) play();
    else v.pause();
  }

  function seek(ms: number) {
    const v = video.current;
    if (!v) return;
    const to = Math.min(Math.max(ms, 0), length);
    v.currentTime = to / 1000;
    report(to);
  }

  useImperativeHandle(ref, () => ({
    playFrom(ms: number) {
      seek(ms);
      play();
    },
  }));

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    // The frame, controls and ticks included, where the browser allows an
    // element full screen; an iPhone allows only the video itself.
    if (frame.current?.requestFullscreen && document.fullscreenEnabled) void frame.current.requestFullscreen();
    else if (video.current) enterVideoFullscreen(video.current);
  }

  const fraction = length > 0 ? Math.min(time / length, 1) : 0;

  return (
    <div
      ref={frame}
      className={`flex flex-col overflow-hidden border-border bg-black ${
        fullscreen ? "h-full w-full justify-center" : "rounded-lg border"
      }`}
    >
      <video
        ref={video}
        // The fragment asks for the first frame up front: iOS shows nothing
        // until something is decoded, and the slide waits on Play.
        src={`${src}#t=0.001`}
        preload="auto"
        playsInline
        aria-label={label}
        className={`w-full bg-black object-contain ${fullscreen ? "min-h-0 flex-1" : "h-auto"}`}
        onClick={toggle}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onSeeked={(e) => report(e.currentTarget.currentTime * 1000)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setLength(d * 1000);
        }}
        onVolumeChange={(e) => {
          setMuted(e.currentTarget.muted);
          setVolume(e.currentTarget.volume);
        }}
      />
      <div className="flex shrink-0 flex-col gap-1 bg-card px-3 pt-2 pb-1 text-xs text-muted-foreground">
        <Scrubber
          fraction={fraction}
          length={length}
          time={time}
          marks={marks}
          onSeek={seek}
        />
        {/* Below lg the row can't hold every control at 44pt on one line:
            it wraps between controls, Mute keeps its Volume beside it and
            Playback speed its Full screen, at the right of whichever line
            they fall on, and the time stays on one line (AFK-4956). */}
        <div className="flex flex-wrap items-center gap-1">
          <Button
            size="icon-sm"
            aria-label={playing ? "Pause" : "Play"}
            onClick={toggle}
          >
            {playing ? <Pause /> : <Play />}
          </Button>
          <span className="px-1.5 font-mono whitespace-nowrap tabular-nums">
            {clipTime(time)} / {clipTime(length)}
          </span>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={muted ? "Unmute" : "Mute"}
              onClick={() => {
                if (video.current) video.current.muted = !video.current.muted;
              }}
            >
              {muted || volume === 0 ? <VolumeX /> : <Volume2 />}
            </Button>
            {/* A handheld's volume is its buttons': iOS ignores a page's. */}
            <input
              type="range"
              aria-label="Volume"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => {
                const v = video.current;
                if (!v) return;
                v.volume = Number(e.target.value);
                v.muted = v.volume === 0;
              }}
              className="hidden h-11 w-20 accent-primary pointer-fine:block lg:h-auto"
            />
          </div>
          <div className="ml-auto flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="font-mono"
              onClick={() => {
                const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
                setSpeed(next);
                if (video.current) video.current.playbackRate = next;
              }}
            >
              {/* Named by the speed it shows, then what it is (AFK-6858). */}
              {speed}×{" "}
              <span className="sr-only">playback speed</span>
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={fullscreen ? "Exit full screen" : "Full screen"}
              onClick={toggleFullscreen}
            >
              {fullscreen ? <Minimize /> : <Maximize />}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Full screen on the video element itself: iOS's own player through
 * `webkitEnterFullscreen`, which turns into landscape with the phone, or the
 * standard call elsewhere, locking landscape where the browser lets a page.
 */
function enterVideoFullscreen(v: Fullscreenable) {
  try {
    if (v.webkitEnterFullscreen && !document.fullscreenEnabled) {
      v.webkitEnterFullscreen();
      return;
    }
    if (v.requestFullscreen) {
      void v
        .requestFullscreen()
        .then(() => (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }).lock?.("landscape"))
        .catch(() => {});
    }
  } catch {
    // Inline playback is the fallback; nothing to tell the user.
  }
}

/**
 * The clip's timeline: the played part filled, a numbered tick where each
 * step begins (peach where it changed since the recording last accepted), and a slider the pointer drags and the arrow keys step
 * through (five seconds at a time).
 */
export function Scrubber({
  fraction,
  length,
  time,
  marks,
  onSeek,
}: {
  fraction: number;
  length: number;
  time: number;
  marks: ClipMark[];
  onSeek: (ms: number) => void;
}) {
  const track = useRef<HTMLDivElement>(null);

  function seekTo(e: PointerEvent<HTMLDivElement>) {
    const box = track.current?.getBoundingClientRect();
    if (!box || box.width === 0) return;
    onSeek(((e.clientX - box.left) / box.width) * length);
  }

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    const by: Record<string, number> = { ArrowLeft: -5000, ArrowRight: 5000, ArrowDown: -5000, ArrowUp: 5000 };
    if (e.key in by) onSeek(time + by[e.key]);
    else if (e.key === "Home") onSeek(0);
    else if (e.key === "End") onSeek(length);
    else return;
    e.preventDefault();
  }

  return (
    <div
      ref={track}
      role="slider"
      tabIndex={0}
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(length / 1000)}
      aria-valuenow={Math.round(time / 1000)}
      aria-valuetext={`${clipTime(time)} of ${clipTime(length)}`}
      className="relative h-11 cursor-pointer touch-none rounded-sm lg:h-7 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        seekTo(e);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) seekTo(e);
      }}
      onKeyDown={onKey}
    >
      {/* Below lg the box is 44pt (Q8), with the track as drawn centred in it. */}
      <div className="pointer-events-none absolute inset-x-0 top-1/2 h-7 -translate-y-1/2">
        <div className="absolute inset-x-0 top-1.5 h-1 rounded-full bg-border" />
        <div className="absolute top-1.5 left-0 h-1 rounded-full bg-primary" style={{ width: `${fraction * 100}%` }} />
        <div
          aria-hidden
          className="absolute top-0.5 size-3 -translate-x-1/2 rounded-full bg-primary"
          style={{ left: `${fraction * 100}%` }}
        />
        {length > 0 &&
          marks.map((m) => {
            const at = Math.min(m.offsetMs / length, 1) * 100;
            return (
              <div key={m.step} aria-hidden className="pointer-events-none">
                <span
                  className={`absolute top-3 block h-1.5 w-0.5 -translate-x-px ${m.changed ? "bg-warning" : "bg-muted-foreground"}`}
                  style={{ left: `${at}%` }}
                />
                {/* Pulled left by as much of its own width as its tick is along
                    the track, so a number at either end stays inside the
                    slider's box and every number still spans its tick (AFK-8573). */}
                <span
                  className="absolute top-[18px] font-mono text-[9px] leading-none whitespace-nowrap"
                  style={{ left: `${at}%`, transform: `translateX(-${at}%)` }}
                >
                  {m.step}
                </span>
              </div>
            );
          })}
      </div>
    </div>
  );
}
