// @vitest-environment jsdom
//
// A smoke test for the seam between `SessionPanel` and `useLiveSession`: the
// panel reads a dozen fields off the hook, and a mis-wired one is invisible to
// the type checker only if it type-checks — but a stale render, a composer
// that never enables, or a stop button that never appears is not. This mounts
// the real panel against a fake wire and drives it through the states the
// composer keys off.

import { COMMAND_FIELDS_REFUSED, formatCommandRouted } from "@/lib/command-outcome";
import { Profiler, createElement, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SessionPanel from "./SessionPanel";
import { UNHEARD, UNHEARD_MS } from "@/lib/session-client";
import { YouProvider } from "./you-context";
import { draftsFor, readDraft, writeDraft } from "@/lib/drafts";
import { CARD_FAILED, CARD_GONE } from "./QuestionCard";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import { expectAccessible } from "./test-a11y";
import { STORED_LINE } from "@/lib/stored-line";

// Every row of the transcript drawn, as before it was windowed (AFK-14903).
vi.mock("virtua", async (real) => ({ ...(await real()), ...(await import("./test-virtua")) }));

/**
 * Every Markdown the panel renders, counted, its text recorded, and passed
 * through to the real one: a finished text row is a Markdown, so a count that
 * does not move is a row that did not render again (AFK-730). A streaming row
 * is one too (AFK-757), so a test about finished rows counts by text.
 */
const markdownRenders = vi.hoisted(() => ({ n: 0, texts: [] as string[] }));
vi.mock("./Markdown", async (importOriginal) => {
  const real = await importOriginal<typeof import("./Markdown")>();
  return {
    ...real,
    default: (props: ComponentProps<typeof real.default>) => {
      markdownRenders.n += 1;
      markdownRenders.texts.push(props.children);
      return createElement(real.default, props);
    },
  };
});

// jsdom has no layout for mermaid to measure: a diagram is its source, marked.
vi.mock("mermaid", () => ({
  default: {
    initialize: () => {},
    render: async (id: string, chart: string) => ({
      svg: `<svg data-testid="diagram" data-id="${id}">${chart}</svg>`,
    }),
  },
}));

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  static readonly CLOSED = 2;
  readyState = 0;
  private listeners = new Map<string, ((e: MessageEvent) => void)[]>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  /** A reply that isn't a 200 event stream: the browser closes the stream for good and says only "error". */
  fail() {
    this.close();
    this.onerror?.();
  }
  /** Whether the `state` frame has come: a server sends it before anything live (AFK-139). */
  private stated = false;
  /** A live event, after an empty `state` frame where none has come yet, as a server sends them. */
  emit(event: SessionEvent) {
    if (!this.stated) this.emitNamed("state", stateFrame());
    this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
  }
  emitNamed(type: string, data: unknown) {
    if (type === "state") this.stated = true;
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ data: JSON.stringify(data) } as MessageEvent);
    }
    // An opening `detached` comes just before the `state` frame (the stream route).
    if (type === "detached" && !this.stated) this.emitNamed("state", stateFrame());
  }
  static get last(): FakeEventSource {
    return FakeEventSource.instances[FakeEventSource.instances.length - 1];
  }
}

/** The stream's first frame, as the hook reads it. */
function stateFrame(events: SessionEvent[] = []) {
  return {
    kind: "delta",
    seq: events.length > 0 ? events[events.length - 1].seq : 0,
    events,
  };
}

function statusEvent(seq: number, status: string): SessionEvent {
  return {
    seq,
    sessionId: "s1",
    type: "status",
    payload: { status },
    createdAt: "2026-08-27T00:00:00.000Z",
  };
}

function permissionEvent(
  seq: number,
  requestId: string,
  toolName: string,
  input: unknown,
): SessionEvent {
  return {
    seq,
    sessionId: "s1",
    type: "permission_request",
    payload: { requestId, toolName, input },
    createdAt: "2026-08-27T00:00:00.000Z",
  };
}

/** A tool call, as the SDK reports one — which is how an agenda arrives. */
function toolEvent(seq: number, name: string, input: unknown): SessionEvent {
  return {
    seq,
    sessionId: "s1",
    type: "sdk",
    payload: {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: `t${seq}`, name, input }] },
    },
    createdAt: "2026-08-27T00:00:00.000Z",
  };
}

function agendaEvent(seq: number, decisions: { decision: string; answer?: string }[]) {
  return toolEvent(seq, "mcp__harness__set_agenda", { decisions });
}

/** The human speaking — the thing that ends a grill (AFK-97). */
function userEvent(seq: number, text: string): SessionEvent {
  return {
    seq,
    sessionId: "s1",
    type: "user_input",
    payload: { text },
    createdAt: "2026-08-27T00:00:00.000Z",
  };
}

const questions = [
  {
    question: "Which approach?",
    header: "Approach",
    options: [{ label: "Rewrite" }, { label: "Patch" }],
  },
  {
    question: "How much scope?",
    header: "Scope",
    options: [{ label: "Just the card" }, { label: "The whole panel" }],
  },
  {
    question: "Which tests?",
    header: "Tests",
    options: [{ label: "Unit only" }, { label: "Unit and end-to-end" }],
  },
];

function fetchCalls() {
  return (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls;
}

function interrupts(): number {
  return fetchCalls().filter((c) => String(c[0]).endsWith("/interrupt")).length;
}

/** The body of the one POST to /permission. */
function permissionPost(): Record<string, unknown> {
  const call = fetchCalls().find((c) => String(c[0]).endsWith("/permission"));
  if (!call) throw new Error("nothing was posted to /permission");
  return JSON.parse(String((call[1] as { body: unknown }).body));
}

/** The body of the one POST to /answer — where a question card's press goes. */
function answerPost(): Record<string, unknown> {
  const call = fetchCalls().find((c) => String(c[0]).endsWith("/answer"));
  if (!call) throw new Error("nothing was posted to /answer");
  return JSON.parse(String((call[1] as { body: unknown }).body));
}

/**
 * Frames run at once, so a test asserts straight after it emits. A test that
 * wants to see what one frame batches holds them here and runs them itself.
 */
let heldFrames: FrameRequestCallback[] | null = null;

/**
 * Lets the panel's first reads answer (AFK-8507): until the stored cards are
 * read, the foot reads Loading… where the composer would be.
 */
async function storedRead() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

beforeEach(() => {
  heldFrames = null;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    if (heldFrames) return heldFrames.push(cb);
    cb(0);
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response),
  );
  // jsdom has neither, and the panel's scroll-pinning observes its content.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // A test drawn for a person keeps their drafts (AFK-3092): none outlives it.
  localStorage.clear();
});


/** The card's own scroller — the div the question body sits in. */
function cardScroller(): HTMLElement {
  const el = document.querySelector("div.mb-2.min-h-0.flex-1.overflow-y-auto");
  if (!el) throw new Error("no card scroller on screen");
  return el as HTMLElement;
}

describe("SessionPanel against the wire", () => {
  it("mounts, opens a stream, and offers a composer", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    expect(FakeEventSource.last.url).toBe("/api/sessions/s1/stream?from=0");
    // Until the stream's first frame nothing knows what the session is doing
    // (AFK-9115): Loading… stands in the composer's place.
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    // The first frame leaves it on `starting`, busy until a live event says
    // otherwise, so it does not flash an idle composer at a session mid-turn.
    act(() => {
      FakeEventSource.last.emitNamed("state", stateFrame());
    });
    const box = screen.getByPlaceholderText("Queue another message…");
    expect((box as HTMLTextAreaElement).disabled).toBe(false);

    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    expect(screen.getByPlaceholderText("Ask Claude…")).toBeTruthy();
    expect(screen.getByLabelText("Send")).toBeTruthy();
  });

  it("calls the agent by name on a Kiro session, and Claude on a Claude Code one (AFK-6741)", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    const init = (seq: number, engine?: string): SessionEvent => ({
      seq,
      sessionId: "s1",
      type: "sdk",
      payload: { type: "system", subtype: "init", model: "claude-opus-5.5", ...(engine ? { afk_engine: engine } : {}) },
      createdAt: "2026-08-27T00:00:00.000Z",
    });
    act(() => {
      FakeEventSource.last.emit(init(1, "kiro"));
      FakeEventSource.last.emit(statusEvent(2, "running"));
    });
    expect(screen.getByText("The agent is working")).toBeTruthy();
    expect(screen.getByText("session started · Kiro · claude-opus-5.5")).toBeTruthy();
    act(() => {
      FakeEventSource.last.emit(statusEvent(3, "idle"));
    });
    expect(screen.getByPlaceholderText("Ask the agent…")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Ask Claude…")).toBeNull();
  });

  /* AFK-8599: an exploration that can't be resumed names the engine that ran it, and so does its unset picker. */
  describe("an exploration that can't be resumed", () => {
    const catalogue = (body: unknown) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => (String(url) === "/api/settings/models" ? body : {}) }) as Response),
      );
    const kiroInit: SessionEvent = {
      seq: 1,
      sessionId: "s1",
      type: "sdk",
      payload: { type: "system", subtype: "init", model: "claude-opus-5.5", afk_engine: "kiro" },
      createdAt: "2026-08-27T00:00:00.000Z",
    };

    it("names Kiro on a Kiro session afk lost", async () => {
      catalogue({ models: [] });
      render(<SessionPanel sessionId="s1" />);
      act(() => {
        FakeEventSource.last.emit(kiroInit);
        FakeEventSource.last.emitNamed("detached", { resumable: false, why: "lost" });
      });
      await act(async () => {});
      expect(screen.getByText("Kiro no longer has this conversation")).toBeTruthy();
      expect(screen.queryByText(/Claude Code/)).toBeNull();
    });

    /* AFK-9143: no age cuts a Kiro conversation, so too old is only ever Claude Code's. */
    it("names Claude Code's 30 days wherever afk calls one too old", async () => {
      catalogue({ models: [] });
      render(<SessionPanel sessionId="s1" />);
      act(() => {
        FakeEventSource.last.emit(kiroInit);
        FakeEventSource.last.emitNamed("detached", { resumable: false, why: "too_old" });
      });
      await act(async () => {});
      expect(screen.getByText("Too old to resume — Claude Code stores a conversation for 30 days")).toBeTruthy();
      expect(screen.queryByText(/afk resumes a conversation/)).toBeNull();
    });

    it("names Kiro, and the catalogue's unset words, where one never started on a Kiro seat", async () => {
      catalogue({ models: [], kiro: { account: "Seat", defaultFamily: "Sonnet" } });
      render(<SessionPanel sessionId="s1" />);
      act(() => {
        FakeEventSource.last.emitNamed("detached", { resumable: false, why: "lost" });
      });
      await act(async () => {});
      expect(screen.getByText("Kiro no longer has this conversation")).toBeTruthy();
      expect(screen.getByText("Default (Sonnet)")).toBeTruthy();
      expect(screen.queryByText(/Claude Code/)).toBeNull();
    });

    it("keeps Claude Code's words on Claude Code's catalogue", async () => {
      catalogue({ models: [] });
      render(<SessionPanel sessionId="s1" />);
      act(() => {
        FakeEventSource.last.emitNamed("detached", { resumable: false, why: "lost" });
      });
      await act(async () => {});
      expect(screen.getByText("Claude Code no longer has this conversation")).toBeTruthy();
      expect(screen.getByText("Claude Code's default")).toBeTruthy();
      act(() => {
        FakeEventSource.last.emitNamed("detached", { resumable: false, why: "too_old" });
      });
      expect(screen.getByText("Too old to resume — Claude Code stores a conversation for 30 days")).toBeTruthy();
    });
  });

  it("swaps Send for Stop while the session is working", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
    });
    expect(screen.getByLabelText("Stop")).toBeTruthy();
    expect(screen.queryByLabelText("Send")).toBe(null);
    // The placeholder is the panel's other read of `busy`.
    expect(screen.getByPlaceholderText("Queue another message…")).toBeTruthy();
  });

  it("draws a saved peer's message as an info line with when it was sent (AFK-7385)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 16, 15, 0));
    try {
      render(<SessionPanel sessionId="s1" />);
      act(() => {
        FakeEventSource.last.emit({
          seq: 1,
          sessionId: "s1",
          type: "peer_message_saved",
          payload: { from: "afk/do/AFK-1234", text: "Plan: touching a.ts.", sentAt: new Date(2026, 10, 16, 14, 2).toISOString() },
          createdAt: "2026-11-16T15:00:00.000Z",
        });
      });
      expect(screen.getByText(/message from/).closest("p")!.textContent).toBe("message from afk/do/AFK-1234 · Plan: touching a.ts. · sent 14:02");
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks the row that draws the newest item with its id, a person's, a tool's or a line's (AFK-14906)", () => {
    const { container } = render(<SessionPanel sessionId="s1" />);
    const newest = () => [...container.querySelectorAll("[data-row]")].map((el) => el.getAttribute("data-row")).pop();
    act(() => FakeEventSource.last.emit(userEvent(1, "Look at the board")));
    expect(newest()).toBe("1");
    act(() => FakeEventSource.last.emit(toolEvent(2, "Read", { file_path: "/x.ts" })));
    expect(newest()).toBe("2");
    act(() => {
      FakeEventSource.last.emit({ seq: 3, sessionId: "s1", type: "peer_message_saved", payload: { from: "afk/do/AFK-1", text: "Plan.", sentAt: "2026-11-16T14:02:00.000Z" }, createdAt: "2026-11-16T15:00:00.000Z" });
    });
    expect(newest()).toBe("3");
    expect(container.querySelector('[data-row="3"]')!.textContent).toContain("Plan.");
  });

  it("draws a file held for the turn's end beneath its bubble, in each state it moves through (AFK-13833)", () => {
    render(<SessionPanel sessionId="s1" />);
    const pdf = { id: "a1", name: "report.pdf", mediaType: "application/pdf", size: 9 };
    const emit = (seq: number, type: string, payload: unknown) =>
      act(() => FakeEventSource.last.emit({ seq, sessionId: "s1", type, payload, createdAt: "2026-12-11T15:32:00.000Z" }));
    emit(1, "user_input", { text: "Read this", attachments: [pdf], held: true });
    expect(screen.getByText("Waiting for the agent's turn to end to send report.pdf.")).toBeTruthy();
    emit(2, "held_carried", { seqs: [1] });
    expect(screen.getByText("report.pdf will go when the session starts again.")).toBeTruthy();
    emit(3, "held_sent", { seqs: [1], how: "start" });
    expect(screen.getByText("Sent report.pdf.")).toBeTruthy();
    emit(4, "user_input", { text: "And this", attachments: [{ ...pdf, id: "a2", name: "notes.txt", mediaType: "text/plain" }], held: true });
    emit(5, "held_sent", { seqs: [4], how: "turn" });
    expect(screen.getByText("Sent notes.txt when the turn ended.")).toBeTruthy();
    emit(6, "user_input", { text: "And these", attachments: [pdf, { ...pdf, id: "a3", name: "shot.png", mediaType: "image/png" }], held: true });
    emit(7, "held_refused", { seqs: [6], reason: "its todo is closed, so the session takes no more messages" });
    expect(screen.getByText("report.pdf couldn't be sent: its todo is closed, so the session takes no more messages.").className).toContain("text-destructive");
  });

  it("offers Start again on a first turn a restart took, posts it, and withdraws it once it starts (AFK-5904)", async () => {
    render(
      <YouProvider you={{ id: "p1", name: "Laurence", signIn: "laurence@example.com", signOut: null }}>
        <SessionPanel sessionId="s1" />
      </YouProvider>,
    );
    const event = (seq: number, type: string, payload: unknown): SessionEvent => ({ seq, sessionId: "s1", type, payload, createdAt: "2026-11-17T21:00:00.000Z" });
    act(() => {
      FakeEventSource.last.emit(userEvent(1, "Why is the queue slow?"));
      FakeEventSource.last.emit(
        event(2, "first_start_lost", {
          why: "the platform restarted before this turn finished, while waiting for room in Acme's cell",
          again: "it was started again once already, and that start was lost too",
        }),
      );
      FakeEventSource.last.emitNamed("detached", { resumable: false });
    });
    const row = screen.getByTestId("start-again");
    expect(row.textContent).toContain(
      "The first message went unanswered: the platform restarted before this turn finished, while waiting for room in Acme's cell. afk could not start the session again by itself, since it was started again once already, and that start was lost too.",
    );
    const button = within(row).getByRole("button", { name: "Start again" });
    button.focus();
    act(() => {
      fireEvent.click(button);
    });
    // The press says what afk is doing until it answers, and keeps the focus where it was.
    expect(button.textContent).toBe("Starting again…");
    expect(document.activeElement).toBe(button);
    await act(async () => {});
    const call = fetchCalls().find((c) => String(c[0]).endsWith("/message"));
    expect(JSON.parse(String((call![1] as { body: unknown }).body))).toEqual({ again: true });

    act(() => {
      FakeEventSource.last.emit(event(3, "started_again", { by: { id: "p1", name: "Laurence" } }));
    });
    expect(within(screen.getByTestId("start-again")).queryByRole("button")).toBeNull();
    // The reader who pressed it reads "you", as on every row a person's act makes.
    const started = screen.getByText("started again from the first message by", { exact: false });
    expect(started.textContent).toBe("started again from the first message by you");
  });

  it("shows the transcript and disables the composer once a session is gone for good", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emitNamed("detached", { resumable: false });
    });
    expect(screen.getByText("Session is no longer live — transcript only")).toBeTruthy();
    const box = screen.getByPlaceholderText("Session is no longer live");
    expect((box as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByLabelText("Send") as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the composer live for a resumable session", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emitNamed("detached", { resumable: true });
    });
    expect(
      screen.getByText("Session is no longer live — send a message to resume it"),
    ).toBeTruthy();
    const box = screen.getByPlaceholderText("Session ended — sending resumes it");
    expect((box as HTMLTextAreaElement).disabled).toBe(false);
    // The button reads the same condition as the box beside it: an invitation
    // to send that only the keyboard could accept is the bug AFK-23 fixed.
    const button = () => screen.getByLabelText("Send") as HTMLButtonElement;
    expect(button().disabled).toBe(true); // nothing typed yet
    fireEvent.change(box, { target: { value: "carry on" } });
    expect(button().disabled).toBe(false);
  });

  it("hides the composer behind an open permission card, and interrupts on Escape only while busy", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
    });

    // Escape while working interrupts.
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(interrupts()).toBe(1);

    act(() => {
      FakeEventSource.last.emit(permissionEvent(2, "req-1", "Bash", { command: "ls" }));
    });
    expect(screen.getByText("Allow this Bash command?")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Queue another message…")).toBe(null);

    // The card owns Escape now, so the panel's handler must stand down.
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(interrupts()).toBe(1);
  });

  // AFK-50 reversed AFK-38's default: a request you cannot read is one you
  // cannot answer, so every card arrives open however long it has been
  // waiting — landing on a blocked session included. The fold is still there,
  // it is just yours to ask for.
  it("opens a request on arrival, however old it is", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(permissionEvent(2, "req-1", "Bash", { command: "ls" }));
    });

    // The card, not the bar — and the composer is behind it.
    expect(screen.getByText("Allow this Bash command?")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Queue another message…")).toBe(null);

    // Folding it is a click on the header, and gives the composer back.
    act(() => {
      fireEvent.click(screen.getByText("Claude needs permission"));
    });
    expect(screen.queryByText("Allow this Bash command?")).toBe(null);
    expect(screen.getByText("Bash · ls")).toBeTruthy();
    expect(screen.getByPlaceholderText("Queue another message…")).toBeTruthy();

    // And the whole bar is the button back.
    act(() => {
      fireEvent.click(screen.getByText("Claude needs permission"));
    });
    expect(screen.getByText("Allow this Bash command?")).toBeTruthy();
  });

  // The one thing that still folds a card on arrival: a composer you are
  // already typing into. Opening over it would take the sentence off screen
  // mid-word.
  it("folds a request that arrives while the composer holds a draft", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
    });
    fireEvent.change(screen.getByPlaceholderText("Queue another message…"), {
      target: { value: "half a thought" },
    });
    act(() => {
      FakeEventSource.last.emit(permissionEvent(2, "req-1", "Bash", { command: "ls" }));
    });

    expect(screen.queryByText("Allow this Bash command?")).toBe(null);
    expect(screen.getByText("Claude needs permission")).toBeTruthy();
    // The draft is still there, still typed, under the bar.
    expect(
      (screen.getByPlaceholderText("Queue another message…") as HTMLTextAreaElement).value,
    ).toBe("half a thought");
  });

  it("steps through a multi-question card and submits every answer at once", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        permissionEvent(2, "req-1", "AskUserQuestion", { questions }),
      );
    });

    // It opens — but only on question one, and only that one.
    expect(screen.getByText("Claude asked 3 questions")).toBeTruthy();
    expect(screen.getByText("1 of 3")).toBeTruthy();
    expect(screen.getByText("Which approach?")).toBeTruthy();
    expect(screen.queryByText("How much scope?")).toBe(null);

    const primary = () => screen.getByRole("button", { name: /Next|Submit answers/ });
    expect((primary() as HTMLButtonElement).disabled).toBe(true);

    act(() => { fireEvent.click(screen.getByText("Rewrite")); });
    expect((primary() as HTMLButtonElement).disabled).toBe(false);
    act(() => { fireEvent.click(primary()); });

    // Question one is now a row you can go back to; question two is on screen.
    expect(screen.getByText("2 of 3")).toBeTruthy();
    expect(screen.getByText("Change")).toBeTruthy();
    act(() => { fireEvent.click(screen.getByText("Just the card")); });
    act(() => { fireEvent.click(primary()); });
    act(() => { fireEvent.click(screen.getByText("Unit only")); });
    expect(screen.getByText("3 of 3")).toBeTruthy();

    act(() => { fireEvent.click(screen.getByRole("button", { name: "Submit answers" })); });
    const body = permissionPost();
    expect(body.allow).toBe(true);
    expect(body.updatedInput).toEqual({
      questions,
      answers: {
        "Which approach?": "Rewrite",
        "How much scope?": "Just the card",
        "Which tests?": "Unit only",
      },
    });
  });

  /* AFK-109. A long question leaves the scroller partway down, and the next
     one inherits the offset — so you meet it already scrolled past its own
     first line. Either direction: `Change` opens at the top too. */
  it("puts the card's scroller back to the top on every step", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        permissionEvent(2, "req-1", "AskUserQuestion", { questions }),
      );
    });

    const primary = () => screen.getByRole("button", { name: /Next|Submit answers/ });
    cardScroller().scrollTop = 240;
    act(() => { fireEvent.click(screen.getByText("Rewrite")); });
    act(() => { fireEvent.click(primary()); });
    expect(screen.getByText("2 of 3")).toBeTruthy();
    expect(cardScroller().scrollTop).toBe(0);

    // And going back the other way, through `Change`.
    cardScroller().scrollTop = 240;
    act(() => { fireEvent.click(screen.getByText("Change")); });
    expect(screen.getByText("1 of 3")).toBeTruthy();
    expect(cardScroller().scrollTop).toBe(0);
  });

  it("folds a question on Escape rather than denying it", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        permissionEvent(2, "req-1", "AskUserQuestion", { questions }),
      );
    });
    act(() => {
      fireEvent.keyDown(screen.getByText("Which approach?"), { key: "Escape" });
    });
    expect(screen.queryByText("Which approach?")).toBe(null);
    expect(screen.getByText("Claude asked 3 questions")).toBeTruthy();
    // Nothing was answered and nothing was refused — it is still pending.
    expect(
      (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) =>
        String(c[0]).endsWith("/permission"),
      ),
    ).toHaveLength(0);
  });
});

