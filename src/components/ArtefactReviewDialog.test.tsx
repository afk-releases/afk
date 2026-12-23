// @vitest-environment jsdom
//
// AFK-14486. The review dialog, a copy of DesignShareDialog: Create link
// draws the version's diagrams, sends them with it as one frame under the
// hashes the read gave, says it is checking while gitleaks reads the
// version, and shows the link; Print for review opens the page the link
// opens, set to print, in a tab opened at the press; a refusal reads as
// role="alert".

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSend } from "@/lib/review-send";
import type { ArtefactReviewView, ReviewShareRow } from "./ArtefactReviewDialog";
import { expectAccessible } from "./test-a11y";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const HASH = "a".repeat(64);
let view: ArtefactReviewView;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: view, failure: null, missing: false, refresh: async () => {} }),
}));
const drawn: string[] = [];
vi.mock("./diagram-png", () => ({
  fencePngs: async (fences: { source: string }[]) =>
    fences.map((f) => {
      drawn.push(f.source);
      return PNG;
    }),
}));

const { default: ArtefactReviewDialog } = await import("./ArtefactReviewDialog");

const share: ReviewShareRow = {
  id: "s1",
  version: 3,
  purpose: "link",
  url: "https://designs.example/r/tok",
  expiresAt: "2027-01-17T09:40:00.000Z",
  revokedAt: null,
  createdAt: "2026-12-18T09:40:00.000Z",
  createdBy: { id: "p1", name: "Sam Sender" },
};

/** What the route answered, in turn, and each body it was sent. */
let answers: { status: number; body: unknown }[] = [];
const bodies: Uint8Array[] = [];

beforeEach(() => {
  view = { version: 3, fences: [{ hash: HASH, source: "flowchart LR\n  a --> b", alt: "Diagram 1" }], shares: [share], review: null };
  drawn.length = 0;
  bodies.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(init.body as Uint8Array);
      const next = answers.shift()!;
      return new Response(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json" } });
    }),
  );
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const dialog = () => render(<ArtefactReviewDialog docId="a1" productId="p1" onClose={() => {}} onSent={() => {}} />);

describe("the review dialog (AFK-14486)", () => {
  it("lists the live links, and Print for review beside Done", async () => {
    dialog();
    expect(screen.getByRole("heading", { name: "Send version 3 for review" })).toBeTruthy();
    expect(screen.getByText(/Version 3 · until/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Print for review" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Revoke" })).toBeTruthy();
    await expectAccessible(document.body, "ArtefactReviewDialog");
  });

  it("sends each diagram under the hash it was given, says it is checking, then shows the link", async () => {
    answers = [
      { status: 202, body: { checking: true } },
      { status: 201, body: { review: { version: 3, how: "link", at: share.createdAt, share } } },
    ];
    dialog();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findByRole("button", { name: "Checking for secrets…" })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(await screen.findByDisplayValue("https://designs.example/r/tok")).toBeTruthy();
    expect(drawn).toEqual(["flowchart LR\n  a --> b"]);
    expect(bodies).toHaveLength(2);
    const sent = readSend(bodies[0]);
    if ("refused" in sent) throw new Error(sent.refused);
    expect(sent.header).toEqual({ version: 3, how: "link", days: 30, diagrams: [{ hash: HASH, bytes: PNG.length }] });
    expect([...sent.diagrams[0].bytes]).toEqual([...PNG]);
  });

  it("says a refusal in afk's words as an alert, and sends nothing more", async () => {
    answers = [{ status: 422, body: { error: "gitleaks found a secret in line 3 of the body, so version 3 wasn't sent. Take it out and write a new version." } }];
    dialog();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect((await screen.findByRole("alert")).textContent).toContain("gitleaks found a secret in line 3 of the body");
    expect(bodies).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Create link" })).toBeTruthy();
  });

  it("prints for review in a tab opened at the press, at the page the link opens, set to print", async () => {
    const tab = { opener: {} as unknown, location: { href: "about:blank" }, close: vi.fn() };
    const open = vi.fn(() => tab);
    vi.stubGlobal("open", open);
    answers = [{ status: 201, body: { review: { version: 3, how: "print", at: share.createdAt, share: { ...share, purpose: "print", url: "https://designs.example/r/print" } } } }];
    dialog();
    fireEvent.click(screen.getByRole("button", { name: "Print for review" }));
    // Opened at the press, before any await, so no pop-up blocker stops it.
    expect(open).toHaveBeenCalledWith("about:blank", "_blank");
    await vi.waitFor(() => expect(tab.location.href).toBe("https://designs.example/r/print?print"));
    expect(tab.opener).toBeNull();
    const sent = readSend(bodies[0]);
    if ("refused" in sent) throw new Error(sent.refused);
    expect(sent.header.how).toBe("print");
  });
});
