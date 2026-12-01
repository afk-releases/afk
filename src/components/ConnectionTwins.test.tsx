// @vitest-environment jsdom
//
// AFK-11556. Two of a client's connections that share a name are told
// apart in words a person reads: New product's *Where it lives* picker and a
// product's own pickers label each `name · what tells it apart` in place of
// how afk signs in, and the client's Connections card shows those words
// beside the name. A connection whose name is its own keeps its label.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientConnectionView } from "@/lib/connections/connect";
import { expectAccessible } from "./test-a11y";

const twin = (id: string, apart: string | null, words: string): ClientConnectionView => ({
  id,
  clientId: "c1",
  tool: "github",
  toolName: "GitHub",
  reach: "example",
  name: "example on GitHub",
  signIn: "afk's reader App",
  identity: { kind: "app", name: "afk-reader-test[bot]" },
  identityLine: "afk-reader-test[bot], a GitHub App",
  lapsesAt: null,
  checkedAt: new Date("2026-11-24T08:00:00.000").toISOString(),
  kinds: ["code", "tracker"],
  uses: [{ id: `u-${id}`, productId: "p1", productName: "Fixture API", productSlug: "fixture-api", purpose: "mirror", scope: "example/fixture-api", words }],
  inUse: null,
  deployKey: false,
  hostKey: null,
  lands: false,
  apart,
});

const connections = [twin("k-a", "Fixture API reads fixture-api", "reads fixture-api"), twin("k-b", "Fixture API files in fixture-api", "files in fixture-api")];

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: { connections, githubInstall: false }, setData: vi.fn(), missing: false, failure: null, refresh: vi.fn() }),
  useDelayed: () => true,
}));
vi.mock("./useWrite", () => ({ useWrite: () => async () => ({ ok: true, status: 200, data: {} }) }));
vi.mock("next/link", () => ({ default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) => <a href={href} className={className}>{children}</a> }));

const { default: ClientConnectionsCard } = await import("./ClientConnectionsCard");
const { default: WhereItLives, initialRows } = await import("./WhereItLives");
const { choiceLabel } = await import("./ConnectionsCard");

afterEach(cleanup);

describe("connections that share a name", () => {
  it("are labelled in a picker by what tells them apart, and by how afk signs in where nothing need", () => {
    const choice = { id: "k-a", name: "example on GitHub", signIn: "afk's reader App", tool: "github" as const, reach: "example", kinds: ["code" as const], identityLine: "" };
    expect(choiceLabel({ ...choice, apart: "Fixture API reads fixture-api" })).toBe("example on GitHub · Fixture API reads fixture-api");
    expect(choiceLabel({ ...choice, apart: null })).toBe("example on GitHub · afk's reader App");
    expect(choiceLabel(choice)).toBe("example on GitHub · afk's reader App");
    // Where nothing else tells them apart, the day each was made, worded where the reader is.
    const made = new Date(2026, 10, 24, 23, 30).toISOString();
    expect(choiceLabel({ ...choice, apart: null, apartAt: made })).toBe("example on GitHub · connected 24 Nov 2026");
  });

  it("word the day a twin was made in the reader's own zone", async () => {
    const { ConnectionName } = await import("./ConnectionFields");
    render(<ConnectionName c={{ name: "example on GitHub", apart: null, apartAt: new Date(2026, 10, 26, 0, 15).toISOString() }} />);
    expect(screen.getByText(/^example on GitHub/).textContent).toBe("example on GitHub · connected 26 Nov 2026");
  });

  it("show what tells each apart in New product's Where it lives", async () => {
    const rows = initialRows();
    rows.code.connectionId = "k-b";
    const choices = connections.map((c) => ({ id: c.id, name: c.name, signIn: c.signIn, tool: c.tool, reach: c.reach, kinds: c.kinds, identityLine: c.identityLine, apart: c.apart }));
    render(<WhereItLives rows={rows} choices={choices} onChange={() => {}} check={null} onAdd={null} clientName="Example Ltd" clientHref="/c/example/settings" />);
    expect(screen.getByText("example on GitHub · Fixture API files in fixture-api")).toBeTruthy();
    expect(screen.queryByText("example on GitHub · afk's reader App")).toBeNull();
    await expectAccessible(document.body, "WhereItLives twins");
  });

  it("show what tells each apart beside its name on the client's Connections", async () => {
    render(<ClientConnectionsCard client={{ id: "c1", name: "Example Ltd" }} />);
    const names = screen.getAllByText(/^example on GitHub/, { selector: "span" }).map((s) => s.textContent);
    expect(names).toEqual(["example on GitHub · Fixture API reads fixture-api", "example on GitHub · Fixture API files in fixture-api"]);
    await expectAccessible(document.body, "ClientConnectionsCard twins");
  });
});
