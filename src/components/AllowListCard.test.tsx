// @vitest-environment jsdom
//
// AFK-2052, Q8. A product's allow-list card reads as accessible to axe with
// hosts of its own, Reading CI on, research suggestions and what else it
// reaches; and with a suggestion's Add open, inspected, its methods and
// selects shown. A host is added free-hand or removed only by a session's
// card (TODO-73), so neither is offered here.

import { act as actOn, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/domain/products";
import { rowLines } from "@/lib/gateway/allow-list";
import type { AllowListRow, AllowListView, ClientAllowListView } from "@/lib/gateway/allow-list-view";
import type { Sight } from "@/lib/sight";
import { WHY_MAX, tooLongWords } from "@/lib/typed-bounds";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

const view: AllowListView = {
  readingCi: true,
  ci: { at: "2026-10-22T09:00:00.000Z", repos: ["example/fixture"], expiresAt: null, error: "the token could not be minted" },
  entries: [
    { host: "api.example.com", port: 443, mode: "inspect", lines: ["GET, POST on /v1"], why: "Its own API", addedBy: "Fixture Admin", updatedAt: "2026-10-20T09:00:00.000Z" },
    { host: "files.example.org", port: 8443, mode: "tunnel", lines: [], why: "", addedBy: "Fixture Admin", updatedAt: "2026-10-20T09:00:00.000Z" },
  ],
  siblings: [{ host: "cdn.example.net", port: 443, product: "Fixture sibling" }],
  base: ["registry.npmjs.org", "github.com"],
  suggestions: [
    { host: "docs.example.com", fetches: 12, days: 3, verdict: "safe", why: "A documentation site" },
    { host: "blog.example.com", fetches: 4, days: 2, verdict: null, why: null },
  ],
  variables: ["FIXTURE_TOKEN"],
  reads: [
    { hosts: "github.com / api.github.com", github: true, whole: true, under: "acme", client: "Acme", connection: "acme on GitHub" },
    { hosts: "gitlab.acme.dev", github: false, whole: false, under: "pay/api", client: "Acme", connection: "gitlab.acme.dev" },
  ],
  client: {
    name: "Acme",
    entries: [
      { host: "mirror.acme.dev", port: 443, mode: "inspect", lines: ["GET, HEAD", "Anything else is refused"], why: "The package mirror", addedBy: "FIX-1", updatedAt: "2026-10-20T09:00:00.000Z", own: false },
      { host: "api.example.com", port: 443, mode: "tunnel", lines: [], why: "Acme's API", addedBy: "FIX-2", updatedAt: "2026-10-20T09:00:00.000Z", own: true },
    ],
  },
};

/** The client's own list, as its Settings card reads it (AFK-11819). */
let clientView: ClientAllowListView = { entries: view.client.entries.map(({ own: _own, ...e }) => e) };

// Each write the card sends, its URL and body (AFK-8984).
const sent: { url: string; body: unknown }[] = [];
vi.mock("@/lib/client-data", () => ({
  useDetail: (url: string) => ({ data: url.startsWith("/api/clients/") ? clientView : view, refresh: () => reading() }),
  mutate: async (url: string, opts: { body?: unknown }) => {
    sent.push({ url, body: opts?.body });
    await held;
    return { ok: true, status: 200, data: {} };
  },
}));

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** The card's read of its own URL: where set, refresh() waits on it. */
let reading: () => unknown = () => {};

const { default: AllowListCard, ClientAllowListCard } = await import("./AllowListCard");

afterEach(() => {
  cleanup();
  held = null;
  reading = () => {};
});

const product = { id: "fixture-product", name: "Fixture product" } as Product;
const clientHref = "/clients/acme/settings#allow-list";

describe("the Allow-list card", () => {
  it("shows each read use of its client's as an entry every session reads through, in the words table's words (AFK-9815)", () => {
    render(<AllowListCard product={product} clientHref={clientHref} />);
    expect(screen.getByText("github.com / api.github.com")).toBeTruthy();
    expect(screen.getAllByText("Read by every session")).toHaveLength(2);
    expect(screen.getByText(/GET, and git fetch, under acme · puts in Acme’s key from acme on GitHub\. Anything else there passes with no key\./)).toBeTruthy();
    expect(screen.getByText(/Git fetch of pay\/api · puts in Acme’s key from gitlab\.acme\.dev\. Anything else there is refused\./)).toBeTruthy();
  });

  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<AllowListCard product={product} clientHref={clientHref} />);
    expect(screen.queryByRole("button", { name: "Add a host" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    await expectAccessible(document.body, "AllowListCard");
  });

  it("reads as accessible to axe with a suggestion's Add open, inspected (Q8)", async () => {
    render(<AllowListCard product={product} clientHref={clientHref} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    expect((await screen.findByRole("textbox", { name: "Host" }) as HTMLInputElement).value).toBe("docs.example.com");
    fireEvent.click(await screen.findByRole("radio", { name: "Inspected" }));
    // Each method's checkbox lies over its label, 44pt tall below lg (AFK-6858); the pickers are
    // the design system's, 44pt below lg, whose values wrap rather than cut (AFK-10157).
    const get = screen.getByRole("checkbox", { name: "GET" });
    expect(get.className).toContain("absolute inset-0 size-full");
    expect(get.closest("label")!.className.split(/\s+/)).toEqual(expect.arrayContaining(["relative", "min-h-11", "lg:min-h-6"]));
    for (const name of ["Credential put in", "As"]) expect(screen.getByRole("combobox", { name }).dataset.slot).toBe("select-trigger");
    await expectAccessible(document.body, "AllowListCard");
  });

  it("says at Why when it runs past its most, and adds nothing until it doesn't (AFK-8984)", async () => {
    sent.length = 0;
    render(<AllowListCard product={product} clientHref={clientHref} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    // The words sit in Why's label, so its name starts with Why and runs on.
    const why = await screen.findByRole("textbox", { name: /^Why sessions need it/ });
    fireEvent.change(why, { target: { value: "x".repeat(WHY_MAX + 1) } });
    expect(screen.getByText(tooLongWords(WHY_MAX + 1, WHY_MAX)!)).toBeTruthy();
    const add = screen.getByRole("button", { name: "Add host" });
    // Locked by base UI's focusableWhenDisabled (AFK-10591): aria-disabled, keeping focus, rather than natively disabled.
    expect(add.getAttribute("aria-disabled")).toBe("true");
    await expectAccessible(document.body, "AllowListCard");
    fireEvent.click(add);
    expect(sent).toEqual([]);
    fireEvent.change(why, { target: { value: "Its docs" } });
    expect(screen.queryByText(/Shorten it to send it/)).toBeNull();
    expect(add.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(add);
    await waitFor(() => expect(sent).toEqual([{ url: expect.stringContaining("fixture-product"), body: expect.objectContaining({ action: "add", host: "docs.example.com", why: "Its docs" }) }]));
  });
});

// AFK-2034. Settings' fieldset disables a Member's native controls, but not
// the switch, which is no form element: it reads the route's need itself.
describe("Reading CI's switch", () => {
  const as = (role: "member" | "admin"): Sight => ({ all: null, clients: {}, products: { "fixture-product": role } });
  const ci = () => screen.getByRole("switch", { name: "Reading CI" });

  it("is disabled for a Member, still showing it is on", () => {
    render(
      <SightProvider sight={as("member")}>
        <AllowListCard product={product} clientHref={clientHref} />
      </SightProvider>,
    );
    expect(ci().getAttribute("aria-disabled")).toBe("true");
    expect(ci().getAttribute("aria-checked")).toBe("true");
  });

  it("is an Admin's to flip", () => {
    render(
      <SightProvider sight={as("admin")}>
        <AllowListCard product={product} clientHref={clientHref} />
      </SightProvider>,
    );
    expect(ci().getAttribute("aria-disabled")).not.toBe("true");
  });
});

// AFK-10591. Each press that sends says so while its write is out, locked but
// keeping focus, as the UX standard's *A press says what it is doing until afk
// answers* has it; Reading CI's switch keeps its stored value with Saving… beside it.
describe("a press while its write is out (AFK-10591)", () => {
  let answer = () => {};
  const hold = () => {
    held = new Promise((resolve) => (answer = resolve));
  };
  /** Enter on the focused control, then the click a browser fires for it, which jsdom doesn't. */
  async function pressByKey(control: HTMLElement) {
    control.focus();
    await actOn(async () => {
      fireEvent.keyDown(control, { key: "Enter" });
      fireEvent.click(control);
      fireEvent.keyUp(control, { key: "Enter" });
    });
  }
  async function press(button: HTMLElement, word: string) {
    await pressByKey(button);
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `AllowListCard ${word}`);
    await actOn(async () => answer());
  }

  it("reads Dismissing… on a suggestion's Dismiss, and only on that one", async () => {
    hold();
    render(<AllowListCard product={product} clientHref={clientHref} />);
    const [first, second] = screen.getAllByRole("button", { name: "Dismiss" });
    await pressByKey(first);
    expect(second.textContent).toBe("Dismiss");
    expect(second.getAttribute("aria-disabled")).toBe("true");
    expect(first.textContent).toBe("Dismissing…");
    expect(first.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(first);
    await expectAccessible(document.body, "AllowListCard Dismissing…");
    await actOn(async () => answer());
  });

  it("reads Adding… on Add host", async () => {
    hold();
    render(<AllowListCard product={product} clientHref={clientHref} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    fireEvent.change(await screen.findByRole("textbox", { name: /^Why sessions need it/ }), { target: { value: "Its docs" } });
    await press(screen.getByRole("button", { name: "Add host" }), "Adding…");
  });

  it("reads Saving… beside Reading CI's switch, read-only and focused", async () => {
    hold();
    render(<AllowListCard product={product} clientHref={clientHref} />);
    const sw = screen.getByRole("switch", { name: "Reading CI" });
    await pressByKey(sw);
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    expect(sw.getAttribute("aria-readonly")).toBe("true");
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(sw);
    expect(screen.getByRole("switch", { name: "Reading CI" })).toBe(sw);
    await expectAccessible(document.body, "AllowListCard Saving…");
    await actOn(async () => answer());
  });
});

// AFK-11819, rows A1 to A6 of AFK-11782's plan: the client's own list on its
// Settings, read only, and on a product's card as a fold below its rows.
describe("the client's allow-list", () => {
  it("folds on a product's card as From ⟨client⟩, closed, linked up to the client's Settings, its rows below the product's own (A4)", async () => {
    render(<AllowListCard product={product} clientHref={clientHref} />);
    expect(screen.getByText(/besides afk’s base list and Acme’s allow-list\./)).toBeTruthy();
    const fold = screen.getByRole("button", { name: "From Acme · 2" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("mirror.acme.dev")).toBeNull();
    const link = screen.getByRole("link", { name: "Acme’s Settings" });
    expect(link.getAttribute("href")).toBe(clientHref);
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    const rows = ["mirror.acme.dev", "The package mirror", "Acme's API · Fixture product's own entry is used here"];
    expect(rows.filter((t) => !screen.queryByText(t))).toEqual([]);
    // Below the product's own hosts: its own api.example.com comes first in the card.
    const hosts = screen.getAllByText("api.example.com");
    expect(hosts).toHaveLength(2);
    expect(hosts[0].compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await expectAccessible(document.body, "AllowListCard From Acme");
  });

  it("reads From ⟨client⟩ · 0 with no fold where the client lists nothing", () => {
    const was = view.client;
    view.client = { name: "Acme", entries: [] };
    try {
      render(<AllowListCard product={product} clientHref={clientHref} />);
      expect(screen.getByText("From Acme · 0")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /From Acme/ })).toBeNull();
      expect(screen.getByRole("link", { name: "Acme’s Settings" })).toBeTruthy();
    } finally {
      view.client = was;
    }
  });

  it("draws the client's card with its count, its lede and its rows, and no press (A1 to A3)", async () => {
    render(<ClientAllowListCard client={{ id: "acme", name: "Acme" }} />);
    expect(screen.getByText("Allow-list · 2")).toBeTruthy();
    expect(
      screen.getByText(
        "What the sessions of every Acme product, and Acme’s own sessions, may reach on the internet besides afk’s base list. Where a host is inspected, afk puts in a credential from Acme’s Credentials card on the way out. A session on any of Acme’s products proposes a change, the Security lead of that product judges it against the product’s Security standard, and the other products’ Security leads are told.",
      ),
    ).toBeTruthy();
    const rows = ["mirror.acme.dev", "GET, HEAD · Anything else is refused"];
    expect(rows.filter((t) => !screen.queryByText(t))).toEqual([]);
    expect([...screen.queryAllByRole("button"), ...screen.queryAllByRole("switch")]).toEqual([]);
    await expectAccessible(document.body, "ClientAllowListCard");
  });

  it("says No hosts added yet. on a client's card with none", () => {
    const was = clientView;
    clientView = { entries: [] };
    try {
      render(<ClientAllowListCard client={{ id: "acme", name: "Acme" }} />);
      expect(screen.getByText("No hosts added yet.")).toBeTruthy();
      expect(screen.queryByText(/Allow-list · /)).toBeNull();
    } finally {
      clientView = was;
    }
  });
});

// AFK-13975. A tunnel passes only TLS naming its host, but on 22 and 80 (AFK-13742): the add form's hint
// says so, and a tunnel's row on product and client Settings says what passes on its port.
describe("a tunnel's words", () => {
  const tunnel = (host: string, port: number): AllowListRow => ({ host, port, mode: "tunnel", lines: rowLines({ mode: "tunnel" }, port), why: "", addedBy: "Fixture Admin", updatedAt: "2026-10-20T09:00:00.000Z" });
  const rows = [tunnel("tls.example.com", 443), tunnel("git.example.com", 22)];
  /** The words on the row whose host is `host`, below its host line. */
  const said = (host: string) => screen.getByText(host).closest("div")!.parentElement!.querySelector("p")?.textContent;

  it("says on a product's own row and on the client's what passes on its port, 443 and 22", () => {
    const was = { entries: view.entries, clientView };
    view.entries = rows;
    clientView = { entries: rows };
    try {
      render(<AllowListCard product={product} clientHref={clientHref} />);
      expect(said("tls.example.com")).toBe("Only TLS naming its host passes, unread");
      expect(said("git.example.com")).toBe("Its traffic passes unread");
      cleanup();
      render(<ClientAllowListCard client={{ id: "acme", name: "Acme" }} />);
      expect(said("tls.example.com")).toBe("Only TLS naming its host passes, unread");
      expect(said("git.example.com")).toBe("Its traffic passes unread");
    } finally {
      view.entries = was.entries;
      clientView = was.clientView;
    }
  });

  it("says at Add, tunnelled, that only TLS naming its host passes but on 22 and 80", async () => {
    render(<AllowListCard product={product} clientHref={clientHref} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    fireEvent.click(await screen.findByRole("radio", { name: "Tunnelled" }));
    expect(screen.getByText("Tunnelled passes only TLS that names the host, unread, except on ports 22 and 80, where any traffic passes unread. Inspected lets afk put a credential in, or allow only some methods and paths.")).toBeTruthy();
  });
});

// AFK-11892. Saving… stands past the write's answer until the list is read back.
it("keeps Saving… beside Reading CI until the read after the write lands, then draws it off (AFK-11892)", async () => {
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  try {
    render(<AllowListCard product={product} clientHref={clientHref} />);
    const sw = screen.getByRole("switch", { name: "Reading CI" });
    await actOn(async () => fireEvent.click(sw));
    // The write has answered; its read is out.
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    expect(sw.getAttribute("aria-readonly")).toBe("true");
    expect(sw.getAttribute("aria-checked")).toBe("true");
    await actOn(async () => {
      view.readingCi = false;
      land();
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(sw.getAttribute("aria-readonly")).not.toBe("true");
    expect(sw.getAttribute("aria-checked")).toBe("false");
  } finally {
    view.readingCi = true;
  }
});
