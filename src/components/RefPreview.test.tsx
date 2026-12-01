// @vitest-environment jsdom
//
// The card exists to save a navigation, so the things worth guarding are
// that it costs none at a desk and answers the question. Without hover there
// is no other way in, so a tap must open the sheet rather than navigate — a
// tap that went straight to the page would make the card unreachable on a
// phone, and the failure would be invisible on a desktop.
//
// The rest is what the face says (AFK-3455, from AFK-3411's hover board):
// one face in four lines for every kind of ref — the band, the title, where
// it stands, and a line that depends on the kind — in the board's own marks.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EpicPreview, ExplorationPreview, TodoPreview } from "@/lib/domain/journeys";
import type { RefPreview as Preview } from "@/lib/domain/references";
import type { TodoEpic, TodoNeeds } from "@/lib/domain/todos";
import type { MilestoneLine } from "@/lib/milestones";
import { ALL, type Scope } from "@/lib/scope";
import RefPreview from "./RefPreview";
import { expectAccessible } from "./test-a11y";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";

vi.mock("./ScopeProvider", () => ({
  useScope: () => ({ scope: pageScope, products: null, choose: () => {} }),
}));

/** The page's scope, which decides whether the board is named. */
let pageScope: Scope = ALL;

/** How the preview's read fails, where it does (AFK-8509). */
let failure: (() => Promise<Response>) | null = null;
/** What the preview endpoint answers with; null is the ref naming nothing. */
let answer: Preview | null = null;
/** What the needs read answers for a trust todo; null fails it. */
let needs: TodoNeeds | null = null;
/** What the Plan strip's read answers for a milestone; null fails it. */
let strip: { milestones: Partial<MilestoneLine>[] } | null = null;
/** Whether the device has hover: false is a phone's, which opens the sheet. */
let hover = false;

function exploration(over: Partial<ExplorationPreview> = {}): ExplorationPreview {
  return {
    names: "exploration",
    ref: "AFK-104",
    title: "Explorations as containers",
    where: { altitude: "product", id: "p1", name: "afk" },
    pass: null,
    role: null,
    status: "running",
    rest: null,
    asks: 0,
    epics: 1,
    filed: 3,
    ...over,
  };
}

function preview(over: Partial<TodoPreview> = {}): TodoPreview {
  return {
    names: "todo",
    ref: "AFK-104",
    title: "A norm beside the cap",
    state: "open",
    outcome: null,
    kind: "debt",
    hold: null,
    productId: "p1",
    productName: "afk",
    session: null,
    epic: null,
    place: { on: "backlog" },
    ...over,
  };
}

function epic(over: Partial<EpicPreview> = {}): EpicPreview {
  return {
    names: "epic",
    ref: "AFK-104",
    title: "Containers for epics",
    label: "Containers",
    colour: "blue",
    productId: "p1",
    productName: "afk",
    progress: { members: 5, open: 4, done: 1, inFlight: 1 },
    drawnBy: 2,
    ...over,
  };
}

const IN_EPIC: TodoEpic = {
  ref: "AFK-184",
  title: "Exploration pills on todo rows",
  productId: "p1",
  label: "Pills",
  colour: "blue",
  href: "/products/p1?tab=todos&epic=AFK-184",
  members: 3,
  done: 1,
  acceptance: null,
};

beforeEach(() => {
  pageScope = ALL;
  answer = preview();
  needs = null;
  strip = null;
  hover = false;
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({ matches: query === "(hover: none)" && !hover })),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/needs")) return { ok: needs !== null, json: async () => ({ needs }) };
      if (url.endsWith("/plan?milestones")) return { ok: strip !== null, json: async () => strip };
      if (failure) return failure();
      return { ok: answer !== null, status: answer === null ? 404 : 200, json: async () => answer };
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  failure = null;
});

function mount() {
  return render(
    <RefPreview href="/todos/AFK-104" todoRef="AFK-104">
      AFK-104
    </RefPreview>,
  );
}

