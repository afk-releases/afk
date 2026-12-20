// @vitest-environment jsdom
//
// AFK-2052, Q8. The session's question cards read as accessible to axe: a
// permission card asking for a Bash call, an AskUserQuestion batch drawn as
// its form, a drafted loose end, a grill's question with its agenda strip
// and a stored card's batch, each open, and a card folded to its bar.

import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agenda, Item } from "@/lib/transcript";
import { DRAFTED_TODO_CARD, UPSTREAM_ISSUE_CARD } from "@/lib/transcript";
import type { GrillView } from "@/lib/grill";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/client-data", () => ({ useDetail: () => ({ data: null, refresh: () => {} }) }));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "person-1", name: "Example Person" }) }));

const { DecisionStrip, GrillCard, PermissionCard } = await import("./QuestionCard");

afterEach(cleanup);

type Permission = Extract<Item, { kind: "permission" }>;

const bash: Permission = {
  kind: "permission",
  requestId: "req-bash",
  toolName: "Bash",
  input: { command: "pnpm exec vitest run src/fixture.test.ts", description: "Run the fixture's tests" },
  reason: "Runs the product's own tests in its checkout.",
};

const asking: Permission = {
  kind: "permission",
  requestId: "req-ask",
  toolName: "AskUserQuestion",
  input: {
    questions: [
      {
        question: "Which **layout** should the fixture page use?",
        header: "Layout",
        options: [
          { label: "One column", description: "Reads well on a phone." },
          { label: "Two columns", description: "Uses a desk's width." },
        ],
      },
      {
        question: "Which parts should it show?",
        header: "Parts",
        multiSelect: true,
        options: [{ label: "Header" }, { label: "Footer" }],
      },
    ],
  },
};

const drafted: Permission = {
  kind: "permission",
  requestId: "req-draft",
  toolName: DRAFTED_TODO_CARD,
  input: { title: "Tidy the fixture's empty state", body: "The empty state says nothing about what to do next.", why: "Seen while proving FIX-1." },
};

const agenda: Agenda = {
  decisions: [{ decision: "Layout", answer: "One column" }, { decision: "Parts" }, { decision: "Colours" }],
  settled: 1,
  current: 1,
  added: ["Colours"],
  spokenSince: false,
};

const grill: GrillView = {
  current: {
    question: "Should the fixture page keep its footer?",
    header: "Footer",
    options: [
      { label: "Keep it", description: "It carries the version.", recommended: true },
      { label: "Drop it" },
    ],
  },
  upcoming: [{ question: "Which colour for the header?", options: [{ label: "Plain" }, { label: "Accent" }] }],
  settled: [{ question: "Which layout?", answer: "One column", recommended: true }],
  estimate: 3,
};

const resolve = async () => "sent" as const;

const permission = (item: Permission, folded = false) => (
  <PermissionCard
    item={item}
    panelRef={createRef<HTMLDivElement>()}
    folded={folded}
    agenda={null}
    onToggleFold={() => {}}
    onResolve={resolve}
    onReplyInstead={resolve}
  />
);

