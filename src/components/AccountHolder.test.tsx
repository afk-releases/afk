// @vitest-environment jsdom
//
// AFK-2804, Q8. A subscription's holder line and the holder dialog with its picker open, read as accessible to axe.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountWithClients } from "@/lib/domain/clients";
import { NO_BUDGETS } from "@/lib/domain/clients";
import { expectAccessible } from "./test-a11y";

const holds = {
  current: { id: "acc-1", name: "Fixture subscription", provider: "subscription", isDefault: true },
  clientId: "client-1",
  warnings: { "acc-1": "Work owned by anyone but Example Owner waits on this account." },
};
const row = (id: string, name: string, role: "admin" | "member" | null) => ({
  person: { id, name, email: null, lastSeenAt: null },
  role: role ? { role, from: { scope: "All clients", source: { kind: "grant" } } } : null,
  holds: [],
  grantHere: null,
  chart: false,
  pending: false,
});
const people = {
  people: [row("person-1", "Example Owner", "admin"), row("person-2", "Example Member", "member"), row("person-3", "Example Admin", "admin")],
  candidates: [
    { id: "person-1", name: "Example Owner", email: "owner@example.com" },
    { id: "person-2", name: "Example Member", email: null },
  ],
};

vi.mock("@/lib/client-data", () => ({
  useDetail: (url: string) => ({ data: url.startsWith("/api/people") ? people : holds, refresh: () => {} }),
  mutate: async () => {
    await held;
    return answer;
  },
}));

const OK = { ok: true, status: 200, data: { accounts: [] } } as { ok: boolean; status: number; data: unknown; line?: string };
/** What afk answers a save; a test sets a failure. */
let answer = OK;

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;

const { HolderDialog, HolderLine } = await import("./AccountHolder");

afterEach(() => {
  cleanup();
  held = null;
  answer = OK;
  vi.restoreAllMocks();
});

const account = (over: Partial<AccountWithClients> = {}): AccountWithClients => ({
  id: "acc-1",
  name: "Fixture subscription",
  provider: "subscription",
  tokenPath: "/tmp/fixture-token",
  providerSettings: {} as AccountWithClients["providerSettings"],
  modelMap: {},
  isDefault: true,
  tokenRefusedAt: null,
  holder: { id: "person-1", name: "Example Owner" },
  budgets: NO_BUDGETS,
  providerStop: null,
  usageLimit: null,
  credentialUnreadable: null,
  toolsByCommand: false,
  createdAt: "2026-10-01T09:00:00.000Z",
  clients: [{ id: "client-1", name: "Acme", slug: "acme" }],
  products: [],
  inheriting: [],
  ...over,
});

describe("a subscription's holder", () => {
  it("reads as accessible to axe: held and unheld (Q8)", async () => {
    render(
      <>
        <HolderLine account={account()} />
        <HolderLine account={account({ id: "acc-2", holder: null })} />
      </>,
    );
    expect(screen.getByText("Held by Example Owner")).toBeTruthy();
    expect(screen.getByText(/Nobody holds this subscription yet/)).toBeTruthy();
    await expectAccessible(document.body, "AccountHolder");
  });

  it("reads as accessible to axe with the holder dialog and its picker open (Q8)", async () => {
    render(<HolderDialog account={account()} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog")).toBeTruthy();
    await expectAccessible(document.body, "AccountHolder dialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Holder" }));
    });
    expect(await screen.findByRole("option", { name: "Example Member" })).toBeTruthy();
    await expectAccessible(document.body, "AccountHolder picker");
  });
});

/* AFK-8557: an account no pool holds runs no work whoever holds it, so it asks for no holder; one any pool holds still does. */
describe("an account with no holder, by the pools that hold it (AFK-8557)", () => {
  const unpooled = { holder: null, isDefault: false, clients: [], products: [] };

  it("warns nothing on an account in no pool, subscription or Kiro", () => {
    const { container } = render(
      <>
        <HolderLine account={account(unpooled)} />
        <HolderLine account={account({ ...unpooled, id: "acc-2", provider: "kiro" })} />
      </>,
    );
    expect(container.textContent).toBe("");
  });

  it.each([
    ["All clients", { isDefault: true }],
    ["a client", { clients: [{ id: "client-1", name: "Acme", slug: "acme" }] }],
    ["a product", { products: [{ id: "product-1", name: "Shop", slug: "shop" }] }],
  ])("keeps the warning where %s holds it", (_level, pooled) => {
    render(<HolderLine account={account({ ...unpooled, ...pooled })} />);
    expect(screen.getByText("Nobody holds this subscription yet, so work on it can't start. Name a holder.")).toBeTruthy();
  });
});

/* AFK-8027: a Kiro account says its seat is one person's, and one that runs on a sign-in lists only the people who
   can sign in there, Admins at All clients, and says a change of holder ends its sign-in. */
describe("a Kiro account's holder (AFK-8027)", () => {
  const kiro = (over: Partial<AccountWithClients> = {}) =>
    account({
      provider: "kiro",
      providerSettings: { region: "eu-central-1", signIn: { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by: "person-1", at: "2026-11-18T00:00:00.000Z" } },
      ...over,
    });

  it("names nobody in a Kiro account's words", () => {
    render(<HolderLine account={kiro({ holder: null })} />);
    expect(screen.getByText("Nobody holds this account yet, so work on it can't start. Name a holder.")).toBeTruthy();
  });

  it("lists only the Admins at All clients for a sign-in, and says a change ends it", async () => {
    render(<HolderDialog account={kiro()} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByText(/A Kiro seat is one person.s, and only their work runs on it/)).toBeTruthy();
    expect(screen.getByText("Changing the holder ends the sign-in, and the new holder signs in as themselves.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Holder" }));
    });
    expect(await screen.findByRole("option", { name: "Example Admin" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Example Member/ })).toBeNull();
    await expectAccessible(document.body, "AccountHolder sign-in picker");
  });
});

// AFK-10591. Save turns to Saving… while its write is out, locked but keeping
// focus, as the UX standard's *A press says what it is doing until afk answers* has it.
describe("the holder dialog while its write is out (AFK-10591)", () => {
  it("reads Saving… on Save", async () => {
    let answer = () => {};
    held = new Promise((resolve) => (answer = resolve));
    render(<HolderDialog account={account()} onClose={() => {}} onSaved={() => {}} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Holder" }));
    });
    const option = await screen.findByRole("option", { name: "Example Member" });
    // Base UI's select picks an option on the pointer's press and release, not a bare click.
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.mouseDown(option);
      fireEvent.pointerUp(option, { pointerType: "mouse" });
      fireEvent.mouseUp(option);
      fireEvent.click(option);
    });
    const button = screen.getByRole("button", { name: "Save" });
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe("Saving…");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, "HolderDialog Saving…");
    await act(async () => answer());
  });
});

// AFK-11246: a save afk never got reads in the dialog, as role="alert", and the dialog stays.
describe("the holder dialog whose save failed (AFK-11246)", () => {
  it("reads the failure in the dialog, never in the browser's alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    answer = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const saved = vi.fn();
    render(<HolderDialog account={account()} onClose={() => {}} onSaved={saved} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Holder" }));
    });
    const option = await screen.findByRole("option", { name: "Example Member" });
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.mouseDown(option);
      fireEvent.pointerUp(option, { pointerType: "mouse" });
      fireEvent.mouseUp(option);
      fireEvent.click(option);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("dialog").contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(saved).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });
});
