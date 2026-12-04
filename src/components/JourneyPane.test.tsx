// @vitest-environment jsdom
//
// AFK-1862. A changed journey's Inbox pane: its recording with peach ticks on
// the steps that changed, each step marked changed or added since it was
// accepted, the todos that changed it, Open journey, and Accept or Redirect at
// a step along the foot. It reads as accessible to axe (Q8).

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JourneyPagePayload } from "@/lib/domain/journeys";
import { expectAccessible } from "./test-a11y";
import { expectHere } from "./test-link-marks";

const page: JourneyPagePayload = {
  recordingsKept: 5,
  productName: "fixture",
  productSlug: "fixture",
  ref: "FIX-12",
  title: "Options changed from a phone",
  roles: ["Manager", "Server"],
  why: "Menus change mid-service.",
  standing: { kind: "waiting", at: new Date("2026-10-22T14:20:00.000").toISOString() },
  declared: null,
  changes: [],
  acceptances: [{ version: "a".repeat(40), recording: "r0", at: new Date("2026-10-14T08:00:00.000").toISOString(), by: "Avery Quinn" }],
  runs: [],
  retried: false,
  fix: null,
  steps: null,
  recording: {
    id: "r1",
    state: "recorded",
    reasons: ["FIX-14 landed"],
    sha: "1234567890abcdef",
    at: new Date("2026-10-22T14:20:00.000").toISOString(),
    durationMs: 41_000,
    steps: [
      { title: "Phone: the manager takes Oat off Milk", offsetMs: 0 },
      { title: "Phone: Milk takes more than one choice", offsetMs: 13_000 },
      { title: "Till: Sam rings Oat and Extra hot together", offsetMs: 17_000 },
    ],
    failedStep: null,
    error: null,
    clip: "/api/products/p1/journeys/FIX-12/recordings/r1",
    terminal: null,
    http: null,
  },
  pending: null,
  review: {
    recording: "r1",
    marks: [null, "changed", "added"],
    accepted: { at: new Date("2026-10-14T08:00:00.000").toISOString(), by: "Avery Quinn" },
    since: [{ ref: "FIX-14", title: "A set can take more than one choice", closedAt: new Date("2026-10-22T11:48:00.000").toISOString(), inFlight: false }],
    answered: null,
    redirectTo: "product_manager",
  },
  redirects: [],
      replays: [],
      replayFailed: null,
};

let shown: JourneyPagePayload = page;
let compact = false;
const sent: { url: string; body: unknown }[] = [];
const UNREACHED = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
let answer: { ok: boolean; status: number; data: object; line?: string } = { ok: true, status: 200, data: {} };

const read: string[] = [];
/** Where set, the pane's own read waits on it, so a test reads the press while the read is out (AFK-11892). */
let reread: Promise<void> | null = null;

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => {
    read.push(url);
    return { data: shown, missing: false, refresh: () => reread ?? Promise.resolve() };
  },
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
    return answer;
  },
}));

afterEach(() => {
  cleanup();
  shown = page;
  compact = false;
  sent.length = 0;
  read.length = 0;
  reread = null;
  answer = { ok: true, status: 200, data: {} };
});

const { JourneyPane } = await import("./JourneyPane");
const { RefPrefixProvider } = await import("./RefPrefixProvider");
const item = { product: { id: "p1", name: "fixture" }, journey: { id: "j1", ref: "FIX-12", recording: "r1", durationMs: 41_000 } };