describe("the question cards", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(permission(bash));
    expect(document.body.textContent).toContain("pnpm exec vitest run src/fixture.test.ts");
    await expectAccessible(document.body, "QuestionCard");
  });

  it("reads as accessible to axe asking a batch of questions (Q8)", async () => {
    render(permission(asking));
    expect(screen.getAllByRole("radio").length).toBeGreaterThan(1);
    await expectAccessible(document.body, "QuestionCard");
  });

  it("reads as accessible to axe on a drafted loose end (Q8)", async () => {
    render(permission(drafted));
    expect(document.body.textContent).toContain("Tidy the fixture's empty state");
    await expectAccessible(document.body, "QuestionCard");
  });

  it("reads as accessible to axe on a grill's question, with its agenda (Q8)", async () => {
    render(
      <>
        <DecisionStrip agenda={agenda} beyond={1} />
        <GrillCard
          sessionId="session-1"
          grill={grill}
          answered={1}
          submitting={false}
          onAnswer={() => {}}
          panelRef={createRef<HTMLDivElement>()}
          folded={false}
          onToggleFold={() => {}}
          onAbandon={() => {}}
        />
      </>,
    );
    expect(screen.getByRole("radio", { name: /Keep it/ })).toBeTruthy();
    await expectAccessible(document.body, "QuestionCard");
  });

  // AFK-13842: the footer says who may answer before a press, and locks the options only where a press would be refused.
  const footerCard = (waitingOn: Parameters<typeof GrillCard>[0]["waitingOn"]) => (
    <GrillCard
      sessionId="session-1"
      grill={grill}
      answered={1}
      submitting={false}
      onAnswer={() => {}}
      panelRef={createRef<HTMLDivElement>()}
      folded={false}
      onToggleFold={() => {}}
      waitingOn={waitingOn}
    />
  );
  const footerRead = () => ({
    text: document.body.textContent,
    locked: (screen.getByRole("radio", { name: /Keep it/ }) as HTMLButtonElement).disabled,
  });

  it("says whom a question asks beside the slot and locks its options for a reader who can't answer it, accessibly", async () => {
    render(footerCard({ line: "Asked of Bo Lind. Sam Okafor owns ACME-118, and either can answer.", locked: true, person: { id: "person-2", name: "Bo Lind" }, reassign: <button>Assign…</button> }));
    expect({ ...footerRead(), slot: !!screen.queryByRole("button", { name: "Assign…" }) }).toMatchObject({
      text: expect.stringContaining("Asked of Bo Lind. Sam Okafor owns ACME-118, and either can answer."),
      locked: true,
      slot: true,
    });
    await expectAccessible(document.body, "QuestionCard");
  });

  it("says whose it is above options a steerer in the turn may press, accessibly", async () => {
    render(footerCard({ line: "Sam Okafor owns ACME-118. You can answer, and the answer is recorded as yours.", locked: false, person: { id: "person-1", name: "Sam Okafor" }, reassign: null }));
    expect(footerRead()).toMatchObject({ text: expect.stringContaining("Sam Okafor owns ACME-118. You can answer, and the answer is recorded as yours."), locked: false });
    await expectAccessible(document.body, "QuestionCard");
  });

  // AFK-13843: a reader who can answer gets Assign… beside Answer; one the footer locks out gets it in the footer's slot alone.
  it("draws Assign… beside Answer for a reader who can answer, and not where the card is locked, accessibly", async () => {
    const assigned = (waitingOn: Parameters<typeof GrillCard>[0]["waitingOn"]) => (
      <GrillCard sessionId="session-1" grill={grill} answered={1} submitting={false} onAnswer={() => {}} panelRef={createRef<HTMLDivElement>()} folded={false} onToggleFold={() => {}} waitingOn={waitingOn} assign={<button>Assign…</button>} />
    );
    const { rerender } = render(assigned(null));
    const press = screen.getByRole("button", { name: "Assign…" });
    expect(press.parentElement?.parentElement?.querySelector("button")?.textContent).toMatch(/^Answer/);
    await expectAccessible(document.body, "QuestionCard");
    rerender(assigned({ line: "Waiting on Sam Okafor, who owns ACME-118.", locked: true, person: { id: "person-1", name: "Sam Okafor" }, reassign: null }));
    expect(screen.queryByRole("button", { name: "Assign…" })).toBeNull();
  });

  it("reads as accessible to axe on a stored card's batch (Q8)", async () => {
    render(
      <GrillCard
        sessionId="session-1"
        grill={grill}
        answered={1}
        submitting={false}
        onAnswer={() => {}}
        panelRef={createRef<HTMLDivElement>()}
        folded={false}
        onToggleFold={() => {}}
        chain={{ at: 2, of: 3, settled: [{ title: "Layout", answer: "One column", recommended: true, by: { id: "person-2", name: "Example Approver" } }], asker: "FIX-1" }}
      />,
    );
    await expectAccessible(document.body, "QuestionCard");
  });

  it("reads as accessible to axe folded (Q8)", async () => {
    render(
      <>
        {permission(bash, true)}
        <GrillCard
          sessionId="session-1"
          grill={grill}
          answered={1}
          submitting={false}
          onAnswer={() => {}}
          panelRef={createRef<HTMLDivElement>()}
          folded
          onToggleFold={() => {}}
        />
      </>,
    );
    await expectAccessible(document.body, "QuestionCard");
  });
});

