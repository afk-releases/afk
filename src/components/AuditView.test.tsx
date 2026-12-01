// @vitest-environment jsdom
//
// AFK-2052, Q8. Audit reads as accessible to axe with a month of decisions
// on it: the Who, Kind and Month filters, Export, and the table's rows.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditRow } from "@/lib/audit";
import type { PageScope } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";

// The builds' read answers as the hook does: `buildsFailure` set, no data and afk's words for why (AFK-9161).
const page = vi.hoisted(() => ({ data: null as unknown, builds: { builds: [] } as unknown, buildsFailure: null as string | null, refreshed: 0 }));
vi.mock("@/lib/client-data", async (original) => {
  const real = await original<typeof import("@/lib/client-data")>();
  return {
    ...real,
    useDetail: (endpoint: string) => ({
      data: endpoint.startsWith("/api/audit/changes") ? (page.buildsFailure === null ? page.builds : null) : page.data,
      failure: endpoint.startsWith("/api/audit/changes") ? page.buildsFailure : null,
      missing: false,
      refresh: async () => void page.refreshed++,
      setData: () => {},
    }),
    useUrlState: () => [null, () => {}],
  };
});
const writes = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock("./useWrite", () => ({
  useWrite: (method: string) => async (opts: { url?: string }) => {
    writes.sent.push(`${method} ${opts.url}`);
    return { ok: true, status: 202, data: {} };
  },
}));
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

const { default: AuditView } = await import("./AuditView");

afterEach(cleanup);

const row = (over: Partial<AuditRow>): AuditRow => ({
  at: "2026-10-14T09:30:00.000Z",
  who: "Avery Example",
  personId: "person-1",
  as: "Admin",
  source: "Granted by the owner",
  kind: "approval",
  what: "Approved delivery to production",
  on: "FIX-12",
  policy: null,
  policyAcceptedAt: null,
  ...over,
});

describe("Audit", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    page.data = {
      scope: "Fixture product",
      month: "2026-10",
      total: 3,
      people: [
        { id: "person-1", name: "Avery Example" },
        { id: "person-2", name: "Blake Example" },
      ],
      rows: [
        row({}),
        row({ who: "Blake Example", personId: "person-2", kind: "answer", what: "Answered a question", as: "Member", source: "Invited" }),
        row({ kind: "setting", what: "Changed the pace", on: null }),
      ],
    };
    render(<AuditView scope={{ scope: { kind: "all" } } as PageScope} />);
    await screen.findAllByText("Approved delivery to production");
    await expectAccessible(document.body, "AuditView");
  });

  it("says how many more decisions the month holds than the page shows, and that Export holds them (AFK-8984)", async () => {
    page.data = { scope: "Fixture product", month: "2026-10", total: 2_150, matching: 2_150, changes: false, people: [], rows: [row({}), row({ what: "Changed the pace" })] };
    render(<AuditView scope={{ scope: { kind: "all" } } as PageScope} />);
    expect(await screen.findByText("The newest 2 of 2,150 decisions are shown here. Export holds every one.")).toBeTruthy();
    expect(screen.getByText(/Fixture product · 2,150 decisions in/)).toBeTruthy();
    await expectAccessible(document.body, "AuditView");
    cleanup();
    page.data = { scope: "Fixture product", month: "2026-10", total: 2, matching: 2, changes: false, people: [], rows: [row({}), row({ what: "Changed the pace" })] };
    render(<AuditView scope={{ scope: { kind: "all" } } as PageScope} />);
    await screen.findAllByText("Changed the pace");
    expect(screen.queryByText(/are shown here/)).toBeNull();
  });

  it("reads as accessible to axe with Export's menu open (Q8)", async () => {
    render(<AuditView scope={{ scope: { kind: "all" } } as PageScope} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Export/ })));
    await screen.findByRole("menuitem", { name: "As CSV" });
    await expectAccessible(document.body, "AuditView");
  });

  it("offers the record of changes in Export's menu only where the page says you may take it (AFK-3776), and reads as accessible with it open", async () => {
    const scope = { scope: { kind: "product", id: "prod-1" } } as PageScope;
    page.data = { scope: "Fixture product", month: "2026-10", total: 0, changes: true, people: [], rows: [] };
    render(<AuditView scope={scope} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Export/ })));
    await screen.findByRole("menuitem", { name: "As a page" });
    expect(screen.getByText("Record of changes in October 2026")).toBeTruthy();
    expect(screen.getAllByRole("menuitem", { name: "As JSON" })).toHaveLength(2);
    await expectAccessible(document.body, "AuditView");
    cleanup();
    page.data = { scope: "Fixture product", month: "2026-10", total: 0, changes: false, people: [], rows: [] };
    render(<AuditView scope={scope} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Export/ })));
    await screen.findByRole("menuitem", { name: "As CSV" });
    expect(screen.queryByRole("menuitem", { name: "As a page" })).toBeNull();
  });

  it("asks for the record to be built and names its step, then offers the download, or says why it failed with Try again (AFK-5444)", async () => {
    const scope = { scope: { kind: "product", id: "prod-1" } } as PageScope;
    page.data = { scope: "Fixture product", month: "2026-10", total: 0, changes: true, people: [], rows: [] };
    const asked = writes.sent;
    asked.length = 0;
    const build = { id: "b1", month: "2026-10", format: "json", startedAt: "2026-11-06T12:00:00.000Z", step: "writing change 812 of 2,036", failed: null, readyAt: null, bytes: null, compressedBytes: null };
    page.builds = { builds: [build] };
    render(<AuditView scope={scope} />);
    expect(screen.getByRole("status").textContent).toBe("The record of changes for October 2026, as JSON, is being built: writing change 812 of 2,036.");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Export/ })));
    await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: "As a page" })));
    expect(asked).toEqual(["POST /api/audit/changes?product=prod-1&month=2026-10&format=html"]);
    await expectAccessible(document.body, "AuditView");
    cleanup();

    page.builds = { builds: [{ ...build, step: null, readyAt: "2026-11-06T12:01:00.000Z", bytes: 31_800_000, compressedBytes: 4_200_000 }] };
    render(<AuditView scope={scope} />);
    expect(screen.getByRole("status").textContent).toContain("The record of changes for October 2026, as JSON, is ready (4.2 MB).");
    expect(screen.getByText("Download").closest("a")?.getAttribute("href")).toBe("/api/audit/changes?product=prod-1&export=b1");
    await expectAccessible(document.body, "AuditView");
    cleanup();

    asked.length = 0;
    page.builds = { builds: [{ ...build, step: null, failed: "The record couldn't be built: the store didn't answer" }] };
    render(<AuditView scope={scope} />);
    expect(screen.getByRole("status").textContent).toContain("The record couldn't be built: the store didn't answer");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(asked).toEqual(["POST /api/audit/changes?product=prod-1&month=2026-10&format=json"]);
    await expectAccessible(document.body, "AuditView");
    page.builds = { builds: [] };
  });

  it("never scrolls sideways: What and the source wrap anywhere, On whole, a phone row stacked (AFK-1999)", async () => {
    const token = "/subscriptions/" + "x".repeat(150);
    page.data = {
      scope: "Fixture product",
      month: "2026-10",
      total: 1,
      people: [{ id: "person-1", name: "Avery Example" }],
      rows: [row({ what: token, on: "FIX-1751", source: "group " + "g".repeat(60) })],
    };
    const { container } = render(<AuditView scope={{ scope: { kind: "all" } } as PageScope} />);
    await screen.findAllByText(token);
    expect(container.querySelector(".overflow-x-auto")).toBeNull();
    expect(container.querySelector("table")?.className).not.toMatch(/min-w-/);
    for (const el of screen.getAllByText(token)) expect(el.className).toContain("[overflow-wrap:anywhere]");
    const [cell] = screen.getAllByText("FIX-1751").map((el) => el.closest("td")).filter(Boolean);
    expect(cell?.className).toContain("whitespace-nowrap");
    const phone = container.querySelector("ul.lg\\:hidden") as HTMLElement;
    expect(phone).toBeTruthy();
    expect(within(phone).getByText("As Admin")).toBeTruthy();
    expect(within(phone).getByText("Avery Example").className).not.toMatch(/truncate/);
    expect(within(phone).getByText("FIX-1751")).toBeTruthy();
  });
});

