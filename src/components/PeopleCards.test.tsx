// @vitest-environment jsdom
//
// AFK-2052, Q8. Settings' People, Approvers and provider groups cards read
// as accessible to axe on a hub, to an Admin: people with their roles and
// where they came from, each row's menu, the approver groups, the mapped
// groups, and the Add person and Map a group dialogs.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupsPayload, PeoplePayload } from "@/lib/people-view";
import { expectAccessible } from "./test-a11y";

const at = "2026-10-20T08:00:00.000Z";

const people = (scope: string): PeoplePayload => ({
  scope,
  hub: true,
  provider: "Entra",
  canEdit: true,
  locked: false,
  people: [
    {
      person: { id: "person-1", name: "Example Admin", email: "admin@example.com", lastSeenAt: at },
      role: { role: "admin", from: { scope: "All clients", source: { kind: "chart" } } },
      holds: [
        { role: "admin", scope: "All clients" },
        { role: "guardrail", scope: "All clients" },
      ],
      grantHere: null,
      chart: true,
      pending: false,
    },
    {
      person: { id: "person-2", name: "Example Member", email: "member@example.com", lastSeenAt: at },
      role: {
        role: "member",
        from: { scope: "This product", source: { kind: "grant", grantId: "grant-1", by: { id: "person-1", name: "Example Admin" }, at } },
      },
      holds: [{ role: "member", scope: "Fixture product" }],
      grantHere: { id: "grant-1", role: "member" },
      chart: false,
      pending: false,
    },
    {
      person: { id: "person-3", name: "Example Viewer", email: null, lastSeenAt: null },
      role: { role: "viewer", from: { scope: "Fixture client", source: { kind: "provider", group: "fixture-viewers", mappingId: "map-1" } } },
      holds: [{ role: "viewer", scope: "Fixture client" }],
      grantHere: null,
      chart: false,
      pending: false,
    },
    ...extra,
  ],
  approvers: [
    { group: "production", members: [{ id: "person-1", name: "Example Admin", from: { scope: "All clients", source: { kind: "chart" } } }] },
    { group: "policy", members: [] },
    {
      group: "guardrail",
      members: [{ id: "person-2", name: "Example Member", from: { scope: "Fixture client", source: { kind: "provider", group: "fixture-guardrail", mappingId: "map-2" } } }],
    },
  ],
  candidates: [
    { id: "person-1", name: "Example Admin", email: "admin@example.com" },
    { id: "person-4", name: "Example Newcomer", email: "newcomer@example.com" },
  ],
});

const groups: GroupsPayload = {
  provider: "Entra",
  canEdit: true,
  mappings: [
    { id: "map-1", value: "fixture-viewers", scope: { kind: "client", id: "client-1" }, role: "viewer", createdAt: at, createdBy: null, scopeLabel: "Fixture client" },
    { id: "map-2", value: "fixture-guardrail", scope: { kind: "all" }, role: "guardrail", createdAt: at, createdBy: null, scopeLabel: "All clients" },
  ],
  scopes: [
    { key: "all", label: "All clients", kind: "all" },
    { key: "client:client-1", label: "Fixture client", kind: "client" },
    { key: "product:product-1", label: "Fixture product", kind: "product" },
  ],
};

/** Rows a test adds to the People read, such as a Guest not in afk yet (AFK-14304). */
let extra: PeoplePayload["people"] = [];

// Each read answers as useDetail does; a test sets a read held (null) or failed (a string).
const reads: { groups: "held" | string | null; people: "held" | string | null; provider: string } = { groups: null, people: null, provider: "Entra" };
const answer = <T,>(data: T, read: "held" | string | null) =>
  read === null
    ? { data, failure: null, missing: false, setData: () => {}, refresh: () => reread() }
    : { data: null, failure: read === "held" ? null : read, missing: false, setData: () => {}, refresh: () => reread() };

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) => {
    if (endpoint === "/api/provider-groups") return answer({ ...groups, provider: reads.provider }, reads.groups);
    const scope = decodeURIComponent(endpoint.split("scope=")[1] ?? "all");
    return answer(people(scope), reads.people);
  },
  useDelayed: () => true,
  mutate: async () => {
    await held;
    return sent;
  },
}));

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** What a write answers, and the read a press starts after it, which a test may hold. */
const took = { ok: true, status: 200, data: {} };
let sent: object = took;
let reread: () => unknown = () => {};

const { ApproversCard, GUEST_LINE, PeopleCard, ProviderGroupsCard, roleItemsAt } = await import("./PeopleCards");

