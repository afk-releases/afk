// @vitest-environment jsdom
//
// AFK-2052, Q8. A session on its own page reads as accessible to axe: its
// header with the todo's ref and title, and the session header's history,
// status and End, for a Do and for a product manager's stage.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Exploration } from "@/lib/domain/sessions";
import type { BackParent } from "./BackControl";
import { expectAccessible } from "./test-a11y";

const row: Exploration = {
  id: "s1",
  altitude: "todo",
  attachId: "t1",
  ref: "FIX-12",
  title: "Fixture basket totals",
  status: "running",
  cliSessionId: null,
  mode: null,
  job: "do",
  createdAt: "2026-10-20T08:00:00.000Z",
  owner: null,
  where: { id: "p1", name: "Fixture product", altitude: "product" },
  asks: 0,
  prompt: null,
  lastActivityAt: "2026-10-20T08:05:00.000Z",
  epics: [],
  filed: [],
  created: [],
  place: "open",
  lastRest: null,
  here: [],
  wake: null,
  wokenBy: null,
};

// As the hook answers (AFK-8506): data null before the first answer, and `failure` once a first read failed.
const read = vi.hoisted(() => ({ answered: true, failure: null as string | null, status: null as string | null, refused: null as string | null }));
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDelayed: () => true,
  useDetail: () => ({ data: read.answered ? { ...row, ...(read.status ? { status: read.status } : {}) } : null, failure: read.failure, missing: false, refresh: async () => {} }),
  useDoc: () => ({ doc: null, docLoading: false, selectedDocId: null, setSelectedDocId: () => {} }),
  mutate: async () => (read.refused ? { ok: false, status: 0, data: {}, line: read.refused } : { ok: true }),
}));
// The header carries the terminal, the gauge and the sidebar toggle, each of
// which wants the app's providers; its slots are what this page puts in it.
vi.mock("./PageHeader", () => ({
  default: ({ title, lead }: { title: string; lead?: React.ReactNode }) => (
    <header>
      {lead}
      <h1>{title}</h1>
    </header>
  ),
}));
vi.mock("./TabTitle", () => ({ default: () => null, TAB_RANK: { doc: 1 } }));
// The transcript, composer, details pane and stage are the session pane's own,
// heavy and live; this page's part is the header it hands them, drawn here.
vi.mock("./Explorations", async (actual) => ({
  ...(await actual<typeof import("./Explorations")>()),
  SessionWithDetails: ({ header }: { header: (toggle: React.ReactNode) => React.ReactNode }) => (
    <div>
      {header(<button type="button">Details</button>)}
      <p>Transcript</p>
    </div>
  ),
  StageSession: ({ header }: { header: (toggle: React.ReactNode) => React.ReactNode }) => (
    <div>
      {header(null)}
      <p>Slides</p>
    </div>
  ),
}));

const { default: SessionScreen } = await import("./SessionScreen");

afterEach(() => {
  cleanup();
  read.answered = true;
  read.failure = null;
  read.status = null;
  read.refused = null;
});

const parent: BackParent = { href: "/todos/FIX-12", label: "FIX-12" };

describe("a session's own page", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <SessionScreen sessionId="s1" scope={null} parent={parent} refId="FIX-12" title="Fixture basket totals" stageProductId={null} />,
    );
    await screen.findByText("Transcript");
    await expectAccessible(document.body, "SessionScreen");
    cleanup();
    render(<SessionScreen sessionId="s1" scope={null} parent={parent} refId={null} title="Demo" stageProductId="p1" />);
    await screen.findByText("Slides");
    await expectAccessible(document.body, "SessionScreen");
  });
});

// AFK-9314: a Do's ref is its todo's, so its chip is the link there; an
// exploration's or a role's names the page itself, so it stays text.
describe("a session's own page's ref chip", () => {
  it("links a Do's chip to its todo, and leaves another session's as text", async () => {
    render(<SessionScreen sessionId="s1" scope={null} parent={parent} refId="FIX-12" todo title="Fixture basket totals" stageProductId={null} />);
    await screen.findByText("Transcript");
    const header = document.querySelector("header")!;
    expect(header.querySelector('a[href="/todos/FIX-12"]')?.textContent).toContain("FIX-12");
    cleanup();
    render(<SessionScreen sessionId="s1" scope={null} parent={parent} refId="FIX-12" title="An exploration" stageProductId={null} />);
    await screen.findByText("Transcript");
    expect(document.querySelector("header")!.querySelector('a[href="/todos/FIX-12"]')).toBeNull();
  });
});

// AFK-8506: where the page's read of its session fails, the header's trigger reads Sessions, never Loading… for good.
describe("a session's own page whose read failed", () => {
  it("reads the header's trigger as Sessions", async () => {
    read.answered = false;
    read.failure = "afk couldn't be reached.";
    render(<SessionScreen sessionId="s1" scope={null} parent={parent} refId="FIX-12" title="Fixture basket totals" stageProductId={null} />);
    await screen.findByText("Transcript");
    expect(screen.queryByText("Loading…")).toBeNull();
    screen.getByText("Sessions");
  });
});

// AFK-11246: an End that fails reads under the header, never in the browser's alert().
describe("a session's own page whose End fails", () => {
  it("reads the failure under the header as an alert", async () => {
    read.status = "idle";
    read.refused = "afk couldn't be reached.";
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<SessionScreen sessionId="s1" scope={null} parent={parent} refId="FIX-12" todo title="Fixture basket totals" stageProductId={null} />);
    fireEvent.click(await screen.findByRole("button", { name: "End" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not end session: afk couldn't be reached.");
    expect(alerted).not.toHaveBeenCalled();
    alerted.mockRestore();
  });
});
