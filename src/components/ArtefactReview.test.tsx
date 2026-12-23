// @vitest-environment jsdom
//
// AFK-14486. An artefact's Send for review… press, for a person who steers
// at its product, a 44px icon named Send for review on a phone; and the
// Review row: which version was sent, when, until when its link opens, with
// Copy link, a print's version and day, and a closed link. It waits with
// Loading, fails in afk's failure words, and says a Copy link refused as a
// PressRefusal (AFK-14973).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import type { ArtefactReviewView, ReviewShareRow } from "./ArtefactReviewDialog";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";
import { expectFailureLine } from "./test-failures";

let view: ArtefactReviewView | null = null;
let failure: string | null = null;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: failure ? null : view, failure, missing: false, refresh: async () => {} }),
}));

const { ReviewFact, SendForReviewPress } = await import("./ArtefactReview");

// The Review row words a day in the reader's zone: these fixtures read in London's, UTC in December.
let zone: string | undefined;
beforeAll(() => {
  zone = process.env.TZ;
  process.env.TZ = "Europe/London";
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

afterEach(() => {
  cleanup();
  view = null;
  failure = null;
  vi.unstubAllGlobals();
});

const share = (over: Partial<ReviewShareRow> = {}): ReviewShareRow => ({
  id: "s1",
  version: 4,
  purpose: "link",
  url: "https://designs.example/r/token",
  expiresAt: "2027-01-17T09:40:00.000Z",
  revokedAt: null,
  createdAt: "2026-12-18T09:40:00.000Z",
  createdBy: null,
  ...over,
});
const sent = (over: Partial<ReviewShareRow> = {}, how: "link" | "print" = "link"): ArtefactReviewView => ({
  version: 4,
  fences: [],
  shares: [],
  review: { version: 4, how, at: "2026-12-18T09:40:00.000Z", share: share({ purpose: how, ...over }) },
});

const as = (role: "member" | "viewer"): Sight => ({ all: null, clients: {}, products: { p1: role } }) as Sight;

describe("Send for review… (AFK-14486)", () => {
  it("is drawn for a Member, named Send for review, 44px below lg", async () => {
    const { container } = render(
      <SightProvider sight={as("member")}>
        <SendForReviewPress docId="a1" productId="p1" />
      </SightProvider>,
    );
    const press = screen.getByRole("button", { name: "Send for review" });
    expect(press.className).toContain("max-lg:size-11");
    expect(press.textContent).toBe("Send for review…");
    await expectAccessible(container, "ArtefactReview press");
  });

  it("is not drawn for a Viewer", () => {
    render(
      <SightProvider sight={as("viewer")}>
        <SendForReviewPress docId="a1" productId="p1" />
      </SightProvider>,
    );
    expect(screen.queryByRole("button", { name: "Send for review" })).toBeNull();
  });
});

describe("the Review row (AFK-14486)", () => {
  it("waits with Loading, drawing nothing at once, and says a read that failed in afk's failure words (AFK-14973)", () => {
    expect(render(<ReviewFact docId="a1" />).container.textContent).toBe("");
    cleanup();
    failure = "afk couldn't be reached.";
    const line = render(<ReviewFact docId="a1" />).container.querySelector<HTMLElement>('[role="status"]')!;
    expect(line.textContent).toBe("Review couldn't be read. afk couldn't be reached.");
    expectFailureLine(line);
  });

  it("says a Copy link the clipboard refused as a refusal under the line (AFK-14973)", async () => {
    view = sent({ expiresAt: "2099-01-17T09:40:00.000Z" });
    vi.stubGlobal("navigator", { clipboard: { writeText: () => Promise.reject(new Error("denied")) } });
    render(<ReviewFact docId="a1" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Couldn't reach the clipboard: open Send for review… and copy it there.");
    expect(alert.className.split(" ")).toEqual(expect.arrayContaining(["block", "text-destructive"]));
  });

  it("says a version was never sent", () => {
    view = { version: 1, fences: [], shares: [], review: null };
    render(<ReviewFact docId="a1" />);
    expect(screen.getByText("Not sent for review yet.")).toBeTruthy();
  });

  it("names the version sent, when, and until when its link opens, with Copy link", async () => {
    view = sent({ expiresAt: "2099-01-17T09:40:00.000Z" });
    const { container } = render(<ReviewFact docId="a1" />);
    expect(container.textContent).toBe("Version 4, sent on 18 Dec 2026. The link is open until 17 Jan 2099. Copy link");
    expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
    await expectAccessible(container, "ArtefactReview row");
  });

  it("says a print's version and day, with no link to copy", () => {
    view = sent({}, "print");
    const { container } = render(<ReviewFact docId="a1" />);
    expect(container.textContent).toBe("Version 4, printed for review on 18 Dec 2026.");
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
  });

  it("says a revoked or expired link has closed, with no link to copy", () => {
    for (const over of [{ revokedAt: new Date(Date.now() - 60_000).toISOString() }, { expiresAt: new Date(Date.now() - 60_000).toISOString() }]) {
      view = sent(over);
      const { container } = render(<ReviewFact docId="a1" />);
      expect(container.textContent).toBe("Version 4, sent on 18 Dec 2026. The link has closed.");
      cleanup();
    }
  });
});
