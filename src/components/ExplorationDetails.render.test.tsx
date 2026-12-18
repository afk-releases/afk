// @vitest-environment jsdom
//
// AFK-2804, Q8. An exploration's details pane reads as accessible to axe
// with every section drawn: vitals with owner, spend and context, who is
// here, the prompt, the agenda, designs, the yield by epic with its done
// folded open, and documents.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExplorationDetails } from "@/lib/domain/route-contracts";
import type { Exploration } from "@/lib/domain/sessions";
import type { ExplorationYield, Todo } from "@/lib/domain/todos";
import type { LiveSessionView } from "@/lib/session-client";
import { yieldPlacing } from "@/lib/todo-reading";
import { expectAccessible } from "./test-a11y";
import { expectNewTab } from "./test-link-marks";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => window.location.pathname,
}));

// As the hook answers (AFK-8506): data null before the first answer, and `failure` once a first read failed.
const store = vi.hoisted(() => ({ details: null as unknown, failure: null as string | null }));
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDelayed: () => true,
  useDetail: (endpoint: string | null) => {
    const details = endpoint?.endsWith("/details");
    return { data: details ? store.details : null, failure: details ? store.failure : null, missing: false, refresh: async () => {} };
  },
}));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "person-1", name: "Example Person" }) }));

const { default: ExplorationDetailsPane } = await import("./ExplorationDetails");

afterEach(() => {
  cleanup();
  store.failure = null;
});

/** The host's read of the row, answered. */
const READ = { loaded: true, failure: null };

const AT = "2026-10-20T08:00:00.000Z";

function todo(ref: string, title: string, closed = false): Todo {
  return {
    id: `id-${ref}`,
    ref,
    productId: "p1",
    title,
    body: "",
    state: closed ? "closed" : "open",
    outcome: closed ? "done" : null,
    creator: "agent",
    creatorSessionId: "s1",
    filerPart: null,
    kind: null,
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: AT,
    updatedAt: AT,
    rankedAt: AT,
    closedAt: closed ? AT : null,
    onActivityAt: null,
    restAt: null,
    restWhy: null,
    restFor: null,
    waitOn: null,
    waitMetAt: null,
    parkSurfacedAt: null,
    surfacesOn: null,
    awaits: null,
    awaitSetAt: null,
    awaitRecheckOn: null,
    awaitLiftedAt: null,
    awaitLifted: null,
    icedAt: null,
    stoppedAt: null,
    stoppedBy: null,
    upkeepPosition: null,
    incident: null,
    incidentAt: null,
    milestoneAt: null,
    epicId: null,
    acceptance: null,
    hold: null,
    holdAction: null,
    holdCheck: null,
    issue: null,
    askWorking: null,
    askSteps: null,
    askDue: null,
    handedBackAt: null,
    handedBackBy: null,
    sentBackAt: null,
    sentBackStep: null,
    sentBackBy: null,
    sentBackReason: null,
    askRaisedAt: null,
    askTicks: null,
    askTicksRewrite: null,
    clickOp: null,
    readinessCheckedAt: null,
    readinessAskedAt: null,
    readinessWokenAt: null,
    startFailedAt: null,
    startFailedWhy: null,
    startFailures: 0,
    filer: null,
    owner: null,
    accountId: null,
  };
}

function filed(t: Todo, live = false): ExplorationYield {
  return {
    todo: t,
    product: { id: "p1", name: "Fixture product" },
    href: `/todos/${t.ref}`,
    line: null,
    live,
    needs: [],
    placing: yieldPlacing({ row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false }, []),
  };
}

const row: Exploration = {
  id: "s1",
  altitude: "product",
  attachId: "p1",
  ref: "FIX-10",
  title: "Fixture basket totals",
  status: "idle",
  cliSessionId: null,
  mode: null,
  job: "explore",
  createdAt: AT,
  owner: { id: "person-1", name: "Example Person" },
  where: { id: "p1", name: "Fixture product", altitude: "product" },
  asks: 0,
  prompt: "Why do basket totals round differently on the till?",
  lastActivityAt: "2026-10-20T09:30:00.000Z",
  epics: ["FIX-20"],
  filed: ["FIX-21", "FIX-22", "FIX-23"],
  created: [],
  place: "open",
  lastRest: null,
  here: [],
  wake: null,
  wokenBy: { kind: "question", ref: "FIX-21", at: "2026-10-20T09:00:00.000Z" },
};