/**
 * The decision inventory (AFK-65). The stepper AFK-38 built counts the
 * questions of a single `AskUserQuestion` call, and 456 of the 468 calls ever
 * made carried exactly one — so for all but twelve of them there was no way
 * to tell whether one question was left or eight. What the strip counts
 * instead is what the session said it meant to settle.
 */
describe("the decision inventory", () => {
  const agenda = [
    { decision: "Mechanism", answer: "A harness tool plus a surface" },
    { decision: "Tool shape" },
    { decision: "Where the state lives" },
    { decision: "How much of the design" },
  ];

  /* The strip's own toggle, by its accessible name — which is the label and
     the count together, so finding it asserts both. The transcript's row for
     the same call says the same words, deliberately, so the query has to say
     which of the two it means. */
  const strip = () => screen.queryByRole("button", { name: /^Decisions/ });

  function mountWithAgenda(decisions = agenda) {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(agendaEvent(2, decisions));
    });
  }

  it("counts the decisions, not the questions of one call", () => {
    mountWithAgenda();
    act(() => {
      FakeEventSource.last.emit(
        permissionEvent(3, "req-1", "AskUserQuestion", { questions: [questions[0]] }),
      );
    });

    expect(strip()).toHaveProperty("ariaExpanded", "false");
    expect(strip()!.textContent).toContain("1 of ~4");
    // The card's own header carries the same position, in its own words —
    // where without an agenda a single-question card says nothing at all.
    expect(screen.getByText("decision 2 of ~4")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Answer — 2 left after this" })).toBeTruthy();
  });

  it("says so when the last one is the last one", () => {
    mountWithAgenda([
      { decision: "Mechanism", answer: "A harness tool plus a surface" },
      { decision: "Tool shape" },
    ]);
    act(() => {
      FakeEventSource.last.emit(
        permissionEvent(3, "req-1", "AskUserQuestion", { questions: [questions[0]] }),
      );
    });
    expect(screen.getByRole("button", { name: "Answer — the last one" })).toBeTruthy();
  });

  /* The strip is not part of the card: most of the waiting in a grill is
     between questions, which is exactly where the old surprise lived. */
  it("stays on screen with no question pending", async () => {
    mountWithAgenda();
    await storedRead();
    expect(strip()!.textContent).toContain("1 of ~4");
    expect(screen.getByPlaceholderText("Queue another message…")).toBeTruthy();
  });

  /* AFK-97. A grill ends on the human's answer, never on a call marking the
     list complete — so before this the strip declared at "3 of ~4" stayed on
     screen through everything that followed. In the session that reported it
     that was three hours and 670 lines of building. */
  it("goes when the answer to the last decision on the list ends the grill", () => {
    mountWithAgenda([
      { decision: "Mechanism", answer: "A harness tool plus a surface" },
      { decision: "Tool shape" },
    ]);
    expect(strip()).not.toBe(null);
    act(() => {
      FakeEventSource.last.emit(userEvent(3, "Build it please"));
    });
    expect(strip()).toBe(null);
  });

  /* But not while there are questions left to ask: the agent thinking
     between two of them is part of the questioning, and the list is worth
     reading while it does. */
  it("stays while the agent thinks between questions", () => {
    mountWithAgenda();
    act(() => {
      FakeEventSource.last.emit(userEvent(3, "Derive it"));
    });
    expect(strip()!.textContent).toContain("1 of ~4");
  });

  /* The backstop: answered part-way, then the session goes quiet without
     ever declaring another list. */
  it("goes when the session comes to rest without asking anything more", () => {
    mountWithAgenda();
    act(() => {
      FakeEventSource.last.emit(userEvent(3, "Enough, build it"));
      FakeEventSource.last.emit(statusEvent(4, "idle"));
    });
    expect(strip()).toBe(null);
  });

  it("goes when the last decision is settled", () => {
    mountWithAgenda();
    expect(strip()).not.toBe(null);
    act(() => {
      FakeEventSource.last.emit(
        agendaEvent(3, agenda.map((d) => ({ ...d, answer: d.answer ?? "settled" }))),
      );
    });
    expect(strip()).toBe(null);
  });

  it("opens to the list, with what was chosen and what is being asked", () => {
    mountWithAgenda();
    act(() => { fireEvent.click(strip()!); });

    expect(screen.getByText("A harness tool plus a surface")).toBeTruthy();
    expect(screen.getByText("asking now")).toBeTruthy();
    expect(screen.getByText("How much of the design")).toBeTruthy();
  });

  /* Honest and approximate beats invisible: a list that grew says which
     answer grew it, so the number moving reads as a consequence. */
  it("names a decision the last answer opened", () => {
    mountWithAgenda();
    act(() => {
      FakeEventSource.last.emit(
        agendaEvent(3, [
          { decision: "Mechanism", answer: "A harness tool plus a surface" },
          { decision: "Tool shape", answer: "The whole list each call" },
          { decision: "Where the state lives" },
          { decision: "How much of the design" },
          { decision: "Visibility" },
        ]),
      );
    });
    expect(strip()!.textContent).toContain("2 of ~5");
    expect(screen.getByText("+ Visibility — opened by your last answer")).toBeTruthy();
  });

  /* Nothing declared, nothing changed: the card is what it was before. */
  it("leaves a card with no agenda exactly as it was", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        permissionEvent(2, "req-1", "AskUserQuestion", { questions }),
      );
    });
    expect(strip()).toBe(null);
    expect(screen.getByText("1 of 3")).toBeTruthy();
  });
});

/**
 * The pipelined question card (AFK-102), across the whole client seam: the
 * session broadcasts its queue, the card draws the front of it, and the press
 * leaves through /answer naming the question it answers. The reconciliation
 * itself lives in `grill.test.ts` — what this proves is the panel is wired to
 * the session's queue and to no queue of its own (AFK-111).
 */