/** The ref as it sits in the prose — the trigger, not the face's own copy. */
const trigger = () => screen.getAllByText("AFK-104")[0];

/** A tap, on a device with no hover: it opens the sheet. */
async function tap() {
  fireEvent.click(trigger(), { cancelable: true, bubbles: true });
  return await screen.findByRole("dialog");
}

/** What the open sheet holds once the preview has answered. */
async function sheetOf(text: string | RegExp) {
  const sheet = await tap();
  await within(sheet).findByText(text);
  return sheet;
}

/** The band: line one, holding the face's own copy of the ref. */
const bandOf = (face: HTMLElement) => within(face).getAllByText("AFK-104").at(-1)!.parentElement!;

describe("RefPreview at a desk", () => {
  beforeEach(() => {
    hover = true;
  });

  it("lets a click straight through to the ref's page", () => {
    mount();
    // fireEvent returns true when nothing called preventDefault: the trip.
    expect(fireEvent.click(trigger(), { cancelable: true, bubbles: true })).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the card on a hover, as one link to the page", async () => {
    mount();
    fireEvent.pointerEnter(trigger(), { pointerType: "mouse" });
    fireEvent.mouseEnter(trigger());
    const title = await screen.findByText("A norm beside the cap", undefined, { timeout: 2000 });
    expect(title.closest("a")?.getAttribute("href")).toBe("/todos/AFK-104");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/^Open AFK-104/)).toBeNull();
    await expectAccessible(document.body, "RefPreview desk");
  });
});