const details: ExplorationDetails = {
  created: [{ id: "p2", name: "Acme receipts" }],
  epics: [],
  todos: [
    filed(todo("FIX-21", "Round totals half-up"), true),
    filed(todo("FIX-22", "Show the rounding on the receipt", true)),
    filed(todo("FIX-23", "Note the rule in the docs")),
  ],
  groups: [
    {
      epic: {
        ref: "FIX-20",
        title: "Totals the till and the web agree on",
        productId: "p1",
        label: "Totals",
        colour: "blue",
        href: "/todos/FIX-20",
        members: 3,
        done: 1,
        acceptance: null,
      },
      progress: { members: 3, open: 2, done: 1, inFlight: 1 },
      created: true,
      filed: ["FIX-21", "FIX-22"],
    },
  ],
  documents: [
    {
      doc: {
        id: "d1",
        productId: null,
        clientId: null,
        todoId: null,
        sessionId: "s1",
        roleJob: null,
        creatorSessionId: "s1",
        record: false,
        plan: false,
        artefact: false,
        title: "Rounding notes",
        description: "",
        folder: "",
        createdAt: AT,
        updatedAt: AT,
        acceptedAt: null,
      },
      written: true,
      edits: 2,
      moves: 0,
      lastAt: AT,
      where: { kind: "session", own: true, record: false, plan: false },
      href: "/sessions/s1?doc=d1",
    },
    {
      doc: {
        id: "d2",
        productId: "p1",
        clientId: null,
        todoId: null,
        sessionId: null,
        roleJob: null,
        creatorSessionId: null,
        record: false,
        plan: false,
        artefact: false,
        title: "Money",
        description: "",
        folder: "",
        createdAt: AT,
        updatedAt: AT,
        acceptedAt: null,
      },
      written: false,
      edits: 1,
      moves: 0,
      lastAt: AT,
      where: { kind: "product", name: "Fixture product" },
      href: "/products/p1?doc=d2",
    },
  ],
  designs: [
    {
      id: "g1",
      title: "Receipt rounding line",
      version: 2,
      latest: 2,
      pinned: false,
      board: null,
      boards: 1,
      still: null,
      href: "/designs/g1",
      updatedAt: AT,
      kept: "draft",
    },
  ],
  spend: { costUsd: 4.21, percent: null, approx: false, sessions: 1, thisWeek: true },
  hidden: { todos: 1 },
};

const agenda = {
  kind: "tool" as const,
  toolId: "t-agenda",
  name: "mcp__harness__set_agenda",
  input: { decisions: [{ decision: "Which rounding rule", answer: "Half-up" }, { decision: "Where the receipt says it" }, { decision: "Who signs it off" }] },
  result: "ok",
};

const live = {
  items: [
    { kind: "user", text: row.prompt!, person: { id: "person-1", name: "Example Person" } },
    agenda,
    { kind: "text", text: "Half-up matches the web." },
  ],
  itemsVersion: 1,
  status: "idle",
  model: "claude-opus-5",
  engine: null,
  startedOn: null,
  models: [{ value: "opus", resolvedModel: "claude-opus-5", displayName: "Opus", description: "" }],
  selectedModel: "opus",
  effort: null,
  contextRemaining: 60,
  compaction: null,
  usage: { totalTokens: 64_000, contextWindow: 200_000, maxOutputTokens: 32_000 },
  redactions: 0,
  here: [
    { id: "person-1", name: "Example Person", role: "Admin" },
    { id: "person-2", name: "Sam Okafor", role: "Member" },
  ],
  loading: false,
  heard: true,
  failure: null,
} as unknown as LiveSessionView;

describe("ExplorationDetails", () => {
  it("reads as accessible to axe with every section drawn (Q8)", async () => {
    store.details = details;
    render(
      <ExplorationDetailsPane
        sessionId="s1"
        row={row}
        rowRead={READ}
        statusWord="idle"
        live={live}
        onClose={() => {}}
        onOpenOwnDoc={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /1 done/ }));
    for (const title of ["Prompt", "Agenda", "Designs", "Yield", "Documents"]) {
      screen.getByRole("heading", { name: title });
    }
    screen.getByRole("meter", { name: "Context used" });
    expect(screen.getByRole("button", { name: /1 done/ }).getAttribute("aria-expanded")).toBe("true");
    await expectAccessible(document.body, "ExplorationDetails");
  });

  it("heads a Do's pane with its todo's ref as the link to it (AFK-9314)", () => {
    store.details = details;
    render(
      <ExplorationDetailsPane sessionId="s1" row={{ ...row, ref: null }} rowRead={READ} statusWord="idle" live={live} todoRef="FIX-12" onClose={() => {}} onOpenOwnDoc={() => {}} />,
    );
    expect(screen.getByRole("link", { name: /FIX-12/ }).getAttribute("href")).toBe("/todos/FIX-12");
  });

  it("says in Vitals what the session ran on, once its init has said (AFK-6741)", () => {
    store.details = details;
    const pane = (engine: "kiro" | "claude" | null) => (
      <ExplorationDetailsPane sessionId="s1" row={row} rowRead={READ} statusWord="idle" live={{ ...live, engine } as LiveSessionView} onClose={() => {}} onOpenOwnDoc={() => {}} />
    );
    const { rerender } = render(pane("kiro"));
    expect(screen.getByText("Ran on").nextElementSibling?.textContent).toBe("Kiro");
    rerender(pane("claude"));
    expect(screen.getByText("Ran on").nextElementSibling?.textContent).toBe("Claude Code");
    rerender(pane(null));
    expect(screen.queryByText("Ran on")).toBeNull();
  });

  it("ends each On claude.ai design in ↗, opening a new tab (AFK-3735)", () => {
    store.details = details;
    const page = "https://claude.ai/artifact/fixturePage1";
    const published = {
      kind: "tool" as const,
      toolId: "t-artifact",
      name: "Artifact",
      input: { url: page, title: "Receipt sketch" },
      result: `Updated the Artifact at ${page} (Version 2)`,
    };
    render(
      <ExplorationDetailsPane
        sessionId="s1"
        row={row}
        rowRead={READ}
        statusWord="idle"
        live={{ ...live, items: [...live.items, published] } as unknown as LiveSessionView}
        onClose={() => {}}
        onOpenOwnDoc={() => {}}
      />,
    );
    expectNewTab(screen.getByRole("link", { name: /Receipt sketch/ }));
  });

  it("reads as accessible to axe before its store half has answered (Q8)", async () => {
    store.details = null;
    render(
      <ExplorationDetailsPane sessionId="s1" row={null} rowRead={{ loaded: false, failure: null }} statusWord="starting" live={{ ...live, items: [], here: [] }} onClose={() => {}} onOpenOwnDoc={() => {}} />,
    );
    screen.getByRole("button", { name: "Close details" });
    await expectAccessible(document.body, "ExplorationDetails starting");
  });
});

