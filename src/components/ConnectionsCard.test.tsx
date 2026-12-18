// @vitest-environment jsdom
//
// AFK-2649, AFK-9810. Settings › Connections on a product: what it uses of
// its client's connections (`product-unmanaged.html`, `product-managed.html`),
// each in the act's words and naming the connection it goes through, with
// ⋯ holding Change where… and Stop using…. An unmanaged product has *+ Use a
// connection*; a managed one lists its uses, none yet, and has none. Until
// /connections answers it claims no rows: Loading…, then the shared line
// where the first read failed (AFK-8506). Accessible to axe as it stands and
// with the dialog open.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/domain/products";
import type { ConnectionView } from "@/lib/connections/connect";
import type { ConnectionChoice } from "./ConnectionsCard";
import { expectAccessible } from "./test-a11y";
import { SightProvider } from "./SightProvider";
import type { Sight } from "@/lib/sight";

const uses: ConnectionView[] = [
  {
    id: "u-code",
    connectionId: "k-gh",
    kind: "code",
    tool: "github",
    toolName: "GitHub",
    place: "example/fixture-api",
    public: false,
    identity: { kind: "app", name: "afk-reader" },
    identityLine: "afk-reader, an app installation",
    lapsesAt: null,
    checkedAt: new Date("2026-11-02T08:00:00.000").toISOString(),
    connectionName: "example on GitHub",
    signIn: "afk's reader App",
    act: "reads fixture-api",
    purpose: "mirror",
  },
  {
    id: "u-tracker",
    connectionId: "k-jira",
    kind: "tracker",
    tool: "jira",
    toolName: "Jira",
    place: "example.atlassian.net/FIX",
    public: false,
    identity: { kind: "service", name: "afk-fixture" },
    identityLine: "afk-fixture, a service account",
    lapsesAt: new Date("2027-02-03T00:00:00.000").toISOString(),
    checkedAt: new Date("2026-11-02T08:00:00.000").toISOString(),
    connectionName: "example.atlassian.net on Jira",
    signIn: "A service account",
    act: "files in project FIX",
    purpose: "tracker",
  },
];
const choices: ConnectionChoice[] = [
  { id: "k-gh", name: "example on GitHub", signIn: "afk's reader App", tool: "github", reach: "example", kinds: ["code", "tracker"], identityLine: "afk-reader, an app installation" },
  { id: "k-wiki", name: "example.atlassian.net on Confluence", signIn: "A service account", tool: "confluence", reach: "example.atlassian.net", kinds: ["wiki"], identityLine: "afk-fixture, a service account" },
  { id: "k-key", name: "git.example.dev", signIn: "A deploy key", tool: "git", reach: "ssh://git.example.dev", kinds: [], lands: true, identityLine: "A deploy key for git.example.dev" },
];

/** A managed product's land use, and one its client set for every product (AFK-9811). */
const lands: ConnectionView[] = [
  {
    id: "u-land",
    connectionId: "k-key",
    kind: "code",
    tool: "git",
    toolName: "Git over HTTPS",
    place: "ssh://git.example.dev/shop/web",
    public: false,
    identity: { kind: "key", name: "git.example.dev" },
    identityLine: "A deploy key for git.example.dev",
    lapsesAt: null,
    checkedAt: new Date("2026-11-02T08:00:00.000").toISOString(),
    connectionName: "git.example.dev",
    signIn: "A deploy key",
    act: "lands on shop/web",
    purpose: "land",
  },
  {
    id: "u-every",
    connectionId: "k-key",
    kind: "code",
    tool: "git",
    toolName: "Git over HTTPS",
    place: "ssh://git.example.dev/shop/legacy",
    public: false,
    identity: { kind: "key", name: "git.example.dev" },
    identityLine: "A deploy key for git.example.dev",
    lapsesAt: null,
    checkedAt: new Date("2026-11-02T08:00:00.000").toISOString(),
    connectionName: "git.example.dev",
    signIn: "A deploy key",
    act: "lands on shop/legacy",
    purpose: "land",
    everyProduct: true,
  },
];

