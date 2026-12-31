// @vitest-environment jsdom
//
// AFK-14903: a session's transcript draws only the rows near the screen,
// through virtua, the earlier ones as a person scrolls up to them; and what a
// person opened in a row is as they left it once the row scrolls out of the
// window and back.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SessionPanel from "./SessionPanel";
import { stubViewport } from "./test-viewport";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import { Transcript } from "@/lib/transcript";

class FakeEventSource {
  static last: FakeEventSource;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  static readonly CLOSED = 2;
  readyState = 0;
  private listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  state(events: SessionEvent[]) {
    const frame = { kind: "delta", seq: events.at(-1)?.seq ?? 0, events };
    this.named("state", frame);
  }
  named(type: string, data: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(data) } as MessageEvent);
  }
}

const at = "2026-12-23T00:00:00.000Z";
const event = (seq: number, type: string, payload: unknown): SessionEvent => ({ seq, sessionId: "s1", type, payload, createdAt: at }) as SessionEvent;
const LONG_PROMPT = Array.from({ length: 400 }, (_, i) => `Line ${i} of the opening prompt.`).join("\n\n");
const LONG_OUT = Array.from({ length: 40 }, (_, i) => `out line ${i}`).join("\n");

/**
 * A transcript of `turns` turns after afk's long opening prompt: each a
 * person's message, then a thinking block, a reply and a Bash call with a long
 * OUT, so it holds two groups a turn.
 */
function transcript(turns: number): SessionEvent[] {
  const events = [event(1, "status", { status: "running" }), event(2, "user_input", { text: LONG_PROMPT, wake: true })];
  for (let i = 0; i < turns; i++) {
    const seq = () => events.length + 1;
    events.push(event(seq(), "user_input", { text: `message ${i}`, person: { id: "p-sam", name: "Sam Okafor" } }));
    events.push(
      event(seq(), "sdk", {
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: `thought ${i}` },
            { type: "text", text: `reply ${i}` },
            { type: "tool_use", id: `tool-${i}`, name: "Bash", input: { command: `echo ${i}` } },
          ],
        },
      }),
    );
    events.push(event(seq(), "sdk", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `tool-${i}`, content: LONG_OUT }] } }));
  }
  return events;
}

/** Lets a scroll event and the renders it leads to run, two tasks deep. */
async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function scroller(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[class*="scrollbar-gutter"]');
  if (!el) throw new Error("no transcript scroller on screen");
  return el;
}

const realRect = HTMLElement.prototype.getBoundingClientRect;

/**
 * Gives the scroller a scroll position jsdom keeps, and a height read from
 * what virtua lays out, so the panel's pin and virtua both see the view move.
 */
function scrollable(el: HTMLElement) {
  let top = 0;
  let pending: ReturnType<typeof setTimeout> | null = null;
  const height = () => {
    const list = el.querySelector<HTMLElement>('[style*="overflow-anchor"]');
    return parseFloat(list?.style.height ?? "0");
  };
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: height });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = Math.max(0, Math.min(v, height() - 800));
      // As a browser does, after the write rather than inside it, so a write
      // the panel makes while React commits reaches virtua once it has.
      if (!pending) pending = setTimeout(() => {
        pending = null;
        el.dispatchEvent(new Event("scroll"));
      }, 0);
    },
  });
  // What the scroller holds sits up the screen by as far as it has scrolled,
  // which useStartMargin reads to find where the rows start below the lines
  // above them.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const r = realRect.call(this);
    return this !== el && el.contains(this) ? ({ x: r.x, y: r.y - top, left: r.left, right: r.right, width: r.width, height: r.height, top: r.top - top, bottom: r.bottom - top, toJSON: () => ({}) } as DOMRect) : r;
  });
  // virtua corrects for a row it measured with these, as a browser takes them.
  el.scrollBy = ((o: ScrollToOptions) => {
    el.scrollTop = top + (o.top ?? 0);
  }) as typeof el.scrollBy;
  el.scrollTo = ((o: ScrollToOptions) => {
    el.scrollTop = o.top ?? top;
  }) as typeof el.scrollTo;
}

/** A person's wheel takes the view to `top`. */
async function scrollTo(top: number) {
  act(() => {
    fireEvent.wheel(scroller());
    scroller().scrollTop = top;
  });
  await settle();
}

async function opened(turns: number) {
  const view = render(<SessionPanel sessionId="s1" />);
  await settle();
  scrollable(scroller());
  act(() => FakeEventSource.last.state(transcript(turns)));
  await settle();
  return view;
}

