// @vitest-environment jsdom
//
// AFK-1660. A move opened on Releases shows its gates as evidence lines,
// Override only on a line that may be overridden, the todos waiting on it,
// and the commits it carries with how each is verified.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { format } from "date-fns/format";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReleaseMoveSheet, ReleasesWaiting } from "@/lib/domain/releases";
import { expectAccessible } from "./test-a11y";
import { aheadWords, momentNearWords, sinceWords } from "@/lib/moment-words";
import { gateMoments, inReaderZone } from "./test-zone";

/** When afk reads a failed first reading again: a minute from now, as `KEPT_FAILED_MS` sets it. */
const RETRY_AT = new Date(Date.now() + 60_000).toISOString();

const page: { sheet: ReleaseMoveSheet | ReleasesWaiting | null; endpoint: string | null } = { sheet: null, endpoint: null };
vi.mock("@/lib/client-data", () => ({
  mutate: vi.fn(),
  useDetail: (endpoint: string) => {
    page.endpoint = endpoint;
    return { data: page.sheet, missing: false, refresh: () => {} };
  },
}));
vi.mock("./ReleaseControl", () => ({
  ReleaseInstallButton: () => <button type="button">Install now</button>,
  Subject: ({ subject }: { subject: string }) => <>{subject}</>,
  Verified: ({ commit }: { commit: { how: string } }) => <span>{`verified:${commit.how}`}</span>,
}));
vi.mock("./PlaceControls", () => ({
  GateOverride: ({ gate, deliveryId }: { gate: { key: string }; deliveryId: string }) => <button type="button">{`Override ${gate.key} on ${deliveryId}`}</button>,
}));

const { default: MoveSheet } = await import("./MoveSheet");

afterEach(() => cleanup());

const V = "b58d676aaaabbbbccccddddeeeeffff000011112";
function sheet(): ReleaseMoveSheet {
  return {
    row: "chain:infra",
    index: 1,
    name: "infrastructure",
    from: "stg",
    to: "prd",
    version: V,
    here: "e8d2c44",
    line: "2 commits since e8d2c44, which prd runs now.",
    gates: [
      { key: "soak", label: "soak: 17h of 24h", mark: "under-way", reading: "soaked 17h of the policy's 24h: 7h to go", lines: [], overridable: true, override: null },
      { key: "verified", label: "2 commits since e8d2c44: 2 verified at their Do", mark: "met", reading: "2 commits since e8d2c44: 2 verified at their Do", lines: [], overridable: false, override: null },
      { key: "card", label: "your approval", mark: "you", card: "questions:t1", reading: "your approval", lines: [], overridable: false, override: null },
    ],
    recordedAt: "2026-10-20T16:41:00.000Z",
    deliveryId: "d1",
    waiting: [{ todoId: "t2", ref: "FXC-9", title: "Read the logs bucket on prd", how: "waits", words: "prd carrying chain b58d676" }],
    links: [{ row: "target:till", name: "till on the App Store", words: "floor 110: the App Store sells build 120 of dev.afk.fixture.till (till), which it accepts" }],
    carries: {
      line: "2 commits since e8d2c44: 2 verified at their Do",
      range: { label: "range review: a release Verify passed 2 commits since e8d2c44", met: true },
      ok: true,
      reviewing: false,
      askable: false,
      commits: [
        { sha: V, subject: "FXC-3: the logs bucket", at: "2026-10-20T10:00:00.000Z", how: "do" },
        { sha: "c0ffee0aaaabbbbccccddddeeeeffff000011112", subject: "A second bucket", at: "2026-10-19T10:00:00.000Z", how: "do" },
      ],
    },
    carriesWhy: null,
    rollbacks: [],
  };
}

const ROLLED = {
  deliveryId: "d9",
  version: "e8d2c44aaaabbbbccccddddeeeeffff000011112",
  from: "a1b2c3d4aaaabbbbccccddddeeeeffff00001111",
  at: "2026-11-08T14:03:00.000Z",
  by: "afk",
  state: "rolled back",
  why: "afk's rollback: prd crossed its targets in the watch after a1b2c3d",
};

