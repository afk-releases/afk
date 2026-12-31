// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_WAIT_PACE_MS, PAGE_WAIT_VALUES_MAX } from "@/lib/domain/page-waits";
import { KEY_SETTLE_MS, resetPageWaits, usePageWaits } from "./usePageWaits";

/**
 * The browser's half of the page-wait reading (AFK-14906): what a session's
 * page times, and when its reports leave. Fake timers run its frames and its
 * clock, so each wait is the time the test moved.
 */

const FRAME_MS = 16;
const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";

/** A transcript as the panel draws it: a row for each id it is handed, carrying that id, in a scroller. */
function Panel({ sessionId, loading = false, partial = false, rows, mounted, atEnd = true, idless = false }: { sessionId: string; loading?: boolean; partial?: boolean; rows: number; mounted: string[]; atEnd?: boolean; idless?: boolean }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const items = Array.from({ length: rows }, (_, i) => (i === rows - 1 && idless ? {} : { id: `i${i}` }));
  usePageWaits({ sessionId, loading, partial, items, scrollerRef, inputRef });
  return (
    <div>
      <div
        data-testid="scroller"
        data-at-end={atEnd ? "yes" : "no"}
        ref={(el) => {
          scrollerRef.current = el;
          if (!el) return;
          // jsdom lays nothing out: a scroller 2,000px tall showing its last 500, or its first.
          Object.defineProperty(el, "scrollHeight", { configurable: true, value: 2000 });
          Object.defineProperty(el, "clientHeight", { configurable: true, value: 500 });
          el.scrollTop = atEnd ? 1500 : 0;
        }}
      >
        {mounted.map((id) => (
          <div key={id} data-row={id} />
        ))}
      </div>
      <textarea ref={inputRef} aria-label="Message" />
    </div>
  );
}

const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `i${from + i}`);

type Sent = { engine: string; viewport: string; waits: { measure: string; band: string; ms: number[] }[] };
const reports = (): Sent[] =>
  vi
    .mocked(fetch)
    .mock.calls.filter((c) => c[0] === "/api/page-waits")
    .map((c) => JSON.parse(String((c[1] as RequestInit).body)) as Sent);

/** A key pressed in the box, stamped as a browser stamps it: on `performance.now()`'s clock. */
function press(textarea: HTMLTextAreaElement) {
  const e = new KeyboardEvent("keydown", { key: "a", bubbles: true });
  const at = performance.now();
  Object.defineProperty(e, "timeStamp", { value: at });
  act(() => {
    textarea.dispatchEvent(e);
  });
  return at;
}