describe("the pipelined question card", () => {
  const direction = {
    question: "Which way round?",
    header: "Direction",
    options: [{ label: "Clockwise", recommended: true }, { label: "Widdershins" }],
  };
  const pace = {
    question: "How fast?",
    header: "Pace",
    options: [{ label: "Steady", recommended: true }, { label: "Flat out" }],
  };

  function grillEvent(seq: number, view: unknown): SessionEvent {
    return {
      seq,
      sessionId: "s1",
      type: "grill",
      payload: view,
      createdAt: "2026-08-27T00:00:00.000Z",
    };
  }

  function grillUp() {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        permissionEvent(2, "ask-1", "mcp__harness__ask_questions", {}),
      );
      FakeEventSource.last.emit(
        grillEvent(3, { current: direction, upcoming: [pace], settled: [], estimate: 1 }),
      );
    });
  }

  it("serves the batch one question at a time, counting the estimate", () => {
    grillUp();
    expect(screen.getByText("Which way round?")).toBeTruthy();
    // 2 in the batch + 1 estimated beyond it.
    expect(screen.getByText("question 1 of ~3")).toBeTruthy();
    expect(screen.queryByText("How fast?")).toBeNull();
  });

  it("marks the recommended option, and only that one (AFK-103)", () => {
    grillUp();
    const recommended = screen.getByRole("radio", { name: /Clockwise/ });
    expect(within(recommended).getByText("recommended")).toBeTruthy();
    // The alternative and the free-type row carry nothing — a marker on more
    // than one row is no recommendation at all.
    expect(within(screen.getByRole("radio", { name: /Widdershins/ })).queryByText("recommended"))
      .toBeNull();
    expect(within(screen.getByRole("radio", { name: /Other/ })).queryByText("recommended"))
      .toBeNull();
    // Marked, not chosen: the pick is still the user's to make.
    expect(recommended.getAttribute("aria-checked")).toBe("false");
    expect((screen.getByRole("button", { name: /^Answer — / }) as HTMLButtonElement).disabled)
      .toBe(true);
  });

  it("posts the press against the question it answers, and locks until the session moves", () => {
    grillUp();
    fireEvent.click(screen.getByRole("radio", { name: /Clockwise/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Answer — / }));
    expect(answerPost()).toEqual({
      question: "Which way round?",
      labels: ["Clockwise"],
      otherText: "",
    });
    // Nothing moves on a press alone: the queue is the session's, and the
    // card says so rather than guessing what comes next.
    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
    expect((screen.getByRole("radio", { name: /Clockwise/ }) as HTMLButtonElement).disabled)
      .toBe(true);
    expect(screen.getByRole("radio", { name: /Clockwise/ }).getAttribute("aria-checked"))
      .toBe("true");
  });

  it("says who may answer when a press is refused for who made it (AFK-1040)", async () => {
    grillUp();
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Only Sam Okafor, who owns SHOP-951, can answer it." }), { status: 403 }),
    );
    fireEvent.click(screen.getByRole("radio", { name: /Clockwise/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Answer — / }));
    expect(await screen.findByText("Only Sam Okafor, who owns SHOP-951, can answer it.")).toBeTruthy();
    // The card unlocks, for its owner or a reassignment.
    expect((screen.getByRole("radio", { name: /Clockwise/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ["a door's 504", () => Promise.resolve(new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } })), "afk answered 504: upstream request timeout. It may still go through."],
    ["an answer that never reaches afk", () => Promise.reject(new TypeError("Load failed")), "afk couldn't be reached."],
  ])("says %s in afk's words, and unlocks (AFK-4706)", async (_, reply, line) => {
    grillUp();
    vi.mocked(fetch).mockImplementationOnce(reply);
    fireEvent.click(screen.getByRole("radio", { name: /Clockwise/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Answer — / }));
    expect(await screen.findByText(line)).toBeTruthy();
    expect(screen.queryByText(/Load failed|did not match the expected pattern/)).toBeNull();
    expect((screen.getByRole("radio", { name: /Clockwise/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("moves to the next question when the session says so", () => {
    grillUp();
    fireEvent.click(screen.getByRole("radio", { name: /Clockwise/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Answer — / }));
    act(() => {
      FakeEventSource.last.emit(
        grillEvent(4, {
          current: pace,
          upcoming: [],
          settled: [{ question: "Which way round?", answer: "Clockwise", recommended: true }],
          estimate: 1,
        }),
      );
    });
    expect(screen.getByText("How fast?")).toBeTruthy();
    expect(screen.getByText("question 2 of ~3")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull();
  });

  /* AFK-109. The card outlives its queue, so the scroller carries the last
     question's offset into the next one unless something puts it back. */
  it("puts the card's scroller back to the top when the question changes", () => {
    grillUp();
    cardScroller().scrollTop = 240;
    act(() => {
      FakeEventSource.last.emit(
        grillEvent(4, {
          current: pace,
          upcoming: [],
          settled: [{ question: "Which way round?", answer: "Clockwise", recommended: true }],
          estimate: 1,
        }),
      );
    });
    expect(screen.getByText("How fast?")).toBeTruthy();
    expect(cardScroller().scrollTop).toBe(0);
  });

  /* The queue emptying is the card going — a question nothing is waiting on
     is never on screen (AFK-111). */
  it("takes the card away when the session's queue empties", () => {
    grillUp();
    act(() => {
      FakeEventSource.last.emit(grillEvent(4, null));
    });
    expect(screen.queryByText("Which way round?")).toBeNull();
    expect(screen.queryByText("How fast?")).toBeNull();
  });

  /* AFK-146. A design's refine question carried its canvas URL as dead text:
     the question is markdown, and an option's text is markdown with nothing
     in it that competes with the option for the click. */
  it("renders the question as markdown, and an option's text inline", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        permissionEvent(2, "ask-1", "mcp__harness__ask_questions", {}),
      );
      FakeEventSource.last.emit(
        grillEvent(3, {
          current: {
            question: "Canvas: [the canvas](https://claude.ai/code/artifact/8c3f)\n\nAnything in `page.tsx` to change?",
            header: "Canvas review",
            options: [
              {
                label: "Build `page.tsx`",
                description: "Exactly as drawn, per **the canvas** at https://claude.ai/code/artifact/8c3f.",
                recommended: true,
              },
              { label: "Change it" },
            ],
          },
          upcoming: [],
          settled: [],
          estimate: 0,
        }),
      );
    });
    const link = screen.getByRole("link", { name: "the canvas" });
    expect(link.getAttribute("href")).toBe("https://claude.ai/code/artifact/8c3f");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(screen.getByText("page.tsx", { selector: "p code" })).toBeTruthy();

    const option = screen.getByRole("radio", { name: /Build page\.tsx/ });
    expect(within(option).getByText("page.tsx").tagName).toBe("CODE");
    expect(within(option).getByText("the canvas").tagName).toBe("STRONG");
    expect(within(option).queryByRole("link")).toBeNull();
    fireEvent.click(within(option).getByText(/^https:/));
    expect(option.getAttribute("aria-checked")).toBe("true");
  });

  /* AFK-178. Out with the todo's origin, the card arrives folded and says who
     has it — nothing needs you yet — and it is still yours to answer. */
  it("folds a card out with the origin, naming who is answering it", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        grillEvent(2, { current: direction, upcoming: [pace], settled: [], estimate: 0, routedTo: "AFK-182" }),
      );
    });
    expect(screen.queryByText("Which way round?")).toBeNull();
    fireEvent.click(screen.getByText("Asking AFK-182"));
    expect(screen.getByText(/AFK-182 is answering this from its plan/)).toBeTruthy();
    expect(screen.getByText("Which way round?")).toBeTruthy();
  });

  /* AFK-666. An origin sent the question on and the hop took it to a role:
     the card says so as the route, names the role as itself, and offers the
     answer only as an overrule — nothing on it says "forwarded to you". */
  it("names a role holding a question by what it is, and the route that took it there", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        grillEvent(2, {
          current: direction,
          upcoming: [],
          settled: [],
          estimate: 0,
          routedTo: "AFK-594",
          routedRole: { role: "ops manager" },
          sentOn: { by: "AFK-585", why: "it's addressed to the ops manager" },
        }),
      );
    });
    fireEvent.click(screen.getByText("Asking the ops manager (AFK-594)"));
    expect(
      screen.getByText("AFK-585 sent this on to the ops manager (AFK-594): it's addressed to the ops manager"),
    ).toBeTruthy();
    expect(
      screen.getByText("The ops manager (AFK-594) is answering this. Answer it yourself only to overrule it."),
    ).toBeTruthy();
    expect(screen.queryByText(/forwarded this to you/)).toBeNull();
    expect(screen.queryByText(/from its plan/)).toBeNull();
  });

  /* AFK-10942, criterion 9: the go-ahead check holding the plan go-ahead reads as it, and what it passed on says so. */
  it("says the go-ahead check is answering, and what it sent on to the filer", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(grillEvent(2, { current: direction, upcoming: [], settled: [], estimate: 0, routedTo: "the go-ahead check", routedCheck: true }));
    });
    fireEvent.click(screen.getByText("Asking the go-ahead check"));
    expect(screen.getByText("The go-ahead check is answering this. Answer it yourself only to overrule it.")).toBeTruthy();
    act(() => {
      FakeEventSource.last.emit(
        grillEvent(3, { current: direction, upcoming: [], settled: [], estimate: 0, routedTo: "AFK-585", sentOn: { by: "The go-ahead check", why: "the store's shape is the filer's call" } }),
      );
    });
    expect(screen.getByText("The go-ahead check sent this on to AFK-585: the store's shape is the filer's call")).toBeTruthy();
  });

  /* AFK-10926. The forward's line and the open question name the same
     holder while a role has the questions: neither says "to you". */
  it("draws the forward's line naming the role the open question says is answering", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit({
        seq: 2,
        sessionId: "s1",
        type: "origin_forwarded",
        payload: { origin: "AFK-585", originSessionId: "o", questions: [direction.question], why: "it's addressed to the ops manager" },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
      FakeEventSource.last.emit(
        grillEvent(3, {
          current: direction,
          upcoming: [],
          settled: [],
          estimate: 0,
          routedTo: "AFK-594",
          routedRole: { role: "ops manager" },
          sentOn: { by: "AFK-585", why: "it's addressed to the ops manager" },
        }),
      );
    });
    fireEvent.click(screen.getByText("Asking the ops manager (AFK-594)"));
    expect(screen.getByText("AFK-585 sent 1 question on to the ops manager (AFK-594) · it's addressed to the ops manager")).toBeTruthy();
    expect(screen.getByText("AFK-585 sent this on to the ops manager (AFK-594): it's addressed to the ops manager")).toBeTruthy();
    expect(screen.queryByText(/to you/)).toBeNull();
  });

  it("names another product's role by its product", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        grillEvent(2, {
          current: direction,
          upcoming: [],
          settled: [],
          estimate: 0,
          routedTo: "SHOP-12",
          routedRole: { role: "ops manager", product: "Acme Shop" },
        }),
      );
    });
    fireEvent.click(screen.getByText("Asking Acme Shop's ops manager (SHOP-12)"));
    expect(screen.getByText(/^Acme Shop's ops manager \(SHOP-12\) is answering this\./)).toBeTruthy();
  });

  it("says who sent a question back, and why", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(permissionEvent(2, "ask-1", "mcp__harness__ask_questions", {}));
      FakeEventSource.last.emit(
        grillEvent(3, {
          current: direction,
          upcoming: [],
          settled: [],
          estimate: 0,
          forwarded: { by: "AFK-182", why: "the plan leaves it open" },
        }),
      );
    });
    expect(screen.getByText("Claude asked a question")).toBeTruthy();
    expect(screen.getByText("AFK-182 forwarded this to you: the plan leaves it open")).toBeTruthy();
  });

  const tempo = {
    question: "How often?",
    header: "Tempo",
    options: [{ label: "Daily", recommended: true }, { label: "Weekly" }],
  };
  /** The head with pace and tempo behind it, the given ones routed to AFK-182. */
  function routedBehind(questions: string[], forwarded?: { by: string; why: string }) {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(permissionEvent(2, "ask-1", "mcp__harness__ask_questions", {}));
      FakeEventSource.last.emit(
        grillEvent(3, {
          current: direction,
          upcoming: [pace, tempo],
          settled: [],
          estimate: 0,
          ...(forwarded ? { forwarded } : {}),
          upcomingRoutedTo: { label: "AFK-182", questions },
        }),
      );
    });
  }

  /* AFK-282. The card AFK-229 leaves the user holding: a forwarded head with
     questions behind it that the next refill sends to the origin. It used to
     say nothing and then fold into *Asking AFK-182* mid-read. */
  it("says which questions behind the head are the origin's, and what is left for you", () => {
    routedBehind([pace.question, tempo.question], { by: "AFK-182", why: "the user's call" });
    expect(screen.getByText("The 2 questions after this one go to AFK-182.")).toBeTruthy();
    // Nothing queued behind it is theirs, and the grill is not over.
    expect(screen.getByRole("button", { name: "Answer — your last one for now" })).toBeTruthy();
  });

  it("counts only the questions still yours when some behind it are not", () => {
    routedBehind([pace.question]);
    expect(screen.getByText("The question after this one goes to AFK-182.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Answer — ~1 more for you" })).toBeTruthy();
  });

  it("turns the questions down through the same channel", () => {
    grillUp();
    fireEvent.click(screen.getByRole("button", { name: /Reply in your own words/ }));
    expect(answerPost()).toEqual({ decline: true });
  });
});

/**
 * The gap between opening a session and its transcript arriving (AFK-139).
 * The fold lands in a tenth of a second on a desktop, so saying so there
 * would be a line that appears and vanishes inside two frames — but a phone
 * on a bad connection waits long enough to want telling.
 */
/**
 * AFK-155. The pin only ever came back by scrolling down to it, so a reader
 * who had wandered up sent a message and watched it — and the reply — land
 * below the fold. Every way of speaking to the session now puts you back at
 * the end on the press. jsdom has no layout, so the scroller is handed a
 * height to be at the end of, and a `scrollTop` that remembers what it is set.
 */
/* AFK-178. An answer the todo's origin gave is the origin's, and the row says
   so: who, the question, the pick and why. While the session is live the row
   reopens the question's options, and the user's pick goes to /override. */
describe("an answer the todo's origin gave (AFK-178)", () => {
  const question = {
    question: "What caps set_title?",
    header: "Title cap",
    options: [{ label: "A todo title's", recommended: true }, { label: "80" }],
  };

  function answered() {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit({
        seq: 2,
        sessionId: "s1",
        type: "origin_answered",
        payload: {
          origin: "AFK-182",
          originSessionId: "o1",
          question,
          answer: "A todo title's",
          why: "the slot is a todo title's",
        },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
  }

  it("says who answered, what and why, and posts an override against its question", () => {
    answered();
    expect(screen.getByText("the slot is a todo title's")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    fireEvent.click(screen.getByRole("radio", { name: /80/ }));
    fireEvent.click(screen.getByRole("button", { name: "Override AFK-182's answer" }));
    const call = fetchCalls().find((c) => String(c[0]).endsWith("/override"));
    expect(JSON.parse(String((call![1] as { body: unknown }).body))).toEqual({
      question: "What caps set_title?",
      labels: ["80"],
      otherText: "",
    });
  });

  /* AFK-10942, criteria 7 and 9: afk's go-ahead check's answer reads as its own, and a person overrides it there. */
  it("names afk's go-ahead check as who answered, and offers to override its answer", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit({
        seq: 2,
        sessionId: "s1",
        type: "origin_answered",
        payload: { origin: "the go-ahead check", originSessionId: "c1", check: true, question, answer: "A todo title's", why: "Build as planned" },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    expect(screen.getByText("Go-ahead check")).toBeTruthy();
    expect(screen.getByText("Go-ahead check").parentElement?.textContent).toMatch(/^Go-ahead check answered · Title cap → A todo title's/);
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    expect(screen.getByRole("button", { name: "Override the go-ahead check's answer" })).toBeTruthy();
  });

  it("offers no override once the user has made one", () => {
    answered();
    act(() => {
      FakeEventSource.last.emit({
        seq: 3,
        sessionId: "s1",
        type: "answer_overridden",
        payload: { origin: "AFK-182", originSessionId: "o1", question: question.question, answer: "80" },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    expect(screen.queryByRole("button", { name: "Override" })).toBeNull();
    expect(screen.getByText(/you overrode it/)).toBeTruthy();
  });

  // AFK-11246. A refused override reads under its press, as role="alert",
  // never the browser's alert(); Sending… stands until afk has answered.
  function overrideTo80() {
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    fireEvent.click(screen.getByRole("radio", { name: /80/ }));
    fireEvent.click(screen.getByRole("button", { name: "Override AFK-182's answer" }));
  }

  it("reads an override afk never got under its press, in the open box (AFK-11246)", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    answered();
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).endsWith("/override")) throw new TypeError("Load failed");
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    });
    overrideTo80();
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Override failed: afk couldn't be reached.");
    expect(line.parentElement?.contains(screen.getByRole("button", { name: "Override AFK-182's answer" }))).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads Sending… until afk answers the override, then closes the box (AFK-11246)", async () => {
    answered();
    let answer = () => {};
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).endsWith("/override")) await new Promise<void>((r) => (answer = r));
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    });
    overrideTo80();
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
    await act(async () => answer());
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull());
    expect(screen.queryByRole("button", { name: /Keep AFK-182/ })).toBeNull();
  });

  // AFK-11892: Sending… gives way to the override afk's answer words, before any transcript event brings it.
  it("draws the override from afk's answer when Sending… lifts, with no transcript event yet (AFK-11892)", async () => {
    answered();
    let answer = () => {};
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).endsWith("/override")) {
        await new Promise<void>((r) => (answer = r));
        return { ok: true, status: 200, json: async () => ({ ok: true, answer: "80" }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    });
    overrideTo80();
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
    await act(async () => answer());
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull());
    expect(screen.getByText(/you overrode it/).textContent).toMatch(/you overrode it → 80/);
    expect(screen.queryByRole("button", { name: "Override AFK-182's answer" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Override" })).toBeNull();
  });
});