/** A managed product's publish use (AFK-14487): the client's Confluence connection, named alone. */
const publishUse: ConnectionView = {
  id: "u-publish",
  connectionId: "k-wiki",
  kind: "wiki",
  tool: "confluence",
  toolName: "Confluence",
  place: "example.atlassian.net",
  public: false,
  identity: { kind: "service", name: "afk-fixture" },
  identityLine: "afk-fixture, a service account",
  lapsesAt: null,
  checkedAt: new Date("2026-11-02T08:00:00.000").toISOString(),
  connectionName: "example.atlassian.net on Confluence",
  signIn: "A service account",
  act: "publishes artefacts to example.atlassian.net",
  purpose: "publish",
};

// The card's read, which a press awaits before its word lifts (AFK-11892): it lands at once unless a case holds it.
const refresh = vi.fn(() => Promise.resolve());
const detail = { connections: uses, held: false, failure: null as string | null };
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({
    data: detail.held ? null : { connections: detail.connections, choices, client: { id: "c1", name: "Example Ltd", slug: "example" } },
    setData: vi.fn(),
    missing: false,
    failure: detail.held ? detail.failure : null,
    refresh,
  }),
  useDelayed: () => true,
}));
const sent: { url: string; method: string; body?: unknown }[] = [];
vi.mock("./useWrite", () => ({
  useWrite: (method: string, url: string) => async (opts: { body?: unknown } = {}) => {
    sent.push({ method, url, body: opts.body });
    if (String((opts.body as { place?: string } | undefined)?.place ?? "").startsWith("other/")) {
      const line = "other/fixture-api isn't under example, which this connection reaches, so afk won't use it there.";
      return { ok: false, status: 409, data: { error: line }, line };
    }
    return { ok: true, status: 200, data: {} };
  },
}));
vi.mock("next/link", () => ({ default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) => <a href={href} className={className}>{children}</a> }));

const { default: ConnectionsCard } = await import("./ConnectionsCard");

afterEach(() => {
  cleanup();
  detail.connections = uses;
  detail.held = false;
  detail.failure = null;
  sent.length = 0;
  refresh.mockClear();
});

/** A read that lands only when the case says so. */
function heldRead() {
  let land!: () => void;
  const read = new Promise<void>((resolve) => (land = resolve));
  return { read, land };
}

const unmanaged = { id: "p1", name: "Fixture API", managed: false } as Product;
const managed = {
  id: "p2",
  name: "checkout",
  managed: true,
  repos: [
    { name: "web", remoteUrl: "git@git.example.dev:shop/web.git" },
    { name: "api", remoteUrl: "git@git.example.dev:shop/api.git" },
    { name: "site", remoteUrl: "https://github.com/example/site" },
  ],
} as Product;
const card = (product: Product) => <ConnectionsCard product={product} clientName="Example Ltd" clientHref="/c/example/settings#connections" />;

