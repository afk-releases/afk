// @vitest-environment jsdom
//
// AFK-2052, Q8. A manager's own page reads as accessible to axe: off, with
// what the role does, Switch on and the pass it can still run by hand; and
// on, with its On chip, Switch off and its own cards around Sessions.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoleJob } from "@/lib/domain/jobs";
import type { RoleSessionsPayload } from "@/lib/domain/role-pages";
import type { ProductDetail } from "@/lib/domain/route-contracts";
import type { DeliveryLeadDay } from "./DeliveryLeadCards";
import { expectAccessible } from "./test-a11y";

// `moneyWait` and `watched`: those reads as the hook would have them (AFK-8506), answered or not yet.
const page = vi.hoisted(() => ({
  rolesOn: [] as string[],
  moneyWait: { data: { passes: {} } as { passes: Record<string, string> } | null, failure: null as string | null },
  watched: { data: { places: [] } as { places: unknown[] } | null, failure: null as string | null },
  // A press's write and the product's read after it (AFK-11246): refused as unreachable, held, or let through.
  refuse: false,
  held: null as Promise<void> | null,
  read: null as Promise<void> | null,
  pushed: [] as string[],
  // What a write answers where it is let through, in place of a started session's ids.
  answer: null as Record<string, unknown> | null,
}));

// The fields of a product's read this page draws from; the rest of
// `ProductDetail` (its client, auto mode, pushes) it never reads.
const detail = () =>
  ({
    product: {
      id: "p1",
      name: "Fixture product",
      slug: "fixture",
      rolesOn: page.rolesOn,
      repos: [{ name: "fixture", lastArchPassCommit: "abc1234" }],
      lastUxPassAt: "2026-10-10T08:00:00.000Z",
    },
    commitsSinceArchPass: 42,
  }) as unknown as ProductDetail;