describe("a person's answers as their bubbles (AFK-1323)", () => {
  function emit(seq: number, type: string, payload: unknown) {
    FakeEventSource.last.emit({ seq, sessionId: "s1", type, payload, createdAt: "2026-08-27T00:00:00.000Z" });
  }

  it("quotes the question in full, the option italic with (recommended), typed words upright, and drops the Questions row's OUT", () => {
    const { container } = render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(toolEvent(2, "mcp__harness__ask_questions", { questions: [{ header: "Where", question: "Where should the waiting line sit on a Roadmap row?" }] }));
      emit(3, "question_answered", {
        question: "Where should the waiting line sit on a Roadmap row?",
        header: "Where",
        labels: ["Under the title"],
        recommended: true,
      });
      emit(4, "question_answered", {
        question: "Which waits should the line name? Pick any.",
        header: "Which waits",
        labels: ["A todo closing", "A clock"],
        typed: "And a peer's word",
      });
      FakeEventSource.last.emit({
        seq: 5,
        sessionId: "s1",
        type: "sdk",
        payload: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: '{"answers":"raw"}' }] } },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    const bubbles = [...container.querySelectorAll(".bub")];
    expect(bubbles).toHaveLength(2);
    expect(bubbles.every((b) => b.classList.contains("bub-mine"))).toBe(true);
    expect(bubbles[0].textContent).toContain("You answered Where: ");
    expect(bubbles[0].querySelector(".bub-quote")!.textContent).toBe("WhereWhere should the waiting line sit on a Roadmap row?");
    expect(bubbles[0].querySelector("em")!.textContent).toBe("Under the title (recommended)");
    expect(bubbles[1].querySelector("em")!.textContent).toBe("A todo closing, A clock");
    const typed = within(bubbles[1] as HTMLElement).getByText("And a peer's word");
    expect(typed.tagName).not.toBe("EM");
    expect(bubbles[1].classList.contains("bub-tail")).toBe(true);
    expect(screen.queryByText('{"answers":"raw"}')).toBeNull();
    expect(screen.queryByText("In the Inbox")).toBeNull();
  });

  it("draws an Inbox answer as its person's bubble, with In the Inbox beneath", () => {
    const { container } = render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      emit(2, "sitting_answered", {
        card: true,
        answers: [
          { question: "Should a cell's pool size show on Settings › Cells?", header: "Who sees it", labels: ["Settings only"], by: { id: "p-sam", name: "Sam Okafor" } },
        ],
        dropped: [{ question: "Which page?", header: "Its page", reason: "it assumed Spend" }],
      });
    });
    const bubble = container.querySelector(".bub")!;
    expect(bubble.classList.contains("bub-theirs")).toBe(true);
    expect(bubble.textContent).toContain("Sam Okafor answered Who sees it: ");
    expect(bubble.querySelector("em")!.textContent).toBe("Settings only");
    expect(screen.getByText("In the Inbox")).toBeTruthy();
    expect(screen.getByText("Its page").className).toContain("line-through");
  });

  it("keeps a Questions row's OUT where nothing was answered on it", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(toolEvent(2, "mcp__harness__ask_questions", { questions: [] }));
      FakeEventSource.last.emit({
        seq: 3,
        sessionId: "s1",
        type: "sdk",
        payload: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "stored as a card" }] } },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    expect(screen.getByText("stored as a card")).toBeTruthy();
  });
});

/* AFK-7380: afk's own prompt, a wake's or a Do's opening line, is no
   person's: on a hub it drew as a bubble from "Someone, before names were
   kept". */
describe("afk's prompt on a hub reader", () => {
  const HUB_YOU = { id: "p-jo", name: "Jo Bell", signIn: "jo@example.com", signOut: "/oauth2/logout" };

  function emit(seq: number, payload: unknown) {
    FakeEventSource.last.emit({ seq, sessionId: "s1", type: "user_input", payload, createdAt: "2026-08-27T00:00:00.000Z" });
  }

  function renderOnHub() {
    return render(
      <YouProvider you={HUB_YOU}>
        <SessionPanel sessionId="s1" />
      </YouProvider>,
    );
  }

  it("draws a wake's prompt and a Do's opening line as afk's, while a person's message keeps their bubble", () => {
    const { container } = renderOnHub();
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      emit(2, { text: "Use the afk:verify-plan skill to verify **AFK-12**'s draft plan.", wake: true });
      emit(3, { text: "Use the afk:do-todo skill to do AFK-7380." });
      emit(4, { text: "And check the phone too", person: { id: "p-sam", name: "Sam Okafor" } });
    });
    expect(screen.queryByText(/Someone/)).toBeNull();
    expect(screen.getAllByText(/afk's prompt/)).toHaveLength(2);
    const bubbles = [...container.querySelectorAll(".bub")];
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0].textContent).toContain("And check the phone too");
    expect(screen.getByText("Sam Okafor")).toBeTruthy();
    // Rendered as markdown, never its source.
    const prompts = screen.getAllByTestId("prompt-text");
    expect(prompts[0].querySelector("strong")?.textContent).toBe("AFK-12");
    expect(prompts[0].closest(".cc-row")).toBeNull();
    // Nothing clamps out of sight in a short prompt, so nothing offers more.
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
  });

  it("lays out only the start of a long prompt until Show all, and Show less closes it again", () => {
    renderOnHub();
    const long = Array.from({ length: 400 }, (_, i) => `Line ${i} of the policies a Verify reads.`).join("\n\n");
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      emit(2, { text: long, wake: true });
    });
    expect(screen.queryByText(/Line 399 of/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByText(/Line 399 of/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.queryByText(/Line 399 of/)).toBeNull();
  });
  // AFK-10864: Copy would copy lines the clamp hides, so a cut prompt's
  // fenced blocks draw none until Show all opens it whole.
  it("draws no Copy in a prompt while it is cut, and Copy once Show all opens it", () => {
    renderOnHub();
    const long = "```\npnpm exec vitest run src/fixture.test.ts\n```\n\n" +
      Array.from({ length: 400 }, (_, i) => `Line ${i} of the policies a Verify reads.`).join("\n\n");
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      emit(2, { text: long, wake: true });
    });
    expect(screen.queryByRole("button", { name: "Copy code" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
  });
});

/* AFK-7220: a command routed to the ops manager says under its row where it
   went, read off the tool's result, and so does a refusal for the missing
   fields. */
describe("a command's row once the ops manager has it", () => {
  function settled(content: string, isError = false) {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(toolEvent(2, "mcp__harness__request_command", { title: "Read the log", why: "w", command: "kubectl logs x" }));
      FakeEventSource.last.emit({
        seq: 3,
        sessionId: "s1",
        type: "sdk",
        payload: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content, ...(isError ? { is_error: true } : {}) }] } },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
  }

  it.each([
    [formatCommandRouted({ route: "with_ops" }, true), "With the ops manager"],
    [formatCommandRouted({ route: "placed" }, true), "The ops manager placed it in your Inbox"],
    [formatCommandRouted({ route: "answered", answer: "3 pods evicted" }, true), "The ops manager answered it from a route it holds"],
    [formatCommandRouted({ route: "sourced", answer: "read_cell reads it" }, true), "The ops manager sourced a tool or identity for it"],
    [formatCommandRouted({ route: "own", answer: "run it yourself" }, true), "The ops manager handed it back as this session's own act"],
  ])("says where it went: %#", (content, line) => {
    settled(content);
    expect(screen.getByText(line)).toBeTruthy();
    expect(screen.queryByText("You didn't run it")).toBeNull();
    const answer = JSON.parse(content).answer as string | undefined;
    if (answer) expect(screen.getByText(answer)).toBeTruthy();
  });

  it("says a refusal for the missing fields", () => {
    settled(`${COMMAND_FIELDS_REFUSED} why_yours and tried, and this call has no why_yours and no tried.`, true);
    expect(screen.getByText("Refused: it gave no why_yours or tried")).toBeTruthy();
  });
});

describe("a call auto mode refused (AFK-164)", () => {
  const command = "git push --force origin main";
  const consent = `I authorise this exact action — the block is a false positive: \`${command}\`. Retry it.`;

  /** A Bash call (id `t2`), then the SDK's frame saying the classifier refused it. */
  function refused(reason: string): SessionEvent[] {
    return [
      statusEvent(1, "running"),
      toolEvent(2, "Bash", { command }),
      {
        seq: 3,
        sessionId: "s1",
        type: "sdk",
        payload: {
          type: "system",
          subtype: "permission_denied",
          tool_name: "Bash",
          tool_use_id: "t2",
          decision_reason_type: "classifier",
          decision_reason: reason,
          message: "Permission for this action was denied.",
        },
        createdAt: "2026-09-14T00:00:00.000Z",
      },
    ];
  }

  /** The body of the one POST to /message. */
  function messagePost(): Record<string, unknown> {
    const call = fetchCalls().find((c) => String(c[0]).endsWith("/message"));
    if (!call) throw new Error("nothing was posted to /message");
    return JSON.parse(String((call[1] as { body: unknown }).body));
  }

  it("says why on the row, and Authorise sends consent to that exact command", async () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      for (const e of refused("Blocked by classifier")) FakeEventSource.last.emit(e);
    });
    expect(screen.getByText("Blocked by classifier")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Authorise" }));
    });
    expect(messagePost()).toMatchObject({ text: consent });
  });

  it("reads Authorised once that consent is in the transcript", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      for (const e of refused("Blocked by classifier")) FakeEventSource.last.emit(e);
      FakeEventSource.last.emit(userEvent(4, consent));
    });
    expect(screen.getByText("Authorised")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Authorise" })).toBeNull();
  });

  it("offers nothing to press when the classifier was only unavailable", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      for (const e of refused("Classifier unavailable")) FakeEventSource.last.emit(e);
    });
    expect(screen.getByText("Classifier unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Authorise" })).toBeNull();
  });

  it("reads a stage-2 classifier error as an outage, with nothing to press (AFK-583)", () => {
    const reason = "Stage 2 classifier error - blocking based on stage 1 assessment (usually transient — retrying often succeeds)";
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      for (const e of refused(reason)) FakeEventSource.last.emit(e);
    });
    expect(screen.getByText(reason).className).toContain("text-warning");
    expect(screen.queryByRole("button", { name: "Authorise" })).toBeNull();
  });
});

describe("a published artifact (AFK-165)", () => {
  const url = "https://claude.ai/code/artifact/73379955-a61e-447e-8e3b-bc70fd175969";

  it("headlines its URL as a link that opens without folding the row", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(toolEvent(2, "Artifact", { file_path: "/tmp/canvas/denial-row.html" }));
    });
    expect(screen.getByText("denial-row.html")).toBeTruthy();
    act(() => {
      FakeEventSource.last.emit({
        seq: 3,
        sessionId: "s1",
        type: "sdk",
        payload: {
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "t2", content: `Published /tmp/canvas/denial-row.html at ${url}\n\nStored.` },
            ],
          },
        },
        createdAt: "2026-09-14T00:00:00.000Z",
      });
    });
    const link = screen.getByRole("link", { name: url });
    expect(link.getAttribute("href")).toBe(url);
    expect(link.getAttribute("target")).toBe("_blank");
    const toggle = screen.getByRole("button", { name: "Show Artifact detail" });
    fireEvent.click(link);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

/**
 * AFK-9618. The pin lets go only on a person's scroll, and the panel decides
 * what counts as one: their input on the scroller, until it has been still
 * for a moment. While it lasts the panel writes nothing to `scrollTop` (iOS
 * loses a write mid-gesture and cuts a flick's coast short, AFK-1823); a move
 * up that layout made, with no input, is put back at the end. jsdom has no
 * layout, so the scroller is handed its geometry, a `scrollTop` that
 * remembers what it is set, and an observer the test fires by hand.
 */
describe("the pin lets go only on a person's scroll (AFK-9618)", () => {
  let resized: (() => void)[] = [];

  beforeEach(() => {
    resized = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resized.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The transcript's scroller over `height` of content, at its end. */
  function transcript(height: number) {
    const el = document.querySelector<HTMLElement>('[class*="scrollbar-gutter"]');
    if (!el) throw new Error("no transcript scroller on screen");
    let top = height;
    let writes = 0;
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        writes += 1;
        top = v;
      },
    });
    // The first event records where the view rests, so the next has a direction.
    fireEvent.scroll(el);
    return {
      el,
      get top() {
        return top;
      },
      get writes() {
        return writes;
      },
      /** The content grows, and a streamed event says so. */
      stream(by: number, seq: number) {
        height += by;
        act(() => {
          FakeEventSource.last.emit(userEvent(seq, `round ${seq}`));
        });
      },
      /** The view moves to `to` without the panel writing it, as a person or the browser does, and says so. */
      move(to: number, newHeight = height) {
        height = newHeight;
        top = to;
        fireEvent.scroll(el);
      },
    };
  }

  function running() {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
    });
  }

  it("writes nothing while a wheel's scroll lasts, and catches up once the scroller is still", () => {
    running();
    const view = transcript(5000);
    const before = view.writes;
    fireEvent.wheel(view.el);
    view.stream(200, 2);
    // The observer hears the growth too, and holds its write as the effect does.
    for (const cb of resized) cb();
    expect(view.writes).toBe(before);
    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(view.writes).toBe(before);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(view.top).toBe(5200);
  });

  it("writes nothing through a touch's coast, while its scroll events keep arriving", () => {
    running();
    const view = transcript(5000);
    const before = view.writes;
    fireEvent.touchStart(view.el);
    fireEvent.touchEnd(view.el);
    // The coast: scroll events with no touch, each inside the still moment,
    // and content streaming in beside them while the view is still pinned.
    for (let i = 1; i <= 5; i++) {
      act(() => {
        vi.advanceTimersByTime(200);
      });
      view.move(view.top);
      view.stream(100, i + 1);
    }
    expect(view.writes).toBe(before);
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(view.top).toBe(5500);
  });

  it("holds writes for as long as a press on the scroller lasts, then for the still moment", () => {
    running();
    const view = transcript(5000);
    const before = view.writes;
    fireEvent.pointerDown(view.el);
    view.stream(200, 2);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(view.writes).toBe(before);
    fireEvent.pointerUp(window);
    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(view.writes).toBe(before);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(view.top).toBe(5200);
  });

  it("lets go on a person's move up, and leaves them where they are as it streams on", () => {
    running();
    const view = transcript(5000);
    fireEvent.wheel(view.el);
    view.move(1000);
    view.stream(200, 2);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(view.top).toBe(1000);
  });

  it("puts a move up that layout made back at the end, and follows on", () => {
    running();
    const view = transcript(5000);
    // The content shrank, clamping the view up, and grew again before the event was read.
    view.move(4500, 5400);
    expect(view.top).toBe(5400);
    view.stream(100, 2);
    expect(view.top).toBe(5500);
  });

  it("puts a move up back when the observer saw a resize a moment before, though the size came back", () => {
    running();
    const view = transcript(5000);
    for (const cb of resized) cb();
    view.move(4500);
    expect(view.top).toBe(5000);
  });

  it("lets go on a move up with no input and no resize, as find-in-page makes", () => {
    running();
    const view = transcript(5000);
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(10_000);
    for (const cb of resized) cb();
    // A resize long before says nothing of this move.
    now.mockReturnValue(10_500);
    view.move(4500);
    view.stream(200, 2);
    expect(view.top).toBe(4500);
  });
});

