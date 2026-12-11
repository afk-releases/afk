// @vitest-environment jsdom
//
// The two places a session's status becomes something a human sees or presses:
// the dot beside its title, and whether End stops to ask.
//
// Written for AFK-96, which added the seventh status. `retrying` is the one
// that had to be classified by hand everywhere it appears, because it is the
// first status that has stopped without needing you — every existing rule was
// a two-way split between "working" and "waiting on a human", and this is
// neither.

import { Fragment, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSession, RestState, SessionRest, SessionStatus } from "@/lib/domain/sessions";
import { explorationNeedsYou, needsYou } from "@/lib/domain/sessions";
import { explorationWord, listedPlace } from "./Explorations";
import {
  SessionHeader,
  SessionStatusDot,
  SessionStrip,
  sessionWord,
} from "./SessionChrome";
import { sessionWash } from "./session-wash";
import { expectAccessible } from "./test-a11y";
import { YouProvider } from "./you-context";

afterEach(cleanup);

// The history is windowed, and jsdom lays nothing out, so every row is drawn.
vi.mock("virtua", () => ({
  Virtualizer: <T,>({ data, children }: { data: T[]; children: (item: T, i: number) => ReactNode }) => (
    <>{data.map((item, i) => <Fragment key={i}>{children(item, i)}</Fragment>)}</>
  ),
}));

function aSession(status: SessionStatus): HarnessSession {
  return {
    id: "s1",
    altitude: "product",
    attachId: "p1",
    ref: null,
    title: "a session",
    status,
    cliSessionId: null,
    mode: null,
    job: "explore",
    createdAt: "2026-09-03T00:00:00Z",
    owner: null,
  };
}

describe("the status dot", () => {
  /**
   * All seven, as one table. The colour is the whole readout on the sessions
   * list and the board, so an unclassified status silently reading as the grey
   * "over" dot is the failure this guards — which is exactly what `retrying`
   * would have done, `bg-muted-foreground` being the fall-through.
   */
  const EXPECTED: { status: SessionStatus; cls: string; pulses: boolean }[] = [
    { status: "starting", cls: "bg-primary", pulses: true },
    { status: "running", cls: "bg-primary", pulses: true },
    { status: "awaiting_permission", cls: "bg-warning", pulses: true },
    { status: "idle", cls: "bg-warning", pulses: true },
    { status: "retrying", cls: "bg-info", pulses: true },
    { status: "ended", cls: "bg-muted-foreground", pulses: false },
    { status: "error", cls: "bg-destructive", pulses: false },
  ];

  it.each(EXPECTED)("paints $status $cls", ({ status, cls, pulses }) => {
    const { container } = render(<SessionStatusDot status={status} asks={0} />);
    const dot = container.firstElementChild!;
    expect(dot.className).toContain(cls);
    expect(dot.className.includes("animate-pulse")).toBe(pulses);
  });

  /* Info blue rather than the brand pulse (the session is not thinking) or the
     warning pulse (nothing needs you). What it has to say is "alive, and not
     your problem" — the readout that matters when Claude.ai goes down and ten
     sessions fall quiet at once. */
  it("gives a retrying session its own colour, not the needs-you amber", () => {
    const { container } = render(<SessionStatusDot status="retrying" asks={0} />);
    const dot = container.firstElementChild!;
    expect(dot.className).not.toContain("bg-warning");
    expect(dot.className).not.toContain("bg-primary");
    expect(dot.getAttribute("title")).toBe("retrying after an API error");
  });

  /**
   * The verdict moves two of the four rests (AFK-266), and the argument is
   * the one the table above already makes: the dot is the whole readout, and
   * a peach pulsing dot beside a row the bell is not counting is the same
   * silent lie an unclassified status would be.
   */
  const dotFor = (status: SessionStatus, rest: SessionRest | null) => {
    const { container } = render(<SessionStatusDot status={status} rest={rest} asks={0} />);
    return container.firstElementChild!;
  };
  const rest = (state: RestState): SessionRest => ({ state, line: "twelve words", read: false });

  it("takes the working pulse for a session waiting on its own task", () => {
    const dot = dotFor("idle", rest("waiting"));
    expect(dot.className).toContain("bg-primary");
    expect(dot.className).toContain("animate-pulse");
  });

  /* Nothing is thinking and nothing is wanted, so neither pulse is right. */
  it("goes green and still for a session that has delivered", () => {
    const dot = dotFor("idle", rest("finished"));
    expect(dot.className).toContain("bg-success");
    expect(dot.className).not.toContain("animate-pulse");
  });

  it("keeps peach for a question and for a stall", () => {
    expect(dotFor("idle", rest("needs_you")).className).toContain("bg-warning");
    expect(dotFor("idle", rest("stalled")).className).toContain("bg-warning");
  });

  /* Every other status is exact from the stream, so a verdict left standing
     into the next turn must not repaint one. */
  it("reads a verdict only at idle", () => {
    expect(dotFor("running", rest("finished")).className).toContain("bg-primary");
    expect(dotFor("awaiting_permission", rest("finished")).className).toContain("bg-warning");
    expect(dotFor("ended", rest("finished")).className).toContain("bg-muted-foreground");
  });

  /* The hover is where the raw fact stays reachable: which of the four, and
     the twelve words the classifier gave for it. */
  it("names the verdict and its line on hover", () => {
    expect(dotFor("idle", rest("waiting")).getAttribute("title")).toBe(
      "waiting — twelve words",
    );
    expect(dotFor("idle", null).getAttribute("title")).toBe("idle");
  });
});

