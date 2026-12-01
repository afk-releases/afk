// @vitest-environment jsdom
//
// AFK-5513, by release since AFK-12340. Releases at a client and at All
// clients: a row per product at its newest moving release, each opening that
// product's Releases at that release; a column for each rung some product in
// scope has a place on, and no Built column; a product that places none of
// its targets says so.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VersionRow, VersionsAcrossPayload, VersionsAcrossRow } from "@/lib/domain/releases";
import { expectAccessible } from "./test-a11y";
import { aheadWords, sinceWords } from "@/lib/moment-words";
import { gateMoments, inReaderZone } from "./test-zone";

/** When afk reads a failed first reading again: a minute from now, as `KEPT_FAILED_MS` sets it. */
const RETRY_AT = new Date(Date.now() + 60_000).toISOString();

const page: { payload: VersionsAcrossPayload | null; url: string | null } = { payload: null, url: null };
vi.mock("@/lib/client-data", () => ({
  useDetail: (endpoint: string) => {
    page.url = endpoint;
    return { data: page.payload, refresh: () => {} };
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {} }), usePathname: () => "/releases", useSearchParams: () => new URLSearchParams() }));
vi.mock("./PageHeader", () => ({ default: ({ title, meta }: { title: string; meta: React.ReactNode }) => <header><h1>{title}</h1>{meta}</header> }));

const { default: ReleasesAcross } = await import("./ReleasesAcross");

afterEach(cleanup);

const SHA = "7c21d4e" + "0".repeat(33);

const moving = (): VersionRow => ({
  key: `afk@${SHA}`,
  repo: "afk",
  sha: SHA,
  at: "2026-11-08T11:21:00.000Z",
  carries: 7,
  rungs: {
    built: { state: "done", at: "2026-11-08T11:21:00.000Z", until: null, line: null },
    staging: { state: "absent", at: null, until: null, line: null },
    production: { state: "waiting", at: "2026-11-08T11:30:00.000Z", until: null, line: null },
    released: { state: "absent", at: null, until: null, line: null },
  },
  stands: "Waits on the gates for production",
  tone: "moving",
});

const row = (over: Partial<VersionsAcrossRow>): VersionsAcrossRow => ({
  productId: "p1",
  slug: "afk",
  name: "afk",
  clientName: "Personal",
  version: moving(),
  line: "2 more moving · 1 refused or rolled back in the last day",
  ...over,
});

const unplaced = row({ productId: "p2", slug: "kiosk", name: "kiosk", version: null, line: "No releases: none of its delivery targets declares a place" });