describe("speaking to the session puts you back at the end", () => {
  /** The transcript's scroller, over `height` of content, pinned at first. */
  function transcript(height: number) {
    const el = document.querySelector<HTMLElement>('[class*="scrollbar-gutter"]');
    if (!el) throw new Error("no transcript scroller on screen");
    let top = height;
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    return {
      get top() {
        return top;
      },
      grow(by: number) {
        height += by;
      },
      /** Scroll up, away from the end — which is what unpins. */
      wanderUp() {
        fireEvent.scroll(el);
        top = 1000;
        fireEvent.scroll(el);
      },
    };
  }

  it("on a composer send, and follows the echo in", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    const view = transcript(5000);
    view.wanderUp();

    // The premise: unpinned, content arriving below leaves the reader alone.
    view.grow(200);
    act(() => {
      FakeEventSource.last.emit(userEvent(2, "an earlier thought"));
    });
    expect(view.top).toBe(1000);

    fireEvent.change(screen.getByPlaceholderText("Ask Claude…"), {
      target: { value: "and another" },
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Send"));
    });
    expect(view.top).toBe(5200);

    view.grow(300);
    act(() => {
      FakeEventSource.last.emit(userEvent(3, "and another"));
    });
    expect(view.top).toBe(5500);
  });

  it("on allowing a permission", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(permissionEvent(2, "req-1", "Bash", { command: "ls" }));
    });
    const view = transcript(5000);
    view.wanderUp();
    expect(view.top).toBe(1000);

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Yes" }));
    });
    expect(permissionPost().allow).toBe(true);
    expect(view.top).toBe(5000);
  });

  it("on answering a question card", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(permissionEvent(2, "ask-1", "mcp__harness__ask_questions", {}));
      FakeEventSource.last.emit({
        seq: 3,
        sessionId: "s1",
        type: "grill",
        payload: {
          current: { question: "Which way round?", options: [{ label: "Clockwise" }] },
          upcoming: [],
          settled: [],
          estimate: 0,
        },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    const view = transcript(5000);
    view.wanderUp();
    expect(view.top).toBe(1000);

    fireEvent.click(screen.getByRole("radio", { name: /Clockwise/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Answer — / }));
    expect(answerPost().question).toBe("Which way round?");
    expect(view.top).toBe(5000);
  });
});

/* AFK-8507: the foot may be a stored question's, so it claims nothing until the stored cards are read. */
describe("waiting for the stored cards", () => {
  it("reads Loading… in the composer's place while the read is held, then draws the composer", async () => {
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        String(url).endsWith("/stored-questions")
          ? new Promise<Response>((resolve) => (answer = resolve))
          : Promise.resolve({ ok: true, status: 200, json: async () => ({}) } as Response),
      ),
    );
    render(<SessionPanel sessionId="held-stored" />);
    act(() => FakeEventSource.last.emit(statusEvent(1, "idle")));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Ask Claude…")).toBeNull();
    await act(async () => answer({ ok: true, status: 200, json: async () => ({ questions: [], queued: null }) } as unknown as Response));
    expect(await screen.findByPlaceholderText("Ask Claude…")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("says a failed first read above the composer, muted and as a status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).endsWith("/stored-questions")
          ? ({ ok: false, status: 503, headers: new Headers({ "content-type": "text/plain" }), text: async () => "no healthy upstream" } as unknown as Response)
          : ({ ok: true, status: 200, json: async () => ({}) } as Response),
      ),
    );
    render(<SessionPanel sessionId="failed-stored" />);
    act(() => FakeEventSource.last.emit(statusEvent(1, "idle")));
    const line = await screen.findByText("What this session asked you couldn't be read. afk answered 503: no healthy upstream.");
    expect(line.getAttribute("role")).toBe("status");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.getByPlaceholderText("Ask Claude…")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});

/* AFK-8507: a session revived while its page is open claims no effort until its own model read answers. */
describe("the effort dial of a revived session", () => {
  it("reads Loading…, disabled, and sends nothing until the model read answers", async () => {
    const opus = { value: "opus", displayName: "Opus", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] };
    let answer: (r: Response) => void = () => {};
    let asked = false;
    const effortPosts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith("/stored-questions")) return Promise.resolve({ ok: true, status: 200, json: async () => ({ questions: [], queued: null }) } as Response);
        if (u === "/api/settings/models") return Promise.resolve({ ok: true, status: 200, json: async () => ({ models: [opus] }) } as Response);
        if (init?.method === "POST" && u.endsWith("/model")) effortPosts.push(u);
        else if (u.endsWith("/revived-effort/model")) {
          asked = true;
          return new Promise<Response>((resolve) => (answer = resolve));
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({}) } as Response);
      }),
    );
    render(<SessionPanel sessionId="revived-effort" />);
    act(() => FakeEventSource.last.emitNamed("detached", { resumable: true }));
    await storedRead();
    // Revived: a process carries it again, and the platform's catalogue still fills the picker.
    act(() => {
      FakeEventSource.last.emitNamed("attached", {});
      FakeEventSource.last.emit({ seq: 1, sessionId: "revived-effort", type: "sdk", payload: { type: "system", subtype: "init", model: "opus" }, createdAt: "2026-08-27T00:00:00.000Z" });
      FakeEventSource.last.emit(statusEvent(2, "idle"));
    });
    // The session's own model read is out, and held.
    await waitFor(() => expect(asked).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Opus" }));
    const row = await screen.findByRole("menuitem", { name: "Effort: Loading…" });
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByText(/Auto/)).toBeNull();
    fireEvent.click(row);
    expect(effortPosts).toEqual([]);

    await act(async () => {
      answer({ ok: true, status: 200, json: async () => ({ models: [opus], current: "opus", effort: "high" }) } as unknown as Response);
    });
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Effort: High. Activate to change." })).toBeTruthy());
  });
});

describe("waiting for the transcript", () => {
  /* AFK-9115: until the stream's first frame nothing says the session is working. */
  it("draws no working turn, Stop or queue while the first frame is held, and Loading… in the composer's place", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(/^Working/)).toBeNull();
    expect(screen.queryByLabelText("Stop")).toBeNull();
    expect(screen.queryByPlaceholderText("Queue another message…")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    // Escape interrupts nothing before then either.
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(interrupts()).toBe(0);
  });

  it("draws only the failure line while a failed first open stands (AFK-9115)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/stream")
          ? ({ ok: false, status: 503, headers: new Headers({ "content-type": "text/plain" }), text: async () => "no healthy upstream" } as unknown as Response)
          : ({ ok: true, status: 200, json: async () => ({ questions: [], queued: null }) } as Response),
      ),
    );
    render(<SessionPanel sessionId="s1" />);
    await act(async () => {
      FakeEventSource.last.fail();
    });
    expect(await screen.findByText(/This transcript couldn't be read\. afk answered 503/)).toBeTruthy();
    await storedRead();
    expect(screen.queryByText(/^Working/)).toBeNull();
    expect(screen.queryByLabelText("Stop")).toBeNull();
    expect(screen.queryByLabelText("Send")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("says why a first open failed, in afk's words, in place of Loading transcript (AFK-8504)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/stream")
          ? ({ ok: false, status: 503, headers: new Headers({ "content-type": "text/plain" }), text: async () => "no healthy upstream" } as unknown as Response)
          : ({ ok: true, status: 200, json: async () => ({}) } as Response),
      ),
    );
    render(<SessionPanel sessionId="s1" />);
    await act(async () => {
      FakeEventSource.last.fail();
    });
    const line = await screen.findByText("This transcript couldn't be read. afk answered 503: no healthy upstream. The transcript shows here once a later read brings it.");
    expect(line.getAttribute("role")).toBe("status");
    expect(screen.queryByText(/Loading transcript/)).toBeNull();
    expect(screen.queryByText(/Load failed|Failed to fetch/)).toBeNull();
  });

  it("says afk couldn't be reached where no reply came, never the browser's words (AFK-8504)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    render(<SessionPanel sessionId="s1" />);
    await act(async () => {
      FakeEventSource.last.fail();
    });
    expect(await screen.findByText(/This transcript couldn't be read\. afk couldn't be reached\./)).toBeTruthy();
    expect(screen.queryByText(/Loading transcript/)).toBeNull();
    expect(screen.queryByText(/Load failed|Failed to fetch/)).toBeNull();
  });

  it("says nothing while the wait is short", () => {
    vi.useFakeTimers();
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      vi.advanceTimersByTime(150);
      FakeEventSource.last.emitNamed("state", stateFrame([statusEvent(1, "running")]));
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText(/Loading transcript/)).toBeNull();
    vi.useRealTimers();
  });

  it("says so once the wait is long enough to be worth saying", () => {
    vi.useFakeTimers();
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByText(/Loading transcript/)).toBeTruthy();

    act(() => {
      FakeEventSource.last.emitNamed("state", stateFrame([statusEvent(1, "running")]));
    });
    expect(screen.queryByText(/Loading transcript/)).toBeNull();
    vi.useRealTimers();
  });

  it("stays quiet when a returning tab is catching up on a transcript already on screen", () => {
    // Loading, but not from nothing: announcing it here would be a banner
    // over work you can already read.
    vi.useFakeTimers();
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emitNamed("state", stateFrame([userEvent(1, "said something")]));
    });
    act(() => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText(/Loading transcript/)).toBeNull();
    expect(screen.getByText("said something")).toBeTruthy();
    vi.useRealTimers();
  });
});

/**
 * The run-this-yourself card (AFK-276). It rides the same pending-permission
 * slot as a grill and a proceed? prompt, so what is pinned here is that the
 * panel sends it to the right card, and that the two promises the card makes
 * survive contact with the wire: it places without running, and what goes back
 * is `ran` and a note and nothing else.
 */
