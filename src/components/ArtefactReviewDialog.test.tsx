// @vitest-environment jsdom
//
// AFK-14486. The review dialog, a copy of DesignShareDialog: Create link
// draws the version's diagrams, sends them with it as one frame under the
// hashes the read gave, says it is checking while gitleaks reads the
// version, and shows the link; Print for review opens the page the link
// opens, set to print, in a tab opened at the press; a refusal reads as
// role="alert". While afk checks, the press reads Checking for secrets…
// from afk's first answer that it is, never its own word again (AFK-14964).
// Its title stays from first draw, its footer opens with a ghost Done and
// ends with an outline Print for review, each failure sits beside the press
// it answers as a full sentence, and a read that fails reads in afk's
// failure words (AFK-14973).

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSend } from "@/lib/review-send";
import type { ArtefactReviewView, ReviewShareRow } from "./ArtefactReviewDialog";
import { expectAccessible } from "./test-a11y";
import { pressWords } from "./test-press-words";
import { footerPresses } from "./test-footer";
import { expectFailureLine } from "./test-failures";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const HASH = "a".repeat(64);
let view: ArtefactReviewView | null;
/** Where set, the read failed, in these words. */
let failure: string | null = null;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: failure ? null : view, failure, missing: false, refresh: async () => {} }),
}));
const drawn: string[] = [];
/** Held until released, where a case reads the press while the browser draws. */
const drawing = { held: null as Promise<void> | null, fails: false };
vi.mock("./diagram-png", () => ({
  fencePngs: async (fences: { source: string; alt: string }[], words: (n: number, alt: string, why: string) => string) => {
    if (drawing.held) await drawing.held;
    if (drawing.fails) throw new Error(words(1, fences[0].alt, "Parse error on line 2"));
    return fences.map((f) => {
      drawn.push(f.source);
      return PNG;
    });
  },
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

/** What the route answered, in turn, each held until `held` settles where it has one, and each body it was sent. */
let answers: { status: number; body: unknown; held?: Promise<void> }[] = [];
const bodies: Uint8Array[] = [];

beforeEach(() => {
  view = { version: 3, fences: [{ hash: HASH, source: "flowchart LR\n  a --> b", alt: "Diagram 1" }], shares: [share], review: null };
  drawn.length = 0;
  drawing.held = null;
  drawing.fails = false;
  bodies.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(init.body as Uint8Array);
      const next = answers.shift()!;
      if (next.held) await next.held;
      return new Response(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json" } });
    }),
  );
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  failure = null;
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const dialog = () => render(<ArtefactReviewDialog docId="a1" productId="p1" onClose={() => {}} onSent={() => {}} />);

describe("the review dialog (AFK-14486)", () => {
  it("lists the live links, behind a ghost Done and an outline Print for review, Create link the one filled press", async () => {
    dialog();
    const shown = screen.getByRole("dialog");
    expect(screen.getByRole("heading", { name: "Send for review" })).toBeTruthy();
    expect(shown.textContent).toContain("Anyone with the link reads version 3, the newest, on white paper");
    expect(screen.getByText(/Version 3 · until/)).toBeTruthy();
    expect(footerPresses(shown)).toEqual(["ghost Done", "outline Print for review"]);
    expect(screen.getByRole("button", { name: "Create link" }).className.split(" ")).toContain("bg-primary");
    expect(screen.getByRole("button", { name: "Revoke" })).toBeTruthy();
    await expectAccessible(document.body, "ArtefactReviewDialog");
  });

  it("keeps its title while it reads, with both presses locked and the live links waiting (AFK-14973)", () => {
    view = null;
    dialog();
    expect(screen.getByRole("heading", { name: "Send for review" })).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).toContain("Anyone with the link reads the newest version on white paper");
    for (const name of ["Create link", "Print for review"]) expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
  });

  it("says why both presses are held where the artefact has no version to send (AFK-14973)", () => {
    view = { version: null, fences: [], shares: [], review: null };
    dialog();
    expect(screen.getByRole("heading", { name: "Send for review" })).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).toContain("This artefact has no version to send yet. The session writing it writes one.");
    for (const name of ["Create link", "Print for review"]) expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
  });

  it("says where the live links couldn't be read, in afk's failure words, with both presses locked (AFK-14973)", () => {
    failure = "afk couldn't be reached.";
    dialog();
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("Live links couldn't be read. afk couldn't be reached. Close this and open it again to read them.");
    expectFailureLine(line);
    expect(screen.getByRole("heading", { name: "Send for review" })).toBeTruthy();
    for (const name of ["Create link", "Print for review"]) expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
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

  it("reads Sending… until afk first answers that it is checking, then Checking for secrets… until the link shows (AFK-14964)", async () => {
    const release: (() => void)[] = [];
    const held = () => new Promise<void>((done) => release.push(done));
    answers = [
      { status: 202, body: { checking: true }, held: held() },
      { status: 202, body: { checking: true }, held: held() },
      { status: 201, body: { review: { version: 3, how: "link", at: share.createdAt, share } } },
    ];
    dialog();
    const press = pressWords(["Create link", "Drawing the diagrams…", "Sending…", "Checking for secrets…"]);
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    // The first ask out: the press's own word.
    await screen.findByRole("button", { name: "Sending…" });
    release[0]();
    await screen.findByRole("button", { name: "Checking for secrets…" });
    // The second ask out, after afk answered that it is checking: still checking.
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    expect(screen.getByRole("button", { name: "Checking for secrets…" })).toBeTruthy();
    release[1]();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(await screen.findByDisplayValue("https://designs.example/r/tok")).toBeTruthy();
    press.stop();
    expect(bodies).toHaveLength(3);
    expect(press.seen).toEqual(["Create link", "Drawing the diagrams…", "Sending…", "Checking for secrets…"]);
  });

  it("never reads Drawing the diagrams… for a version with none, however long the drawing step takes (AFK-14964)", async () => {
    view = { ...view!, fences: [] };
    let release = () => {};
    drawing.held = new Promise((done) => (release = done));
    answers = [{ status: 201, body: { review: { version: 3, how: "link", at: share.createdAt, share } } }];
    dialog();
    const press = pressWords(["Create link", "Drawing the diagrams…", "Sending…", "Checking for secrets…"]);
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findByRole("button", { name: "Sending…" })).toBeTruthy();
    release();
    expect(await screen.findByDisplayValue("https://designs.example/r/tok")).toBeTruthy();
    press.stop();
    expect(press.seen).toEqual(["Create link", "Sending…"]);
  });

  it("keeps its three-minute bound, and says so once afk is still checking past it (AFK-14964)", async () => {
    answers = Array.from({ length: 70 }, () => ({ status: 202, body: { checking: true } }));
    dialog();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await screen.findByRole("button", { name: "Checking for secrets…" });
    await act(() => vi.advanceTimersByTimeAsync(177_000));
    expect(screen.queryByRole("alert")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect((await screen.findByRole("alert")).textContent).toBe("afk was still checking the version for secrets after three minutes. Send it again.");
    expect(screen.getByRole("button", { name: "Create link" })).toBeTruthy();
  });

  it("asks nothing more once the dialog closes while afk is checking (AFK-14964)", async () => {
    answers = [
      { status: 202, body: { checking: true } },
      { status: 201, body: { review: { version: 3, how: "link", at: share.createdAt, share } } },
    ];
    const { unmount } = dialog();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await screen.findByRole("button", { name: "Checking for secrets…" });
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(bodies).toHaveLength(1);
  });

  it("says a refusal in afk's words as an alert, and sends nothing more", async () => {
    answers = [{ status: 422, body: { error: "gitleaks found a secret in line 3 of the body, so version 3 wasn't sent. Take it out and write a new version." } }];
    dialog();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Gitleaks found a secret in line 3 of the body, so version 3 wasn't sent. Take it out and write a new version.");
    expect(bodies).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Create link" })).toBeTruthy();
  });

  it("says Print for review's refusal just above the footer, as a full sentence with afk in lower case (AFK-14973)", async () => {
    vi.stubGlobal("open", vi.fn(() => null));
    answers = [{ status: 502, body: { error: "afk couldn't draw the page" } }];
    dialog();
    fireEvent.click(screen.getByRole("button", { name: "Print for review" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("afk couldn't draw the page.");
    expect(alert.nextElementSibling?.getAttribute("data-slot")).toBe("dialog-footer");
    expect(screen.getByRole("button", { name: "Print for review" })).toBeTruthy();
  });

  it("words a diagram that won't draw as Publish does (AFK-14973)", async () => {
    drawing.fails = true;
    dialog();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Diagram 1 wouldn't draw in this browser, so nothing was sent. Check the diagram's mermaid in the artefact.");
    expect(bodies).toHaveLength(0);
  });

  it("says a live link's Revoke refusal under that row (AFK-14973)", async () => {
    answers = [{ status: 409, body: { error: "the link was revoked already" } }];
    dialog();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("The link was revoked already.");
    expect(alert.closest("li")?.textContent).toContain("Version 3 · until");
  });

  it("prints for review in a tab opened at the press, at the page the link opens, set to print", async () => {
    const tab = { opener: {} as unknown, location: { href: "about:blank" }, close: vi.fn() };
    const opened: unknown[][] = [];
    vi.stubGlobal("open", (...args: unknown[]) => {
      opened.push(args);
      return tab;
    });
    answers = [{ status: 201, body: { review: { version: 3, how: "print", at: share.createdAt, share: { ...share, purpose: "print", url: "https://designs.example/r/print" } } } }];
    dialog();
    fireEvent.click(screen.getByRole("button", { name: "Print for review" }));
    // Opened at the press, before any await, so no pop-up blocker stops it.
    expect(opened).toEqual([["about:blank", "_blank"]]);
    await vi.waitFor(() => expect(tab.location.href).toBe("https://designs.example/r/print?print"));
    expect(tab.opener).toBeNull();
    const sent = readSend(bodies[0]);
    if ("refused" in sent) throw new Error(sent.refused);
    expect(sent.header.how).toBe("print");
  });
});