afterEach(() => {
  cleanup();
  reads.groups = null;
  reads.people = null;
  reads.provider = "Entra";
  held = null;
  sent = took;
  reread = () => {};
  extra = [];
  vi.restoreAllMocks();
});

describe("the people cards", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <>
        <PeopleCard scopeKey="product:product-1" name="Fixture product" />
        <ApproversCard scopeKey="product:product-1" name="Fixture product" />
        <ProviderGroupsCard />
      </>,
    );
    await expectAccessible(document.body, "PeopleCards");
  });

  it("takes Set at All clients a 44pt box below lg, claiming the card's padding (AFK-7794)", () => {
    render(<ApproversCard scopeKey="product:product-1" name="Fixture product" />);
    const link = screen.getByRole("link", { name: "Set at All clients" });
    expect(link.getAttribute("href")).toBe("/settings#provider-groups");
    for (const c of ["-my-3", "min-h-11", "items-center", "lg:my-0", "lg:min-h-0"]) expect(link.classList).toContain(c);
  });

  it("reads as accessible to axe at All clients, with Add person open (Q8)", async () => {
    render(<PeopleCard scopeKey="all" />);
    fireEvent.click(screen.getByRole("button", { name: /Add person/ }));
    await screen.findByRole("dialog");
    await expectAccessible(document.body, "PeopleCards");
  });

  it("reads as accessible to axe with Map a group open (Q8)", async () => {
    render(<ProviderGroupsCard />);
    fireEvent.click(screen.getByRole("button", { name: /Group/ }));
    await screen.findByRole("dialog");
    await expectAccessible(document.body, "PeopleCards");
  });
});

// AFK-9161. The provider groups card is drawn only on a hub with its reads
// in; a first read that failed says so in the shared line where it goes.
describe("the provider groups card when a read fails (AFK-9161)", () => {
  const failure = "afk didn't answer in time (HTTP 504).";

  it("names the identity provider when the groups read failed", async () => {
    reads.groups = failure;
    const { container } = render(<ProviderGroupsCard />);
    const line = screen.getByRole("status");
    expect(line.classList).toContain("text-muted-foreground");
    expect(line.textContent).toBe(`The identity provider's groups couldn't be read. ${failure}`);
    expect(container.textContent).toBe(line.textContent);
    await expectAccessible(document.body, "PeopleCards");
  });

  it("names the provider the groups gave when only the people read failed", async () => {
    reads.people = failure;
    reads.provider = "Okta";
    render(<ProviderGroupsCard />);
    const line = screen.getByRole("status");
    expect(line.classList).toContain("text-muted-foreground");
    expect(line.textContent).toBe(`Okta groups couldn't be read. ${failure}`);
    await expectAccessible(document.body, "PeopleCards");
  });

  it("draws nothing while the reads are held", () => {
    reads.groups = "held";
    reads.people = "held";
    const { container } = render(<ProviderGroupsCard />);
    expect(container.textContent).toBe("");
  });
});

// AFK-9850. Each dialog's press turns to the act's own word while its write
// is out, locked but keeping focus, as the UX standard's *A press says what
// it is doing until afk answers* has it.
describe("a dialog's press while its write is out (AFK-9850)", () => {
  let answer = () => {};
  const hold = () => {
    held = new Promise((resolve) => (answer = resolve));
  };
  async function press(name: string, word: string) {
    const button = screen.getByRole("button", { name });
    // The dialog puts focus in itself as it opens; the press takes it from there.
    await vi.waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `PeopleCards ${word}`);
    await act(async () => answer());
  }
  async function openRole(person: string, item: string) {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: `More for ${person}` }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: item }));
    });
    await screen.findByRole("dialog");
  }

  it("reads Adding… on Add", async () => {
    hold();
    render(<PeopleCard scopeKey="all" />);
    fireEvent.click(screen.getByRole("button", { name: /Add person/ }));
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Person" }));
    });
    const option = await screen.findByRole("option", { name: /Example Newcomer/ });
    // Base UI's select picks an option on the pointer's press and release, not a bare click.
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.mouseDown(option);
      fireEvent.pointerUp(option, { pointerType: "mouse" });
      fireEvent.mouseUp(option);
      fireEvent.click(option);
    });
    await press("Add", "Adding…");
  });

  it("reads Giving… on Give role", async () => {
    hold();
    render(<PeopleCard scopeKey="product:product-1" name="Fixture product" />);
    await openRole("Example Viewer", "Give a role here…");
    await press("Give role", "Giving…");
  });

  it("reads Changing… on Change role", async () => {
    hold();
    render(<PeopleCard scopeKey="product:product-1" name="Fixture product" />);
    await openRole("Example Member", "Change role…");
    await press("Change role", "Changing…");
  });

  it("reads Mapping… on Map group", async () => {
    hold();
    render(<ProviderGroupsCard />);
    fireEvent.click(screen.getByRole("button", { name: /Group/ }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText(/Group or app-role value/), { target: { value: "fixture-admins" } });
    await press("Map group", "Mapping…");
  });
});