const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
  resetPageWaits();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(min-width: 768px)", media: q }));
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(SAFARI);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("usePageWaits: an opening", () => {
  it("ends at the first frame with the newest row mounted and the scroller at its end, every row mounted", () => {
    const { rerender } = render(<Panel sessionId="s1" loading rows={0} mounted={[]} />);
    advance(300);
    rerender(<Panel sessionId="s1" rows={3} mounted={ids(0, 3)} />);
    advance(FRAME_MS * 4);
    expect(reports()).toEqual([{ engine: "webkit", viewport: "desktop", waits: [{ measure: "open", band: "under-500", ms: [expect.any(Number)] }] }]);
    // From the first render to the frame after the rows: the 300 ms the stream took, and a frame or two.
    expect(reports()[0].waits[0].ms[0]).toBeGreaterThanOrEqual(300 + FRAME_MS);
    expect(reports()[0].waits[0].ms[0]).toBeLessThanOrEqual(300 + FRAME_MS * 3);
    advance(PAGE_WAIT_PACE_MS * 3);
    // Once per opening: nothing more, and nothing while the page is idle.
    expect(reports()).toHaveLength(1);
  });

  it("ends so with only the last rows mounted, in the band of every row the transcript holds", () => {
    const { rerender } = render(<Panel sessionId="s1" loading rows={0} mounted={[]} />);
    advance(100);
    // Rows that stop short of the newest: not drawn yet.
    rerender(<Panel sessionId="s1" rows={3000} mounted={ids(2900, 2990)} />);
    advance(500);
    expect(reports()).toEqual([]);
    rerender(<Panel sessionId="s1" rows={3000} mounted={ids(2960, 3000)} />);
    advance(FRAME_MS * 4);
    const [r] = reports();
    expect(r.waits).toEqual([{ measure: "open", band: "over-2000", ms: [expect.any(Number)] }]);
    expect(r.waits[0].ms[0]).toBeGreaterThanOrEqual(600);
    expect(r.waits[0].ms[0]).toBeLessThanOrEqual(600 + FRAME_MS * 3);
  });

  it("ends at a long session's newest rows, and is reported in the band of the whole once that has come (AFK-15279)", () => {
    const { rerender } = render(<Panel sessionId="s1" loading rows={0} mounted={[]} />);
    advance(100);
    rerender(<Panel sessionId="s1" loading partial rows={60} mounted={ids(50, 60)} />);
    // Drawn, and nothing said yet of a transcript still on its way.
    advance(900);
    expect(reports()).toEqual([]);
    rerender(<Panel sessionId="s1" rows={3000} mounted={ids(2960, 3000)} />);
    advance(FRAME_MS * 4);
    expect(reports().map((r) => r.waits)).toEqual([[{ measure: "open", band: "over-2000", ms: [expect.any(Number)] }]]);
    expect(reports()[0].waits[0].ms[0]).toBeGreaterThanOrEqual(100 + FRAME_MS);
    expect(reports()[0].waits[0].ms[0]).toBeLessThanOrEqual(100 + FRAME_MS * 3);
  });

  it("goes on to the whole transcript's newest row where that comes before the first rows are drawn", () => {
    const { rerender } = render(<Panel sessionId="s1" loading partial rows={60} mounted={[]} />);
    advance(200);
    rerender(<Panel sessionId="s1" rows={600} mounted={ids(590, 600)} />);
    advance(FRAME_MS * 4);
    expect(reports().map((r) => r.waits)).toEqual([[{ measure: "open", band: "500-2000", ms: [expect.any(Number)] }]]);
    expect(reports()[0].waits[0].ms[0]).toBeGreaterThanOrEqual(200);
  });

  it("waits for the scroller to reach its end", () => {
    const { rerender } = render(<Panel sessionId="s1" rows={10} mounted={ids(0, 10)} atEnd={false} />);
    advance(1000);
    expect(reports()).toEqual([]);
    rerender(<Panel sessionId="s1" rows={10} mounted={ids(0, 10)} atEnd />);
    advance(FRAME_MS * 4);
    expect(reports()[0].waits[0].ms[0]).toBeGreaterThanOrEqual(1000);
  });

  it("starts the clock again for each session the same panel is handed, and reports each opening", () => {
    const { rerender } = render(<Panel sessionId="s1" rows={600} mounted={ids(590, 600)} />);
    advance(FRAME_MS * 4);
    expect(reports()).toHaveLength(1);
    rerender(<Panel sessionId="s2" loading rows={0} mounted={[]} />);
    advance(200);
    rerender(<Panel sessionId="s2" rows={5} mounted={ids(0, 5)} />);
    advance(FRAME_MS * 4);
    // The second opening waits out the first report's pace, then leaves on its own.
    expect(reports()).toHaveLength(1);
    advance(PAGE_WAIT_PACE_MS);
    expect(reports().map((r) => r.waits)).toEqual([
      [{ measure: "open", band: "500-2000", ms: [expect.any(Number)] }],
      [{ measure: "open", band: "under-500", ms: [expect.any(Number)] }],
    ]);
    expect(reports()[1].waits[0].ms[0]).toBeGreaterThanOrEqual(200);
  });

  it("ends at the scroller's end alone where the newest item has no id", () => {
    const { rerender } = render(<Panel sessionId="s1" rows={4} mounted={[]} idless atEnd={false} />);
    advance(400);
    expect(reports()).toEqual([]);
    rerender(<Panel sessionId="s1" rows={4} mounted={[]} idless atEnd />);
    advance(FRAME_MS * 4);
    expect(reports().map((r) => r.waits)).toEqual([[{ measure: "open", band: "under-500", ms: [expect.any(Number)] }]]);
  });

  it("drops an opening not drawn within a minute", () => {
    const { rerender } = render(<Panel sessionId="s1" rows={10} mounted={ids(0, 5)} />);
    advance(61_000);
    // Past a minute the page stops looking: no frame is left waiting.
    expect(vi.getTimerCount()).toBe(0);
    rerender(<Panel sessionId="s1" rows={10} mounted={ids(0, 10)} />);
    advance(PAGE_WAIT_PACE_MS);
    expect(reports()).toEqual([]);
  });

  it("drops an opening the page was hidden through", () => {
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { rerender } = render(<Panel sessionId="s1" loading rows={0} mounted={[]} />);
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    rerender(<Panel sessionId="s1" rows={3} mounted={ids(0, 3)} />);
    advance(PAGE_WAIT_PACE_MS * 2);
    expect(reports()).toEqual([]);
  });
});

