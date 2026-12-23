// @vitest-environment jsdom
//
// AFK-14771. A team a session proposed, its Inbox item's pane (the design A
// session proposes a team, and a person adds it, 76828010 version 3): the
// facts, where it was read, Add the team, Change it… over Add a team
// prefilled and Don't add it… with an optional reason, for whoever steers at
// the client; Add the team locked where the name is taken; the read-only
// foot for anyone else; and how it settled.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LeanInboxItem, NewTeamOf } from "@/lib/domain/activity";
import type { Sight } from "@/lib/sight";
import { expectAccessible } from "./test-a11y";

const sent: { url: string; method?: string; body?: unknown }[] = [];
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useReadOnce: () => ({ data: { candidates: [{ id: "sam", name: "Sam Okafor", role: "Admin at Acme Ltd" }, { id: "jo", name: "Jo Bell", role: "Member at acme-shop" }] }, missing: false, failure: null }),
  mutate: async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    sent.push({ url, ...opts });
    const decline = url.endsWith("/decline");
    const body = opts.body as { name?: string; reason?: string | null };
    const proposal = { id: "np1", state: decline ? "not_added" : body.name === "Identity and access" ? "added" : "changed", teamId: decline ? null : "t9", settledBy: { id: "lh", name: "Laurence Hartgill" }, settledAt: "2026-12-22T10:58:00.000Z", reason: decline ? (body.reason ?? null) : null, changes: !decline && body.name !== "Identity and access" ? [`Name: ${body.name}, where ACME-170 proposed Identity and access`] : [] };
    return { ok: true, status: 200, data: { team: { id: "t9" }, proposal } };
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/c/acme/inbox", useSearchParams: () => new URLSearchParams() }));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "client", id: "c1", slug: "acme", name: "Acme Ltd" } }) }));

const { default: NewTeamPane } = await import("./NewTeamPane");
const { SightProvider } = await import("./SightProvider");
const { RefPrefixProvider } = await import("./RefPrefixProvider");

afterEach(() => {
  cleanup();
  sent.length = 0;
});

const PROPOSAL: NewTeamOf = {
  id: "np1",
  sessionId: "s1",
  todoId: null,
  productId: "p1",
  clientSlug: "acme",
  draft: {
    name: "Identity and access",
    people: [{ name: "Tom Reid", role: "architect" }, { name: "Ines Duarte", role: "product owner" }],
    holder: { id: "sam", name: "Sam Okafor" },
    source: { where: "row 3", doc: { id: "d1", title: "Teams we work with", owner: { kind: "client", id: "c1" } } },
  },
  holderRole: "Admin at Acme Ltd",
  doc: { id: "d1", title: "Teams we work with" },
  by: "ACME-170",
  taken: false,
  state: "open",
  teamId: null,
  changes: [],
  reason: null,
  steers: true,
};

const item = (over: Partial<NewTeamOf> = {}, rest: Partial<LeanInboxItem> = {}): LeanInboxItem =>
  ({
    key: "new_team:np1",
    kind: "new_team",
    ref: "ACME-170",
    title: "Identity and access",
    product: null,
    client: { id: "c1", name: "Acme Ltd" },
    from: { lead: "acme-shop exploration", trail: "ACME-170" },
    subject: "Identity and access",
    snippet: "Tom Reid, architect · Ines Duarte, product owner · held by Sam Okafor",
    count: 1,
    at: new Date(Date.now() - 3_600_000).toISOString(),
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    why: "Waiting on Sam Okafor · owns ACME-170",
    to: { kind: "owner", owner: { id: "sam", name: "Sam Okafor" }, group: null, scope: "Acme Ltd", unowned: false, people: ["sam"] },
    newTeam: { ...PROPOSAL, ...over },
    ...rest,
  }) as unknown as LeanInboxItem;

/** Laurence, an Admin at All clients; Vic, a Viewer at Acme Ltd. */
const ADMIN: Sight = { all: "admin", clients: {}, products: {} };
const VIEWER: Sight = { all: null, clients: { c1: "viewer" }, products: { p1: "viewer" } };