describe("RefPreview on a device with no hover", () => {
  it("opens the sheet on a tap instead of navigating", async () => {
    mount();
    const press = fireEvent.click(trigger(), { cancelable: true, bubbles: true });
    expect(press).toBe(false);
    const sheet = await screen.findByRole("dialog");
    await within(sheet).findByText("A norm beside the cap");
  });

  it("carries a link to the ref's page that closes the sheet", async () => {
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    const open = within(sheet).getByRole("link", { name: "Open AFK-104" });
    expect(open.getAttribute("href")).toBe("/todos/AFK-104");
    expect(open.className).toContain("min-h-12");
    fireEvent.click(open);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closes when dragged down from its top, and stays when barely moved", async () => {
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    const grip = sheet.firstElementChild as HTMLElement;
    fireEvent.pointerDown(grip, { clientY: 100 });
    fireEvent.pointerMove(grip, { clientY: 120 });
    fireEvent.pointerUp(grip, { clientY: 120 });
    expect(screen.queryByRole("dialog")).not.toBeNull();
    fireEvent.pointerDown(grip, { clientY: 100 });
    fireEvent.pointerMove(grip, { clientY: 200 });
    fireEvent.pointerUp(grip, { clientY: 200 });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("reads as accessible to axe, open (Q8)", async () => {
    answer = preview({ epic: IN_EPIC, session: { status: "running", mode: "do", rest: null, asks: 0 }, place: { on: "activity", column: "building", word: null } });
    mount();
    await sheetOf("A norm beside the cap");
    await expectAccessible(document.body, "RefPreview sheet");
  });

  it("asks the server once per open, and never polls", async () => {
    vi.useFakeTimers();
    try {
      mount();
      fireEvent.click(trigger(), { cancelable: true, bubbles: true });
      await vi.advanceTimersByTimeAsync(30_000);
      expect((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* Every face, drawn in the sheet, which carries the card's face at the
   phone's sizes, each with axe (AFK-3455's first done-when). */
describe("one face for every kind", () => {
  it("draws a todo: the band, the title, its place, and its epic's pill, inert, beside a grey glyph", async () => {
    answer = preview({ epic: IN_EPIC, place: { on: "activity", column: "building", word: null }, session: { status: "running", mode: "do", rest: null, asks: 0 } });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    const band = bandOf(sheet);
    expect(band.firstElementChild!.getAttribute("aria-label")).toBe("Debt");
    expect(within(band).getByText("· Debt")).toBeTruthy();
    expect(within(sheet).getByText("Building")).toBeTruthy();
    const pill = within(sheet).getByText("Pills");
    expect(pill.tagName).toBe("SPAN");
    expect(pill.className).toContain("bg-pill-blue");
    const glyph = band.firstElementChild!.querySelector("svg")!.getAttribute("class");
    expect(glyph).toContain("text-muted-foreground");
    // A live session is the face's ground, not a word.
    expect(sheet.className).toContain("bg-primary-wash");
    await expectAccessible(document.body, "RefPreview todo");
  });

  it("keeps the kind's hue in no epic, and draws no fourth line", async () => {
    answer = preview({ kind: "defect" });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    const lead = bandOf(sheet).firstElementChild!;
    expect(lead.getAttribute("aria-label")).toBe("Defect");
    expect(lead.querySelector("svg")!.getAttribute("class")).toContain("text-kind-defect");
    expect(sheet.querySelector("[class*='bg-pill-']")).toBeNull();
  });

  it("says an ask once: Ask in the band, and where it is on the badge", async () => {
    answer = preview({ hold: "ask", kind: "proof", place: { on: "ask" } });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    expect(within(bandOf(sheet)).getByText("· Ask")).toBeTruthy();
    expect(within(sheet).getByText("In your Inbox")).toBeTruthy();
    expect(within(sheet).queryByText("Ask")).toBeNull();
    expect(bandOf(sheet).firstElementChild!.querySelector("svg")!.getAttribute("class")).toContain("text-kind-proof");
    await expectAccessible(document.body, "RefPreview ask");
  });

  it("says a click op is a Click op in the band, wearing its own mark (AFK-10492)", async () => {
    answer = preview({ hold: "ask", clickOp: true, place: { on: "ask" } });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    expect(within(bandOf(sheet)).getByText("· Click op")).toBeTruthy();
    expect(within(bandOf(sheet)).queryByText("· Ask")).toBeNull();
    const lead = bandOf(sheet).firstElementChild!;
    expect(lead.getAttribute("aria-label")).toBe("Click op");
    expect(lead.querySelector("svg")!.getAttribute("class")).toContain("lucide-mouse-pointer-click");
  });

  it("says a sent-back ask is Sent back", async () => {
    answer = preview({ hold: "ask", place: { on: "ask", sentBack: true } });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    expect(within(sheet).getByText("Sent back")).toBeTruthy();
    expect(within(sheet).queryByText("In your Inbox")).toBeNull();
  });

  it("draws a trust todo: its document's amendment once, In your Inbox, and what it unblocks", async () => {
    answer = preview({ hold: "trust", amends: "security_lead", place: { on: "trust", amends: "security_lead" } });
    needs = {
      needs: [],
      neededBy: [
        { ref: "AFK-418", id: "t418", title: "Deliver to the rehearsal hub", state: "open", outcome: null, productId: "p1", productName: "afk" },
        { ref: "AFK-419", id: "t419", title: "Done already", state: "closed", outcome: "done", productId: "p1", productName: "afk" },
        { ref: "", id: "x", title: "", state: "open", outcome: null, productId: "", productName: "", hidden: true },
      ],
    };
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    // The band names the document it amends, as the Inbox's subject does (AFK-11181).
    expect(within(bandOf(sheet)).getByText("· Security standard amendment")).toBeTruthy();
    const badge = within(sheet).getByText("In your Inbox");
    expect(badge.getAttribute("title")).toBe("A Security standard amendment for you to accept — no Do picks it up");
    expect(within(sheet).queryByText("Trust")).toBeNull();
    await within(sheet).findByText("Unblocks");
    expect(within(sheet).getByText("AFK-418")).toBeTruthy();
    expect(within(sheet).queryByText("AFK-419")).toBeNull();
    await expectAccessible(document.body, "RefPreview trust");
  });

  /* AFK-11833. Its badge names the Working agreement where the band does. */
  it("names a Working agreement amendment on an unmanaged product's trust todo, band and badge alike", async () => {
    answer = preview({ hold: "trust", amends: "ops_manager", agreement: true, place: { on: "trust", amends: "ops_manager", agreement: true } });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    expect(within(bandOf(sheet)).getByText("· Working agreement amendment")).toBeTruthy();
    expect(within(sheet).getByText("In your Inbox").getAttribute("title")).toBe("A Working agreement amendment for you to accept — no Do picks it up");
  });

  it("leaves a trust todo's fourth line out where its needs read fails", async () => {
    answer = preview({ hold: "trust", place: { on: "trust" } });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    await waitFor(() => expect((fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.some(([u]) => String(u).endsWith("/needs"))).toBe(true));
    expect(within(sheet).queryByText("Unblocks")).toBeNull();
  });

  it("draws a milestone: its Flag, and what is left, its place on Plan and its date", async () => {
    answer = preview({ milestone: true, kind: null, place: { on: "waiting", why: "needs" }, planPlace: 1 });
    strip = { milestones: [{ ref: "AFK-104", left: 3, date: { kind: "none", why: null } }] };
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    expect(within(bandOf(sheet)).getByText("· Milestone")).toBeTruthy();
    expect(within(sheet).getByText("Waiting")).toBeTruthy();
    await within(sheet).findByText("3 left · first on Plan · No date yet");
    await expectAccessible(document.body, "RefPreview milestone");
  });

  it("leaves an unplaced milestone's place out", async () => {
    answer = preview({ milestone: true, place: { on: "backlog" }, planPlace: null });
    strip = { milestones: [{ ref: "AFK-104", left: 12, date: { kind: "none", why: null } }] };
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    await within(sheet).findByText("12 left · No date yet");
  });

  it("draws an epic: its tile, its progress, its pill and the one session that drew it", async () => {
    answer = epic({
      drawnBy: 1,
      drawer: { ref: "AFK-2852", sessionId: "s1", title: "Watched", href: "/explorations/s1", scope: { kind: "product", id: "p1" } },
    });
    mount();
    const sheet = await sheetOf("Containers for epics");
    const tile = bandOf(sheet).firstElementChild!;
    expect(tile.getAttribute("aria-label")).toBe("Epic");
    expect(tile.className).toContain("bg-pill-blue");
    expect(within(sheet).getByText("1 of 5 done")).toBeTruthy();
    expect(within(sheet).getByText("1 in flight").className).toContain("text-primary");
    expect(within(sheet).getByText("Containers").className).toContain("bg-pill-blue");
    expect(within(sheet).getByText(/drawn by/).textContent).toContain("AFK-2852");
    await expectAccessible(document.body, "RefPreview epic");
  });

  it("counts an epic's drawers where several drew it", async () => {
    answer = epic();
    mount();
    const sheet = await sheetOf("Containers for epics");
    expect(within(sheet).getByText("drawn by 2 sessions")).toBeTruthy();
  });

  it("draws an exploration: its word, and what it filed", async () => {
    answer = exploration({ status: "idle" });
    mount();
    const sheet = await sheetOf("Explorations as containers");
    expect(within(bandOf(sheet)).getByText("· Exploration")).toBeTruthy();
    expect(within(sheet).getByText("needs you")).toBeTruthy();
    expect(within(sheet).getByText("↳ 1 epic · 3 todos filed")).toBeTruthy();
    expect(sheet.querySelector("[class*='bg-pill-']")).toBeNull();
    await expectAccessible(document.body, "RefPreview exploration");
  });

  it("draws a pass: UX pass in the band, said once", async () => {
    answer = exploration({ pass: "ux", status: "ended", epics: 0, filed: 6, title: "UX pass · 23 Oct 2026" });
    mount();
    const sheet = await sheetOf("UX pass · 23 Oct 2026");
    expect(within(bandOf(sheet)).getByText("· UX pass")).toBeTruthy();
    expect(bandOf(sheet).firstElementChild!.getAttribute("aria-label")).toBe("UX pass");
    expect(within(sheet).getByText("ended")).toBeTruthy();
    expect(within(sheet).getByText("↳ 6 todos filed")).toBeTruthy();
    await expectAccessible(document.body, "RefPreview pass");
  });

  it("draws a manager's session by its role, never Exploration", async () => {
    answer = exploration({
      title: "Route · 28 Oct 2026",
      role: "tech_lead",
      status: "idle",
      rest: { state: "finished", line: "done", read: true },
      epics: 0,
      filed: 1,
    });
    mount();
    const sheet = await sheetOf("Route · 28 Oct 2026");
    expect(within(bandOf(sheet)).getByText("· Tech lead")).toBeTruthy();
    expect(within(sheet).queryByText(/Exploration/)).toBeNull();
    expect(within(sheet).getByText("finished").className).toContain("text-success");
    expect(within(sheet).getByText("↳ 1 todo filed")).toBeTruthy();
    await expectAccessible(document.body, "RefPreview manager");
  });

  /* AFK-1850, drawn on AFK-3411's hover board: the Route mark, Journey,
     where it stands and its roles. */
  it("draws a journey: the Route mark and Journey, where it stands, and its roles", async () => {
    answer = {
      names: "journey",
      ref: "AFK-104",
      title: "An idea explored and filed as a todo",
      state: "being_built",
      roles: ["Admin", "Guest"],
      productId: "p1",
      productName: "afk",
    };
    mount();
    const sheet = await sheetOf("An idea explored and filed as a todo");
    expect(within(sheet).getByRole("img", { name: "Journey" })).toBeTruthy();
    expect(within(sheet).getByText("· Journey")).toBeTruthy();
    expect(within(sheet).getByText("Being built")).toBeTruthy();
    expect(within(sheet).getByText("the test is off until it passes")).toBeTruthy();
    expect(within(sheet).getByText("Admin")).toBeTruthy();
    expect(within(sheet).getByText("Guest")).toBeTruthy();
    await expectAccessible(document.body, "RefPreview journey");
  });

  it("says a ref that names nothing in its band alone, with no icon and no link", async () => {
    answer = null;
    mount();
    const sheet = await sheetOf("· Nothing has this ref");
    expect(within(sheet).queryByRole("img")).toBeNull();
    expect(within(sheet).queryByRole("link")).toBeNull();
    await expectAccessible(document.body, "RefPreview nothing");
  });
});

describe("where it stands", () => {
  it.each([
    [{ on: "backlog" }, "Not placed yet"],
    [{ on: "ready" }, "In your Plan"],
    [{ on: "ready", upNext: true }, "Up next"],
    [{ on: "iced" }, "Icebox"],
    [{ on: "waiting", why: "stopped" }, "Stopped"],
    [{ on: "waiting", why: "needs" }, "Waiting"],
  ] as const)("names a todo at %o as %s, alone", async (place, text) => {
    answer = preview({ place });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    expect(within(sheet).getByText(text).className).toContain("uppercase");
    for (const other of ["Not placed yet", "In your Plan", "Up next", "Icebox", "Stopped", "Waiting", "Closed", "In your Inbox"]) {
      if (other !== text) expect(within(sheet).queryByText(other)).toBeNull();
    }
  });

  it("says a closed todo is closed, and which outcome it was", async () => {
    answer = preview({ state: "closed", outcome: "wont_do", place: null });
    mount();
    await sheetOf("Won't do");

    cleanup();
    answer = preview({ state: "closed", outcome: "done", place: null });
    mount();
    const sheet = await sheetOf("Closed");
    expect(within(sheet).queryByText("Done")).toBeNull();
  });

  it("names a scheduled todo's day after its badge", async () => {
    answer = preview({ place: { on: "scheduled", day: "2027-08-11" } });
    mount();
    const sheet = await sheetOf("Scheduled");
    expect(within(sheet).getByText("11 Aug 2027")).toBeTruthy();
  });

  it("names its Activity column, and the card's word in the card's colour", async () => {
    answer = preview({ place: { on: "activity", column: "needs_you", word: "parked" } });
    mount();
    const sheet = await sheetOf("Waiting on people");
    expect(within(sheet).getByText("parked").className).toContain("text-warning");
  });

  it("says a session waiting on you by its peach ground, not a word", async () => {
    answer = preview({ session: { status: "awaiting_permission", mode: "implement", rest: null, asks: 0 } });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    expect(sheet.className).toContain("bg-warning-wash");
    expect(within(sheet).queryByText("needs you")).toBeNull();
  });

  /* AFK-4028. The incident badge leads where it stands; none once closed. */
  it("wears the incident badge ahead of its place while open", async () => {
    answer = preview({ incident: "stg returns 502" });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    const badge = within(sheet).getByText("incident").closest("[title]")!;
    expect(badge.getAttribute("title")).toBe("stg returns 502");
    const place = within(sheet).getByText("Not placed yet");
    expect(badge.compareDocumentPosition(place) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await expectAccessible(document.body, "RefPreview incident");
  });

  it("wears no incident badge once the todo has closed", async () => {
    answer = preview({ incident: "stg returns 502", state: "closed", outcome: "done", place: null });
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    expect(within(sheet).queryByText("incident")).toBeNull();
  });
});

describe("the board's name", () => {
  it("names the board off a product page, and not on its own product's", async () => {
    mount();
    let sheet = await sheetOf("A norm beside the cap");
    expect(within(sheet).getByText("afk")).toBeTruthy();

    cleanup();
    pageScope = { kind: "product", id: "p1", slug: "afk", name: "afk", clientId: "c1", clientName: "Acme" };
    mount();
    sheet = await sheetOf("A norm beside the cap");
    expect(within(sheet).queryByText("afk")).toBeNull();
  });

  it("names another product's board even while you are on a product page", async () => {
    pageScope = { kind: "product", id: "p2", slug: "other", name: "Other", clientId: "c1", clientName: "Acme" };
    mount();
    const sheet = await sheetOf("A norm beside the cap");
    expect(within(sheet).getByText("afk")).toBeTruthy();
  });
});

describe("a preview whose read fails (AFK-8509)", () => {
  it.each(FAILURES)("on a phone, fed $name, says why, keeps Open, and swaps the answer in once a read answers", async ({ reply, words }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    failure = reply;
    mount();
    const sheet = await tap();
    const line = await within(sheet).findByText(`AFK-104 couldn't be read. ${words}`);
    expectFailureLine(line);
    expect(within(sheet).queryByText(/Nothing has this ref/)).toBeNull();
    expect(within(sheet).getByRole("link", { name: /Open AFK-104/ }).getAttribute("href")).toBe("/todos/AFK-104");
    failure = null;
    await aMinuteOn();
    expect(await within(sheet).findByText("A norm beside the cap")).toBeTruthy();
    expect(within(sheet).queryByRole("status")).toBeNull();
  });

  it.each(FAILURES)("at a desk, fed $name, says why beside a link to the ref's page", async ({ reply, words }) => {
    hover = true;
    failure = reply;
    mount();
    fireEvent.pointerEnter(trigger(), { pointerType: "mouse" });
    fireEvent.mouseEnter(trigger());
    const line = await screen.findByText(`AFK-104 couldn't be read. ${words}`, undefined, { timeout: 2000 });
    expectFailureLine(line);
    expect(line.closest("a")).toBeNull();
    expect(screen.getByRole("link", { name: "Open AFK-104" }).getAttribute("href")).toBe("/todos/AFK-104");
    await expectAccessible(document.body, "RefPreview desk, its read failed");
  });

  it("still reads a 404 as Nothing has this ref, with no Open", async () => {
    answer = null;
    mount();
    const sheet = await sheetOf("· Nothing has this ref");
    expect(within(sheet).queryByRole("status")).toBeNull();
    expect(within(sheet).queryByText(/Open AFK-104/)).toBeNull();
  });
});