/**
 * A stored card (AFK-588) is a question to you, and the turn that raised it
 * rests `waiting` — so every surface that reads `needsYou` has to be handed
 * the count, or it paints a session the bell is ringing for as quiet. These
 * are the surfaces AFK-593 found reading it as 0: the exploration row's dot,
 * word and wash, the mobile strip's pick, dot and word.
 */
describe("a session holding a stored card", () => {
  const waiting: SessionRest = { state: "waiting", line: "twelve words", read: false };

  it("needs you, idle and waiting", () => {
    expect(needsYou("idle", waiting, 1)).toBe(true);
    expect(needsYou("idle", waiting, 0)).toBe(false);
  });

  it("needs you once it has ended, since the card outlives the turn", () => {
    expect(needsYou("ended", null, 1)).toBe(true);
  });

  it("paints the dot peach", () => {
    const { container } = render(<SessionStatusDot status="idle" rest={waiting} asks={1} />);
    expect(container.firstElementChild!.className).toContain("bg-warning");
  });

  it("says needs you, in the row and the exploration's own word", () => {
    expect(sessionWord("idle", waiting, 1)).toBe("needs you");
    expect(explorationWord("idle", waiting, 1)).toBe("needs you");
    expect(explorationWord("idle", waiting, 0)).toBe("waiting");
  });

  it("washes its row peach, ended included", () => {
    expect(sessionWash("idle", waiting, 1)).toBe("bg-warning-wash");
    expect(sessionWash("ended", null, 1)).toBe("bg-warning-wash");
    expect(sessionWash("idle", waiting, 0)).toBe("bg-primary-wash");
  });

  it("wins the mobile strip over the session selected", () => {
    const session = (id: string, title: string, asks: number): HarnessSession =>
      ({ id, title, status: "idle", rest: waiting, asks }) as HarnessSession;
    const { container } = render(
      <SessionStrip
        sessions={[session("a", "Quiet one", 0), session("b", "Holding a card", 1)]}
        activeId="a"
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("Holding a card")).toBeTruthy();
    expect(screen.getByText("needs you")).toBeTruthy();
    expect(container.querySelector("span[title]")!.className).toContain("bg-warning");
  });
});

