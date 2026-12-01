// @vitest-environment jsdom
//
// AFK-2804, Q8. What names a todo and the work it caused read as accessible
// to axe: todos and a doc mentioning it, a session, commits and a pull
// request on its trail, counts in place of what the reader can't see, and a
// gap the scan couldn't check.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReferenceRow, TodoReferences as Payload } from "@/lib/domain/references";
import { expectAccessible } from "./test-a11y";

const row = (over: Partial<ReferenceRow>): ReferenceRow => ({
  kind: "todo",
  id: "todo:FIX-3",
  token: "FIX-3",
  title: "Fixture todo",
  meta: "",
  href: "/todos/FIX-3",
  external: false,
  at: null,
  ...over,
});

const payload: Payload = {
  mentions: [
    row({}),
    row({ kind: "doc", id: "doc:d1", token: "", title: "Acme plan", meta: "Plans", href: "/docs/d1" }),
  ],
  work: [
    row({ kind: "landing", id: "landing:l1", token: "landing", title: "Landing on ui as 9fc4e07 · 14 min", href: "/landings/l1", at: "2026-10-21T16:00:00.000Z", repo: "ui", landingState: "landed", momentWord: null }),
    row({ kind: "pull_request", id: "pr:ui:212", token: "#212", title: "Fixture checkout", meta: "merged", href: "https://example.com/pr/212", external: true, at: "2026-10-21T15:00:00.000Z", repo: "ui", prState: "merged" }),
    row({ kind: "commit", id: "commit:ui:9fb8076", token: "9fb8076", title: "Draw the fixture checkout", href: "https://example.com/c/9fb8076", external: true, at: "2026-10-21T14:00:00.000Z", repo: "ui" }),
    row({ kind: "session", id: "session:s1", token: "do", title: "Do FIX-1", href: "/sessions/s1", at: "2026-10-21T12:00:00.000Z", spendUsd: 12.4 }),
  ],
  scan: "running",
  gaps: [{ repo: "api", what: "pull_requests", why: "no_remote" }],
  hidden: { mentions: 1, work: 2 },
  multiRepo: true,
};

// What the read answers, and why its first answer failed, as the hook says them (AFK-8506).
let answer: Payload | null = payload;
let failure: string | null = null;
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: answer, failure, missing: false, setData: () => {}, refresh: () => {} }),
  useDelayed: () => true,
}));

const { default: TodoReferences } = await import("./TodoReferences");

afterEach(() => {
  cleanup();
  answer = payload;
  failure = null;
});

describe("a todo's references", () => {
  it("reads as accessible to axe with mentions, work, hidden counts and a gap (Q8)", async () => {
    render(<TodoReferences todoRef="FIX-1" />);
    expect(screen.getByText("Mentioned in")).toBeTruthy();
    expect(screen.getAllByText("Acme plan").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Draw the fixture checkout", { exact: false }).length).toBeGreaterThan(0);
    // A landing's row: its state word, and its line ending with the moment it ended (AFK-4952).
    expect(screen.getByText("landed").closest("a")?.getAttribute("href")).toBe("/landings/l1");
    expect(screen.getAllByText(/^Landing on ui as 9fc4e07 · 14 min · /).length).toBeGreaterThan(0);
    await expectAccessible(document.body, "TodoReferences");
  });
});

// AFK-8506: a section's own page, a phone's, says nothing of its rows before they're read.
describe("a todo's references before they're read", () => {
  it("reads Loading… on a section's page until the read answers, and nothing in the foot", () => {
    answer = null;
    const page = render(<TodoReferences todoRef="FIX-1" only="work" />);
    expect(page.container.textContent).toBe("Loading…");
    page.unmount();
    const foot = render(<TodoReferences todoRef="FIX-1" />);
    expect(foot.container.textContent).toBe("");
  });

  it("says a section couldn't be read where the first read failed, muted, as a status", () => {
    answer = null;
    failure = "afk couldn't be reached.";
    render(<TodoReferences todoRef="FIX-1" only="mentions" />);
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("Mentioned in couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
  });
});

// AFK-9161: the foot, drawn only where something points here, says why where its first read failed.
describe("a todo's references foot where its read failed", () => {
  it("draws the shared line, muted, as a status, where the first read failed", async () => {
    answer = null;
    failure = "afk didn't answer in time (HTTP 504).";
    const { container } = render(<TodoReferences todoRef="FIX-1" />);
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("Mentioned in and Work couldn't be read. afk didn't answer in time (HTTP 504).");
    expect(line.className).toContain("text-muted-foreground");
    // Something where nothing was drawn before, and no empty claim or heading of its own.
    expect(container.textContent).toBe(line.textContent);
    expect(screen.queryByText(/^No /)).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
    await expectAccessible(document.body, "TodoReferences, read failed");
  });

  it("draws nothing in the foot while the read is held", () => {
    answer = null;
    failure = null;
    const { container } = render(<TodoReferences todoRef="FIX-1" />);
    expect(container.textContent).toBe("");
    expect(screen.queryByRole("status")).toBeNull();
  });
});