describe("ReleasesAcross", () => {
  it("keeps a product whose first reading failed as a row that says so, and when afk reads it again, in the warning tone (AFK-8806)", () => {
    page.payload = { rows: [row({ version: null, line: "Its releases couldn't be read", unread: "its first reading failed", retryAt: RETRY_AT }), unplaced] };
    render(<ReleasesAcross scope={{ kind: "all" }} />);
    const words = screen.getAllByText(`Its releases couldn't be read, and afk reads them again at ${aheadWords(RETRY_AT)}`);
    expect(words.length).toBeGreaterThan(0);
    expect(words.every((w) => w.className.includes("text-warning"))).toBe(true);
  });

  it("keeps a product whose versions are still being read after a boot as a row that says so, and draws it once the reading is in (AFK-5438)", () => {
    const reading = row({ version: null, line: "Its releases are still being read", reading: true });
    page.payload = { rows: [reading, unplaced] };
    const { rerender } = render(<ReleasesAcross scope={{ kind: "all" }} />);
    expect(screen.getAllByText("Its releases are still being read").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link").some((l) => l.getAttribute("href") === "/p/afk/releases")).toBe(true);

    // The server's nudge brings the reading, and the same page draws it.
    page.payload = { rows: [row({}), unplaced] };
    rerender(<ReleasesAcross scope={{ kind: "all" }} />);
    expect(screen.queryByText(/still being read/)).toBeNull();
    expect(screen.getAllByText("afk 7c21d4e").length).toBeGreaterThan(0);
  });

  // AFK-8861: a phone's row parts its product from its client, and says each rung's state after its name.
  it("names each product's card by the words it shows, its client apart and each rung's state after its name", () => {
    const v = moving();
    v.rungs = { ...v.rungs, staging: { state: "refused", at: "2026-11-08T11:25:00.000Z", until: null, line: "a journey failed" }, released: { state: "none", at: null, until: null, line: null } };
    page.payload = { rows: [row({ version: v }), unplaced] };
    render(<ReleasesAcross scope={{ kind: "all" }} />);
    expect(screen.getByRole("link", { name: "afk Personal afk 7c21d4e Staging: refused, Production: waits on the gates, Released: not yet, 2 more moving · 1 refused or rolled back in the last day" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "kiosk Personal No releases: none of its delivery targets declares a place" })).toBeTruthy();
  });

  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    page.payload = { rows: [row({}), unplaced] };
    render(<ReleasesAcross scope={{ kind: "all" }} />);
    await expectAccessible(document.body, "ReleasesAcross");
  });

  // Criterion 13 of AFK-12340: no Built column, the release column headed Release, a rung's column only where a product in scope has a place on it.
  it("heads the release column Release, draws no Built column, and a rung's column only where a product in scope places one", () => {
    page.payload = { rows: [row({}), unplaced] };
    const { unmount } = render(<ReleasesAcross scope={{ kind: "all" }} />);
    expect(screen.getByText("Release")).toBeTruthy();
    expect(screen.queryByText("Newest moving")).toBeNull();
    expect(screen.queryByText("Built")).toBeNull();
    expect(screen.queryByText("Staging")).toBeNull();
    expect(screen.queryByText("Released")).toBeNull();
    expect(screen.getAllByText("Production").length).toBeGreaterThan(0);
    expect(screen.getByText("Where it stands")).toBeTruthy();
    expect(screen.getAllByText("Waits on the gates").length).toBeGreaterThan(0);
    unmount();
    const v = moving();
    v.rungs = { ...v.rungs, staging: { state: "done", at: "2026-11-08T11:25:00.000Z", until: null, line: null } };
    page.payload = { rows: [row({ version: v }), unplaced] };
    render(<ReleasesAcross scope={{ kind: "all" }} />);
    expect(screen.getAllByText("Staging").length).toBeGreaterThan(0);
  });

  it("opens each product's Releases at its newest moving release, and a product with none at its page", () => {
    page.payload = { rows: [row({}), unplaced] };
    render(<ReleasesAcross scope={{ kind: "all" }} />);
    expect(page.url).toBe("/api/releases");
    const links = screen.getAllByRole("link");
    expect(links.some((l) => l.getAttribute("href") === `/p/afk/releases?v=${SHA}`)).toBe(true);
    expect(links.some((l) => l.getAttribute("href") === "/p/kiosk/releases")).toBe(true);
    expect(screen.getAllByText("afk 7c21d4e").length).toBeGreaterThan(0);
    expect(screen.getAllByText("2 more moving · 1 refused or rolled back in the last day").length).toBeGreaterThan(0);
    expect(screen.getAllByText("No releases: none of its delivery targets declares a place").length).toBeGreaterThan(0);
  });

  it("reads a client's own rows, and says when it reaches no products", () => {
    page.payload = { rows: [] };
    render(<ReleasesAcross scope={{ kind: "client", id: "c1", name: "Acme", slug: "acme" } as never} />);
    expect(page.url).toBe("/api/releases?client=c1");
    expect(screen.getByText("Acme has no products you can reach.")).toBeTruthy();
  });
});

describe("ReleasesAcross's gate words (AFK-12231)", () => {
  it("draws the moments a row's line and a waiting rung name in afk's forms in the reader's zone, never as UTC", () => {
    inReaderZone();
    const { past, ahead, pastUtc, aheadUtc } = gateMoments();
    const version = moving();
    version.rungs.production = { ...version.rungs.production, line: `on window: opens ${aheadUtc}` };
    page.payload = { rows: [row({ version, line: `Refused for staging: afk's evaluation d1 has stood unconfirmed since ${pastUtc}` })] };
    render(<ReleasesAcross scope={{ kind: "all" }} />);
    expect(document.body.textContent).toContain(`Waits on window: opens ${aheadWords(ahead)}`);
    expect(document.body.textContent).toContain(`afk's evaluation d1 has stood unconfirmed since ${sinceWords(past)}`);
    expect(document.body.textContent).not.toMatch(/UTC/);
  });
});