describe("the command card", () => {
  const COMMAND = "az keyvault secret set --vault-name kv --name tok --value \'\'";
  const INPUT = {
    title: "Add the Pushover token to Key Vault",
    why: "The contact point reads its token from Key Vault, and only you hold the token.",
    command: COMMAND,
    repo: "acme-platform",
    cursor: 1,
    productId: "prod-1",
    ref: "PLAT-45",
  };

  /**
   * What `GET /api/terminal` answers with. A placement lands by putting the
   * shell in here with `placing` false, which is the only thing that tells the
   * card the command has reached a prompt (AFK-288).
   */
  let shells: Record<string, unknown>[] = [];

  function shellFixture(over: Record<string, unknown> = {}) {
    return {
      id: "sh-1",
      label: "acme-platform",
      note: "for PLAT-45",
      cwd: "/repos/acme-platform",
      createdAt: "2026-09-18T12:00:00.000Z",
      exited: null,
      viewers: 1,
      requestId: "cmd-1",
      placed: { by: "PLAT-45" },
      placing: false,
      ...over,
    };
  }

  /** Press the button and let the command land, which is the ordinary case. */
  async function openTerminal() {
    // Open in terminal is drawn once the terminal list has answered (AFK-8507).
    await storedRead();
    shells = [shellFixture()];
    await act(async () => {
      fireEvent.click(screen.getByText("Open in terminal"));
    });
  }

  /** The body of the POST that opened the shell. */
  function terminalPost(): Record<string, unknown> {
    const call = fetchCalls().find(
      (c) => String(c[0]).endsWith("/api/terminal") && (c[1] as { method?: string })?.method === "POST",
    );
    if (!call) throw new Error("nothing was posted to /api/terminal");
    return JSON.parse(String((call[1] as { body: unknown }).body));
  }

  async function cardUp(input: Record<string, unknown> = INPUT) {
    shells = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () =>
          String(url).endsWith("/api/terminal") ? { shells, shell: { id: "sh-1" } } : {},
      })) as unknown as typeof fetch,
    );
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(
        permissionEvent(2, "cmd-1", "mcp__harness__request_command", input),
      );
    });
    // The card offers Open in terminal once the terminal list has answered (AFK-8507).
    await storedRead();
  }

  /* AFK-875: a command card owns the bottom of the panel, as a permission
     card does, and folding it gives the composer back. */
  it("hides the composer behind an open command card, and folding it gives the composer back", async () => {
    await cardUp();
    expect(screen.queryByPlaceholderText("Queue another message…")).toBeNull();
    fireEvent.click(screen.getByText("Run this yourself"));
    expect(screen.getByPlaceholderText("Queue another message…")).toBeTruthy();
  });

  it("draws the card rather than a proceed? prompt", async () => {
    await cardUp();
    expect(screen.getByText("Run this yourself")).toBeTruthy();
    expect(screen.getByText(INPUT.title)).toBeTruthy();
    expect(screen.getByText(COMMAND)).toBeTruthy();
    expect(screen.queryByText(/Do you want to proceed with/)).toBeNull();
  });

  /* AFK-817: a session parked on a card had no Stop, so a card nobody could
     answer left End as the only way out. */
  it("offers Stop while the session waits on the card, and a press interrupts it", async () => {
    await cardUp();
    act(() => {
      FakeEventSource.last.emit(statusEvent(3, "awaiting_permission"));
    });
    // The open card owns the bottom of the panel (AFK-875); folded, the bar
    // sits above the composer and its Stop.
    fireEvent.click(screen.getByText("Run this yourself"));
    fireEvent.click(screen.getByLabelText("Stop"));
    const posted = (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
    expect(posted).toContain("/api/sessions/s1/interrupt");
  });

  it("draws a card its session left unanswered as a line, not a card", async () => {
    await cardUp();
    act(() => {
      FakeEventSource.last.emit({
        seq: 3,
        sessionId: "s1",
        type: "permission_resolved",
        payload: { requestId: "cmd-1", gone: true },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    expect(screen.queryByText("Run this yourself")).toBeNull();
    expect(screen.getByText(/went unanswered, and can't be answered now/)).toBeTruthy();
  });

  /* Done and Didn't run it are about a terminal, and until one is open there
     is nothing for them to be about. */
  it("offers nothing to settle until the terminal is open", async () => {
    await cardUp();
    expect(screen.getByText("Open in terminal")).toBeTruthy();
    expect(screen.queryByText("Done")).toBeNull();
    expect(screen.queryByText("Didn't run it")).toBeNull();
  });

  /*
   * The defect this replaced: the card went to its opened state the instant
   * the POST returned, which is about 1.3 seconds before the text reaches the
   * prompt on an idle machine and was measured at fourteen on a loaded one.
   * Whether the command ran is the ONLY thing `request_command` reports, so
   * Done over an empty prompt is the one wrong answer the tool cannot absorb.
   */
  it("withholds Done while the command is still on its way to the prompt", async () => {
    await cardUp();
    shells = [shellFixture({ placing: true })];
    await act(async () => {
      fireEvent.click(screen.getByText("Open in terminal"));
    });
    expect(screen.getByText(/Putting it at the prompt/)).toBeTruthy();
    expect(screen.queryByText("Done")).toBeNull();
    expect(screen.queryByText("Didn't run it")).toBeNull();
    // The terminal is still reachable while it waits; it is only the answer
    // that is withheld.
    expect(screen.getByText("Show the terminal")).toBeTruthy();
  });

  it("offers Done the moment the placement lands", async () => {
    // Not the frame the stream renders on, which the stub above runs at once.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    await cardUp();
    shells = [shellFixture({ placing: true })];
    await act(async () => {
      fireEvent.click(screen.getByText("Open in terminal"));
    });
    expect(screen.queryByText("Done")).toBeNull();

    // The line editor announced itself, `shell-host.ts` dropped the flag and
    // nudged. No socket in jsdom, so the fallback poll stands in for it.
    shells = [shellFixture({ placing: false })];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByText("Done")).toBeTruthy();
    expect(screen.queryByText(/Putting it at the prompt/)).toBeNull();
    vi.useRealTimers();
  });

  /* A shell can be closed from another browser after the command landed, and
     the answer must not go backwards: it ran, or it did not, and losing the
     tab says nothing either way. */
  it("keeps Done once it has landed, even if the shell goes away", async () => {
    // Not the frame the stream renders on, which the stub above runs at once.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    await cardUp();
    await act(async () => {
      shells = [shellFixture()];
      fireEvent.click(screen.getByText("Open in terminal"));
    });
    expect(screen.getByText("Done")).toBeTruthy();

    shells = [];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByText("Done")).toBeTruthy();
    vi.useRealTimers();
  });

  it("places the command, with its repo and its cursor, and never a newline", async () => {
    await cardUp();
    await act(async () => {
      fireEvent.click(screen.getByText("Open in terminal"));
    });
    const body = terminalPost();
    expect(body).toMatchObject({
      productId: "prod-1",
      repo: "acme-platform",
      place: COMMAND,
      cursor: 1,
      requestId: "cmd-1",
      placedBy: "PLAT-45",
    });
    expect(String(body.place)).not.toMatch(/[\n\r]/);
  });

  it("settles as run, with the note, once the terminal has been opened", async () => {
    await cardUp();
    await openTerminal();
    fireEvent.change(screen.getByRole("textbox", { name: /Anything the session should know/ }), {
      target: { value: "took a minute" },
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Done"));
    });
    expect(permissionPost()).toMatchObject({
      requestId: "cmd-1",
      allow: true,
      updatedInput: { ran: true, note: "took a minute" },
    });
  });

  /* A refusal with no reason only costs the session a round trip asking why,
     so the press opens the note rather than resolving on the spot. */
  it("asks why before it takes a refusal", async () => {
    await cardUp();
    fireEvent.click(screen.getByText("I won't run it"));
    expect(fetchCalls().some((c) => String(c[0]).endsWith("/permission"))).toBe(false);
    fireEvent.change(screen.getByRole("textbox", { name: /Anything the session should know/ }), {
      target: { value: "that vault is not mine" },
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Send"));
    });
    expect(permissionPost()).toMatchObject({
      allow: true,
      updatedInput: { ran: false, note: "that vault is not mine" },
    });
  });

  /* Optional means optional: a card answerable in one press is the point. */
  it("takes Didn't run it with nothing typed", async () => {
    await cardUp();
    await openTerminal();
    await act(async () => {
      fireEvent.click(screen.getByText("Didn't run it"));
    });
    expect(permissionPost().updatedInput).toEqual({ ran: false });
  });

  it("leaves the repo out where the session named none", async () => {
    const { repo, ...noRepo } = INPUT;
    void repo;
    await cardUp(noRepo);
    await act(async () => {
      fireEvent.click(screen.getByText("Open in terminal"));
    });
    expect(terminalPost()).not.toHaveProperty("repo");
  });
});

describe("a long transcript stays fast (AFK-730)", () => {
  const sdkEvent = (seq: number, payload: Record<string, unknown>): SessionEvent => ({
    seq,
    sessionId: "s1",
    type: "sdk",
    payload,
    createdAt: "2026-08-27T00:00:00.000Z",
  });
  const streamEvent = (seq: number, event: Record<string, unknown>) =>
    sdkEvent(seq, { type: "stream_event", event });
  const textStart = (seq: number) =>
    streamEvent(seq, { type: "content_block_start", index: 0, content_block: { type: "text" } });
  const textDelta = (seq: number, text: string) =>
    streamEvent(seq, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  const landed = (seq: number, text: string) =>
    sdkEvent(seq, { type: "assistant", message: { content: [{ type: "text", text }] } });

  /** A finished turn to stream after: a prompt and its rendered reply. */
  function earlier(): SessionEvent[] {
    return [statusEvent(1, "running"), userEvent(2, "go"), landed(3, "**done** before")];
  }

  it("folds a frame's worth of events into one commit", () => {
    const commits = vi.fn();
    render(
      <Profiler id="panel" onRender={commits}>
        <SessionPanel sessionId="s1" />
      </Profiler>,
    );
    act(() => {
      FakeEventSource.last.emitNamed("state", stateFrame(earlier()));
    });
    heldFrames = [];
    act(() => {
      FakeEventSource.last.emit(textStart(4));
      for (let i = 0; i < 40; i++) FakeEventSource.last.emit(textDelta(5 + i, "x"));
    });
    expect(heldFrames).toHaveLength(1);
    expect(screen.queryByText("x".repeat(40))).toBeNull();
    const before = commits.mock.calls.length;
    act(() => {
      for (const frame of heldFrames!.splice(0)) frame(0);
    });
    expect(commits.mock.calls.length - before).toBe(1);
    expect(screen.getByText("x".repeat(40))).toBeTruthy();
  });

  it("folds what is waiting when the stream goes, so a hidden tab loses nothing", () => {
    const { unmount } = render(<SessionPanel sessionId="s1" />);
    heldFrames = [];
    const es = FakeEventSource.last;
    act(() => {
      es.emit(textStart(1));
      es.emit(textDelta(2, "kept"));
      es.emitNamed("detached", { resumable: true });
    });
    expect(screen.getByText("kept")).toBeTruthy();
    unmount();
  });

  it("formats a streaming message from its first token", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(textStart(2));
      FakeEventSource.last.emit(textDelta(3, "**bold** so far"));
    });
    const streaming = document.querySelector(".cc-transcript strong");
    expect(streaming?.textContent).toBe("bold");
    expect(streaming?.closest(".prose-doc")).toBeTruthy();
    act(() => {
      FakeEventSource.last.emit(landed(4, "**bold** so far"));
    });
    expect(document.querySelector(".cc-transcript strong")?.textContent).toBe("bold");
  });

  it("shows a streaming mermaid fence as its source, and draws it once it lands", async () => {
    const fence = "```mermaid\ngraph TD\n  A-->B\n```";
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(textStart(2));
      FakeEventSource.last.emit(textDelta(3, fence));
    });
    expect(document.querySelector(".cc-transcript code.language-mermaid")?.textContent).toContain("A-->B");
    expect(screen.queryByText("rendering diagram…")).toBeNull();
    act(() => {
      FakeEventSource.last.emit(landed(4, fence));
    });
    expect(await screen.findByTestId("diagram")).toBeTruthy();
    expect(document.querySelector(".cc-transcript code.language-mermaid")).toBeNull();
  });

  it("renders no finished row again while a message streams", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emitNamed("state", stateFrame(earlier()));
      FakeEventSource.last.emit(textStart(4));
    });
    const finished = () => markdownRenders.texts.filter((t) => t === "**done** before").length;
    const before = finished();
    expect(before).toBeGreaterThan(0);
    act(() => {
      for (let i = 0; i < 10; i++) FakeEventSource.last.emit(textDelta(5 + i, "y"));
    });
    expect(finished()).toBe(before);
    expect(screen.getByText("y".repeat(10))).toBeTruthy();
  });

  it("renders nothing again when the page around it refetches", () => {
    const onRevived = () => {};
    const page = (n: number) => (
      <div data-refetch={n}>
        <SessionPanel sessionId="s1" onRevived={onRevived} />
      </div>
    );
    const { rerender } = render(page(0));
    act(() => {
      FakeEventSource.last.emitNamed("state", stateFrame(earlier()));
    });
    const rows = markdownRenders.n;
    expect(rows).toBeGreaterThan(0);
    rerender(page(1));
    rerender(page(2));
    expect(markdownRenders.n).toBe(rows);
  });
});

/*
 * AFK-761: a stored batch is a chain, and its card says where you are in
 * it, what you already answered, and what an answer against the
 * recommendation does to the question after it.
 */
describe("a stored batch's card", () => {
  const card = (id: string, question: string, batch: { at: number; of: number; settled: unknown[] }) => ({
    id,
    question,
    header: question.slice(0, 12),
    multiSelect: false,
    options: [{ label: "Yes", recommended: true }, { label: "No" }],
    forwardedBy: null,
    why: null,
    canvasUrl: null,
    design: null,
    hasImage: false,
    hand: null,
    asker: "AFK-715",
    batch: { id: "b1", ...batch },
  });

  function storedUp(sessionId: string, questions: unknown[], readOnly?: boolean) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () => (String(url).endsWith("/stored-questions") ? { questions, queued: null } : {}),
      })) as unknown as typeof fetch,
    );
    render(<SessionPanel sessionId={sessionId} {...(readOnly === undefined ? {} : { readOnly })} />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
  }

  /** A stored card arrives open (AFK-763): it waits on you wherever it is drawn. */
  async function opened() {
    await screen.findByText("Claude asked a question");
  }

  /* AFK-848: a stored card with a design shows the pinned board's still and
     opens the design page at that version; an old card's canvas link is
     still a link. */
  it("shows a design's still and opens its pinned version, and keeps an old canvas link", async () => {
    const id = "0b5c7e2a-4b6f-4c1a-9a3e-2f1d8c7b6a50";
    const fetched: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetched.push(String(url));
        const body = String(url).endsWith("/stored-questions")
          ? {
              questions: [
                {
                  ...card("q1", "Take the tighter booking list?", { at: 1, of: 1, settled: [] }),
                  design: { id, version: 2, board: "boards/list.html" },
                  canvasUrl: "https://claude.ai/design/p/old",
                },
              ],
              queued: null,
            }
          : String(url).startsWith(`/api/designs/${id}`)
            ? {
                id,
                title: "Booking list",
                version: 2,
                latest: 3,
                pinned: true,
                board: { file: "boards/list.html", title: "List", w: 1280, h: 800 },
                boards: 2,
                still: `/api/designs/${id}/stills/2/boards/list.html`,
                href: `/designs/${id}?v=2`,
                updatedAt: "2026-10-13T10:00:00.000Z",
              }
            : {};
        return { ok: true, status: 200, json: async () => body };
      }) as unknown as typeof fetch,
    );
    render(<SessionPanel sessionId="design-card-1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    await opened();
    const still = await screen.findByRole("img", { name: "List" });
    expect(still.getAttribute("src")).toBe(`/api/designs/${id}/stills/2/boards/list.html`);
    expect(fetched).toContain(`/api/designs/${id}?v=2&board=boards%2Flist.html`);
    expect(screen.getByRole("link", { name: "Open design" }).getAttribute("href")).toBe(`/designs/${id}?v=2`);
    expect(screen.getByRole("link", { name: "Canvas" }).getAttribute("href")).toBe("https://claude.ai/design/p/old");
  });

  it("counts the batch exactly, and says the next question assumes the recommended answer", async () => {
    storedUp("chain-1", [
      card("q1", "Rehearse on a board copy?", { at: 1, of: 2, settled: [] }),
      card("q2", "Which epic for the trust todo?", { at: 1, of: 2, settled: [] }),
    ]);
    await opened();
    expect(await screen.findByText("question 1 of 2")).toBeTruthy();
    // Open without a press: its options are there to choose.
    expect(screen.getByRole("radio", { name: /Yes/ })).toBeTruthy();
    expect(screen.getByText("Answer — 1 left after this")).toBeTruthy();
    expect(
      screen.getByText("The next question assumes the recommended answer. Choose another and it's dropped."),
    ).toBeTruthy();
  });

  /* AFK-875: a stored card owns the bottom of the panel, as a live grill
     does — in a session's own panel and in the Inbox's pane, where an open
     item is not readOnly. Folding it gives the composer back. */
  it.each([
    ["a session's panel", undefined],
    ["an Inbox pane", false],
  ])("hides the composer behind an open stored card in %s, and folding it gives the composer back", async (_, readOnly) => {
    storedUp(`hide-${String(readOnly)}`, [card("q1", "Rehearse on a board copy?", { at: 1, of: 1, settled: [] })], readOnly);
    await opened();
    expect(screen.queryByPlaceholderText("Ask Claude…")).toBeNull();
    fireEvent.click(screen.getByText("Claude asked a question"));
    expect(screen.getByPlaceholderText("Ask Claude…")).toBeTruthy();
  });

  it("folds a stored card that arrives while the composer holds a draft", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    let questions: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () => (String(url).endsWith("/stored-questions") ? { questions, queued: null } : {}),
      })) as unknown as typeof fetch,
    );
    render(<SessionPanel sessionId="draft-1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    fireEvent.change(screen.getByPlaceholderText("Ask Claude…"), { target: { value: "half a thought" } });

    // No socket in jsdom, so the fallback poll brings the card.
    questions = [card("q1", "Rehearse on a board copy?", { at: 1, of: 1, settled: [] })];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    // The bar, not the card — and the draft still there under it.
    expect(screen.getByText("Claude asked a question")).toBeTruthy();
    expect(screen.queryByRole("radio", { name: /Yes/ })).toBeNull();
    expect((screen.getByPlaceholderText("Ask Claude…") as HTMLTextAreaElement).value).toBe("half a thought");
    vi.useRealTimers();
  });

  it("draws the answers already given above the last question, and when the asker resumes", async () => {
    storedUp("chain-2", [
      card("q2", "Which epic for the trust todo?", {
        at: 2,
        of: 2,
        settled: [{ title: "Board copy", answer: "Trust todo", recommended: true }],
      }),
    ]);
    await opened();
    expect(await screen.findByText("question 2 of 2")).toBeTruthy();
    expect(screen.getByText("Board copy")).toBeTruthy();
    expect(screen.getByText("Trust todo")).toBeTruthy();
    expect(screen.getByText("Answer — the last one")).toBeTruthy();
    expect(screen.getByText("AFK-715 resumes once, with both answers.")).toBeTruthy();
    expect(screen.queryByText(/Choose another and it's dropped/)).toBeNull();
  });
});

/*
 * AFK-1283: a question item's Inbox pane is for the session's stored card.
 * A live question out with a role is not what waits on you there: the stored
 * card draws first and open, and the live one folds to its line under it. The
 * session page keeps its order, the live question holding the panel.
 */
describe("a question item's Inbox pane", () => {
  const storedCard = {
    id: "q-stored",
    question: "Which check should give way?",
    header: "Checks",
    multiSelect: false,
    options: [{ label: "Lint", recommended: true }, { label: "Types" }],
    forwardedBy: null,
    why: null,
    canvasUrl: null,
    design: null,
    hasImage: false,
    hand: null,
    asker: "AFK-962",
  };
  const routed = {
    current: {
      question: "May I free room in the cell?",
      header: "Cell room",
      options: [{ label: "Yes", recommended: true }, { label: "No" }],
    },
    upcoming: [],
    settled: [],
    estimate: 0,
    routedTo: "AFK-1278",
    routedRole: { role: "ops manager" },
  };

  function bothUp() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () => (String(url).endsWith("/stored-questions") ? { questions: [storedCard], queued: null } : {}),
      })) as unknown as typeof fetch,
    );
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit({ seq: 2, sessionId: "s1", type: "grill", payload: routed, createdAt: "2026-08-27T00:00:00.000Z" });
    });
  }

  it("draws the stored card first and open, the routed question folded under it", async () => {
    bothUp();
    const mine = await screen.findByText("Which check should give way?");
    const aside = screen.getByText("Asking the ops manager (AFK-1278)");
    expect(mine.compareDocumentPosition(aside) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("May I free room in the cell?")).toBeNull();
    // Opening the routed one leaves the stored card where it is.
    fireEvent.click(aside);
    expect(screen.getByText("May I free room in the cell?")).toBeTruthy();
    expect(screen.getByText("Which check should give way?")).toBeTruthy();
  });
});