beforeEach(() => {
  // A frame comes a task later, as in a browser: run at once, the opening's
  // timer (AFK-14906) would ask for its next frame inside this one, to its cap.
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response));
  // An 800px transcript of rows virtua reads as 40px each until measured.
  stubViewport(800);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("the transcript, windowed", () => {
  it("draws as many rows at 300 turns as at 30, and opens at the newest", async () => {
    const { container: few } = await opened(30);
    const drawnFew = few.querySelectorAll("[data-row]").length;
    const elementsFew = few.querySelectorAll("*").length;
    cleanup();
    const { container } = await opened(300);
    const drawn = container.querySelectorAll("[data-row]");
    expect(drawn.length).toBeGreaterThan(5);
    // An 800px view of 40px rows, and virtua's buffer either side.
    expect(drawn.length).toBeLessThan(60);
    // Ten times the turns draws about as much: virtua's buffer leans the way the view last moved, so not exactly.
    expect(drawn.length).toBeLessThan(drawnFew * 1.5);
    expect(container.querySelectorAll("*").length).toBeLessThan(elementsFew * 1.5);
    // The pin took it to the end: the newest turn's rows are drawn, the first's are not.
    expect(screen.getByText("reply 299")).toBeTruthy();
    expect(screen.queryByText("message 0")).toBeNull();
    // The newest row, the last call, carries its id where it is drawn (AFK-14906).
    expect(container.querySelector(`[data-row="${transcript(300).length - 1}.2"]`)).not.toBeNull();
  });

  it("draws the earlier rows as the view scrolls up to them", async () => {
    await opened(100);
    expect(screen.queryByText("message 0")).toBeNull();
    await scrollTo(0);
    expect(screen.getByText("message 0")).toBeTruthy();
    expect(screen.queryByText("reply 99")).toBeNull();
  });
});

describe("a long session's newest rows, until its transcript comes (AFK-15279)", () => {
  /** One turn of `calls` calls, each a thinking block, a reply and a Bash call, so one stretch of the timeline. */
  function oneTurn(calls: number): SessionEvent[] {
    const [status, prompt, ask, ...rest] = transcript(calls);
    return [status, prompt, ask, ...rest.filter((e) => e.type !== "user_input")];
  }
  const agenda = (seq: number): SessionEvent =>
    event(seq, "sdk", { type: "assistant", message: { content: [{ type: "tool_use", id: "agenda", name: "mcp__harness__set_agenda", input: { decisions: [{ decision: "Which way in" }] } }] } });
  /** The rows the events after `from` fold to alone, as the server sends them. */
  function tailOf(events: SessionEvent[], from: number) {
    const t = new Transcript();
    for (const e of events.slice(from)) t.apply(e);
    return { items: t.items };
  }
  const visible = (text: string) => screen.getByText(text).closest<HTMLElement>("[data-row]")!;

  it("stay the elements they were, opened as they were and where they were, once earlier rows join their stretch", async () => {
    const events = oneTurn(200);
    render(<SessionPanel sessionId="s1" />);
    await settle();
    scrollable(scroller());
    act(() => FakeEventSource.last.named("tail", tailOf(events, events.length - 60)));
    await settle();
    // Opened at the newest row, and only it and those before it are here.
    expect(screen.getByText("reply 199")).toBeTruthy();
    expect(screen.queryByText("Loading transcript…")).toBeNull();

    // A person scrolls up, and opens a call's OUT.
    const end = scroller().scrollHeight;
    await scrollTo(end - 800 - 1_000);
    const top = scroller().scrollTop;
    const row = screen.getAllByTitle("Click to expand")[2].closest<HTMLElement>("[data-row]")!;
    fireEvent.click(row.querySelector('[title="Click to expand"]')!);
    const id = row.getAttribute("data-row");
    const fromEnd = scroller().scrollHeight - top;

    act(() => FakeEventSource.last.state(events));
    await settle();
    expect(scroller().scrollHeight).toBeGreaterThan(end * 2);
    expect(document.querySelector(`[data-row="${id}"]`)).toBe(row);
    expect(row.querySelector('[title="Click to collapse"]')).not.toBeNull();
    expect(scroller().scrollHeight - scroller().scrollTop).toBe(fromEnd);
    // The rest is above.
    await scrollTo(0);
    expect(screen.getByText("reply 0")).toBeTruthy();
  });

  it("leave a view at the end at the end", async () => {
    const events = oneTurn(200);
    render(<SessionPanel sessionId="s1" />);
    await settle();
    scrollable(scroller());
    act(() => FakeEventSource.last.named("tail", tailOf(events, events.length - 60)));
    await settle();
    const newest = visible("reply 199");
    act(() => FakeEventSource.last.state(events));
    await settle();
    expect(visible("reply 199")).toBe(newest);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - 800);
  });

  it("say nothing else of the session: no agenda and no message box before its transcript", async () => {
    const events = [...oneTurn(60)];
    events.push(agenda(events.at(-1)!.seq + 1));
    render(<SessionPanel sessionId="s1" />);
    await settle();
    scrollable(scroller());
    act(() => FakeEventSource.last.named("tail", tailOf(events, events.length - 60)));
    await settle();
    expect(screen.getByText("reply 59")).toBeTruthy();
    expect(document.querySelector("textarea")).toBeNull();
    // The strip's count, not the call's own row in the transcript.
    const strips = () => screen.queryAllByText("0 of ~1").filter((e) => !e.closest("[data-row]"));
    expect(strips()).toEqual([]);
    act(() => FakeEventSource.last.state(events));
    await settle();
    expect(document.querySelector("textarea")).not.toBeNull();
    expect(strips()).toHaveLength(1);
  });
});