describe("what End asks first", () => {
  function header(status: SessionStatus, onEnd = vi.fn().mockResolvedValue(undefined)) {
    render(
      <SessionHeader
        sessions={[aSession(status)]}
        activeId="s1"
        onSelect={vi.fn()}
        onEnd={onEnd}
      />,
    );
    return onEnd;
  }

  /**
   * The press on a retrying session is the one that turns a recoverable
   * outage into a session that never came back: nothing is running to
   * interrupt, but a minute from now it would have carried on by itself. So
   * it asks, where `idle` — the status it used to be reported as — does not.
   */
  it("asks before ending a session that is waiting out an outage", () => {
    const onEnd = header("retrying");
    fireEvent.click(screen.getByText("End"));
    expect(onEnd).not.toHaveBeenCalled();
    expect(screen.getByText("End this session?")).toBeTruthy();
    // And the copy is about the outage, not about a turn that isn't running.
    expect(screen.getByText(/waiting to try again/)).toBeTruthy();
  });

  it("still asks mid-turn and mid-tool-call", () => {
    for (const status of ["running", "awaiting_permission"] as const) {
      const onEnd = header(status);
      fireEvent.click(screen.getByText("End"));
      expect(onEnd).not.toHaveBeenCalled();
      cleanup();
    }
  });

  /* The abandoned session this control exists for. Asking here would be the
     bell's mistake repeated. */
  it("ends an idle session on the press", () => {
    const onEnd = header("idle");
    fireEvent.click(screen.getByText("End"));
    expect(onEnd).toHaveBeenCalledWith("s1");
  });

  /* AFK-11246: an End afk refused or never got reads under the row, never in
     the browser's alert(), and Ending… holds until the host has read the
     session back. */
  it("holds Ending… until the host's read lands, and reads its failure under the row until End is pressed again", async () => {
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    let done: (line: string | null) => void = () => {};
    const onEnd = vi.fn(() => new Promise<string | null>((r) => (done = r)));
    header("idle", onEnd);
    fireEvent.click(screen.getByText("End"));
    expect(screen.getByText("Ending…")).toBeTruthy();
    await act(async () => done("Could not end session: afk couldn't be reached."));
    expect(screen.getByRole("alert").textContent).toBe("Could not end session: afk couldn't be reached.");
    expect(screen.getByText("End")).toBeTruthy();
    fireEvent.click(screen.getByText("End"));
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => done(null));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(alerted).not.toHaveBeenCalled();
    alerted.mockRestore();
  });

  /* AFK-11246: the line is true only of the session it failed on, so
     another session picked in the same header reads none. */
  it("reads an End's failure only while the session it failed on is shown", async () => {
    const onEnd = vi.fn(async () => "Could not end session: afk couldn't be reached.");
    const two = [aSession("idle"), { ...aSession("idle"), id: "s2", title: "another session" }];
    const { rerender } = render(<SessionHeader sessions={two} activeId="s1" onSelect={vi.fn()} onEnd={onEnd} />);
    await act(async () => fireEvent.click(screen.getByText("End")));
    expect(screen.getByRole("alert").textContent).toBe("Could not end session: afk couldn't be reached.");
    rerender(<SessionHeader sessions={two} activeId="s2" onSelect={vi.fn()} onEnd={onEnd} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  /* AFK-96 needs this: End is what cancels a pending retry, so the control
     has to be reachable while the session is parked on one. */
  it("leaves End enabled on a retrying session", () => {
    header("retrying");
    expect(screen.getByText("End").closest("button")!.disabled).toBe(false);
  });
});

/**
 * Before the host's first load the header knows nothing either way, so it
 * says neither "No session" nor "Starting…" (AFK-192). The word waits out the
 * same 200ms every loading line does.
 */
describe("the header before its list has loaded", () => {
  it("says it is loading, not that there is no session", async () => {
    vi.useFakeTimers();
    try {
      render(<SessionHeader sessions={[]} loaded={false} activeId={null} onSelect={vi.fn()} />);
      expect(screen.queryByText("No session")).toBeNull();
      expect(screen.queryByText("Loading…")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(250));
      expect(screen.getByText("Loading…")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not call a deep-linked session starting", () => {
    render(<SessionHeader sessions={[]} loaded={false} activeId="s9" onSelect={vi.fn()} />);
    expect(screen.queryByText("Starting…")).toBeNull();
  });

  // AFK-8507: nothing yet says the session isn't running, so End asks first.
  it("asks before End ends a session it hasn't listed, and sends nothing until answered", () => {
    const onEnd = vi.fn().mockResolvedValue(undefined);
    render(<SessionHeader sessions={[]} loaded={false} activeId="s1" onSelect={vi.fn()} onEnd={onEnd} />);
    fireEvent.click(screen.getByText("End"));
    expect(screen.getByText("End this session?")).toBeTruthy();
    // No lede: the status it would name isn't known.
    expect(screen.queryByText(/mid-turn/)).toBeNull();
    expect(onEnd).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("End session"));
    expect(onEnd).toHaveBeenCalledWith("s1");
  });

  it("closes the ask where the list answers that the session has ended", () => {
    const onEnd = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<SessionHeader sessions={[]} loaded={false} activeId="s1" onSelect={vi.fn()} onEnd={onEnd} />);
    fireEvent.click(screen.getByText("End"));
    expect(screen.getByText("End this session?")).toBeTruthy();
    rerender(<SessionHeader sessions={[aSession("ended")]} activeId="s1" onSelect={vi.fn()} onEnd={onEnd} />);
    expect(screen.queryByText("End this session?")).toBeNull();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("ends a session the loaded list hasn't caught on the press, as starting", () => {
    const onEnd = vi.fn().mockResolvedValue(undefined);
    render(<SessionHeader sessions={[]} activeId="s1" onSelect={vi.fn()} onEnd={onEnd} />);
    fireEvent.click(screen.getByText("End"));
    expect(screen.queryByText("End this session?")).toBeNull();
    expect(onEnd).toHaveBeenCalledWith("s1");
  });
});

/* AFK-2460: an exploration's process stopping doesn't take it out of Open,
   so End stays on an ended one there, and only one waiting on you needs you. */
describe("an ended exploration still in Open", () => {
  const ended = (place: "open" | "done", lastRest: RestState | null = "finished") =>
    ({ ...aSession("ended"), altitude: "product", place, lastRest }) as HarnessSession;

  it("can be ended by hand", () => {
    const onEnd = vi.fn().mockResolvedValue(undefined);
    render(<SessionHeader sessions={[ended("open")]} activeId="s1" onSelect={vi.fn()} onEnd={onEnd} />);
    fireEvent.click(screen.getByText("End"));
    expect(onEnd).toHaveBeenCalledWith("s1");
  });

  // AFK-2771: a host hands onEnd on only where its sender is, so a reader the route refuses gets no End at all.
  it("draws no End where its host hands none on", () => {
    render(<SessionHeader sessions={[ended("open")]} activeId="s1" onSelect={vi.fn()} />);
    expect(screen.queryByText("End")).toBeNull();
  });

  it("can't once it has left Open", () => {
    render(<SessionHeader sessions={[ended("done")]} activeId="s1" onSelect={vi.fn()} onEnd={vi.fn()} />);
    expect(screen.getByText("End").closest("button")!.disabled).toBe(true);
  });

  it("needs you only while it waits on you", () => {
    const row = (lastRest: RestState | null, asks = 0) => ({ status: "ended" as const, rest: null, asks, place: "open" as const, lastRest });
    expect(explorationNeedsYou(row("finished"))).toBe(false);
    expect(explorationNeedsYou(row("waiting"))).toBe(false);
    expect(explorationNeedsYou(row("needs_you"))).toBe(true);
    expect(explorationNeedsYou(row("stalled"))).toBe(true);
    expect(explorationNeedsYou(row("finished", 1))).toBe(true);
    expect(explorationNeedsYou({ ...row("needs_you"), place: "done" })).toBe(false);
    // Its word is its last rest's.
    expect(explorationWord("ended", null, 0, { place: "open", lastRest: "finished" })).toBe("finished");
  });
});

/* AFK-2460: the list holds still while you're in it. */
describe("the list a row is shown in", () => {
  const row = { id: "a", place: "done" as const };

  it("is the one it was in when opened, while it stays open", () => {
    expect(listedPlace(row, { id: "a", place: "open" }, "a")).toBe("open");
  });

  it("is where it sits now once another row opens, or none does", () => {
    expect(listedPlace(row, { id: "a", place: "open" }, "b")).toBe("done");
    expect(listedPlace(row, { id: "a", place: "open" }, null)).toBe("done");
    expect(listedPlace(row, null, "a")).toBe("done");
    // Another row is never moved by the one held.
    expect(listedPlace({ id: "b", place: "done" }, { id: "a", place: "open" }, "a")).toBe("done");
  });
});

// AFK-10668: the dot's title reaches no screen reader, so each history row
// and the history's button say the session's status in hidden words, after
// all they show, in `sessionWord`'s words.
describe("what a screen reader hears of a session's status (AFK-10668)", () => {
  const waiting: SessionRest = { state: "waiting", line: "on its build", read: false };
  const finished: SessionRest = { state: "finished", line: "landed it", read: false };
  const sessions: HarnessSession[] = [
    { ...aSession("running"), id: "a", title: "Do AFK-1: Fix the thing" },
    { ...aSession("idle"), id: "b", title: "Do AFK-2: Ask a thing", rest: waiting, asks: 1 },
    { ...aSession("idle"), id: "c", title: "Do AFK-3: Done a thing", rest: finished },
    { ...aSession("error"), id: "d", title: "Do AFK-4: Broke a thing" },
  ];

  it("reads each row's name, then its status", async () => {
    const said = ["running", "needs you", "finished", "error"];
    render(<SessionHeader sessions={sessions} activeId={null} onSelect={vi.fn()} />);
    fireEvent.click(screen.getByTitle("Session history"));
    for (const [i, s] of sessions.entries()) {
      const row = screen.getByText(s.title).closest("button")!;
      expect(row.textContent).toMatch(new RegExp(`^${s.title}.*ago, ${said[i]},$`));
    }
    await expectAccessible(document.body, "SessionChrome");
  });

  it("reads the button's session's name, then its status", () => {
    render(<SessionHeader sessions={sessions} activeId="a" onSelect={vi.fn()} />);
    expect(screen.getByTitle("Session history").textContent).toBe("Do AFK-1: Fix the thing, running,");
  });

  it("adds nothing to the button where it names who the session waits on", () => {
    render(<SessionHeader sessions={sessions} activeId="b" onSelect={vi.fn()} />);
    expect(screen.getByTitle("Session history").textContent).toBe("Do AFK-2: Ask a thing, needs you,");
  });
});

/* AFK-13950: while a stored question names someone, the header names them in
   the owner's place, and gives "needs you" to them; with none naming anyone
   it names the owner as before. */
describe("the header of a session whose stored question names someone", () => {
  const sam = { id: "p-sam", name: "Sam Okafor" };
  const bo = { id: "p-bo", name: "Bo Lind" };
  const asking: SessionRest = { state: "waiting", line: "on a card", read: false };
  const row = (askee: HarnessSession["askee"]): HarnessSession => ({ ...aSession("idle"), title: "FIX-153", owner: sam, rest: asking, asks: 1, askee });
  const header = (reader: { id: string; name: string }, session: HarnessSession) =>
    render(
      <YouProvider you={{ ...reader, signIn: "x@github", signOut: "/sign-out" }}>
        <SessionHeader sessions={[session]} activeId="s1" onSelect={vi.fn()} />
      </YouProvider>,
    );

  it("reads waiting on the person it names to the owner, and needs you to that person", () => {
    header(sam, row(bo));
    expect(screen.getByText("· waiting on Bo Lind")).toBeTruthy();
    cleanup();
    header(bo, row(bo));
    expect(screen.getByText("· needs you")).toBeTruthy();
    cleanup();
    header({ id: "p-jo", name: "Jo Park" }, row(bo));
    expect(screen.getByText("· waiting on Bo Lind")).toBeTruthy();
  });

  it("names the owner as before where it names nobody", () => {
    header(bo, row(null));
    expect(screen.getByText("· waiting on Sam Okafor")).toBeTruthy();
    cleanup();
    header(sam, row(undefined));
    expect(screen.getByText("· needs you")).toBeTruthy();
  });
});
