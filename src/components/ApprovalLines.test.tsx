// @vitest-environment jsdom
//
// AFK-2052, Q8. An approval card's lines read as accessible to axe on a hub
// where the gate needs two approvals and has one.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

// A test sets the read held (null) or failed (afk's words); otherwise it answers.
const read: { held: boolean; failure: string | null } = { held: false, failure: null };

const gate = {
  hub: true,
  scope: "Fixture",
  group: "production",
  needed: 2,
  approvers: [
    { id: "p1", name: "Sam Example" },
    { id: "p2", name: "Jo Acme" },
  ],
  approvals: [{ person: { id: "p2", name: "Jo Acme" }, name: "Jo Acme", at: "2026-10-20T09:00:00.000Z", asRole: "Admin", asSource: "Acme SSO" }],
  you: { id: "p1", name: "Sam Example", as: { asRole: "Admin", asSource: "Acme SSO" }, approved: false },
};

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({
    data: read.held || read.failure !== null ? null : gate,
    failure: read.failure,
    missing: false,
    setData: () => {},
    refresh: () => {},
  }),
  useDelayed: () => true,
}));

const { default: ApprovalLines } = await import("./ApprovalLines");

afterEach(() => {
  cleanup();
  read.held = false;
  read.failure = null;
});

describe("an approval card's lines", () => {
  it("reads as accessible to axe with one of two approvals given (Q8)", async () => {
    render(<ApprovalLines gateKey="delivery:d1" />);
    expect(screen.getByText("1 of 2 approved")).toBeTruthy();
    await expectAccessible(document.body, "ApprovalLines");
  });
});

// AFK-9161. The lines are drawn only where the gate's read holds; a first
// read that failed says so in the shared line where they go.
describe("an approval card's lines when the gate's read fails (AFK-9161)", () => {
  it("says who approves this couldn't be read, in afk's words", async () => {
    read.failure = "afk didn't answer in time (HTTP 504).";
    const { container } = render(<ApprovalLines gateKey="delivery:d1" />);
    const line = screen.getByRole("status");
    expect(line.classList).toContain("text-muted-foreground");
    expect(line.textContent).toBe("Who approves this couldn't be read. afk didn't answer in time (HTTP 504).");
    expect(screen.queryByText(/approved/)).toBeNull();
    expect(container.textContent).toBe(line.textContent);
    await expectAccessible(document.body, "ApprovalLines");
  });

  it("draws nothing while the read is held", () => {
    read.held = true;
    const { container } = render(<ApprovalLines gateKey="delivery:d1" />);
    expect(container.textContent).toBe("");
  });
});