// AFK-8506: the pane claims nothing its reads haven't brought. Until the host's read of the row answers the
// status is unknown, until the stream's first frame nothing is counted, and until /details answers Spend waits.
describe("ExplorationDetails before its reads answer", () => {
  const held = { ...live, items: [], itemsVersion: 0, here: [], status: "starting", loading: true, heard: false, failure: null } as unknown as LiveSessionView;
  const pane = (over: { rowRead?: { loaded: boolean; failure: string | null }; live?: LiveSessionView; row?: Exploration | null; statusWord?: string }) => (
    <ExplorationDetailsPane
      sessionId="s1"
      row={over.row ?? null}
      rowRead={over.rowRead ?? { loaded: false, failure: null }}
      statusWord={over.statusWord ?? "starting"}
      live={over.live ?? held}
      onClose={() => {}}
      onOpenOwnDoc={() => {}}
    />
  );
  const vital = (term: string) => screen.queryByText(term, { selector: "dt" })?.nextElementSibling?.textContent;

  it("reads no status, dot or count with every read held", () => {
    store.details = null;
    render(pane({}));
    expect(screen.queryByText("starting")).toBeNull();
    expect(screen.queryByText(/yours/)).toBeNull();
    expect(screen.queryByText(/tool call/)).toBeNull();
    expect(screen.queryByTitle("starting")).toBeNull();
    expect(vital("Turns")).toBe("Loading…");
    expect(vital("Spend")).toBe("Loading…");
    // Asks comes with the read: a Loading… there would stand on nearly every session for a row that never comes.
    expect(screen.queryByText("Asks")).toBeNull();
  });

  it("reads the row's word once the host's read answers, and the counts with the stream's first frame", () => {
    store.details = details;
    const { rerender } = render(pane({ rowRead: READ, row, statusWord: "delivering" }));
    screen.getByText("delivering");
    expect(vital("Turns")).toBe("Loading…");
    rerender(pane({ rowRead: READ, row, statusWord: "delivering", live }));
    expect(vital("Turns")).toBe("1 yours · 1 tool call");
    expect(vital("Spend")).toMatch(/^\$4\.21/);
  });

  it("says why the host's first read failed in the status's place", () => {
    store.details = null;
    render(pane({ rowRead: { loaded: false, failure: "afk couldn't be reached." } }));
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("This session's status couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText("starting")).toBeNull();
  });

  it("counts nothing on a page opened hidden, where loading ends with no frame (AFK-9115)", () => {
    store.details = details;
    render(pane({ rowRead: READ, row, statusWord: "idle", live: { ...held, loading: false } as LiveSessionView }));
    expect(vital("Turns")).toBe("Loading…");
    expect(screen.queryByText(/yours/)).toBeNull();
  });

  it("leaves Turns out while a failed first open of the stream stands", () => {
    store.details = details;
    render(pane({ rowRead: READ, row, statusWord: "idle", live: { ...held, loading: false, failure: "afk couldn't be reached." } as LiveSessionView }));
    expect(screen.queryByText("Turns")).toBeNull();
    expect(screen.queryByText(/yours/)).toBeNull();
  });

  it("says in Yield's place why /details couldn't be read, and leaves Spend out", () => {
    store.details = null;
    store.failure = "afk answered 500: boom";
    render(pane({ rowRead: READ, row, statusWord: "idle", live }));
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("What this session made couldn't be read. afk answered 500: boom");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText("Spend")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Yield" })).toBeNull();
  });
});