describe("a changed journey's pane", () => {
  it("marks the steps that changed, lists what changed it, and opens the journey", async () => {
    const { container } = render(<JourneyPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByText(/you accepted it on 14 Oct/)).toBeTruthy();
    expect(screen.getByText("Changed since you accepted")).toBeTruthy();
    expect(screen.getByText("Added since you accepted")).toBeTruthy();
    expect(screen.getByText("A set can take more than one choice")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open journey/ }).getAttribute("href")).toBe("/p/fixture/journeys/FIX-12");
    expectHere(screen.getByRole("link", { name: /Open journey/ }));
    // Peach ticks on the changed steps only.
    expect(container.querySelectorAll(".bg-warning").length).toBe(2);
    expect(screen.getByText("Accept records 1234567 as the version you saw.")).toBeTruthy();
    await expectAccessible(document.body, "JourneyPane");
  });

  it("says why a recording's clip is gone: afk keeps the newest the installation sets, and every accepted one (AFK-8998)", () => {
    shown = { ...page, recordingsKept: 3, recording: { ...page.recording!, clip: null } };
    render(<JourneyPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByText("afk keeps the clips of a journey's newest 3 recordings and of every accepted one, so this older recording's clip has been deleted.")).toBeTruthy();
  });

  it("says what changed it where no todo naming it landed since", () => {
    shown = { ...page, review: { ...page.review!, accepted: null, since: [] } };
    render(<JourneyPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByText("What changed it")).toBeTruthy();
    expect(screen.getByText("Recorded after FIX-14 landed")).toBeTruthy();
  });

  it("heads a first recording as one, lists no todos under it, and marks no step changed (AFK-3732)", () => {
    shown = {
      ...page,
      acceptances: [],
      recording: { ...page.recording!, reasons: ["it has never been recorded"] },
      review: { ...page.review!, marks: [null, null, null], accepted: null },
    };
    const { container } = render(<JourneyPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByText("First recording")).toBeTruthy();
    expect(screen.getByText("There's no recording before it, so no step is marked changed.")).toBeTruthy();
    expect(screen.queryByText("What changed it")).toBeNull();
    expect(screen.queryByText("A set can take more than one choice")).toBeNull();
    expect(container.textContent).not.toContain("never been recorded");
  });

  it("accepts the recording it shows", async () => {
    let acted = false;
    render(<JourneyPane item={item} readOnly={false} onActed={() => (acted = true)} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await vi.waitFor(() => expect(acted).toBe(true));
    expect(sent).toEqual([{ url: "/api/products/p1/journeys/FIX-12/accept", body: { recording: "r1" } }]);
  });

  // AFK-11892: Sending… stands past Accept's answer until the journey is read back.
  it("holds Sending… on Accept until the journey's read after it lands (AFK-11892)", async () => {
    let land = () => {};
    reread = new Promise((resolve) => (land = resolve));
    let acted = false;
    render(<JourneyPane item={item} readOnly={false} onActed={() => (acted = true)} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await vi.waitFor(() => expect(sent.length).toBe(1));
    await act(async () => {});
    const press = screen.getByRole("button", { name: "Sending…" }) as HTMLButtonElement;
    expect({ disabled: press.disabled, acted }).toEqual({ disabled: true, acted: false });
    await act(async () => land());
    await vi.waitFor(() => expect(acted).toBe(true));
    expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
  });

  it("reads a refused Accept in the pane above its foot as an alert, never the browser's, and stays (AFK-11246)", async () => {
    answer = UNREACHED;
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    let acted = false;
    const { container } = render(<JourneyPane item={item} readOnly={false} onActed={() => (acted = true)} />);
    const press = screen.getByRole("button", { name: "Accept" });
    fireEvent.click(press);
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      inPane: container.contains(line),
      aboveAccept: !!(line.compareDocumentPosition(press) & Node.DOCUMENT_POSITION_FOLLOWING),
      acted,
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "afk couldn't be reached.", inPane: true, aboveAccept: true, acted: false, alerted: 0 });
    alerted.mockRestore();
  });

  it("redirects at the step whose Redirect here was pressed, to the product manager", async () => {
    render(<JourneyPane item={item} readOnly={false} onActed={() => {}} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Redirect here" })[2]);
    await screen.findByRole("dialog");
    expect(screen.getByRole("combobox", { name: "Which step" }).textContent).toContain("At step 3");
    fireEvent.change(screen.getByRole("textbox", { name: "What should change" }), { target: { value: "No ice on the ticket too" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to the product manager" }));
    await vi.waitFor(() => expect(sent).toEqual([{ url: "/api/products/p1/journeys/FIX-12/redirect", body: { recording: "r1", step: 3, words: "No ice on the ticket too" } }]));
  });

  it("starts an exploration where the product manager is off", async () => {
    shown = { ...page, review: { ...page.review!, redirectTo: "exploration" } };
    render(<JourneyPane item={item} readOnly={false} onActed={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Redirect…/ }));
    await screen.findByRole("dialog");
    expect(screen.getByRole("button", { name: "Start an exploration" })).toBeTruthy();
  });

  it("on a phone, puts Open journey under the title and Redirect and Accept along the foot at 44pt", () => {
    compact = true;
    render(<JourneyPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByRole("link", { name: /Open journey/ }).className).toContain("min-h-11");
    const foot = [screen.getByRole("button", { name: /Redirect…/ }), screen.getByRole("button", { name: "Accept" })];
    for (const b of foot) expect(b.className).toContain("min-h-11");
    expect(screen.queryByRole("button", { name: "Redirect here" })).toBeNull();
  });

  it("offers no press once settled", () => {
    render(<JourneyPane item={item} readOnly onActed={() => {}} />);
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Redirect/ })).toBeNull();
  });

  it("plays a todo's recording before it lands by its id, names the todo, and sends a Redirect to its Do (AFK-5505)", async () => {
    shown = { ...page, todo: { ref: "FIX-20", title: "Pay by card" }, review: { ...page.review!, redirectTo: "do" } };
    render(
      <RefPrefixProvider seed={["FIX"]}>
        <JourneyPane item={{ ...item, journey: { ...item.journey, todoRef: "FIX-20" } }} readOnly={false} onActed={() => {}} />
      </RefPrefixProvider>,
    );
    expect(read).toContain("/api/products/p1/journeys/FIX-12?recording=r1");
    // The todo's ref is the prose pill in its sentence (AFK-3575).
    const pill = document.querySelector("a.ref-pill")!;
    expect(pill.getAttribute("href")).toBe("/todos/FIX-20");
    expect(pill.parentElement!.textContent).toBe("Recorded for FIX-20 before it lands: Pay by card");
    fireEvent.click(screen.getByRole("button", { name: /Redirect…/ }));
    await screen.findByRole("dialog");
    expect(screen.getByRole("button", { name: "Send to the Do" })).toBeTruthy();
    await expectAccessible(document.body, "JourneyPane");
  });
});
