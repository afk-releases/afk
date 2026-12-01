// @vitest-environment jsdom
//
// AFK-2804, Q8. What a piece of work cost, under its pane's byline, reads as
// accessible to axe with a lead and its Verify sessions, and alone.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpendFigure } from "@/lib/domain/chrome-status";
import { expectAccessible } from "./test-a11y";

const spend: SpendFigure = { costUsd: 178.87, percent: 4, approx: false, sessions: 5, thisWeek: true };
// What the read answers, and why its first answer failed, as the hook says them (AFK-9161).
let answer: { spend: SpendFigure | null } | null = { spend };
let failure: string | null = null;
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: answer, failure, missing: false, setData: () => {}, refresh: () => {} }),
  useDelayed: () => true,
}));

const { default: SpendLine } = await import("./SpendLine");

afterEach(() => {
  cleanup();
  answer = { spend };
  failure = null;
});

describe("the spend line", () => {
  it("reads as accessible to axe with a lead and Verify sessions, and on its own (Q8)", async () => {
    render(
      <>
        <SpendLine endpoint="/api/todos/FIX-1/spend" lead="edited 3 days ago" verify={{ sessions: 2 }} dos={3} />
        <SpendLine endpoint="/api/epics/FIX-2/spend" />
      </>,
    );
    expect(screen.getByText("3 Dos · 2 Verify sessions", { exact: false })).toBeTruthy();
    expect(screen.getAllByText("$178.87")).toHaveLength(2);
    await expectAccessible(document.body, "SpendLine");
  });
});

// AFK-9161: the line, drawn only where something is spent, says why where its first read failed.
describe("the spend line where its read failed", () => {
  const said = "The spend couldn't be read. afk didn't answer in time (HTTP 504).";

  it("draws the shared line as a paragraph, muted, as a status", async () => {
    answer = null;
    failure = "afk didn't answer in time (HTTP 504).";
    const { container } = render(<SpendLine endpoint="/api/todos/FIX-1/spend" />);
    const line = screen.getByRole("status");
    expect(line.tagName).toBe("P");
    expect(line.textContent).toBe(said);
    expect(line.className).toContain("text-muted-foreground");
    expect(container.textContent).toBe(said);
    expect(screen.queryByText("$0", { exact: false })).toBeNull();
    await expectAccessible(document.body, "SpendLine, read failed");
  });

  it("keeps the lead, then the line inline, with a lead", async () => {
    answer = null;
    failure = "afk didn't answer in time (HTTP 504).";
    const { container } = render(<SpendLine endpoint="/api/todos/FIX-1/spend" lead="edited 3 days ago" />);
    const line = screen.getByRole("status");
    expect(line.tagName).toBe("SPAN");
    expect(line.textContent).toBe(said);
    expect(line.className).toContain("text-muted-foreground");
    expect(container.textContent).toBe(`edited 3 days ago · ${said}`);
    await expectAccessible(document.body, "SpendLine with a lead, read failed");
  });

  it("draws a Spend term with the line inline in its definition, as a term", async () => {
    answer = null;
    failure = "afk didn't answer in time (HTTP 504).";
    const { container } = render(
      <dl>
        <SpendLine endpoint="/api/todos/FIX-1/spend" term />
      </dl>,
    );
    expect(container.querySelector("dt")?.textContent).toBe("Spend");
    const line = screen.getByRole("status");
    expect(line.tagName).toBe("SPAN");
    expect(line.closest("dd")).toBeTruthy();
    expect(line.textContent).toBe(said);
    expect(line.className).toContain("text-muted-foreground");
    await expectAccessible(document.body, "SpendLine as a term, read failed");
  });

  it("draws nothing, or the lead alone, while the read is held", () => {
    answer = null;
    failure = null;
    const alone = render(<SpendLine endpoint="/api/todos/FIX-1/spend" />);
    expect(alone.container.textContent).toBe("");
    alone.unmount();
    const led = render(<SpendLine endpoint="/api/todos/FIX-1/spend" lead="edited 3 days ago" />);
    expect(led.container.textContent).toBe("edited 3 days ago");
    led.unmount();
    const term = render(
      <dl>
        <SpendLine endpoint="/api/todos/FIX-1/spend" term />
      </dl>,
    );
    expect(term.container.textContent).toBe("");
    expect(screen.queryByRole("status")).toBeNull();
  });
});