/** The card slot (AFK-1108): one card owns the bottom, and every stored card answers through one hook. */
describe("the card slot", () => {
  const stored = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    question: `Question ${id}?`,
    header: null,
    multiSelect: false,
    options: [{ label: "Yes", recommended: true }, { label: "No" }],
    forwardedBy: null,
    why: null,
    canvasUrl: null,
    design: null,
    hasImage: false,
    hand: null,
    ...extra,
  });

  function serve(sessionId: string, questions: unknown[], posted: { url: string; body: unknown }[] = []) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") posted.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return {
          ok: true,
          status: 200,
          json: async () => (String(url).endsWith("/stored-questions") ? { questions, queued: null } : {}),
        };
      }) as unknown as typeof fetch,
    );
    render(<SessionPanel sessionId={sessionId} />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
  }

  it("answers a stored proposal by id, as Accept", async () => {
    const posted: { url: string; body: unknown }[] = [];
    serve(
      "slot-proposal",
      [
        stored("p1", {
          card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", version: "abcdef1234", target: "stg", product: "acme" } },
        }),
      ],
      posted,
    );
    const yes = await screen.findByRole("button", { name: "Yes" });
    await act(async () => {
      fireEvent.click(yes);
    });
    expect(posted).toContainEqual({ url: "/api/questions/p1/answer", body: { labels: ["Accept"], here: false } });
  });

  /** A drafted loose end (AFK-1555): its own title row, Yes and No in one row, and the reason box only on No. */
  const drafted = () =>
    stored("d1", {
      card: {
        tool: "mcp__harness__drafted_todo",
        proposal: { title: "Tidy the widget", body: "A long body.", product: "Acme", productId: "p", from: "ACME-7", finding: "Seen on the way." },
      },
    });

  it("heads a drafted loose end with its question and keeps the reason box until No", async () => {
    serve("slot-drafted", [drafted()]);
    expect(await screen.findByText("File this todo on Acme?")).toBeTruthy();
    expect(screen.queryByText("A loose end to file")).toBeNull();
    expect(screen.getByText(/Yes files this todo as written/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Yes" }).parentElement).toBe(screen.getByRole("button", { name: "No" }).parentElement);
    expect(screen.queryByPlaceholderText("Tell Claude what to do instead")).toBeNull();
    expect(screen.queryByPlaceholderText("Why not? It's written into ACME-7's body")).toBeNull();
    expect(screen.queryByRole("button", { name: "Don’t file" })).toBeNull();
  });

  it("asks why on No, and Don't file declines with the reason", async () => {
    const posted: { url: string; body: unknown }[] = [];
    serve("slot-drafted-no", [drafted()], posted);
    fireEvent.click(await screen.findByRole("button", { name: "No" }));
    expect(posted).toEqual([]);
    const box = screen.getByPlaceholderText("Why not? It's written into ACME-7's body");
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: "Already filed" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Don’t file" }));
    });
    expect(posted).toContainEqual({ url: "/api/questions/d1/answer", body: { labels: ["Decline"], note: "Already filed", here: false } });
    // AFK-1566's lock covers it: the press reads as sending, and nothing can be pressed twice.
    expect((screen.getByRole("button", { name: "Sending…" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Yes" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("opens the reason box on 2, and Enter in it declines with a blank reason", async () => {
    const posted: { url: string; body: unknown }[] = [];
    serve("slot-drafted-keys", [drafted()], posted);
    const title = await screen.findByText("File this todo on Acme?");
    const card = title.closest("[tabindex]") as HTMLElement;
    fireEvent.keyDown(card, { key: "2" });
    expect(posted).toEqual([]);
    const box = screen.getByPlaceholderText("Why not? It's written into ACME-7's body");
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
    });
    expect(posted).toContainEqual({ url: "/api/questions/d1/answer", body: { labels: ["Decline"], here: false } });
  });

  it("declines a drafted loose end at once on Escape", async () => {
    const posted: { url: string; body: unknown }[] = [];
    serve("slot-drafted-esc", [drafted()], posted);
    const card = (await screen.findByText("File this todo on Acme?")).closest("[tabindex]") as HTMLElement;
    await act(async () => {
      fireEvent.keyDown(card, { key: "Escape" });
    });
    expect(posted).toContainEqual({ url: "/api/questions/d1/answer", body: { labels: ["Decline"], here: false } });
  });

  it("keeps every other proposal's No a decline at once, with its reason box", async () => {
    const posted: { url: string; body: unknown }[] = [];
    serve(
      "slot-delivery-no",
      [stored("p2", { card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", version: "abcdef1234", target: "stg", product: "acme" } } })],
      posted,
    );
    expect(await screen.findByPlaceholderText("Tell Claude what to do instead")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "No" }));
    });
    expect(posted).toContainEqual({ url: "/api/questions/p2/answer", body: { labels: ["Decline"], here: false } });
  });

  /** The transcript's box: the floor under it is its min-height. */
  const floor = () => document.querySelector(".cc-transcript")!.closest(".relative")!.className;

  it("drops the transcript's floor below lg under an open permission card, and keeps 35% from lg", async () => {
    serve("slot-floor-delivery", [
      stored("p3", { card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", version: "abcdef1234", target: "prd", product: "acme" } } }),
    ]);
    await screen.findByPlaceholderText("Tell Claude what to do instead");
    expect(floor()).toContain("min-h-0 lg:min-h-[35%]");
    // Folded, the floor comes back below lg too.
    fireEvent.click(screen.getByRole("button", { expanded: true }));
    expect(floor()).toContain("min-h-[35%]");
    expect(floor()).not.toContain("min-h-0");
  });

  it("drops it under a drafted loose end, in the Inbox's pane and on the session's page alike", async () => {
    serve("slot-floor-drafted", [drafted()]);
    await screen.findByText("File this todo on Acme?");
    expect(floor()).toContain("min-h-0 lg:min-h-[35%]");
  });

  it("drops it under a live permission card on the session's page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })) as unknown as typeof fetch);
    render(<SessionPanel sessionId="slot-floor-live" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "awaiting_permission"));
      FakeEventSource.last.emit(permissionEvent(2, "req-1", "Bash", { command: "ls" }));
    });
    await screen.findByRole("button", { name: "No" });
    expect(floor()).toContain("min-h-0 lg:min-h-[35%]");
  });

  it("makes the transcript a region named Transcript while it overflows, hidden while its box is under 44px", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    serve("slot-transcript-region", [drafted()]);
    await screen.findByText("File this todo on Acme?");
    const transcript = screen.getByRole("region", { name: "Transcript" });
    expect(transcript.tabIndex).toBe(0);
    expect(transcript.contains(document.querySelector(".cc-transcript"))).toBe(true);
    expect(transcript.className).toContain("[@container(height<44px)]:invisible");
    expect(floor()).toContain("[container-type:size]");
  });

  it("keeps the 35% floor under a stored question asked with options", async () => {
    serve("slot-floor-question", [stored("q9")]);
    await screen.findByText("Question q9?");
    expect(floor()).toContain("min-h-[35%]");
    expect(floor()).not.toContain("min-h-0");
  });

  it("holds a stored question back while a live permission card is up", async () => {
    serve("slot-live", [stored("q1")]);
    await screen.findByText("Question q1?");
    act(() => {
      FakeEventSource.last.emit(permissionEvent(2, "req-1", "Bash", { command: "ls" }));
    });
    expect(screen.queryByText("Question q1?")).toBeNull();
  });
});

/* AFK-1566: a press on a permission, proposal or command card shows it is
   sending, locks the card until it leaves its slot, and a press that fails
   says so in words and unlocks it, as the question card's always has. */
describe("a press on a permission or command card (AFK-1566)", () => {
  /** A POST held open until the test answers it, the way a slow route is. */
  function held() {
    let answer: (res: { status: number; body?: unknown } | Error) => void = () => {};
    const promise = new Promise<Response>((resolve, reject) => {
      answer = (res) =>
        res instanceof Error
          ? reject(res)
          : resolve(new Response(JSON.stringify(res.body ?? {}), { status: res.status }));
    });
    return { promise, answer };
  }

  /** Every POST, and a hold on the ones to `match`; the rest answer 200 with `serve`'s body. */
  function wire(match: string, serve: (url: string) => unknown = () => ({})) {
    const posts: string[] = [];
    let pending = held();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts.push(String(url));
        if (init?.method === "POST" && String(url).endsWith(match)) return pending.promise;
        return new Response(JSON.stringify(serve(String(url))), { status: 200 });
      }) as unknown as typeof fetch,
    );
    return {
      posts: () => posts.filter((u) => u.endsWith(match)).length,
      answer: async (res: { status: number; body?: unknown } | Error) => {
        await act(async () => {
          pending.answer(res);
          await pending.promise.catch(() => {});
        });
        pending = held();
      },
    };
  }

  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

  function liveBash() {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "awaiting_permission"));
      FakeEventSource.last.emit(permissionEvent(2, "req-1", "Bash", { command: "ls" }));
    });
  }

  it("locks a live permission card on Yes, reading Sending…, and leaves without a false error", async () => {
    const w = wire("/permission");
    liveBash();
    fireEvent.click(button("Yes"));
    expect(button("Sending…")).toBeTruthy();
    expect(button("No").disabled).toBe(true);
    expect((screen.getByPlaceholderText("Tell Claude what to do instead") as HTMLTextAreaElement).disabled).toBe(true);
    // A second press, by click or key, sends nothing more.
    fireEvent.click(button("Sending…"));
    fireEvent.keyDown(button("Sending…"), { key: "1" });
    fireEvent.keyDown(button("Sending…"), { key: "Escape" });
    expect(w.posts()).toBe(1);
    // The POST returns before the transcript does: still locked.
    await w.answer({ status: 200, body: { ok: true } });
    expect(button("Sending…").disabled).toBe(true);
    act(() => {
      FakeEventSource.last.emit({
        seq: 3,
        sessionId: "s1",
        type: "permission_resolved",
        payload: { requestId: "req-1", allow: true },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull();
    expect(screen.queryByText(CARD_GONE)).toBeNull();
  });

  it("reads Sending… on No", () => {
    wire("/permission");
    liveBash();
    fireEvent.click(button("No"));
    expect(button("Sending…")).toBeTruthy();
    expect(button("Yes").disabled).toBe(true);
  });

  it("says a failed press didn't go through, and unlocks the card", async () => {
    const w = wire("/permission");
    liveBash();
    fireEvent.click(button("Yes"));
    await w.answer({ status: 500 });
    expect(screen.getByText(CARD_FAILED)).toBeTruthy();
    expect(button("Yes").disabled).toBe(false);
    // So does a dropped connection, and the next press clears the line.
    fireEvent.click(button("Yes"));
    expect(screen.queryByText(CARD_FAILED)).toBeNull();
    await w.answer(new TypeError("Failed to fetch"));
    expect(screen.getByText(CARD_FAILED)).toBeTruthy();
    expect(button("No").disabled).toBe(false);
  });

  const draft = {
    id: "d1",
    question: "File this todo?",
    header: null,
    multiSelect: false,
    options: [{ label: "Accept" }, { label: "Decline" }],
    forwardedBy: null,
    why: null,
    canvasUrl: null,
    design: null,
    hasImage: false,
    hand: null,
    card: {
      tool: "mcp__harness__drafted_todo",
      proposal: {
        title: "Tidy the widget",
        body: "It is untidy.",
        productId: "p1",
        product: "Acme",
        epic: null,
        epicTitle: null,
        finding: "The widget is untidy.",
        from: "PLAT-9",
      },
    },
  };

  function storedUp(card: unknown) {
    const w = wire("/answer", (url) => (url.endsWith("/stored-questions") ? { questions: [card], queued: null } : {}));
    render(<SessionPanel sessionId="s-stored" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    return w;
  }

  it("locks a stored drafted loose end on Yes, and sends it once", async () => {
    const w = storedUp(draft);
    fireEvent.click(await screen.findByRole("button", { name: "Yes" }));
    expect(button("Sending…")).toBeTruthy();
    expect(button("No").disabled).toBe(true);
    fireEvent.click(button("Sending…"));
    expect(w.posts()).toBe(1);
  });

  /** A live question card, its call on the slot and its grill drawn. */
  function liveQuestion(seq = 3) {
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "awaiting_permission"));
      FakeEventSource.last.emit(permissionEvent(2, "ask-1", "mcp__harness__ask_questions", {}));
      FakeEventSource.last.emit(grillEvent(seq, { current: questions[0], upcoming: [], settled: [], estimate: 0 }));
    });
  }

  function grillEvent(seq: number, payload: unknown) {
    return { seq, sessionId: "s1", type: "grill", payload, createdAt: "2026-08-27T00:00:00.000Z" };
  }

  // AFK-13834: a dead process's question, pressed, comes down in afk's words, and the same question asked again draws afresh.
  it("takes a live question down when its press finds it no longer on offer, in afk's words", async () => {
    const w = wire("/answer");
    render(<SessionPanel sessionId="s1" />);
    liveQuestion();
    fireEvent.click(screen.getByText("Rewrite"));
    fireEvent.click(screen.getByRole("button", { name: /^Answer/ }));
    await w.answer({ status: 409, body: { error: "that question is no longer on offer" } });
    expect(screen.queryByText("Which approach?")).toBeNull();
    expect(screen.getByText(CARD_GONE)).toBeTruthy();
    expect(screen.queryByText("that question is no longer on offer")).toBeNull();
    act(() => {
      FakeEventSource.last.emit(grillEvent(4, { current: questions[0], upcoming: [], settled: [], estimate: 0 }));
    });
    expect(screen.getByText("Which approach?")).toBeTruthy();
  });

  it("takes a live question down when its press finds the session gone from afk", async () => {
    const w = wire("/answer");
    render(<SessionPanel sessionId="s1" />);
    liveQuestion();
    fireEvent.click(screen.getByText("Rewrite"));
    fireEvent.click(screen.getByRole("button", { name: /^Answer/ }));
    await w.answer({ status: 410, body: { error: "session not live" } });
    expect(screen.queryByText("Which approach?")).toBeNull();
    expect(screen.getByText(CARD_GONE)).toBeTruthy();
  });

  it("takes a live question down when Reply in your own words finds none on offer", async () => {
    const w = wire("/answer");
    render(<SessionPanel sessionId="s1" />);
    liveQuestion();
    fireEvent.click(screen.getByText("Reply in your own words instead"));
    await w.answer({ status: 409, body: { error: "no questions on offer" } });
    expect(screen.queryByText("Which approach?")).toBeNull();
    expect(screen.getByText(CARD_GONE)).toBeTruthy();
  });

  it("says a stored card answered elsewhere was no longer waiting, and unlocks it", async () => {
    const w = storedUp(draft);
    fireEvent.click(await screen.findByRole("button", { name: "Yes" }));
    await w.answer({ status: 409, body: { error: "that question is no longer waiting for an answer" } });
    expect(screen.getByText(CARD_GONE)).toBeTruthy();
    expect(button("Yes").disabled).toBe(false);
  });

  it("unlocks a stored approval that needs more approvals (a 202)", async () => {
    const w = storedUp(draft);
    fireEvent.click(await screen.findByRole("button", { name: "Yes" }));
    await w.answer({ status: 202, body: { ok: true, waiting: "one more" } });
    expect(button("Yes").disabled).toBe(false);
    expect(screen.queryByText(CARD_FAILED)).toBeNull();
  });

  it("locks a stored command card on Done, reading Sending…, and says a failure", async () => {
    const w = wire("/answer", (url) =>
      url.endsWith("/stored-questions")
        ? {
            questions: [
              {
                ...draft,
                id: "c1",
                card: undefined,
                command: { title: "Run it", why: "because", command: "echo hi", productId: "p1", ref: null },
              },
            ],
            queued: null,
          }
        : url.endsWith("/api/terminal")
          ? { shells: [{ id: "sh-1", requestId: "stored:c1", placing: false, exited: null }] }
          : {},
    );
    render(<SessionPanel sessionId="s-cmd" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    fireEvent.click(await screen.findByRole("button", { name: "Done" }));
    expect(button("Sending…")).toBeTruthy();
    expect(button("Didn't run it").disabled).toBe(true);
    expect((screen.getByLabelText(/Anything the session should know/) as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(button("Sending…"));
    expect(w.posts()).toBe(1);
    await w.answer({ status: 500 });
    expect(screen.getByText(CARD_FAILED)).toBeTruthy();
    expect(button("Done").disabled).toBe(false);
  });

  it("locks a live command card on Send, and leaves it locked once sent", async () => {
    const w = wire("/permission");
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "awaiting_permission"));
      FakeEventSource.last.emit(
        permissionEvent(2, "cmd-1", "mcp__harness__request_command", {
          title: "Run it",
          why: "because",
          command: "echo hi",
          productId: "p1",
          ref: null,
        }),
      );
    });
    fireEvent.click(button("I won't run it"));
    fireEvent.click(button("Send"));
    expect(button("Sending…")).toBeTruthy();
    expect(button("Back").disabled).toBe(true);
    await w.answer({ status: 200, body: { ok: true } });
    expect(button("Sending…").disabled).toBe(true);
    expect(w.posts()).toBe(1);
  });
});