// AFK-2225. A card whose question runs past its scroller lets a keyboard
// scroll it: each box that scrolls on its own in a card takes focus, and with
// focus on one the arrows are its own. On the card or an option they walk the
// options as ever, and a pick moved past the scroller's fold comes into view.
describe("a question card's boxes that scroll on their own", () => {
  afterEach(() => vi.restoreAllMocks());

  // jsdom lays nothing out: every box that scrolls on its own is taller than it shows.
  function tall() {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-scroll-region") ? 900 : 100;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
  }

  const withCode: GrillView = {
    ...grill,
    current: { ...grill.current!, question: "Should the fixture page keep its footer?\n\n```\nfooter: version\n```" },
  };
  const grillCard = (g: GrillView) => (
    <GrillCard
      sessionId="session-1"
      grill={g}
      answered={1}
      submitting={false}
      onAnswer={() => {}}
      panelRef={createRef<HTMLDivElement>()}
      folded={false}
      onToggleFold={() => {}}
      onAbandon={() => {}}
    />
  );

  it("leaves the arrows to a region focused inside a grill's card", async () => {
    tall();
    render(grillCard(withCode));
    for (const region of [screen.getByRole("region", { name: "Question" }), screen.getByRole("region", { name: "Code" })]) {
      expect(region.tabIndex).toBe(0);
      region.focus();
      expect(fireEvent.keyDown(region, { key: "ArrowDown" })).toBe(true);
      expect(fireEvent.keyDown(region, { key: "ArrowUp" })).toBe(true);
      expect(document.activeElement).toBe(region);
    }
    await expectAccessible(document.body, "QuestionCard scrolling");
  });

  it("walks the options from an option, and brings a pick past the fold into view", () => {
    tall();
    render(grillCard(grill));
    const scroller = screen.getByRole("region", { name: "Question" });
    const keep = screen.getByRole("radio", { name: /Keep it/ });
    const drop = screen.getByRole("radio", { name: /Drop it/ });
    const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top, toJSON: () => ({}) });
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0, 100) as DOMRect);
    vi.spyOn(drop, "getBoundingClientRect").mockReturnValue(rect(140, 30) as DOMRect);
    keep.focus();
    expect(fireEvent.keyDown(keep, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(drop);
    expect(scroller.scrollTop).toBe(70);
  });

  it("leaves the arrows to a permission's scroller and its command, and walks Yes and No from the card", () => {
    tall();
    render(permission(bash));
    expect(permissionHeaderText()).not.toBe("");
    const scroller = screen.getByRole("region", { name: permissionHeaderText() });
    const command = screen.getByRole("region", { name: "Command" });
    for (const region of [scroller, command]) {
      region.focus();
      expect(fireEvent.keyDown(region, { key: "ArrowDown" })).toBe(true);
      expect(document.activeElement).toBe(region);
    }
    const card = scroller.closest("[tabindex='0']:not([data-scroll-region])") as HTMLElement;
    card.focus();
    expect(fireEvent.keyDown(card, { key: "ArrowDown" })).toBe(false);
  });
});

// The header a Bash permission draws, which names its body.
function permissionHeaderText(): string {
  return document.querySelector("p.font-bold")?.textContent ?? "";
}

