// @vitest-environment jsdom
//
// AFK-2052, Q8. A product's credentials read as accessible to axe with rows,
// a row's menu open, and the client's credentials opened beside them,
// and a retired row (AFK-11139) reads so.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialView } from "@/lib/domain/credentials";
import { expectAccessible } from "./test-a11y";

const NOW = Date.parse("2026-10-22T10:00:00.000Z");

const credential = (over: Partial<CredentialView>): CredentialView => ({
  id: "k1",
  envVar: "FIXTURE_KUBECONFIG",
  jobs: ["do", "verify"],
  todos: [],
  writtenAt: "2026-10-20T10:00:00.000Z",
  createdAt: "2026-10-20T10:00:00.000Z",
  retiredAt: null,
  retired: false,
  ...over,
});

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({
    data: {
      credentials: [
        credential({}),
        credential({ id: "k2", envVar: "FIXTURE_STG_TOKEN", jobs: ["do"], todos: ["FIX-12"] }),
        credential({ id: "k4", envVar: "FIXTURE_REHEARSAL_KEY", jobs: ["do"], todos: ["FIX-7"], retiredAt: "2026-10-21T10:00:00.000Z", retired: true }),
      ],
      client: [credential({ id: "k3", envVar: "ACME_SP_CERT" })],
    },
    setData: () => {},
    refresh: () => {},
  }),
  mutate: vi.fn(),
}));

const { default: Credentials, InheritedCredentials } = await import("./Credentials");

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Page() {
  return (
    <Credentials
      base="/api/products/fixture/credentials"
      frame={({ count, add, rows, client }) => (
        <section aria-label="Credentials">
          <h2>{count ? `Credentials · ${count}` : "Credentials"}</h2>
          {add}
          {rows}
          {client && <InheritedCredentials clientHref="/clients/acme/settings" clientName="Acme" credentials={client} />}
        </section>
      )}
    />
  );
}

describe("the credentials", () => {
  it("reads as accessible to axe with rows and the client's opened (Q8)", async () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: /From Acme · 1/ }));
    screen.getByText("ACME_SP_CERT");
    await expectAccessible(document.body, "Credentials");
  });

  it("reads as accessible to axe with a row's menu open (Q8)", async () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "More for FIXTURE_KUBECONFIG" }));
    await screen.findByRole("menuitem", { name: "Change reach" });
    await expectAccessible(document.body, "Credentials menu open");
  });

  it("reads a row whose todos have all closed as retired, keeping Change reach to re-aim it (AFK-11139)", async () => {
    render(<Page />);
    expect(screen.getAllByText("Retired")).toHaveLength(1);
    screen.getByText(/Do on FIX-7, closed/);
    screen.getByText(/Do on FIX-12 ·/);
    fireEvent.click(screen.getByRole("button", { name: "More for FIXTURE_REHEARSAL_KEY" }));
    await screen.findByRole("menuitem", { name: "Change reach" });
    screen.getByRole("menuitem", { name: "Remove" });
    await expectAccessible(document.body, "Credentials, a retired row's menu open");
  });
});
