// @vitest-environment jsdom
//
// AFK-14902: a stream frame or a key renders only what it changed. A run of
// people's messages renders again only where one of its rows is new, so a
// streamed delta renders as many components at three times the rows; and
// the message box holds its own words, so a key renders the box and none of
// the panel around it.

import { rendersDuring } from "./test-renders";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SessionPanel from "./SessionPanel";
import type { SessionEvent } from "@/lib/domain/chrome-status";

// Every row of the transcript drawn, as before it was windowed (AFK-14903).
vi.mock("virtua", async (real) => ({ ...(await real()), ...(await import("./test-virtua")) }));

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
    for (const fn of this.listeners.get("state") ?? []) fn({ data: JSON.stringify(frame) } as MessageEvent);
  }
  emit(event: SessionEvent) {
    this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
  }
}

const at = "2026-12-23T00:00:00.000Z";
const event = (seq: number, type: string, payload: unknown): SessionEvent => ({ seq, sessionId: "s1", type, payload, createdAt: at }) as SessionEvent;
const sdk = (seq: number, payload: unknown) => event(seq, "sdk", payload);
const said = (seq: number, text: string) => event(seq, "user_input", { text, person: { id: "p-sam", name: "Sam Okafor" } });
const answered = (seq: number, text: string) => sdk(seq, { type: "assistant", message: { content: [{ type: "text", text }] } });
const textStart = (seq: number) => sdk(seq, { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } });
const textDelta = (seq: number, text: string) =>
  sdk(seq, { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });

/** A transcript of `turns` people's messages, each with a reply, so it holds `turns` runs of bubbles and as many timeline groups. */
function transcript(turns: number): SessionEvent[] {
  const events = [event(1, "status", { status: "running" })];
  for (let i = 0; i < turns; i++) events.push(said(events.length + 1, `message ${i}`), answered(events.length + 2, `reply ${i}`));
  return events;
}

async function opened(turns: number) {
  render(<SessionPanel sessionId="s1" />);
  act(() => FakeEventSource.last.state(transcript(turns)));
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
  return transcript(turns).length;
}

const box = () => screen.getByPlaceholderText("Queue another message…") as HTMLTextAreaElement;

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("what a stream frame renders", () => {
  /** What one streamed delta renders, on a transcript of `turns` turns. */
  async function deltaRenders(turns: number): Promise<string[]> {
    const seq = await opened(turns);
    act(() => FakeEventSource.last.emit(textStart(seq + 1)));
    const renders = rendersDuring(() => act(() => FakeEventSource.last.emit(textDelta(seq + 2, "more"))));
    cleanup();
    return renders;
  }

  it("renders as many components at three times the rows", async () => {
    const few = await deltaRenders(8);
    const many = await deltaRenders(24);
    expect(many.length).toBe(few.length);
    expect(few.filter((name) => name === "PeopleRun")).toEqual([]);
  });
});

describe("what a key renders", () => {
  async function keyRenders(turns: number): Promise<string[]> {
    await opened(turns);
    const renders = rendersDuring(() => fireEvent.change(box(), { target: { value: "h" } }));
    cleanup();
    return renders;
  }

  it("renders the message box and nothing else of the panel, however long the transcript", async () => {
    const few = await keyRenders(8);
    const many = await keyRenders(24);
    expect(many.length).toBe(few.length);
    expect(few).toContain("MessageBox");
    expect(few).not.toContain("SessionPanelView");
    expect(few).not.toContain("ModelPicker");
  });
});

describe("the message box's words", () => {
  it("keeps a draft hidden under an open card, and shows it again once the card folds", async () => {
    const seq = await opened(1);
    fireEvent.change(box(), { target: { value: "half a thought" } });
    act(() => FakeEventSource.last.emit(event(seq + 1, "permission_request", { requestId: "req-1", toolName: "Bash", input: { command: "ls" } })));
    // Over a draft it arrives folded; opened, it takes the box's place.
    expect(screen.queryByText("Allow this Bash command?")).toBeNull();
    act(() => fireEvent.click(screen.getByText("Claude needs permission")));
    expect(screen.getByText("Allow this Bash command?")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Queue another message…")).toBeNull();
    act(() => fireEvent.click(screen.getByText("Claude needs permission")));
    expect(box().value).toBe("half a thought");
  });

  it("opens a card that arrives over an empty box", async () => {
    const seq = await opened(1);
    act(() => FakeEventSource.last.emit(event(seq + 1, "permission_request", { requestId: "req-1", toolName: "Bash", input: { command: "ls" } })));
    expect(screen.getByText("Allow this Bash command?")).toBeTruthy();
  });

  it("shows Stop only while the box is empty", async () => {
    await opened(1);
    expect(screen.getByLabelText("Stop")).toBeTruthy();
    fireEvent.change(box(), { target: { value: "and another thing" } });
    expect(screen.queryByLabelText("Stop")).toBeNull();
    expect(screen.getByLabelText("Send")).toBeTruthy();
    fireEvent.change(box(), { target: { value: "  " } });
    expect(screen.getByLabelText("Stop")).toBeTruthy();
  });
});
