// @vitest-environment jsdom
//
// AFK-9812. An installation of afk's GitHub App on a client's Settings ›
// Connections (`client-connections.html`): its row on the model-account
// row, what it lands on, and beneath it each of the client's products'
// repos it reaches that still lands by its own remote, with *Land through
// it*. + Connection offers afk's GitHub App first (`client-kinds.html`),
// and where the App can't check who installs it, says an Admin at All
// clients gives each installation. Accessible to axe.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientConnectionView } from "@/lib/connections/connect";
import { expectAccessible } from "./test-a11y";

const at = new Date("2026-11-24T08:00:00.000").toISOString();
const app: ClientConnectionView = {
  id: "k-app",
  clientId: "c1",
  tool: "github-app",
  toolName: "GitHub",
  reach: "harbour",
  name: "harbour on GitHub",
  signIn: "afk's GitHub App",
  identity: { kind: "app", name: "afk-fixture" },
  identityLine: "afk-fixture, an app installation",
  lapsesAt: null,
  checkedAt: at,
  kinds: [],
  uses: [{ id: "u1", productId: "p1", productName: "checkout", productSlug: "checkout", purpose: "land", scope: "harbour/checkout-web, harbour/checkout-api", words: "lands on checkout-web and checkout-api" }],
  inUse: "checkout lands on checkout-web and checkout-api through it. Stop that use in the product's Settings before you disconnect this one.",
  deployKey: false,
  hostKey: null,
  lands: false,
  landable: [{ productId: "p1", productName: "checkout", productSlug: "checkout", repo: "admin", github: "harbour/checkout-admin" }],
};

const mode = vi.hoisted(() => ({ value: "checked" as "checked" | "give" | null }));
const refresh = vi.fn();
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: { connections: [app], githubInstall: false, githubApp: mode.value }, setData: vi.fn(), missing: false, failure: null, refresh }),
  useDelayed: () => true,
}));
const sent: { url: string; method: string; body?: unknown }[] = [];
/** How the next write answers: at once, refused, or held until `release`; and whether the route lets this person send at all. */
const answer = vi.hoisted(() => ({ refuse: null as string | null, hold: null as Promise<void> | null, denied: [] as string[] }));
vi.mock("./useWrite", () => ({
  useWrite: (method: string, url: string) =>
    answer.denied.some((d) => url.endsWith(d))
      ? null
      : async (opts: { body?: unknown } = {}) => {
          sent.push({ method, url, body: opts.body });
          if (answer.hold) await answer.hold;
          return answer.refuse ? { ok: false, status: 409, data: { error: answer.refuse }, line: answer.refuse } : { ok: true, status: 201, data: {} };
        },
}));
vi.mock("next/link", () => ({ default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) => <a href={href} className={className}>{children}</a> }));

const { default: ClientConnectionsCard } = await import("./ClientConnectionsCard");

afterEach(() => {
  cleanup();
  Object.assign(answer, { refuse: null, hold: null, denied: [] });
  sent.length = 0;
  refresh.mockClear();
  mode.value = "checked";
});

const card = () => <ClientConnectionsCard client={{ id: "c1", name: "Harbour Foods" }} />;

describe("afk's GitHub App on a client's Connections", () => {
  it("draws the installation's row, what it lands on, and Land through it for a repo that still lands by its own remote", async () => {
    render(card());
    expect(screen.getByText("afk's GitHub App")).toBeTruthy();
    expect(screen.getByText("afk-fixture, an app installation · nothing to renew · checked 24 Nov 2026")).toBeTruthy();
    expect(screen.getByRole("link", { name: "checkout" }).parentElement!.textContent).toBe("checkout lands on checkout-web and checkout-api");
    expect(screen.getByText("It reaches 1 more of checkout’s repos, which still lands by its own remote:")).toBeTruthy();
    const row = screen.getByText("harbour/checkout-admin").parentElement!;
    expect(within(row).getByText("checkout, repo admin")).toBeTruthy();
    await expectAccessible(document.body, "ClientConnectionsCard, afk's GitHub App");
    fireEvent.click(within(row).getByRole("button", { name: "Land harbour/checkout-admin through it" }));
    await waitFor(() => expect(sent).toEqual([{ method: "POST", url: "/api/clients/c1/connections/k-app/land", body: { productId: "p1", repo: "admin" } }]));
    expect(refresh).toHaveBeenCalled();
  });

  it("says Landing through it… while the press waits, and keeps the row with the refusal's words when afk refuses it", async () => {
    let release!: () => void;
    answer.hold = new Promise<void>((r) => (release = r));
    render(card());
    const row = screen.getByText("harbour/checkout-admin").parentElement!;
    fireEvent.click(within(row).getByRole("button", { name: "Land harbour/checkout-admin through it" }));
    expect(await within(row).findByRole("button", { name: "Landing through it… harbour/checkout-admin" })).toBeTruthy();
    await act(async () => release());
    cleanup();
    answer.hold = null;
    answer.refuse = "harbour-foods/checkout-admin is outside this installation, so afk didn't land it.";
    refresh.mockClear();
    render(card());
    fireEvent.click(screen.getByRole("button", { name: "Land harbour/checkout-admin through it" }));
    expect(await screen.findByText(answer.refuse)).toBeTruthy();
    expect(screen.getByText("harbour/checkout-admin")).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
    await expectAccessible(document.body, "ClientConnectionsCard, Land through it refused");
  });

  it("draws no Land through it for whom the route refuses the press", () => {
    answer.denied = ["/land"];
    render(card());
    expect(screen.getByText("harbour/checkout-admin")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /through it$/ })).toBeNull();
  });

  it("offers Install on more repos under ⋯ only where the App checks who installs it", async () => {
    render(card());
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "More for harbour on GitHub" })));
    expect(screen.getByRole("menuitem", { name: "Install on more repos" })).toBeTruthy();
    cleanup();
    mode.value = "give";
    render(card());
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "More for harbour on GitHub" })));
    expect(screen.queryByRole("menuitem", { name: "Install on more repos" })).toBeNull();
  });

  it("offers afk's GitHub App first under + Connection, installing it on GitHub, or saying who gives it where the App can't check", async () => {
    render(card());
    fireEvent.click(screen.getByRole("button", { name: "+ Connection" }));
    const dialog = await screen.findByRole("dialog");
    const first = within(dialog).getByRole("radio", { name: /afk’s GitHub App/ }) as HTMLInputElement;
    expect(first.checked).toBe(true);
    expect(within(dialog).getByText("Lands, imports and publishes. An admin of the owner installs it on GitHub.")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Owner"), { target: { value: "harbour" } });
    expect(within(dialog).getByRole("button", { name: /Install afk’s GitHub App/ })).toBeTruthy();
    await expectAccessible(document.body, "ConnectionDialog, afk's GitHub App");
    cleanup();
    mode.value = "give";
    render(card());
    fireEvent.click(screen.getByRole("button", { name: "+ Connection" }));
    const given = await screen.findByRole("dialog");
    expect(within(given).getByText(/an Admin at All clients gives each installation to a client, from Settings › All clients › Apps and integrations\./)).toBeTruthy();
    expect(within(given).queryByRole("button", { name: "Check" })).toBeNull();
  });
});