// AFK-10853. An open card takes Enter only on its frame, on a question's
// options and on a box inside it that scrolls; every other link or button in
// it, the title row that folds it among them, keeps the Enter its role
// promises, so a keyboard never answers by pressing Enter on something else.
describe("Enter inside an open question or permission", () => {
  afterEach(() => vi.restoreAllMocks());

  const linked: GrillView = {
    ...grill,
    current: { ...grill.current!, question: "Should the fixture page keep its footer? See [the notes](https://example.test/notes)." },
  };
  const grillCard = (g: GrillView, onAnswer: () => void, onToggleFold = () => {}) => (
    <GrillCard
      sessionId="session-1"
      grill={g}
      answered={1}
      submitting={false}
      onAnswer={onAnswer}
      panelRef={createRef<HTMLDivElement>()}
      folded={false}
      onToggleFold={onToggleFold}
      onAbandon={() => {}}
    />
  );
  const card = (item: Permission, onResolve: () => Promise<"sent">, onReplyInstead: () => Promise<"sent"> = resolve) => (
    <PermissionCard
      item={item}
      panelRef={createRef<HTMLDivElement>()}
      folded={false}
      agenda={null}
      onToggleFold={() => {}}
      onResolve={onResolve}
      onReplyInstead={onReplyInstead}
    />
  );
  const titleRow = () => document.querySelector("button[aria-expanded='true']") as HTMLElement;
  const frame = () => titleRow().parentElement as HTMLElement;
  const enter = (el: HTMLElement) => {
    el.focus();
    return fireEvent.keyDown(el, { key: "Enter" });
  };

  it("leaves Enter to a link in a question's text and to its title row, and answers from the frame and an option", () => {
    const onAnswer = vi.fn();
    render(grillCard(linked, onAnswer));
    fireEvent.click(screen.getByRole("radio", { name: /Keep it/ }));
    expect(enter(screen.getByRole("link", { name: "the notes" }))).toBe(true);
    expect(enter(titleRow())).toBe(true);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(enter(frame())).toBe(false);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(enter(screen.getByRole("radio", { name: /Keep it/ }))).toBe(false);
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it("answers from a long question's scroller, whose Enter is the frame's", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-scroll-region") ? 900 : 100;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const onAnswer = vi.fn();
    render(grillCard(linked, onAnswer));
    fireEvent.click(screen.getByRole("radio", { name: /Keep it/ }));
    expect(enter(screen.getByRole("region", { name: "Question" }))).toBe(false);
    expect(onAnswer).toHaveBeenCalledWith(["Keep it"], "");
  });

  it("leaves Enter to a link in a drafted loose end's text and to Don't file", () => {
    const onResolve = vi.fn(resolve);
    render(card({ ...drafted, input: { ...(drafted.input as object), body: "See [the notes](https://example.test/notes)." } }, onResolve));
    expect(enter(screen.getByRole("link", { name: "the notes" }))).toBe(true);
    expect(onResolve).not.toHaveBeenCalled();
    // No opens the reason box; Enter on Don't file is its own click.
    fireEvent.click(screen.getByRole("button", { name: "No" }));
    expect(enter(screen.getByRole("button", { name: "Don’t file" }))).toBe(true);
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("leaves Enter to a Bash permission's title row, and allows from the frame", () => {
    const onResolve = vi.fn(resolve);
    render(card(bash, onResolve));
    expect(enter(titleRow())).toBe(true);
    expect(onResolve).not.toHaveBeenCalled();
    expect(enter(frame())).toBe(false);
    expect(onResolve).toHaveBeenCalledWith("req-bash", true);
  });

  it("holds Enter while a press is in flight only where the card would take it", () => {
    render(card(bash, () => new Promise<"sent">(() => {})));
    expect(enter(frame())).toBe(false);
    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
    expect(enter(titleRow())).toBe(true);
    expect(enter(frame())).toBe(false);
  });

  it("leaves Enter to Reply in your own words instead and to a batch's Change row", () => {
    const onResolve = vi.fn(resolve);
    render(card(asking, onResolve));
    expect(enter(screen.getByRole("button", { name: "Reply in your own words instead" }))).toBe(true);
    expect(onResolve).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: /One column/ }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const change = screen.getByRole("button", { name: /Change/ });
    expect(enter(change)).toBe(true);
    expect(onResolve).not.toHaveBeenCalled();
    expect(screen.getByText("2 of 2")).toBeTruthy();
  });
});

// AFK-10910. A single-select question's options are a radio group and keep
// what the role promises: one Tab stop, and arrows between options that pick
// the option they reach, so Enter there sends the option focus is on. A
// multi-select question's checkboxes are a Tab stop each, and its arrows only
// walk them.
describe("a question's options as a radio group", () => {
  const grillCard = (onAnswer: () => void) => (
    <GrillCard
      sessionId="session-1"
      grill={grill}
      answered={1}
      submitting={false}
      onAnswer={onAnswer}
      panelRef={createRef<HTMLDivElement>()}
      folded={false}
      onToggleFold={() => {}}
      onAbandon={() => {}}
    />
  );
  const radio = (name: RegExp) => screen.getByRole("radio", { name });
  const key = (el: HTMLElement, k: string) => fireEvent.keyDown(el, { key: k });
  const tabStops = () => screen.getAllByRole("radio").filter((r) => r.tabIndex === 0);

  // Where focus is, which options are checked and which are Tab stops, by the start of each option's name.
  const state = () => {
    const names = (rs: HTMLElement[]) => rs.map((r) => (r.textContent ?? "").replace(/^\d|✓/g, "").slice(0, 7));
    const all = [...screen.queryAllByRole("radio"), ...screen.queryAllByRole("checkbox")];
    return {
      focus: names([document.activeElement as HTMLElement])[0],
      checked: names(all.filter((r) => r.getAttribute("aria-checked") === "true")),
      stops: names(all.filter((r) => r.tabIndex === 0)),
    };
  };

  it("is one Tab stop, the picked option or the first where none is", () => {
    render(grillCard(() => {}));
    expect(tabStops()).toEqual([radio(/Keep it/)]);
    fireEvent.click(radio(/Drop it/));
    expect(tabStops()).toEqual([radio(/Drop it/)]);
  });

  it("picks the option an arrow reaches, and Enter there sends it", () => {
    const onAnswer = vi.fn();
    render(grillCard(onAnswer));
    fireEvent.click(radio(/Keep it/));
    radio(/Keep it/).focus();
    expect(key(radio(/Keep it/), "ArrowDown")).toBe(false);
    expect(state()).toEqual({ focus: "Drop it", checked: ["Drop it"], stops: ["Drop it"] });
    const sent = key(radio(/Drop it/), "Enter");
    expect({ sent, answers: onAnswer.mock.calls }).toEqual({ sent: false, answers: [[["Drop it"], ""]] });
  });

  it("focuses the first option from the frame without picking it", () => {
    render(grillCard(() => {}));
    const frame = (document.querySelector("button[aria-expanded='true']") as HTMLElement).parentElement as HTMLElement;
    frame.focus();
    expect(key(frame, "ArrowDown")).toBe(false);
    expect(state()).toEqual({ focus: "Keep it", checked: [], stops: ["Keep it"] });
  });

  it("wraps onto Other, shows its box with focus left on the option, and Enter on a blank Other goes into the box", () => {
    const onAnswer = vi.fn();
    render(grillCard(onAnswer));
    radio(/Keep it/).focus();
    expect(key(radio(/Keep it/), "ArrowUp")).toBe(false);
    expect(state()).toEqual({ focus: "Other", checked: ["Other"], stops: ["Other"] });
    const box = screen.getByPlaceholderText("Type your answer…");
    expect(key(radio(/Other/), "Enter")).toBe(false);
    expect({ box: document.activeElement === box, answered: onAnswer.mock.calls.length }).toEqual({ box: true, answered: 0 });
  });

  it("leaves a multi-select question's checkboxes a Tab stop each, whose arrows pick nothing", () => {
    render(permission(asking));
    fireEvent.click(radio(/One column/));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const header = screen.getByRole("checkbox", { name: /Header/ });
    header.focus();
    expect(key(header, "ArrowDown")).toBe(false);
    expect(state()).toEqual({ focus: "Footer", checked: [], stops: ["Header", "Footer", "Other"] });
  });
});

// AFK-10864. Copy beside a fenced block inside a Question, a permission
// request, an upstream issue's body and a drafted todo's body takes its own
// Enter and Space, as AFK-10853 left every button there: pressing it copies
// the block, and never answers the Question or allows the request.
describe("Copy inside an open question or permission", () => {
  const fenced = "Run this, then answer:\n\n```\npnpm exec vitest run src/fixture.test.ts\n```";
  const writeText = vi.fn<(text: string) => Promise<void>>();
  beforeEach(() => {
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });

  const keys = (el: HTMLElement) => {
    el.focus();
    return [fireEvent.keyDown(el, { key: "Enter" }), fireEvent.keyDown(el, { key: " " })];
  };
  async function pressCopy() {
    const copy = screen.getByRole("button", { name: "Copy code" });
    // The card leaves both keys alone, so the button's own click follows.
    expect(keys(copy)).toEqual([true, true]);
    await act(async () => fireEvent.click(copy));
    expect(writeText).toHaveBeenCalledWith("pnpm exec vitest run src/fixture.test.ts");
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
  }
  const card = (item: Permission, onResolve: () => Promise<"sent">) => (
    <PermissionCard
      item={item}
      panelRef={createRef<HTMLDivElement>()}
      folded={false}
      agenda={null}
      onToggleFold={() => {}}
      onResolve={onResolve}
      onReplyInstead={resolve}
    />
  );

  it("copies from a Question and leaves it unanswered", async () => {
    const onAnswer = vi.fn();
    render(
      <GrillCard
        sessionId="session-1"
        grill={{ ...grill, current: { ...grill.current!, question: fenced } }}
        answered={1}
        submitting={false}
        onAnswer={onAnswer}
        panelRef={createRef<HTMLDivElement>()}
        folded={false}
        onToggleFold={() => {}}
        onAbandon={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: /Keep it/ }));
    await pressCopy();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("copies from a permission request's question and leaves it unanswered", async () => {
    const onResolve = vi.fn(resolve);
    const input = asking.input as { questions: Record<string, unknown>[] };
    render(card({ ...asking, input: { questions: [{ ...input.questions[0], question: fenced }] } }, onResolve));
    fireEvent.click(screen.getByRole("radio", { name: /One column/ }));
    await pressCopy();
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("copies from a drafted todo's body and files nothing", async () => {
    const onResolve = vi.fn(resolve);
    render(card({ ...drafted, input: { ...(drafted.input as object), body: fenced } }, onResolve));
    await pressCopy();
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("copies from an upstream issue's body and files nothing", async () => {
    const onResolve = vi.fn(resolve);
    const upstream: Permission = {
      kind: "permission",
      requestId: "req-upstream",
      toolName: UPSTREAM_ISSUE_CARD,
      input: { tracker: "GitHub", title: "The fixture's tests fail on a fresh clone", body: fenced, for: "FIX-1" },
    };
    render(card(upstream, onResolve));
    await pressCopy();
    expect(onResolve).not.toHaveBeenCalled();
  });
});

// AFK-14591. A Delivery's card hands its gate to the body, so its reasons
// read for the reader: here the gate is still unread, so they name the
// Production approvers, never *you*, and with no gate they read as a Mac's.
describe("a Delivery's card with its gate", () => {
  const delivery: Permission = {
    kind: "permission",
    requestId: "req-deliver",
    toolName: "mcp__harness__delivery",
    input: { kind: "delivery", product: "Acme", target: "prd", version: "0123456789abcdef0123456789abcdef01234567", changeSet: "~ web", what: "web at 0123456" },
  };
  const card = (gateKey: string | null) => (
    <PermissionCard item={delivery} gateKey={gateKey} panelRef={createRef<HTMLDivElement>()} folded={false} agenda={null} onToggleFold={() => {}} onResolve={resolve} onReplyInstead={resolve} />
  );

  it("reads its reasons through the gate it names", () => {
    render(card("live:s1:req-deliver"));
    expect(screen.getByText(/^The Ops policy reserves this target to the Production approvers\./)).toBeTruthy();
    cleanup();
    render(card(null));
    expect(screen.getByText(/^The Ops policy reserves this target to you\./)).toBeTruthy();
  });
});