describe("a product's Settings › Connections", () => {
  it("lists each use in the act's words, naming the connection it goes through (Q8)", async () => {
    render(card(unmanaged));
    expect(screen.getByText("Reads fixture-api")).toBeTruthy();
    expect(screen.getByText("through example on GitHub · afk's reader App")).toBeTruthy();
    expect(screen.getByText("Files in project FIX")).toBeTruthy();
    expect(screen.getByText("through example.atlassian.net on Jira · A service account")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Example Ltd’s Settings" }).getAttribute("href")).toBe("/c/example/settings#connections");
    expect(screen.getByRole("button", { name: "+ Use a connection" })).toBeTruthy();
    await expectAccessible(document.body, "ConnectionsCard");
  });

  it("uses one of the client's connections for the wiki, its space behind the connection's site", async () => {
    render(card(unmanaged));
    fireEvent.click(screen.getByRole("button", { name: "+ Use a connection" }));
    // The kinds it has a use of are taken: the dialog opens on the wiki.
    expect(screen.getByRole("radio", { name: "Wiki" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "FIX" } });
    await expectAccessible(document.body, "ConnectionsCard, Use open");
    fireEvent.click(screen.getByRole("button", { name: "Check and use" }));
    await waitFor(() =>
      expect(sent[0]).toEqual({ method: "POST", url: "/api/products/p1/connections", body: { connectionId: "k-wiki", kind: "wiki", place: "example.atlassian.net/FIX", public: false } }),
    );
    expect(refresh).toHaveBeenCalled();
  });

  it("changes where a use reaches, showing a place outside its connection refused", async () => {
    render(card(unmanaged));
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "More for Code" })[0]);
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Change where…" }));
    });
    fireEvent.change(screen.getByLabelText("Repos"), { target: { value: "other/fixture-api" } });
    fireEvent.click(screen.getByRole("button", { name: "Check and save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("other/fixture-api isn't under example, which this connection reaches, so afk won't use it there.");
    expect(sent[0]).toMatchObject({ method: "PATCH", url: "/api/products/p1/connections/u-code", body: { place: "other/fixture-api" } });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("stops a use once confirmed", async () => {
    render(card(unmanaged));
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "More for Tracker" })[0]);
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Stop using…" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Stop using" }));
    await waitFor(() => expect(sent[0]).toMatchObject({ method: "DELETE", url: "/api/products/p1/connections/u-tracker" }));
  });

  it("lists a managed product's uses, none yet, with Use a connection (AFK-9811)", () => {
    detail.connections = [];
    render(card(managed));
    expect(screen.getByText("checkout uses none of Example Ltd’s connections yet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "+ Use a connection" })).toBeTruthy();
  });

  it("shows a managed product's land uses, one its client set for every product read-only (AFK-9811)", async () => {
    detail.connections = lands;
    render(card(managed));
    expect(screen.getAllByText("Lands on")).toHaveLength(2);
    expect(screen.getByText("shop/web")).toBeTruthy();
    expect(screen.getByText("shop/legacy")).toBeTruthy();
    expect(screen.getAllByText("through git.example.dev · A deploy key")).toHaveLength(2);
    expect(screen.getByText(/Set for every product of Example Ltd, in/)).toBeTruthy();
    // Only the product's own use has a menu, and it offers no Change where….
    expect(screen.getAllByRole("button", { name: "More for Lands on" })).toHaveLength(2);
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "More for Lands on" })[0]);
    });
    expect(screen.queryByRole("menuitem", { name: "Change where…" })).toBeNull();
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Stop using…" }));
    });
    expect(screen.getByText(/afk stops pushing shop\/web through it, or opening pull requests there, and each repo lands by its own remote again/)).toBeTruthy();
    await expectAccessible(document.body, "ConnectionsCard, managed");
  });

  it("lands some of a managed product's repos through a git connection, offering those on its host (AFK-9811)", async () => {
    detail.connections = [];
    render(card(managed));
    fireEvent.click(screen.getByRole("button", { name: "+ Use a connection" }));
    expect(screen.getByRole("radio", { name: "Lands on" }).getAttribute("aria-checked")).toBe("true");
    // The repo whose remote is on GitHub isn't offered for a connection on git.example.dev.
    expect(screen.queryByLabelText(/^site/)).toBeNull();
    fireEvent.click(screen.getByLabelText(/^web/));
    await expectAccessible(document.body, "ConnectionsCard, land open");
    fireEvent.click(screen.getByRole("button", { name: "Check and use" }));
    await waitFor(() => expect(sent[0]).toEqual({ method: "POST", url: "/api/products/p2/connections", body: { connectionId: "k-key", purpose: "land", repos: ["web"] } }));
    expect(refresh).toHaveBeenCalled();
  });

  it("offers an Admin of the client Publishes artefacts, picking a Confluence connection and nothing else (AFK-14487)", async () => {
    detail.connections = [];
    render(card({ ...managed, clientId: "c1" } as Product));
    fireEvent.click(screen.getByRole("button", { name: "+ Use a connection" }));
    fireEvent.click(screen.getByRole("radio", { name: "Publishes artefacts" }));
    expect(screen.getByText(/An Admin of the product publishes each artefact through it/)).toBeTruthy();
    expect(screen.queryByText("Repos")).toBeNull();
    await expectAccessible(document.body, "ConnectionsCard, publish open");
    fireEvent.click(screen.getByRole("button", { name: "Check and use" }));
    await waitFor(() => expect(sent[0]).toEqual({ method: "POST", url: "/api/products/p2/connections", body: { connectionId: "k-wiki", purpose: "publish" } }));
  });

  it("offers an Admin of the product alone no Publishes artefacts, and no change or stop of the use (AFK-14487)", async () => {
    detail.connections = [publishUse];
    const productAdmin = { all: null, clients: { c1: "member" }, products: { p2: "admin" } } as Sight;
    render(<SightProvider sight={productAdmin}>{card({ ...managed, clientId: "c1" } as Product)}</SightProvider>);
    expect(screen.getByText("Publishes")).toBeTruthy();
    expect(screen.getByText("artefacts to example.atlassian.net")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More for Publishes" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "+ Use a connection" }));
    expect(screen.queryByRole("radio", { name: "Publishes artefacts" })).toBeNull();
  });

  it("lets an Admin of the client change which connection publishes, and stop it, never reading Wiki (AFK-14487)", async () => {
    detail.connections = [publishUse];
    render(card({ ...managed, clientId: "c1" } as Product));
    expect(screen.queryByText("Wiki")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "More for Publishes" })[0]);
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Change where…" }));
    });
    expect(screen.getByRole("heading", { name: "Change which connection checkout publishes artefacts through" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check and use" }));
    await waitFor(() => expect(sent[0]).toEqual({ method: "POST", url: "/api/products/p2/connections", body: { connectionId: "k-wiki", purpose: "publish" } }));
    cleanup();
    render(card({ ...managed, clientId: "c1" } as Product));
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "More for Publishes" })[0]);
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Stop using…" }));
    });
    expect(screen.getByRole("heading", { name: "Stop using example.atlassian.net on Confluence for checkout’s artefacts?" })).toBeTruthy();
    expect(screen.getByText(/The pages afk published stay in Confluence/)).toBeTruthy();
  });

  it("claims no rows until /connections answers, then says it couldn't be read (AFK-8506)", () => {
    detail.held = true;
    const { unmount } = render(card(unmanaged));
    expect(screen.getByText("Loading…")).toBeTruthy();
    unmount();
    detail.failure = "afk couldn't be reached.";
    render(card(unmanaged));
    expect(screen.getByRole("status").textContent).toBe("Connections couldn't be read. afk couldn't be reached.");
  });

  // AFK-11892: Stopping… stands after afk answers the stop, and the dialog closes only once the connections are read back.
  it("keeps Stopping… and the dialog open until the connections are read back after the stop", async () => {
    render(card(unmanaged));
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "More for Tracker" })[0]);
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Stop using…" }));
    });
    const { read, land } = heldRead();
    refresh.mockReturnValueOnce(read);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop using" }));
    });
    expect(sent[0]).toMatchObject({ method: "DELETE", url: "/api/products/p1/connections/u-tracker" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    const held = screen.getByRole("button", { name: "Stopping…" });
    expect(held.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("button", { name: "Stop using" })).toBeNull();
    await act(async () => land());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Stopping…")).toBeNull();
  });

  // AFK-11892: Checking… stands after afk answers the use, and the dialog closes only once the connections are read back.
  it("keeps Checking… and the dialog open until the connections are read back after a use", async () => {
    render(card(unmanaged));
    fireEvent.click(screen.getByRole("button", { name: "+ Use a connection" }));
    fireEvent.change(screen.getByLabelText("Space"), { target: { value: "FIX" } });
    const { read, land } = heldRead();
    refresh.mockReturnValueOnce(read);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check and use" }));
    });
    expect(sent[0]).toMatchObject({ method: "POST", url: "/api/products/p1/connections" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    const held = screen.getByRole("button", { name: "Checking…" });
    expect(held.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("button", { name: "Check and use" })).toBeNull();
    await act(async () => land());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Checking…")).toBeNull();
  });
});
