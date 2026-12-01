// @vitest-environment jsdom
//
// AFK-9810. All clients › Connections (`all-connections.html`): every
// client's connections, read-only and grouped by client, each group linking
// to the client's Settings, with no menu. Accessible to axe.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientConnectionView } from "@/lib/connections/connect";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

const at = new Date("2026-11-24T08:00:00.000").toISOString();
const row = (id: string, clientId: string, name: string, signIn: string, uses: ClientConnectionView["uses"]): ClientConnectionView => ({
  id,
  clientId,
  tool: "git",
  toolName: "GitHub",
  reach: "https://github.com/example",
  name,
  signIn,
  identity: { kind: "user", name: "fixture-user" },
  identityLine: "fixture-user, a GitHub user",
  lapsesAt: null,
  checkedAt: at,
  kinds: ["code"],
  uses,
  inUse: null,
  deployKey: false,
  hostKey: null,
  lands: false,
});
const clients = [
  {
    clientId: "c1",
    clientName: "Acme",
    clientSlug: "acme",
    connections: [row("k1", "c1", "acme on GitHub", "A token", [{ id: "u1", productId: "p1", productName: "Payments", productSlug: "payments", purpose: "mirror", scope: "x", words: "reads payments-api" }])],
  },
  { clientId: "c2", clientName: "Globex", clientSlug: "globex", connections: [row("k2", "c2", "gitlab.globex.dev", "A token", [])] },
];
/** An Another host entry the move found no client for (AFK-9811). */
const unclaimed = [
  {
    ...row("k9", "", "git.northbeam.example", "A token", [{ id: "u9", productId: null, productName: null, productSlug: null, purpose: "land", scope: "https://git.northbeam.example/infra/legacy", words: "lands on infra/legacy" }]),
    clientId: null,
    identity: { kind: "unnamed" as const, name: "git.northbeam.example" },
    identityLine: "A token git.northbeam.example doesn't name",
  },
];
const refresh = vi.fn();
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: { clients, unclaimed, choices: [{ id: "c1", name: "Acme" }, { id: "c2", name: "Globex" }] }, failure: null, missing: false, refresh, setData: () => {} }),
  useDelayed: () => true,
}));
const sent: { url: string; method: string; body?: unknown }[] = [];
vi.mock("./useWrite", async (actual) => ({
  ...(await actual<typeof import("./useWrite")>()),
  useWrite: (method: string, url: string) => async (opts: { body?: unknown } = {}) => (sent.push({ method, url, body: opts.body }), { ok: true, status: 200, data: { connection: "k9" } }),
}));
vi.mock("next/link", () => ({ default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) => <a href={href} className={className}>{children}</a> }));

const { default: AllConnectionsCard } = await import("./AllConnectionsCard");

afterEach(cleanup);

describe("All clients › Connections", () => {
  it("lists every client's connections grouped by client, read-only, each group linking to its Settings (Q8)", async () => {
    render(
      <SightProvider sight={{ all: "admin", clients: {}, products: {} }}>
        <AllConnectionsCard />
      </SightProvider>,
    );
    expect(screen.getByRole("heading", { name: "Connections · 3" })).toBeTruthy();
    const acme = within(screen.getByRole("region", { name: "Acme" }));
    expect(acme.getByRole("link", { name: "Acme’s Settings" }).getAttribute("href")).toBe("/c/acme/settings#connections");
    expect(acme.getByText("acme on GitHub")).toBeTruthy();
    expect(acme.getByText("Payments reads payments-api")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Globex" })).getByText("gitlab.globex.dev")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /More for/ })).toBeNull();
    await expectAccessible(document.body, "AllConnectionsCard");
  });

  it("lists an entry no product named under No client's yet, and gives it to a client (AFK-9811)", async () => {
    render(
      <SightProvider sight={{ all: "admin", clients: {}, products: {} }}>
        <AllConnectionsCard />
      </SightProvider>,
    );
    const none = within(screen.getByRole("region", { name: "No client's yet" }));
    expect(screen.getByRole("heading", { name: "No client’s yet · 1" })).toBeTruthy();
    expect(none.getByText("git.northbeam.example")).toBeTruthy();
    expect(none.getByText("A token git.northbeam.example doesn't name · no lapse date yet · checked 24 Nov 2026")).toBeTruthy();
    expect(none.getByText("Names infra/legacy, which no product names. It was an Another host entry before connections belonged to clients.")).toBeTruthy();
    fireEvent.click(none.getByRole("button", { name: "Give to a client…" }));
    expect(screen.getByRole("dialog", { name: "Give git.northbeam.example to a client" })).toBeTruthy();
    await expectAccessible(document.body, "AllConnectionsCard, Give open");
    fireEvent.click(screen.getByRole("button", { name: "Give" }));
    await waitFor(() => expect(sent.at(-1)).toEqual({ method: "POST", url: "/api/connections/k9/give", body: { clientId: "c1" } }));
    expect(refresh).toHaveBeenCalled();
  });
});