// AFK-11246. A press that fails reads in its region as role="alert", never
// the browser's alert(): a row menu's Remove on the row it acts on, a
// dialog's press inside the dialog. A press's word stands until the read it
// starts has landed.
describe("a press that fails, and the read a press starts (AFK-11246)", () => {
  const unreached = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
  async function menu(name: string, item: string) {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: `More for ${name}` }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: item }));
    });
  }
  function deferred() {
    let resolve = () => {};
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("reads a person's failed Remove on their row", async () => {
    sent = unreached;
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<PeopleCard scopeKey="product:product-1" name="Fixture product" />);
    await menu("Example Member", "Remove from here");
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not remove Example Member: afk couldn't be reached.");
    expect(line.closest("li")?.textContent).toContain("Example Member");
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads a mapping's failed Remove on its row", async () => {
    sent = unreached;
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<ProviderGroupsCard />);
    await menu("fixture-viewers", "Remove");
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not remove fixture-viewers: afk couldn't be reached.");
    expect(line.closest("li")?.textContent).toContain("fixture-viewers");
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads a dialog's failed press inside the dialog", async () => {
    sent = unreached;
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<ProviderGroupsCard />);
    fireEvent.click(screen.getByRole("button", { name: /Group/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText(/Group or app-role value/), { target: { value: "fixture-admins" } });
    fireEvent.click(screen.getByRole("button", { name: "Map group" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(dialog.contains(line)).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads Removing… on a row until the card's read after it lands", async () => {
    const read = deferred();
    reread = () => read.promise;
    render(<PeopleCard scopeKey="product:product-1" name="Fixture product" />);
    await menu("Example Member", "Remove from here");
    const word = await screen.findByText("Removing…");
    // afk has answered; the read the press started is out.
    await act(async () => {});
    expect(word.isConnected).toBe(true);
    await act(async () => read.resolve());
    await vi.waitFor(() => expect(screen.queryByText("Removing…")).toBeNull());
  });

  it("reads Mapping… in its dialog until the card's read after it lands", async () => {
    const read = deferred();
    reread = () => read.promise;
    render(<ProviderGroupsCard />);
    fireEvent.click(screen.getByRole("button", { name: /Group/ }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText(/Group or app-role value/), { target: { value: "fixture-admins" } });
    fireEvent.click(screen.getByRole("button", { name: "Map group" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Mapping…" })).toBeTruthy();
    await act(async () => read.resolve());
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

// AFK-14304: Guest, held only at a client, and those named before their first sign-in.
describe("Guest on People (AFK-14304)", () => {
  it("offers Guest at a client alone, with its line", () => {
    expect(Object.values(roleItemsAt("client:client-1"))).toEqual(["Admin", "Member", "Viewer", "Guest", "Production approver", "Policy approver", "Guardrail approver"]);
    expect(Object.values(roleItemsAt("product:product-1"))).not.toContain("Guest");
    expect(Object.values(roleItemsAt("all"))).not.toContain("Guest");
    expect(GUEST_LINE).toBe("Sees and acts on only what’s addressed to them: their teams, Asks assigned to them, and questions that name them.");
  });

  it("lists someone named before their first sign-in as a Guest who hasn't signed in yet, whom an Admin takes back", async () => {
    extra = [
      {
        person: { id: "pending:e1", name: "Maria Costa", email: "maria.costa@acme.example", lastSeenAt: null },
        role: { role: "guest", from: { scope: "This client", source: { kind: "grant", grantId: "", by: { id: "person-1", name: "Example Admin" }, at } } },
        holds: [],
        grantHere: null,
        chart: false,
        pending: true,
        pendingGuest: { id: "e1", team: "Brand and content", asHolder: true, expiresAt: at },
      },
    ];
    render(<PeopleCard scopeKey="client:client-1" name="Fixture client" />);
    const row = screen.getByText("Maria Costa").closest("li")!;
    expect(row.textContent).toContain("Guest");
    expect(row.textContent).toContain("hasn't signed in yet · holder of Brand and content");
    fireEvent.click(screen.getByRole("button", { name: "More for Maria Costa" }));
    expect(await screen.findByRole("menuitem", { name: /Take back the Guest seat/ })).toBeTruthy();
    await expectAccessible(document.body, "PeopleCards");
  });
});