describe("Audit's month before a person picks one (AFK-10044)", () => {
  it("is the board's month, where the reader's zone is still in the month before", () => {
    const wasTz = process.env.TZ;
    const wasZone = document.documentElement.getAttribute("data-board-zone");
    // 23:30 UTC on 31 May 2027: 00:30 on 1 Jun on a London board, 19:30 on 31 May in New York.
    process.env.TZ = "America/New_York";
    document.documentElement.setAttribute("data-board-zone", "Europe/London");
    vi.useFakeTimers({ now: Date.parse("2027-05-31T23:30:00.000Z"), toFake: ["Date"] });
    try {
      page.data = null;
      render(<AuditView scope={{ scope: { kind: "all" } } as PageScope} />);
      expect(screen.getByRole("combobox", { name: "Month" }).textContent).toContain("June 2027");
    } finally {
      vi.useRealTimers();
      if (wasTz === undefined) delete process.env.TZ;
      else process.env.TZ = wasTz;
      if (wasZone === null) document.documentElement.removeAttribute("data-board-zone");
      else document.documentElement.setAttribute("data-board-zone", wasZone);
    }
  });
});

// AFK-9161. The build's line is drawn only while a build stands; a first
// read of the builds that failed says so in the shared line in its place.
describe("Audit's record of changes line when the builds' read fails (AFK-9161)", () => {
  const scope = { scope: { kind: "product", id: "prod-1" } } as PageScope;
  afterEach(() => {
    page.builds = { builds: [] };
    page.buildsFailure = null;
  });

  it("says your build of the record of changes couldn't be read, in afk's words", async () => {
    page.data = { scope: "Fixture product", month: "2026-10", total: 0, changes: true, people: [], rows: [] };
    page.buildsFailure = "afk didn't answer in time (HTTP 504).";
    render(<AuditView scope={scope} />);
    const line = screen.getByRole("status");
    expect(line.classList).toContain("text-muted-foreground");
    expect(line.textContent).toBe("Your build of the record of changes couldn't be read. afk didn't answer in time (HTTP 504).");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await expectAccessible(document.body, "AuditView builds failed");
  });

  it("draws no line while the builds' read is held", () => {
    page.data = { scope: "Fixture product", month: "2026-10", total: 0, changes: true, people: [], rows: [] };
    page.builds = null;
    render(<AuditView scope={scope} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/record of changes/i)).toBeNull();
  });
});