function Pane({ sight, of }: { sight: Sight; of: LeanInboxItem }) {
  return (
    <RefPrefixProvider seed={["ACME"]}>
      <SightProvider sight={sight}>
        <NewTeamPane item={of} readOnly={false} onActed={async () => {}} />
      </SightProvider>
    </RefPrefixProvider>
  );
}

describe("a proposed team's pane (AFK-14771)", () => {
  it("draws the facts, where it was read, and the three presses for whoever steers at the client, from Others' too", async () => {
    render(<Pane sight={ADMIN} of={item()} />);
    expect(screen.getByRole("heading", { name: "Identity and access" })).toBeTruthy();
    const text = document.body.textContent ?? "";
    expect(text).toContain("New team");
    expect(text).toContain("Waiting on Sam Okafor · owns ACME-170");
    expect(text).toContain("Tom Reid, architect");
    expect(text).toContain("Name and role only. afk never contacts them.");
    expect(text).toContain("Admin at Acme Ltd");
    expect(text).toContain("Read in Teams we work with, row 3 · proposed by");
    expect(screen.getAllByRole("link", { name: /ACME-170/ }).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("link", { name: "Teams we work with" }).getAttribute("href")).toBe("/docs/d1");
    expect(text).toContain("Add the team adds it to Acme Ltd's Teams as it reads here. Change it… opens it in Add a team first. Don't add it… leaves it out, with your reason if you give one. ACME-170 is told which.");
    expect(screen.getByRole("button", { name: "Change it…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Don't add it…" })).toBeTruthy();
    expect(text).toContain("Anyone who steers at Acme Ltd can answer it.");
    await expectAccessible(document.body, "NewTeamPane");

    fireEvent.click(screen.getByRole("button", { name: "Add the team" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      url: "/api/clients/c1/teams",
      method: "POST",
      body: { name: "Identity and access", holderId: "sam", people: PROPOSAL.draft.people, productIds: [], proposal: "np1" },
    });
    // The pane says how it settled at once, with the team to open, while the row waits for the reader to move on.
    expect(await screen.findByText(/^Added by Laurence Hartgill at \d\d:\d\d\.$/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open the team" }).getAttribute("href")).toBe("/c/acme/teams/t9");
    expect(screen.queryByRole("button", { name: "Add the team" })).toBeNull();
  });

  it("names who proposed it beside the phone's way back", () => {
    render(
      <SightProvider sight={ADMIN}>
        <NewTeamPane item={item()} readOnly={false} onActed={async () => {}} back={<button type="button">Inbox</button>} />
      </SightProvider>,
    );
    expect(screen.getByRole("button", { name: "Inbox" }).parentElement?.textContent).toBe("Inboxacme-shop explorationACME-170");
  });

  it("says a proposal with no holder adds it with nobody holding it", () => {
    render(<Pane sight={ADMIN} of={item({ draft: { ...PROPOSAL.draft, holder: null }, holderRole: null })} />);
    const text = document.body.textContent ?? "";
    expect(text).toContain("No holder yet: an Admin of Acme Ltd names one when adding it");
    expect(text).toContain("Add the team adds it as it reads here, with nobody holding it. Change it… opens it in Add a team, to name a holder first.");
  });

  it("locks Add the team from the start where the client already has the name, leaving Change it… and Don't add it…", () => {
    render(<Pane sight={ADMIN} of={item({ taken: true })} />);
    expect(screen.getByRole("button", { name: "Add the team" }).getAttribute("aria-disabled")).toBe("true");
    expect(document.body.textContent).toContain("Acme Ltd already has a team named Identity and access, so it can't be added as it reads. Change it… to give it another name, or don't add it.");
    fireEvent.click(screen.getByRole("button", { name: "Add the team" }));
    expect(sent).toEqual([]);
  });

  it("opens Add a team prefilled over the pane, naming the proposal, and sends the proposal's id with the change", async () => {
    render(<Pane sight={ADMIN} of={item()} />);
    fireEvent.click(screen.getByRole("button", { name: "Change it…" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("As ACME-170 proposed it, from Teams we work with, row 3. What you change here is told to ACME-170.");
    // Its refs read as RefText's pills, as the pane's own lines do (AFK-14975).
    expect(within(dialog).getAllByRole("link", { name: /ACME-170/ })).toHaveLength(2);
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Identity and access");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Identity & access" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ url: "/api/clients/c1/teams", body: { name: "Identity & access", holderId: "sam", proposal: "np1" } });
    expect(await screen.findByText("Name: Identity & access, where ACME-170 proposed Identity and access")).toBeTruthy();
  });

  it("asks an optional reason for Don't add it…, and Cancel brings the presses back", async () => {
    render(<Pane sight={ADMIN} of={item()} />);
    fireEvent.click(screen.getByRole("button", { name: "Don't add it…" }));
    expect(document.body.textContent).toContain("ACME-170 reads it, and the item keeps it.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Add the team" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Don't add it…" }));
    fireEvent.change(screen.getByLabelText("Why not? (optional)"), { target: { value: "They answer through the service desk." } });
    // Cancel first, Don't add it last (AFK-14975).
    const order = screen.getAllByRole("button").map((b) => b.textContent);
    expect(order.indexOf("Cancel")).toBe(order.indexOf("Don't add it") - 1);
    fireEvent.click(screen.getByRole("button", { name: "Don't add it" }));
    expect(screen.getByRole("button", { name: "Leaving it out…" }).getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("button", { name: "Cancel" }).getAttribute("aria-disabled")).toBeNull();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ url: "/api/clients/c1/team-proposals/np1/decline", method: "POST", body: { reason: "They answer through the service desk." } });
    expect(await screen.findByText(/^Not added by Laurence Hartgill at \d\d:\d\d: They answer through the service desk\.$/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open the team" })).toBeNull();
  });

  it("reads with no presses, and the foot saying so, for a Viewer at the client, the document's title plain where they can't open it", async () => {
    render(<Pane sight={VIEWER} of={item({ steers: false, doc: { id: null, title: "Teams we work with" } })} />);
    expect(screen.queryByRole("button", { name: "Add the team" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change it…" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Teams we work with" })).toBeNull();
    expect(document.body.textContent).toContain("You can read this, not change it.");
    await expectAccessible(document.body, "NewTeamPane read only");
  });

  it("says it no longer waits on the reader once a press settles it under their eyes, with no presses and no read-only foot", () => {
    render(
      <SightProvider sight={ADMIN}>
        <NewTeamPane item={item()} readOnly left="This is no longer waiting on you. It moves to History when you open something else." onActed={async () => {}} />
      </SightProvider>,
    );
    const text = document.body.textContent ?? "";
    expect(text).toContain("This is no longer waiting on you. It moves to History when you open something else.");
    expect(text).not.toContain("You can read this, not change it.");
    expect(screen.queryByRole("button", { name: "Add the team" })).toBeNull();
  });

  it("says how it settled, what was changed, and opens the team once added", () => {
    const settled = { how: "Added as changed", by: { id: "lh", name: "Laurence Hartgill" }, at: "2026-12-22T10:58:00.000Z", then: "" };
    render(<Pane sight={ADMIN} of={item({ state: "changed", teamId: "t9", changes: ["Who holds it: Jo Bell, where ACME-170 proposed Sam Okafor"] }, { settled })} />);
    const text = document.body.textContent ?? "";
    expect(text).toContain("Added as changed by Laurence Hartgill");
    expect(text).toContain("Who holds it: Jo Bell, where ACME-170 proposed Sam Okafor");
    expect(screen.getByRole("button", { name: "Open the team" }).getAttribute("href")).toBe("/c/acme/teams/t9");
    expect(screen.queryByRole("button", { name: "Add the team" })).toBeNull();
    cleanup();
    render(<Pane sight={ADMIN} of={item({ state: "not_added", reason: "Not a team we wait on." }, { settled: { how: "Not added", by: { id: "lh", name: "Laurence Hartgill" }, at: "2026-12-22T10:58:00.000Z", then: ": Not a team we wait on." } })} />);
    expect(document.body.textContent).toContain("Not added by Laurence Hartgill");
    expect(screen.queryByRole("button", { name: "Open the team" })).toBeNull();
  });
});