describe("usePageWaits: keys in the message box", () => {
  const box = (c: HTMLElement) => c.querySelector("textarea") as HTMLTextAreaElement;

  it("times a key from its keydown to the frame after it, where the browser has no Event Timing", () => {
    expect(globalThis.PerformanceObserver?.supportedEntryTypes?.includes("event") ?? false).toBe(false);
    const { container } = render(<Panel sessionId="s1" rows={700} mounted={[]} atEnd={false} />);
    press(box(container));
    advance(FRAME_MS * 2 + KEY_SETTLE_MS);
    const [r] = reports();
    expect(r.waits).toEqual([{ measure: "key", band: "500-2000", ms: [expect.any(Number)] }]);
    expect(r.waits[0].ms[0]).toBeGreaterThan(0);
    expect(r.waits[0].ms[0]).toBeLessThanOrEqual(FRAME_MS * 2);
  });

  it("takes Event Timing's duration for a key where the browser reports one, and the frame's for a key it doesn't", () => {
    let deliver: ((entries: { name: string; startTime: number; duration: number }[]) => void) | null = null;
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        static supportedEntryTypes = ["event"];
        constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
          deliver = (entries) => cb({ getEntries: () => entries });
        }
        observe() {}
        disconnect() {}
      },
    );
    const { container } = render(<Panel sessionId="s1" rows={10} mounted={[]} atEnd={false} />);
    const slow = press(box(container));
    advance(FRAME_MS * 2);
    // Only an event of 16 ms or more gets an entry: the slow key's, a frame after its own.
    act(() => deliver!([{ name: "pointerdown", startTime: slow, duration: 500 }, { name: "keydown", startTime: slow, duration: 72 }]));
    press(box(container));
    advance(PAGE_WAIT_PACE_MS);
    // The slow key left at once, its entry settling it; the quick one waits out the pace.
    expect(reports().map((r) => r.waits)).toEqual([
      [{ measure: "key", band: "under-500", ms: [72] }],
      [{ measure: "key", band: "under-500", ms: [expect.any(Number)] }],
    ]);
    expect(reports()[1].waits[0].ms[0]).toBeLessThanOrEqual(FRAME_MS * 2);
  });

  it("ignores keys anywhere else on the page", () => {
    render(<Panel sessionId="s1" rows={10} mounted={[]} atEnd={false} />);
    const other = document.body.appendChild(document.createElement("input"));
    other.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    advance(PAGE_WAIT_PACE_MS);
    expect(reports()).toEqual([]);
    other.remove();
  });

  it("sends at most one report every 10 s while a person types, across panels and a switch of session, and none while idle", () => {
    const { container, rerender } = render(
      <>
        <Panel sessionId="s1" rows={10} mounted={[]} atEnd={false} />
        <Panel sessionId="s9" rows={10} mounted={[]} atEnd={false} />
      </>,
    );
    const sentAt: number[] = [];
    const watch = () => {
      if (reports().length > sentAt.length) sentAt.push(performance.now());
    };
    // 25 s of typing, a key every 150 ms, in both boxes in turn and the first panel switched to another session halfway.
    for (let i = 0; i < 166; i++) {
      if (i === 80) {
        rerender(
          <>
            <Panel sessionId="s2" rows={10} mounted={[]} atEnd={false} />
            <Panel sessionId="s9" rows={10} mounted={[]} atEnd={false} />
          </>,
        );
      }
      press(container.querySelectorAll("textarea")[i % 2] as HTMLTextAreaElement);
      for (let t = 0; t < 150; t += FRAME_MS) {
        advance(FRAME_MS);
        watch();
      }
    }
    for (let a = 1; a < sentAt.length; a++) expect(sentAt[a] - sentAt[a - 1]).toBeGreaterThanOrEqual(PAGE_WAIT_PACE_MS);
    expect(sentAt.length).toBe(3);
    // Idle: the last keys leave on the pace, then nothing.
    advance(PAGE_WAIT_PACE_MS);
    const settled = reports().length;
    advance(PAGE_WAIT_PACE_MS * 6);
    expect(reports()).toHaveLength(settled);
    expect(reports().flatMap((r) => r.waits.flatMap((w) => w.ms))).toHaveLength(166);
  });

  it("holds a report to its count of waits, dropping keys past it until the next report", () => {
    const { container } = render(<Panel sessionId="s1" rows={10} mounted={[]} atEnd={false} />);
    // A first key leaves at once, so the rest wait out the pace together.
    press(box(container));
    advance(FRAME_MS * 2 + KEY_SETTLE_MS);
    for (let i = 0; i < PAGE_WAIT_VALUES_MAX + 20; i++) press(box(container));
    advance(PAGE_WAIT_PACE_MS);
    expect(reports().map((r) => r.waits[0].ms.length)).toEqual([1, PAGE_WAIT_VALUES_MAX]);
  });

  it("sends what waits as the page goes, where the pace allows, and nothing where it doesn't", () => {
    const { container } = render(<Panel sessionId="s1" rows={10} mounted={[]} atEnd={false} />);
    press(box(container));
    advance(FRAME_MS * 2 + KEY_SETTLE_MS);
    press(box(container));
    advance(FRAME_MS * 2 + KEY_SETTLE_MS);
    // Within the pace: the waiting key goes with the page.
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(reports()).toHaveLength(1);
    advance(PAGE_WAIT_PACE_MS);
    expect(reports()).toHaveLength(2);
    press(box(container));
    advance(FRAME_MS * 2 + KEY_SETTLE_MS + PAGE_WAIT_PACE_MS / 2);
    // Past the pace again, a page going sends at once.
    vi.mocked(fetch).mockClear();
    advance(PAGE_WAIT_PACE_MS / 2 - 1);
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(reports()).toHaveLength(1);
  });

  it("sends nothing from a browser whose engine it can't name", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("curl/8.7.1");
    const { container } = render(<Panel sessionId="s1" rows={10} mounted={[]} atEnd={false} />);
    press(box(container));
    advance(PAGE_WAIT_PACE_MS);
    expect(reports()).toEqual([]);
  });

  it("carries the engine, viewport and band, and no person, session or words", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q }));
    const { container } = render(<Panel sessionId="session-secret-id" rows={10} mounted={[]} atEnd={false} />);
    const t = box(container);
    t.value = "my private words";
    press(t);
    advance(PAGE_WAIT_PACE_MS);
    const [call] = vi.mocked(fetch).mock.calls.filter((c) => c[0] === "/api/page-waits");
    const body = String((call[1] as RequestInit).body);
    expect(Object.keys(JSON.parse(body))).toEqual(["engine", "viewport", "waits"]);
    expect(JSON.parse(body)).toMatchObject({ engine: "webkit", viewport: "phone" });
    expect(body).not.toContain("session-secret-id");
    expect(body).not.toContain("private");
  });
});
