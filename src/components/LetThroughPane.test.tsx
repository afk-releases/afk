// @vitest-environment jsdom
//
// AFK-5870. A failure to let through, in the Inbox: what failed and where,
// the run's last lines, the Do's words, and Let through… or Redirect…, each
// with words. It reads as accessible to axe.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LetThroughPanePayload } from "@/lib/domain/journeys";
import { expectAccessible } from "./test-a11y";

const error = [
  "its recording didn't come back from where it ran (it passed):",
  "  1 passed (4.8m)",
  "[afk] its recording came back from the cell: 1 file(s), 0 KiB",
  "[afk] the clip couldn't be composed in the cell: ffprobe could not read /afk-record/w0.webm",
].join("\n");

const page: LetThroughPanePayload = {
  id: "l1",
  kind: "journey",
  productName: "fixture",
  todo: { ref: "FIX-31", title: "Pay by card" },
  journey: { ref: "FIX-7", title: "A guest pays", href: "/p/fixture/journeys/FIX-7" },
  line: null,
  gatesAccepted: true,
  sha: "4c1e7a2890abcdef",
  failedStep: null,
  cause: "the clip couldn't be composed in the cell: ffprobe could not read /afk-record/w0.webm",
  error,
  endedAt: "2026-11-08T21:02:00.000Z",
  askedWords: "The test passed; only composing failed, as FIX-40 says.",
  askedAt: "2026-11-08T21:09:00.000Z",
  answered: null,
  recordedAgainAt: null,
  open: true,
};

let shown: LetThroughPanePayload = page;
let compact = false;
const sent: { url: string; body: unknown }[] = [];

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: shown, missing: false, refresh: () => Promise.resolve() }),
  useCompactViewport: () => compact,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/inbox",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "p-avery", name: "Avery Quinn" }) }));
vi.mock("./useWrite", () => ({
  useWrite: (_method: string, url: string) => async (opts: { body?: unknown } = {}) => {
    sent.push({ url, body: opts.body });
    return { ok: true, status: 200, data: {} };
  },
}));

afterEach(() => {
  cleanup();
  shown = page;
  compact = false;
  sent.length = 0;
});

const { LetThroughPane, failedWhere } = await import("./LetThroughPane");
const { RefPrefixProvider } = await import("./RefPrefixProvider");
const item = { product: { id: "p1", name: "fixture" }, letThrough: { id: "l1", kind: "journey" as const, todoRef: "FIX-31" }, settled: null };

describe("a failure to let through", () => {
  it("shows what failed, where, the run's last lines and the Do's words", async () => {
    render(
      <RefPrefixProvider seed={["FIX"]}>
        <LetThroughPane item={item} readOnly={false} onActed={() => {}} />
      </RefPrefixProvider>,
    );
    expect(screen.getByText("The clip couldn't be composed in the cell: ffprobe could not read /afk-record/w0.webm")).toBeTruthy();
    expect(screen.getByText("After the test passed")).toBeTruthy();
    expect(document.querySelector("pre")!.textContent).toBe(error);
    expect(screen.getByText(/Why the Do on FIX-31 asks/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open journey/ }).getAttribute("href")).toBe("/p/fixture/journeys/FIX-7");
    expect(screen.getByText("Letting it through records your name and reason on the landing of FIX-31.")).toBeTruthy();
    // The todo's ref is the prose pill in its sentence (AFK-3575).
    const pill = document.querySelector("a.ref-pill")!;
    expect(pill.getAttribute("href")).toBe("/todos/FIX-31");
    expect(pill.parentElement!.textContent).toBe("Recorded for FIX-31 before it lands: Pay by card");
    await expectAccessible(document.body, "LetThroughPane");
  });

  it("says where in the run it failed", () => {
    expect(failedWhere("2. Pay by card", null)).toBe("At step 2, Pay by card");
    expect(failedWhere(null, "its slow run never ran (it timed out):\n…")).toBe("The run timed out");
    expect(failedWhere(null, "afk couldn't clone app to record it")).toBe("Before its first step");
  });

  it("lets it through with a reason, saying what production still needs where a chain gates on it", async () => {
    let acted = false;
    render(<LetThroughPane item={item} readOnly={false} onActed={() => (acted = true)} />);
    fireEvent.click(screen.getByRole("button", { name: /Let through…/ }));
    await screen.findByRole("dialog");
    expect(screen.getByText(/Before production, a recording of the journey that passes still needs an Accept/)).toBeTruthy();
    const send = screen.getByRole("button", { name: "Let through" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Why it can land" }), { target: { value: "FIX-40 is the recorder's" } });
    fireEvent.click(send);
    await vi.waitFor(() => expect(acted).toBe(true));
    expect(sent).toEqual([{ url: "/api/products/p1/let-throughs/l1", body: { answer: "let_through", words: "FIX-40 is the recorder's" } }]);
    await expectAccessible(document.body, "LetThroughPane sheet open");
  });

  it("redirects to the Do with words, and drops the production sentence for a still", async () => {
    shown = { ...page, kind: "still", journey: null, line: "the order form, empty", gatesAccepted: true };
    render(<LetThroughPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByText("the order form, empty")).toBeTruthy();
    expect(screen.getByText((_, el) => el?.tagName === "P" && /^failed .* at 4c1e7a2, before FIX-31 lands$/.test(el.textContent ?? ""))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Let through…/ }));
    await screen.findByRole("dialog");
    expect(screen.queryByText(/Before production/)).toBeNull();
    cleanup();
    render(<LetThroughPane item={item} readOnly={false} onActed={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Redirect…/ }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: "What should change" }), { target: { value: "The branch broke it" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to the Do" }));
    await vi.waitFor(() => expect(sent).toEqual([{ url: "/api/products/p1/let-throughs/l1", body: { answer: "sent_back", words: "The branch broke it" } }]));
  });

  it("on a phone, puts Redirect… then Let through… along the foot at 44pt", () => {
    compact = true;
    render(<LetThroughPane item={item} readOnly={false} onActed={() => {}} />);
    const [first, second] = [screen.getByRole("button", { name: /Redirect…/ }), screen.getByRole("button", { name: /Let through…/ })];
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const b of [first, second]) expect(b.className).toContain("min-h-11");
  });

  it("offers no press once settled, and ends with its History line, one full stop", () => {
    shown = { ...page, open: false, answered: { how: "let_through", at: "2026-11-08T21:14:00.000Z", by: "Avery Quinn", words: "The recorder's." } };
    const settled = { how: "Let through", by: { id: "p-avery", name: "Avery Quinn" }, at: "2026-11-08T21:14:00.000Z", then: ", as recorded at 4c1e7a2: The recorder's." };
    render(<LetThroughPane item={{ ...item, settled }} readOnly onActed={() => {}} />);
    expect(screen.queryByRole("button", { name: /Let through…/ })).toBeNull();
    expect(screen.getByText((_, el) => el?.tagName === "P" && /^Let through by you at \d\d:\d\d, as recorded at 4c1e7a2: The recorder's\.$/.test(el.textContent ?? ""))).toBeTruthy();
  });
});
