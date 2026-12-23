// @vitest-environment jsdom
//
// AFK-14294. A client's Teams (the team record design, 9901a8d7 version 5):
// a row per team, its products as links only for a reader who opens them,
// and Add a team for whoever steers at the client.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Team, TeamChoices, TeamsPayload } from "@/lib/domain/teams";
import { expectAccessible } from "./test-a11y";
import { SightProvider } from "./SightProvider";

const page: { payload: TeamsPayload | null } = { payload: null };
const sent: { url: string; method?: string; body?: unknown }[] = [];
/** What the add dialog's choices read answers, as it opens. */
let choices: TeamChoices | null = null;
/** Why the choices read failed, where it did. */
let readFailure: string | null = null;
vi.mock("@/lib/client-data", () => ({
  useDelayed: () => true,
  useDetail: () => ({ data: page.payload, refresh: async () => {}, failure: null, missing: false }),
  useReadOnce: () => ({ data: readFailure ? null : choices, missing: false, failure: readFailure }),
  mutate: async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    sent.push({ url, ...opts });
    return { ok: true, status: 200, data: { team: { id: "t-new" } } };
  },
}));
const pushed: string[] = [];
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: (to: string) => pushed.push(to) }), usePathname: () => "/c/acme/teams", useSearchParams: () => new URLSearchParams() }));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "client", id: "c1", slug: "acme", name: "Acme Ltd" } }) }));
vi.mock("./PageHeader", () => ({
  default: ({ title, meta, controls }: { title: string; meta?: React.ReactNode; controls?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
      {controls}
    </header>
  ),
}));

const { default: TeamsView } = await import("./TeamsView");

afterEach(() => {
  cleanup();
  sent.length = 0;
  pushed.length = 0;
});

const ACME = { kind: "client" as const, id: "c1", slug: "acme", name: "Acme Ltd" };

const payments: Team = {
  id: "t1",
  clientId: "c1",
  name: "Payments platform",
  people: [{ name: "Dev Patel", role: "Tech lead" }, { name: "Hannah Webb", role: "Product owner" }],
  holder: { id: "jo", name: "Jo Bell" },
  products: [{ id: "p2", name: "payments-api", slug: "payments-api", opens: false }],
  nextConversationAt: null,
  createdAt: "2026-11-27T10:00:00.000Z",
};

const list = (over: Partial<TeamsPayload> = {}): TeamsPayload => ({ client: { id: "c1", slug: "acme", name: "Acme Ltd" }, teams: [payments], apart: false, steers: false, admin: false, ...over });

describe("Teams (AFK-14294)", () => {
  it("lists each team with who holds it, their people and the products it runs, plain words where the reader can't open one", async () => {
    page.payload = list({ teams: [payments, { ...payments, id: "t2", name: "Identity and access", holder: null, people: [], products: [{ id: "p3", name: "auth-api", slug: "auth-api", opens: true }] }] });
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
        <TeamsView client={ACME} />
      </SightProvider>,
    );
    const table = screen.getByRole("table", { name: "Teams" });
    expect(within(table).getByRole("link", { name: "Payments platform" }).getAttribute("href")).toBe("/c/acme/teams/t1");
    expect(within(table).getByText("Dev Patel, Tech lead · Hannah Webb, Product owner")).toBeTruthy();
    expect(within(table).queryByRole("link", { name: "payments-api" })).toBeNull();
    expect(within(table).getByText("payments-api")).toBeTruthy();
    expect(within(table).getByRole("link", { name: "auth-api" }).getAttribute("href")).toBe("/p/auth-api");
    expect(within(table).getByText("Nobody yet")).toBeTruthy();
    // A reader who doesn't steer at the client adds nothing, and is told so.
    expect(screen.queryByRole("button", { name: /Add a team/ })).toBeNull();
    expect(screen.getByText("You can read this, not change it.")).toBeTruthy();
    await expectAccessible(document.body, "TeamsView");
  });

  // AFK-14975: every cell in one size, the holder with an avatar, empty cells in the UX manager's words, and a next conversation days past never a bare time.
  it("draws the holder with an avatar and a next conversation days past with its day, at desk and on a phone", () => {
    const past = new Date(Date.now() - 3 * 86_400_000);
    past.setHours(10, 0, 0, 0);
    page.payload = list({ teams: [{ ...payments, nextConversationAt: past.toISOString() }, { ...payments, id: "t2", name: "Identity and access", holder: null, people: [], products: [] }] });
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
        <TeamsView client={ACME} />
      </SightProvider>,
    );
    const table = screen.getByRole("table", { name: "Teams" });
    const [, first, second] = within(table).getAllByRole("row");
    const cells = (row: HTMLElement) => within(row).getAllByRole("cell");
    // Jo Bell's avatar, then her name; nobody, with no avatar.
    expect(cells(first)[1].querySelector("[data-person-colour]")?.textContent).toBe("JB");
    expect(cells(second)[1].textContent).toBe("Nobody yet");
    expect(cells(second)[1].querySelector("[aria-hidden]")).toBeNull();
    expect(cells(second)[2].textContent).toBe("None yet");
    expect(cells(second)[4].textContent).toBe("None yet");
    // A day past reads with its day and month, never a bare HH:mm.
    expect(cells(first)[4].textContent).toMatch(/^\d{1,2} \w{3}(?: \d{4})?, 10:00$/);
    // No cell sets a size of its own: the row's text-sm holds for all.
    for (const c of [...cells(first), ...cells(second)]) expect(c.className).not.toMatch(/text-(xs|sm|base)/);
    // The phone list says the same in its own lines.
    const phone = within(screen.getAllByRole("list").at(-1)!).getAllByRole("listitem");
    expect(phone[0].textContent).toContain("Held by JBJo Bell");
    expect(phone[0].textContent).toMatch(/Next conversation \d{1,2} \w{3}(?: \d{4})?, 10:00/);
    expect(phone[1].textContent).toContain("Held by nobody yet");
    expect(phone[1].textContent).toContain("No people named yet");
    expect(phone[1].textContent).toContain("No next conversation yet");
  });

  // AFK-14780: the gate no longer admits a holder with no role under the client, so the page says the team needs a new one.
  it("says beside a holder that they hold no role here once every role of theirs under the client has gone", () => {
    page.payload = list({ teams: [{ ...payments, holderHoldsNoRole: true }, { ...payments, id: "t2", name: "Identity and access" }] });
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
        <TeamsView client={ACME} />
      </SightProvider>,
    );
    const table = screen.getByRole("table", { name: "Teams" });
    expect(within(table).getByText("Jo Bell · holds no role here")).toBeTruthy();
    expect(within(table).getByText("Jo Bell")).toBeTruthy();
  });

  it("adds a team with its holder, people and, for an Admin, the products it runs, and opens it", async () => {
    page.payload = list({
      teams: [],
      steers: true,
      admin: true,
    });
    choices = { candidates: [{ id: "jo", name: "Jo Bell", role: "Member at acme-shop" }], unmanaged: [{ id: "p2", name: "payments-api", teamId: "t-own" }] };
    render(<TeamsView client={ACME} />);
    expect(screen.getByText("Acme Ltd has no teams yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add a team…" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Payments platform" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Add someone/ }));
    fireEvent.change(within(dialog).getByLabelText("Person 1's name"), { target: { value: "Dev Patel" } });
    fireEvent.change(within(dialog).getByLabelText("Person 1's role"), { target: { value: "Tech lead" } });
    fireEvent.click(within(dialog).getByRole("checkbox"));
    expect(within(dialog).getByText("Name and role only. afk never contacts them.")).toBeTruthy();
    await expectAccessible(document.body, "TeamsView: Add a team");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      url: "/api/clients/c1/teams",
      method: "POST",
      body: { name: "Payments platform", holderId: null, people: [{ name: "Dev Patel", role: "Tech lead" }], productIds: ["p2"] },
    });
    await waitFor(() => expect(pushed).toEqual(["/c/acme/teams/t-new"]));
  });

  it("offers a steerer who isn't an Admin no products to tie", async () => {
    page.payload = list({ steers: true, admin: false });
    choices = { candidates: [] };
    render(<TeamsView client={ACME} />);
    fireEvent.click(screen.getByRole("button", { name: /Add a team/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText("The products they run")).toBeNull();
  });

  it("says why who may hold a new team couldn't be read", async () => {
    page.payload = list({ steers: true, admin: true });
    readFailure = "afk couldn't be reached.";
    render(<TeamsView client={ACME} />);
    fireEvent.click(screen.getByRole("button", { name: /Add a team/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("status").textContent).toMatch(/^Who may hold it couldn't be read\./);
    expect(within(dialog).queryByText("The products they run")).toBeNull();
    readFailure = null;
  });
});