describe("a row a person can press, among a long session's newest", () => {
  it("offers its press only once the whole transcript has come (AFK-15279)", async () => {
    const answered = { kind: "origin_answer", id: "7", origin: "AFK-9", question: { question: "Which way?", options: [{ label: "This" }, { label: "That" }] }, answer: "This", why: null, overridden: null };
    const t = new Transcript();
    t.items = [answered as never];
    render(<SessionPanel sessionId="s1" />);
    await settle();
    scrollable(scroller());
    act(() => FakeEventSource.last.named("tail", { items: [answered] }));
    await settle();
    expect(screen.getByText("This")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Override" })).toBeNull();
    act(() => FakeEventSource.last.named("state", { kind: "snapshot", seq: 7, status: "running", snapshot: t.snapshot() }));
    await settle();
    expect(screen.getByRole("button", { name: "Override" })).toBeTruthy();
  });
});

describe("a row's own open state", () => {
  it("is as a person left it after the row scrolls out of the window and back", async () => {
    await opened(100);
    await scrollTo(0);

    // afk's prompt opened whole.
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByText(/Line 399 of/)).toBeTruthy();
    // The first thinking block opened.
    const thinking = screen.getAllByText("Thinking")[0].closest("details")!;
    thinking.open = true;
    fireEvent(thinking, new Event("toggle"));
    // The first call's detail opened on a phone, and its OUT expanded.
    fireEvent.click(screen.getAllByRole("button", { name: "Show Bash detail" })[0]);
    fireEvent.click(screen.getAllByTitle("Click to expand")[0]);
    expect(screen.getByTitle("Click to collapse")).toBeTruthy();

    await scrollTo(1e9);
    expect(screen.queryByText("message 0")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();

    await scrollTo(0);
    expect(screen.getByRole("button", { name: "Show less" })).toBeTruthy();
    expect(screen.getByText(/Line 399 of/)).toBeTruthy();
    expect(screen.getAllByText("Thinking")[0].closest("details")!.open).toBe(true);
    expect(screen.getAllByRole("button", { name: /Bash detail/ })[0].getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("button", { name: /Bash detail/ })[1].getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByTitle("Click to collapse")).toHaveLength(1);
    // What nobody opened stays shut.
    expect(screen.getAllByText("Thinking")[1].closest("details")!.open).toBe(false);
  });

  it("starts shut for another session's rows of the same ids", async () => {
    const { rerender } = await opened(3);
    await scrollTo(0);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByRole("button", { name: "Show less" })).toBeTruthy();
    rerender(<SessionPanel sessionId="s2" />);
    await settle();
    scrollable(scroller());
    act(() => FakeEventSource.last.state(transcript(3)));
    await settle();
    await scrollTo(0);
    expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy();
  });
});

describe("a stretch of the agent's rows", () => {
  it("marks its first and last rows, which the line joining them reads, and a row alone as both", async () => {
    render(<SessionPanel sessionId="s1" />);
    await settle();
    scrollable(scroller());
    act(() =>
      FakeEventSource.last.state([
        event(1, "status", { status: "running" }),
        event(2, "user_input", { text: "go", person: { id: "p-sam", name: "Sam Okafor" } }),
        event(3, "sdk", { type: "assistant", message: { content: [{ type: "text", text: "one" }, { type: "text", text: "two" }, { type: "text", text: "three" }] } }),
        event(4, "user_input", { text: "and", person: { id: "p-sam", name: "Sam Okafor" } }),
        event(5, "sdk", { type: "assistant", message: { content: [{ type: "text", text: "alone" }] } }),
      ]),
    );
    await settle();
    const box = (text: string) => screen.getByText(text).closest(".cc-group")!.className.split(" ").filter((c) => c.startsWith("cc-group-"));
    expect(box("one")).toEqual(["cc-group-start"]);
    expect(box("two")).toEqual([]);
    expect(box("three")).toEqual(["cc-group-end"]);
    expect(box("alone")).toEqual(["cc-group-start", "cc-group-end"]);
  });
});