describe("A move opened", () => {
  it("says it couldn't be read where the first reading failed, and when afk reads it again, never that it is still being read (AFK-8806)", () => {
    page.sheet = { unread: true, productId: "p1", productName: "Acme", retryAt: RETRY_AT };
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    expect(screen.getByText(`This move's gates couldn't be read. afk reads them again at ${aheadWords(RETRY_AT)}, and they show here once they're in.`)).toBeTruthy();
    expect(screen.queryByText(/still being read/)).toBeNull();
  });

  it("says its gates are still being read after a boot, and draws them once the reading is in (AFK-5438)", () => {
    page.sheet = { reading: true, productId: "p1", productName: "Acme" };
    const { rerender } = render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    expect(screen.getByText("This move's gates are still being read. They show here once they're in.")).toBeTruthy();
    expect(screen.queryByText("Nothing is ready to move there now.")).toBeNull();

    // The server's nudge brings the reading, and the same sheet draws it.
    page.sheet = sheet();
    rerender(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    expect(screen.queryByText(/still being read/)).toBeNull();
    expect(screen.getByRole("region", { name: "Gates for prd" })).toBeTruthy();
  });

  it("reads as accessible to axe, open with its gates, waits and commits (Q8)", async () => {
    page.sheet = sheet();
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    expect(screen.getByText("infrastructure b58d676 to prd")).toBeTruthy();
    await expectAccessible(document.body, "MoveSheet");
  });

  it("reads the move it names and shows its gates, what waits on it and what it carries", () => {
    page.sheet = sheet();
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    expect(page.endpoint).toBe("/api/products/p1/releases/move?row=chain%3Ainfra&index=1&reading=say&unread=say");
    expect(screen.getByText("infrastructure b58d676 to prd")).toBeTruthy();

    const gates = within(screen.getByRole("region", { name: "Gates for prd" }));
    expect(gates.getByText(/1 of 3 met/)).toBeTruthy();
    expect(gates.getByText("soaked 17h of the policy's 24h: 7h to go")).toBeTruthy();
    // Override only on the line its delivery lets be overridden.
    expect(gates.getAllByRole("button", { name: /^Override/ }).map((b) => b.textContent)).toEqual(["Override soak on d1"]);
    expect(gates.getByRole("link", { name: "your approval" }).getAttribute("href")).toContain("questions");

    const waits = within(screen.getByRole("region", { name: "What it blocks" }));
    expect(waits.getByRole("link", { name: "FXC-9" }).getAttribute("href")).toBe("/todos/FXC-9");
    expect(waits.getByText(/Waits on prd carrying chain b58d676/)).toBeTruthy();
    expect(waits.getByText("till on the App Store")).toBeTruthy();

    const carries = within(screen.getByRole("region", { name: "What it contains" }));
    expect(carries.getByText("FXC-3: the logs bucket")).toBeTruthy();
    expect(carries.getAllByText("verified:do")).toHaveLength(2);
  });

  it("names the day of a commit seven days back with its date (AFK-4754)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const committed = new Date("2026-10-20T10:00:00.000Z");
      vi.setSystemTime(new Date(committed.getFullYear(), committed.getMonth(), committed.getDate() + 7, 12));
      page.sheet = sheet();
      render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
      const carries = within(screen.getByRole("region", { name: "What it contains" }));
      expect(carries.getByText(format(committed, "EEE d MMM"))).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so where nothing waits on it, and offers no Override without a delivery", () => {
    page.sheet = { ...sheet(), waiting: [], links: [], deliveryId: null };
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    expect(screen.getByText("This move blocks nothing.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Override/ })).toBeNull();
  });

  it("marks gates still being read under the list, in Releases' words, and names each mark (AFK-4290, AFK-4660)", () => {
    page.sheet = { ...sheet(), refreshing: { readAt: null } };
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    const gates = within(screen.getByRole("region", { name: "Gates for prd" }));
    expect(gates.getByText("reading gates…")).toBeTruthy();
    expect(gates.getByLabelText("Under way")).toBeTruthy();
    expect(gates.getByLabelText("Needs you")).toBeTruthy();
    cleanup();
    page.sheet = sheet();
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    expect(screen.queryByText("reading gates…")).toBeNull();
  });

  it("says its gates couldn't be read and when afk reads them again, over the delivery's record, never that they are being read (AFK-9207)", () => {
    page.sheet = { ...sheet(), gatesUnread: { retryAt: RETRY_AT } };
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    const gates = within(screen.getByRole("region", { name: "Gates for prd" }));
    expect(gates.getByRole("status").textContent).toBe(`The gates for prd couldn't be read. afk reads them again at ${aheadWords(RETRY_AT)}, and they show here once they're in.`);
    expect(gates.getByText(/As the delivery recorded them/)).toBeTruthy();
    expect(gates.queryByText("reading gates…")).toBeNull();
  });

  it("claims neither no gate nor none where no gate answers yet, unread or still being read (AFK-9207)", () => {
    for (const waiting of [{ gatesUnread: { retryAt: RETRY_AT } }, { refreshing: { readAt: null } }]) {
      page.sheet = { ...sheet(), gates: [], recordedAt: null, ...waiting };
      render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
      const gates = within(screen.getByRole("region", { name: "Gates for prd" }));
      expect(gates.queryByText("The step lists no gate.")).toBeNull();
      expect(gates.queryByText("none")).toBeNull();
      cleanup();
    }
    page.sheet = { ...sheet(), gates: [], recordedAt: null };
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    expect(screen.getByText("The step lists no gate.")).toBeTruthy();
    expect(screen.getByText("none")).toBeTruthy();
  });

  it("lists the place's rollbacks, who made each and why, and nothing where it had none (AFK-5511)", async () => {
    page.sheet = { ...sheet(), rollbacks: [ROLLED, { ...ROLLED, deliveryId: "d8", by: "the ops manager", state: "waits on the ops manager's call and your approval", why: null }] };
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    const list = within(screen.getByRole("region", { name: "Rollbacks of prd" }));
    expect(list.getAllByRole("listitem")).toHaveLength(2);
    expect(list.getAllByRole("listitem")[0].textContent).toContain("Back to e8d2c44 from a1b2c3d by afk: rolled back");
    expect(list.getByText(ROLLED.why)).toBeTruthy();
    await expectAccessible(document.body, "MoveSheet");
    cleanup();
    page.sheet = sheet();
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    expect(screen.queryByRole("region", { name: "Rollbacks of prd" })).toBeNull();
  });

  it("draws each moment its gates name in afk's forms in the reader's zone, never as UTC (AFK-12231)", () => {
    inReaderZone();
    const { past, ahead, pastUtc, aheadUtc } = gateMoments();
    const step = `passed stg, delivered there ${pastUtc}`;
    page.sheet = {
      ...sheet(),
      line: `afk refused it: the next opens ${aheadUtc}`,
      gates: [
        { key: "step", label: step, mark: "met", reading: step, lines: [], overridable: false, override: null },
        { key: "soak", label: "soak: 17h of 24h", mark: "under-way", reading: `soaked again on stg 17h of its floor 24h, from ${pastUtc}`, lines: [`set aside: ${pastUtc} to ${aheadUtc}, in its maintenance window Sun 12:00 4h`], overridable: true, override: null },
      ],
    };
    render(<MoveSheet productId="p1" open={{ row: "chain:infra", index: 1 }} onClose={() => {}} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "1 more" }));
    expect(screen.getByText(`passed stg, delivered there ${sinceWords(past)}`)).toBeTruthy();
    expect(screen.getByText(`soaked again on stg 17h of its floor 24h, from ${sinceWords(past)}`)).toBeTruthy();
    expect(screen.getByText(`afk refused it: the next opens ${aheadWords(ahead)}`)).toBeTruthy();
    expect(document.body.textContent).toContain(`set aside: ${momentNearWords(past)} to ${momentNearWords(ahead)}, in its`);
    expect(document.body.textContent).not.toMatch(/UTC/);
  });
});