const sessions: RoleSessionsPayload = { roles: [] };
const at = "2026-10-20T08:00:00.000Z";
const day: DeliveryLeadDay = {
  standard: null,
  draftedAt: at,
  order: { at, total: 1, entries: [{ todoId: "t1", ref: "FIX-1", why: "Breaks the example build", title: "Fixture upkeep" }] },
  checks: [],
  asks: [],
};

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) =>
    endpoint.endsWith("/money-wait")
      ? { ...page.moneyWait, missing: false, refresh: () => {}, setData: () => {} }
      : endpoint.endsWith("/watched")
        ? { ...page.watched, missing: false, refresh: () => {}, setData: () => {} }
        : {
          data: endpoint.endsWith("/managers/sessions")
            ? sessions
            : endpoint.endsWith("/delivery-lead")
              ? day
              : detail(),
          failure: null,
          missing: false,
          refresh: async () => page.read ?? undefined,
          setData: () => {},
        },
  useDoc: () => ({ doc: null, docLoading: false, selectedDocId: null, setSelectedDocId: () => {} }),
  useUrlState: () => [null, () => {}],
  mutate: async () => {
    await page.held;
    return page.refuse ? { ok: false, status: 0, data: {}, line: "afk couldn't be reached." } : { ok: true, status: 200, data: page.answer ?? { id: "s-new", sessionId: "s-new" } };
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: (to: string) => page.pushed.push(to) }), usePathname: () => "/p/fixture/tech-lead" }));
vi.mock("./StatusProvider", () => ({ useStatusRefresh: () => () => {} }));
// The header carries the terminal, the gauge and the sidebar toggle, each of
// which wants the app's providers; its slots are what this page puts in it.
vi.mock("./PageHeader", () => ({
  default: ({ title, meta, controls }: { title: string; meta?: React.ReactNode; controls?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
      {controls}
    </header>
  ),
}));
vi.mock("./TabTitle", () => ({ default: () => null, TAB_RANK: { doc: 1 } }));
// A role's place is its Sessions list and a session pane in place, heavy and
// live: its stand-in draws the slots this page fills around it.
vi.mock("./RoleTab", () => ({
  default: ({ beforeSessions, afterSessions, lead }: { beforeSessions?: React.ReactNode; afterSessions?: React.ReactNode; lead?: React.ReactNode }) => (
    <div>
      {lead}
      {beforeSessions}
      <p>Sessions</p>
      {afterSessions}
    </div>
  ),
  ROLE_INTRO: { architect: "It keeps the product's shape." },
}));
// The architect's cards read its own route, each with its own render test; their stand-ins say where the page puts them.
vi.mock("./ArchitectCards", () => ({
  ArchitectPageDrawing: ({ intro }: { intro: string }) => <section aria-label="The drawing">{intro}</section>,
  ArchitectWaiting: () => <a href="/p/fixture/inbox">2 changes wait for you</a>,
  ArchitectNotice: () => null,
  ArchitectBeforeBaseline: () => null,
  RelationshipsCard: () => <p>Relationships</p>,
  WhileFirstDrawingWaits: ({ children }: { children: (foot?: React.ReactNode) => React.ReactNode }) =>
    children(<div role="region" aria-label="Answer the first drawing" />),
}));
// The pass and security cards are each their own card with their own render test.
vi.mock("./PassCards", () => ({
  ArchPassCard: ({ onArchPass, archPassBusy }: { onArchPass: () => void; archPassBusy: boolean }) => (
    <button type="button" onClick={onArchPass}>{archPassBusy ? "Starting…" : "Codebase pass"}</button>
  ),
  UxPassCard: () => <p>UX pass</p>,
  // Says what it was handed of the money-wait and /watched reads (AFK-8506).
  PassScheduleCard: ({
    pass,
    onRunPass,
    runPassBusy,
    moneyWait,
    moneyWaitRead,
    notDue,
    notDueRead,
  }: {
    pass: "architecture" | "ux" | "security" | "operations";
    onRunPass: ((pass: string) => void) | null;
    runPassBusy: string | null;
    moneyWait?: string | null;
    moneyWaitRead?: { failure: string | null } | null;
    notDue?: string | null;
    notDueRead?: { failure: string | null } | null;
  }) => (
    <>
      <p>Pass schedule · {moneyWaitRead ? `waiting, ${moneyWaitRead.failure ?? "held"}` : (moneyWait ?? "no wait")}</p>
      <p>Not due · {notDueRead ? `waiting, ${notDueRead.failure ?? "held"}` : (notDue ?? "due")}</p>
      <button type="button" onClick={() => onRunPass?.(pass)}>{runPassBusy ? "Running…" : "Run now"}</button>
    </>
  ),
}));
vi.mock("./WatchedPlacesCard", () => ({ default: () => <p>What watches each place</p> }));
vi.mock("./GuardrailCard", () => ({ default: () => <p>Guardrails</p> }));
vi.mock("./VulnerabilitiesCard", () => ({ default: () => <p>Vulnerabilities</p> }));
vi.mock("./TranscriptReviewCard", () => ({ default: () => <p>Transcript review</p> }));

const { default: ManagerView } = await import("./ManagerView");

beforeEach(() => {
  page.moneyWait = { data: { passes: {} }, failure: null };
  page.watched = { data: { places: [] }, failure: null };
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  page.refuse = false;
  page.held = null;
  page.read = null;
  page.pushed.length = 0;
});

function view(role: RoleJob, on: boolean) {
  page.rolesOn = on ? [role] : [];
  render(<ManagerView productId="p1" role={role} />);
}

describe("the Architect page (AFK-14987)", () => {
  it("draws its drawing first, says what waits left of Switch off, and keeps the answer bar beneath the box it scrolls in", () => {
    view("architect", true);
    const header = screen.getByRole("banner");
    const link = within(header).getByRole("link", { name: "2 changes wait for you" });
    expect(link.compareDocumentPosition(within(header).getByRole("button", { name: "Switch off" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const drawing = screen.getByRole("region", { name: "The drawing" });
    const scroller = drawing.closest("[data-page-scroll]")!;
    expect(scroller).toBeTruthy();
    expect(drawing.compareDocumentPosition(screen.getByText("Relationships")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const bar = screen.getByRole("region", { name: "Answer the first drawing" });
    expect(scroller.contains(bar)).toBe(false);
    expect(bar.previousElementSibling).toBe(scroller);
  });

  it("keeps other managers' pages as they were, with no drawing and no page-wide box", () => {
    view("tech_lead", true);
    expect(screen.queryByRole("region", { name: "The drawing" })).toBeNull();
    expect(document.querySelector("[data-page-scroll]")).toBeNull();
    expect(screen.queryByRole("link", { name: /wait for you/ })).toBeNull();
  });
});

describe("a manager's page", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    view("tech_lead", false);
    await screen.findByRole("button", { name: "Switch on the tech lead" });
    await expectAccessible(document.body, "ManagerView");
    cleanup();

    view("delivery_lead", true);
    await screen.findByRole("button", { name: "Switch off" });
    await screen.findByText("Review in Inbox");
    await expectAccessible(document.body, "ManagerView");
    cleanup();

    view("security_lead", true);
    await screen.findByText("Vulnerabilities");
    await expectAccessible(document.body, "ManagerView");
  });

  it("says the product manager, while off, places the epics in the Plan (AFK-5740)", async () => {
    view("product_manager", false);
    await screen.findByText("places the epics in the Plan from the milestones", { exact: false });
    expect(document.body.textContent).not.toContain("on the Roadmap");
  });
});

describe("a manager's pass card before the money-wait read answers (AFK-8506)", () => {
  it("hands the card the read held, then failed, and the wait once it answers", async () => {
    page.moneyWait = { data: null, failure: null };
    view("security_lead", true);
    expect((await screen.findByText(/^Pass schedule/)).textContent).toBe("Pass schedule · waiting, held");
    cleanup();

    page.moneyWait = { data: null, failure: "afk couldn't be reached." };
    view("security_lead", true);
    expect((await screen.findByText(/^Pass schedule/)).textContent).toBe("Pass schedule · waiting, afk couldn't be reached.");
    cleanup();

    page.moneyWait = { data: { passes: { security: "Waits for money: a week at $150 a day." } }, failure: null };
    view("security_lead", true);
    expect((await screen.findByText(/^Pass schedule/)).textContent).toBe("Pass schedule · Waits for money: a week at $150 a day.");
  });
});

describe("the operations pass card before the /watched read answers (AFK-8506)", () => {
  it("hands the card the read held, then failed, and why it isn't due once it answers", async () => {
    page.watched = { data: null, failure: null };
    view("ops_manager", true);
    expect((await screen.findByText(/^Not due/)).textContent).toBe("Not due · waiting, held");
    cleanup();

    page.watched = { data: null, failure: "afk couldn't be reached." };
    view("ops_manager", true);
    expect((await screen.findByText(/^Not due/)).textContent).toBe("Not due · waiting, afk couldn't be reached.");
    cleanup();

    page.watched = { data: { places: [] }, failure: null };
    view("ops_manager", true);
    expect((await screen.findByText(/^Not due/)).textContent).toBe("Not due · Not due until the Ops policy names a place that serves people");
    cleanup();

    page.watched = { data: { places: [{}] }, failure: null };
    view("ops_manager", true);
    expect((await screen.findByText(/^Not due/)).textContent).toBe("Not due · due");
  });
});

// AFK-11246. A press's refusal reads on the page beside its control, as
// `role="alert"`, never the browser's alert(); a switch holds its word until
// the page's reads after it land, and a pass started by hand lets its go at
// afk's answer, opening the session it started.
describe("a press's refusal on a manager's page (AFK-11246)", () => {
  it("says Switch on's refusal in the off card, under the press", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    page.refuse = true;
    view("tech_lead", false);
    fireEvent.click(await screen.findByRole("button", { name: "Switch on the tech lead" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not switch the tech lead on: afk couldn't be reached.");
    expect(within(line.parentElement!).getByRole("button", { name: "Switch on the tech lead" })).toBeTruthy();
    expect(browserAlert).not.toHaveBeenCalled();
  });

  // Under the header, never in its controls, a shrink-0 row where a sentence can't wrap.
  it("says Switch off's refusal under the header", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    page.refuse = true;
    view("delivery_lead", true);
    fireEvent.click(await screen.findByRole("button", { name: "Switch off" }));
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      inHeader: !!line.closest("header"),
      underHeader: line.previousElementSibling?.tagName === "HEADER" && !!within(line.previousElementSibling as HTMLElement).queryByRole("button", { name: "Switch off" }),
      alerted: browserAlert.mock.calls.length,
    }).toEqual({ words: "Could not switch the delivery lead off: afk couldn't be reached.", inHeader: false, underHeader: true, alerted: 0 });
  });

  it("says a role-less pass's refusal under its card", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    page.refuse = true;
    view("tech_lead", false);
    fireEvent.click(await screen.findByRole("button", { name: "Codebase pass" }));
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      under: line.previousElementSibling?.textContent,
      pushed: page.pushed,
      alerted: browserAlert.mock.calls.length,
    }).toEqual({ words: "Could not start the codebase pass: afk couldn't be reached.", under: "Codebase pass", pushed: [], alerted: 0 });
  });

  it("says Run now's refusal under the schedule card", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    page.refuse = true;
    view("security_lead", true);
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not start the security pass: afk couldn't be reached.");
    expect(line.previousElementSibling?.textContent).toBe("Run now");
    expect(browserAlert).not.toHaveBeenCalled();
  });

  // F4 of AFK-11246's review: the role-less pass's line is its own, never Run now's.
  it("reads no failure under Run now after a role-less pass failed and Switch on took", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    page.refuse = true;
    view("tech_lead", false);
    fireEvent.click(await screen.findByRole("button", { name: "Codebase pass" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not start the codebase pass: afk couldn't be reached.");
    page.refuse = false;
    page.rolesOn = ["tech_lead"];
    fireEvent.click(screen.getByRole("button", { name: "Switch on the tech lead" }));
    await screen.findByRole("button", { name: "Run now" });
    expect({ alerts: screen.queryAllByRole("alert").length, alerted: browserAlert.mock.calls.length }).toEqual({ alerts: 0, alerted: 0 });
  });

  it("holds Switching on… until the page's reads after the switch land", async () => {
    let land = () => {};
    page.read = new Promise((resolve) => (land = resolve));
    view("tech_lead", false);
    fireEvent.click(await screen.findByRole("button", { name: "Switch on the tech lead" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Switching on…" })).toBeTruthy();
    await act(async () => land());
    expect(await screen.findByRole("button", { name: "Switch on the tech lead" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("lets Run now's word go at afk's answer, and opens the session it started", async () => {
    let answer = () => {};
    page.held = new Promise((resolve) => (answer = resolve));
    page.read = new Promise(() => {});
    view("security_lead", true);
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    expect(await screen.findByRole("button", { name: "Running…" })).toBeTruthy();
    await act(async () => answer());
    expect(await screen.findByRole("button", { name: "Run now" })).toBeTruthy();
    expect(page.pushed).toEqual(["/sessions/s-new"]);
  });
});

// AFK-14305. On a product another team runs, a switch the Working agreement
// holds names the team the agreement is for.
describe("a switch the Working agreement holds (AFK-14305)", () => {
  afterEach(() => {
    page.answer = null;
  });

  it("names the team the agreement is for, and only the agreement where the product names none", async () => {
    page.answer = { amendment: { ref: "FIX-9", title: "Name the tech lead", team: "Payments platform" } };
    view("tech_lead", false);
    fireEvent.click(await screen.findByRole("button", { name: "Switch on the tech lead" }));
    expect(await screen.findByText("The Working agreement for Payments platform doesn't name the tech lead, so it comes on once FIX-9, the amendment naming it, is accepted in the Inbox.")).toBeTruthy();
    cleanup();
    page.answer = { amendment: { ref: "FIX-9", title: "Name the tech lead" } };
    view("tech_lead", false);
    fireEvent.click(await screen.findByRole("button", { name: "Switch on the tech lead" }));
    expect(await screen.findByText("The Working agreement doesn't name the tech lead, so it comes on once FIX-9, the amendment naming it, is accepted in the Inbox.")).toBeTruthy();
  });
});