// AFK-2804: the transcript's exemption covers look and layout, not names and
// roles, so the panel is held to axe at landing (Q8): a person's message, the
// session's reply and its tool calls, then a question card and a permission
// card over the composer.
describe("the transcript to axe", () => {
  function reply(seq: number, text: string): SessionEvent {
    return {
      seq,
      sessionId: "s1",
      type: "sdk",
      payload: { type: "assistant", message: { content: [{ type: "text", text }] } },
      createdAt: "2026-08-27T00:00:00.000Z",
    };
  }

  it("reads as accessible with messages, tool calls and the composer (Q8)", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(userEvent(1, "Tidy the pill row"));
      FakeEventSource.last.emit(reply(2, "Reading **the row** first."));
      FakeEventSource.last.emit(toolEvent(3, "Read", { file_path: "/work/src/components/EpicPill.tsx" }));
      FakeEventSource.last.emit(toolEvent(4, "Bash", { command: "npx vitest run", description: "Run the tests" }));
      FakeEventSource.last.emit(statusEvent(5, "idle"));
    });
    expect(screen.getByText("Tidy the pill row")).toBeTruthy();
    await expectAccessible(document.body, "SessionPanel");
    // The composer's attach menu, open.
    fireEvent.click(screen.getByLabelText("Attach"));
    expect(screen.getByText("Upload from computer")).toBeTruthy();
    await expectAccessible(document.body, "SessionPanel");
  });

  it("reads as accessible with a question card open (Q8)", async () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(permissionEvent(2, "ask-1", "mcp__harness__ask_questions", {}));
      FakeEventSource.last.emit({
        seq: 3,
        sessionId: "s1",
        type: "grill",
        payload: { current: questions[0], upcoming: [questions[1]], settled: [], estimate: 1 },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    expect(screen.getByText("Which approach?")).toBeTruthy();
    await expectAccessible(document.body, "SessionPanel");
  });

  it("reads as accessible with a permission card open (Q8)", async () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(permissionEvent(2, "req-1", "Bash", { command: "ls" }));
    });
    expect(screen.getByText("Allow this Bash command?")).toBeTruthy();
    await expectAccessible(document.body, "SessionPanel");
  });
});

// AFK-4707: a message's Send says Sending… and locks until afk answers, and a
// failure puts the text back in the UX standard's words.
describe("a message on its way", () => {
  function hold(): { answer: (r: Response) => void } {
    const held = { answer: (_r: Response) => {} };
    vi.mocked(fetch).mockImplementation(async (url) =>
      String(url).endsWith("/message")
        ? new Promise<Response>((resolve) => (held.answer = resolve))
        : ({ ok: true, status: 200, json: async () => ({}) } as Response),
    );
    return held;
  }
  const posts = () => fetchCalls().filter((c) => String(c[0]).endsWith("/message"));

  it("reads Sending… and sends nothing more until afk answers", async () => {
    const held = hold();
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    const box = screen.getByPlaceholderText("Ask Claude…");
    fireEvent.change(box, { target: { value: "first" } });
    fireEvent.keyDown(box, { key: "Enter" });
    const sending = screen.getByRole("button", { name: "Sending…" }) as HTMLButtonElement;
    expect(sending.disabled).toBe(true);
    fireEvent.change(box, { target: { value: "second" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(posts()).toHaveLength(1);
    await act(async () => held.answer(Response.json({})));
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("puts the text back with the door's 504 in afk's words", async () => {
    const held = hold();
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    const box = screen.getByPlaceholderText("Ask Claude…") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => held.answer(new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } })));
    expect(await screen.findByText(/afk answered 504: upstream request timeout\. It may still go through\./)).toBeTruthy();
    expect(box.value).toBe("hello");
  });

  it("reads a send that never reached afk above the composer as an alert, never the browser's (AFK-11246)", async () => {
    const held = hold();
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    const box = screen.getByPlaceholderText("Ask Claude…") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => held.answer(Promise.reject(new TypeError("Load failed")) as unknown as Response));
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      aboveBox: !!(line.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING),
      kept: box.value,
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "afk couldn't be reached.", aboveBox: true, kept: "hello", alerted: 0 });
    alerted.mockRestore();
  });
});

/* AFK-7504: a call through afk-tool stores what it asks, even with a person
   in the conversation, who answers it in the panel's foot; its row says the
   call stored it, and the rest of what it returned is its OUT. */
describe("a call through afk-tool that stored what it asked", () => {
  const storedQuestion = {
    id: "q1",
    question: "Keep the old export?",
    header: "Old export",
    multiSelect: false,
    options: [{ label: "Keep it", recommended: true }, { label: "Drop it" }],
    forwardedBy: null,
    why: null,
    canvasUrl: null,
    design: null,
    hasImage: false,
    hand: null,
    asker: "AFK-7504",
    batch: { id: "b1", at: 1, of: 1, settled: [] },
  };

  function result(seq: number, content: string): SessionEvent {
    return {
      seq,
      sessionId: "s1",
      type: "sdk",
      payload: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${seq - 1}`, content }] } },
      createdAt: "2026-08-27T00:00:00.000Z",
    };
  }

  it("says under the call's row that it stored it, and keeps the rest as its OUT", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(toolEvent(2, "mcp__harness__ask_questions", { questions: [] }));
      FakeEventSource.last.emit(result(3, `${STORED_LINE}\n{"deferred":["Keep the old export?"]}`));
    });
    expect(screen.getAllByText(STORED_LINE)).toHaveLength(1);
    expect(screen.getByText('{"deferred":["Keep the old export?"]}')).toBeTruthy();
  });

  it("reads a stored command's row by the rest of its result", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(toolEvent(2, "mcp__harness__request_command", { title: "Generate the root token" }));
      FakeEventSource.last.emit(result(3, `${STORED_LINE}\n${JSON.stringify({ ran: false, route: "with_ops" })}`));
    });
    expect(screen.getByText(STORED_LINE)).toBeTruthy();
    expect(screen.getByText("With the ops manager")).toBeTruthy();
  });

  it("draws no line under a call from the engine's own client", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(toolEvent(2, "mcp__harness__ask_questions", { questions: [] }));
      FakeEventSource.last.emit(result(3, '{"deferred":["Keep the old export?"]}'));
    });
    expect(screen.queryByText(STORED_LINE)).toBeNull();
  });

  it("draws the stored question in the panel's foot while the session runs, and the person answers it there", async () => {
    const posted: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && init.body) posted.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return { ok: true, status: 200, json: async () => (String(url).endsWith("/stored-questions") ? { questions: [storedQuestion], queued: null } : {}) };
      }) as unknown as typeof fetch,
    );
    render(<SessionPanel sessionId="s-afk-tool" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
    });
    expect(await screen.findByText("Keep the old export?")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Keep it/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Answer — / }));
    });
    await vi.waitFor(() => expect(posted).toContainEqual({ url: "/api/questions/q1/answer", body: expect.objectContaining({ labels: ["Keep it"] }) }));
  });
});

describe("the composer's draft (AFK-3092)", () => {
  beforeEach(() => draftsFor("p-avery"));
  afterEach(() => draftsFor(null));

  /** A /message POST held until the test answers it. */
  function holdSend() {
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).endsWith("/message")
          ? new Promise<Response>((resolve) => (answer = resolve))
          : ({ ok: true, status: 200, json: async () => ({}) } as Response),
      ),
    );
    return (ok: boolean) =>
      answer({ ok, status: ok ? 200 : 500, json: async () => (ok ? {} : { error: "nope" }) } as Response);
  }

  function typeAndSend(text: string) {
    act(() => FakeEventSource.last.emitNamed("state", stateFrame([statusEvent(1, "idle")])));
    fireEvent.change(screen.getByPlaceholderText("Ask Claude…"), { target: { value: text } });
    fireEvent.click(screen.getByLabelText("Send"));
  }

  it("comes back with the box after it leaves the screen", async () => {
    const first = render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => FakeEventSource.last.emit(statusEvent(1, "idle")));
    fireEvent.change(screen.getByPlaceholderText("Ask Claude…"), { target: { value: "half a thought" } });
    first.unmount();

    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => FakeEventSource.last.emit(statusEvent(1, "idle")));
    expect((screen.getByPlaceholderText("Ask Claude…") as HTMLTextAreaElement).value).toBe("half a thought");
  });

  it("folds a card already up when a kept draft comes back", () => {
    writeDraft("session:s1", "half a thought");
    render(<SessionPanel sessionId="s1" />);
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "running"));
      FakeEventSource.last.emit(permissionEvent(2, "req-1", "Bash", { command: "ls" }));
    });
    expect(screen.queryByText("Allow this Bash command?")).toBe(null);
    expect((screen.getByPlaceholderText("Queue another message…") as HTMLTextAreaElement).value).toBe("half a thought");
  });

  it("goes once a send is accepted, even after the box has left", async () => {
    const answer = holdSend();
    const view = render(<SessionPanel sessionId="s1" />);
    await storedRead();
    typeAndSend("sent words");
    expect(readDraft("session:s1")?.text).toBe("sent words"); // never before it is accepted
    view.unmount();
    await act(async () => answer(true));
    expect(readDraft("session:s1")).toBeNull();
  });

  it("stays for a return when a send fails after the person has left", async () => {
    const answer = holdSend();
    const view = render(<SessionPanel sessionId="s1" />);
    await storedRead();
    typeAndSend("unsent words");
    view.unmount();
    await act(async () => answer(false));
    expect(readDraft("session:s1")?.text).toBe("unsent words");
  });

  it("keeps a card's typed text while it waits, and drops it once the card is answered", () => {
    render(<SessionPanel sessionId="s1" />);
    act(() =>
      FakeEventSource.last.emitNamed(
        "state",
        stateFrame([statusEvent(1, "awaiting_permission"), permissionEvent(2, "req-1", "Bash", { command: "ls" })]),
      ),
    );
    fireEvent.change(screen.getByPlaceholderText("Tell Claude what to do instead"), { target: { value: "use ls -la" } });
    expect(readDraft("card:s1:req-1")?.text).toBe("use ls -la");
    act(() =>
      FakeEventSource.last.emit({
        seq: 3,
        sessionId: "s1",
        type: "permission_resolved",
        payload: { requestId: "req-1", allow: true },
        createdAt: "2026-08-27T00:00:00.000Z",
      }),
    );
    expect(readDraft("card:s1:req-1")).toBeNull();
  });
});

describe("Stop and Compact while the stream is silent (AFK-5923)", () => {
  /** A context report, so the pie (Compact) is drawn: 80% used. */
  function contextEvent(seq: number): SessionEvent {
    return {
      seq,
      sessionId: "s1",
      type: "sdk",
      payload: { type: "system", subtype: "afk_context", percent: 80, context_window: 200_000 },
      createdAt: "2026-08-27T00:00:00.000Z",
    };
  }

  /** The press's own write answers as given; every other request answers as the suite's default. */
  function answer(route: string, reply: { ok: boolean; status: number; error?: string }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).endsWith(route)
          ? ({
              ok: reply.ok,
              status: reply.status,
              headers: { get: () => "application/json" },
              text: async () => JSON.stringify(reply.error ? { error: reply.error } : {}),
            } as unknown as Response)
          : ({ ok: true, status: 200, json: async () => ({}) } as Response),
      ),
    );
  }

  const stop = () => screen.getByRole("button", { name: /^(Stop|Stopping…)$/ }) as HTMLButtonElement;
  const pie = () => screen.getByRole("button", { name: /compact|Compacting/i });

  it("reads Stopping… and locks from the press until the session reports, Escape included", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => FakeEventSource.last.emit(statusEvent(1, "running")));
    await act(async () => {
      fireEvent.click(stop());
    });
    // afk answered; the stream has said nothing.
    expect(interrupts()).toBe(1);
    expect(stop().getAttribute("aria-label")).toBe("Stopping…");
    expect(stop().disabled).toBe(true);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(interrupts()).toBe(1);

    act(() => FakeEventSource.last.emit(statusEvent(2, "idle")));
    expect(screen.getByLabelText("Send")).toBeTruthy();
    expect(screen.queryByLabelText("Stopping…")).toBeNull();
  });

  it("gives Stop back after the bound, saying afk took it and the session hasn't reported", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      render(<SessionPanel sessionId="s1" />);
      await storedRead();
      act(() => FakeEventSource.last.emit(statusEvent(1, "running")));
      await act(async () => {
        fireEvent.click(stop());
      });
      await act(async () => {
        vi.advanceTimersByTime(UNHEARD_MS - 1);
      });
      expect(stop().getAttribute("aria-label")).toBe("Stopping…");
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(stop().getAttribute("aria-label")).toBe("Stop");
      expect(stop().disabled).toBe(false);
      expect(screen.getByText(UNHEARD.stop)).toBeTruthy();

      // A second press is the person's choice, and sends.
      await act(async () => {
        fireEvent.click(stop());
      });
      expect(interrupts()).toBe(2);
      expect(screen.queryByText(UNHEARD.stop)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says why when afk refuses Stop, and gives it back", async () => {
    answer("/interrupt", { ok: false, status: 409, error: "This session isn't running a turn." });
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => FakeEventSource.last.emit(statusEvent(1, "running")));
    await act(async () => {
      fireEvent.click(stop());
    });
    expect(screen.getByText("This session isn't running a turn.")).toBeTruthy();
    expect(stop().getAttribute("aria-label")).toBe("Stop");
    expect(stop().disabled).toBe(false);
  });

  it("reads a refused Stop above the composer as an alert, never the browser's (AFK-11246)", async () => {
    answer("/interrupt", { ok: false, status: 409, error: "This session isn't running a turn." });
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => FakeEventSource.last.emit(statusEvent(1, "running")));
    await act(async () => {
      fireEvent.click(stop());
    });
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      aboveStop: !!(line.compareDocumentPosition(stop()) & Node.DOCUMENT_POSITION_FOLLOWING),
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "This session isn't running a turn.", aboveStop: true, alerted: 0 });
    alerted.mockRestore();
  });

  it("reads Compacting… on the pie from the press until the session reports the compaction", async () => {
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(contextEvent(1));
      FakeEventSource.last.emit(statusEvent(2, "idle"));
    });
    expect(pie().getAttribute("aria-label")).toMatch(/Click to compact now/);
    await act(async () => {
      fireEvent.click(pie());
    });
    expect(fetchCalls().filter((c) => String(c[0]).endsWith("/message"))).toHaveLength(1);
    // afk answered; the stream has said nothing.
    expect(pie().getAttribute("aria-label")).toBe("Compacting…");
    expect(pie().getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      fireEvent.click(pie());
    });
    expect(fetchCalls().filter((c) => String(c[0]).endsWith("/message"))).toHaveLength(1);

    act(() => FakeEventSource.last.emit(statusEvent(3, "compacting")));
    expect(pie().getAttribute("aria-label")).toBe("Compacting the conversation…");
    act(() => FakeEventSource.last.emit(statusEvent(4, "idle")));
    expect(pie().getAttribute("aria-label")).toMatch(/Click to compact now/);
  });

  it("says why when afk refuses Compact, and gives the pie back", async () => {
    answer("/message", { ok: false, status: 503, error: "afk is restarting. Try again in a moment." });
    render(<SessionPanel sessionId="s1" />);
    await storedRead();
    act(() => {
      FakeEventSource.last.emit(contextEvent(1));
      FakeEventSource.last.emit(statusEvent(2, "idle"));
    });
    await act(async () => {
      fireEvent.click(pie());
    });
    expect(screen.getByText("afk is restarting. Try again in a moment.")).toBeTruthy();
    expect(pie().getAttribute("aria-label")).toMatch(/Click to compact now/);
  });
});
