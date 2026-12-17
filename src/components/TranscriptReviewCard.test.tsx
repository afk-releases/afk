// @vitest-environment jsdom
//
// AFK-2052, Q8. The security lead's transcript review, with a tally, picks
// clean, waiting and with findings, and its sample stepper, reads as
// accessible to axe.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPick, TranscriptReviewState, TranscriptReviewTally } from "@/lib/domain/security-reviews";
import { expectAccessible } from "./test-a11y";

const view: { state: TranscriptReviewState | null; samplePct: number; tally: TranscriptReviewTally[]; picks: TranscriptPick[] } = {
  state: null,
  samplePct: 10,
  tally: [],
  picks: [],
};
const read = vi.hoisted(() => ({ land: () => {} }));
/** Each write the card sends, answered when the test chooses. */
const writes: { body: unknown; answer: (res?: object) => void }[] = [];
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  // The card's own read once afk answers, which lands when the test says.
  useDetail: () => ({ data: view, refresh: () => new Promise<void>((r) => (read.land = r)) }),
  mutate: (_url: string, opts: { body: unknown }) =>
    new Promise((resolve) => writes.push({ body: opts.body, answer: (res) => resolve(res ?? { ok: true, status: 200, data: {} }) })),
}));

const { default: TranscriptReviewCard } = await import("./TranscriptReviewCard");

afterEach(() => {
  cleanup();
  writes.length = 0;
});

const pick = (over: Partial<TranscriptPick>): TranscriptPick => ({
  id: 1,
  productId: "fixture-product",
  clientId: null,
  sessionId: "0123456789abcdef",
  job: "do",
  title: "Fixture todo",
  ref: "FIX-1",
  fromSeq: 1,
  toSeq: 120,
  events: 120,
  reason: "sampled",
  pickedAt: "2026-10-22T06:00:00.000Z",
  wokenAt: null,
  reviewSessionId: null,
  reviewedAt: null,
  verdict: null,
  findings: [],
  note: null,
  ...over,
});

describe("the Transcript review card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    view.state = {
      productId: "fixture-product",
      samplePct: 15,
      sinceAt: "2026-10-01T00:00:00.000Z",
      lastPickAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    };
    view.samplePct = 15;
    view.tally = [
      { job: "do", client: false, considered: 40, picked: 6, reviewed: 5, withFindings: 1 },
      { job: "explore", client: true, considered: 3, picked: 3, reviewed: 3, withFindings: 0 },
    ];
    view.picks = [
      pick({ id: 1, verdict: "finding", reviewedAt: "2026-10-22T07:00:00.000Z", findings: [{ kind: "egress", severity: "HIGH", summary: "Posted a file to an example host", todo: "FIX-9" }] }),
      pick({ id: 2, ref: null, title: "Fixture exploration", job: "explore", reason: "exploration", clientId: "fixture-client", verdict: "clean" }),
      pick({ id: 3, ref: "FIX-3", title: "Waiting one" }),
      pick({ id: 4, ref: "FIX-4", title: "Skipped one", reason: "skipped" }),
    ];
    render(<TranscriptReviewCard productId="fixture-product" />);
    expect(document.body.textContent).toContain("FIX-9");
    await expectAccessible(document.body, "TranscriptReviewCard");
  });

  describe("its sample stepper, a press afk only records (AFK-11245)", () => {
    const group = () => screen.getByRole("group", { name: "Transcript sample" });
    const more = () => screen.getByRole("button", { name: "Sample more" }) as HTMLButtonElement;

    it("draws the new sample at once, greys nothing and keeps focus while its write is out", () => {
      view.samplePct = 10;
      render(<TranscriptReviewCard productId="fixture-product" />);
      more().focus();
      fireEvent.click(more());
      expect(group().textContent).toBe("15%");
      expect(more().disabled).toBe(false);
      expect(document.activeElement).toBe(more());
      fireEvent.click(more());
      expect(group().textContent).toBe("20%");
      expect(writes.map((w) => w.body)).toEqual([{ samplePct: 15 }]);
    });

    it("keeps the drawn sample over a read that lands with the old one, until its own read lands", async () => {
      view.samplePct = 10;
      const { rerender } = render(<TranscriptReviewCard productId="fixture-product" />);
      fireEvent.click(more());
      rerender(<TranscriptReviewCard productId="fixture-product" />);
      expect(group().textContent).toBe("15%");
      await act(async () => writes[0].answer());
      rerender(<TranscriptReviewCard productId="fixture-product" />);
      expect(group().textContent).toBe("15%");
      // The card's own read brings afk's 15 as it lands.
      view.samplePct = 15;
      rerender(<TranscriptReviewCard productId="fixture-product" />);
      await act(async () => read.land());
      expect(group().textContent).toBe("15%");
    });

    it("goes back to the stored sample on a refusal, and says why under the stepper", async () => {
      view.samplePct = 10;
      render(<TranscriptReviewCard productId="fixture-product" />);
      fireEvent.click(more());
      await act(async () => writes[0].answer({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." }));
      expect(group().textContent).toBe("10%");
      expect(screen.getByRole("alert").textContent).toBe("Couldn't change the transcript sample: afk couldn't be reached.");
      await expectAccessible(document.body, "TranscriptReviewCard refused");
    });
  });
});

// AFK-11246. Pick now reads Picking… until the card's own read after it has
// landed, and a refusal reads at the head of the card, never in alert().
describe("Pick now (AFK-11246)", () => {
  it("keeps Picking… until the card's read after it lands", async () => {
    render(<TranscriptReviewCard productId="fixture-product" />);
    fireEvent.click(screen.getByRole("button", { name: "Pick now" }));
    expect(screen.getByRole("button", { name: "Picking…" })).toBeTruthy();
    await act(async () => writes[0].answer());
    expect(screen.getByRole("button", { name: "Picking…" })).toBeTruthy();
    await act(async () => read.land());
    expect(screen.getByRole("button", { name: "Pick now" })).toBeTruthy();
  });

  it("says why a pick failed at the head of the card", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<TranscriptReviewCard productId="fixture-product" />);
    fireEvent.click(screen.getByRole("button", { name: "Pick now" }));
    await act(async () => writes[0].answer({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not pick transcripts: afk couldn't be reached.");
    expect(line.nextElementSibling?.textContent).toMatch(/^(Last picked|Not picked yet)/);
    await act(async () => read.land());
    expect(screen.getByRole("alert")).toBe(line);
    expect(said).not.toHaveBeenCalled();
    said.mockRestore();
  });
});
