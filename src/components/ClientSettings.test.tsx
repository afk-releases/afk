// @vitest-environment jsdom
//
// AFK-2665, Q8. A client's Settings drawn as a level, its cards unstubbed:
// with a cell joined, the Cell picker is named by its card's label, and axe
// finds nothing on the page. The cards with tests of their own draw as
// Loading here, since only the client's own detail answers.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientDetail } from "@/lib/domain/route-contracts";
import { expectAccessible } from "./test-a11y";

const detail = {
  client: {
    id: "c1",
    name: "Fixture client",
    slug: "fixture-client",
    todoPrefix: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    accountId: null,
    cellId: "cell-1",
    products: [],
    docs: [],
  },
  todoPrefix: { prefix: "TODO", source: "default", next: 1 },
  autoMode: [],
  cells: [{ id: "cell-1", name: "Fixture cell", provider: "azure", cluster: "fixture-aks" }],
  cellsJoined: true,
} as unknown as ClientDetail;

// What the route answers; a test swaps it for a client in no cell (AFK-9316).
let answer: ClientDetail = detail;
// What a move answers, and the read the move starts, which a test may hold (AFK-11246).
const press: { answer: () => Promise<unknown>; refresh: () => unknown } = { answer: async () => ({ ok: true, status: 200, data: {} }), refresh: () => {} };

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => ({
    data: url === "/api/clients/c1" ? answer : null,
    missing: false,
    refresh: () => press.refresh(),
    setData: () => {},
  }),
  mutate: () => press.answer(),
}));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null }));

const { default: ClientSettings } = await import("./ClientSettings");
const { SightProvider } = await import("./SightProvider");

afterEach(() => {
  cleanup();
  answer = detail;
  press.answer = async () => ({ ok: true, status: 200, data: {} });
  press.refresh = () => {};
  vi.restoreAllMocks();
});

const allClients = { all: "admin", clients: {}, products: {} } as const;
const twoCells = { ...detail, cells: [...detail.cells, { id: "cell-2", name: "Acme cell", provider: "azure", cluster: "acme-aks" }] } as unknown as ClientDetail;

/** Picks a cell as a pointer does: Base UI's select takes the press and release, not a bare click. */
async function pick(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("combobox", { name: "Cell" }));
  });
  const option = await screen.findByRole("option", { name });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse" });
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option, { pointerType: "mouse" });
    fireEvent.mouseUp(option);
    fireEvent.click(option);
  });
}

describe("a client's Settings", () => {
  it("names its Cell picker by its card's label, and reads as accessible to axe (Q8)", async () => {
    render(<ClientSettings clientId="c1" />);
    const picker = screen.getByRole("combobox", { name: "Cell" });
    expect(picker.textContent).toContain("Fixture cell");
    expect(screen.queryByRole("heading", { name: "Auto mode" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Credentials" })).toBeTruthy();
    await expectAccessible(document.body, "ClientSettings cell joined");
  });

  // AFK-8378: only an Admin at All clients moves a client between cells.
  it("shows the client's own Admin its cell in a disabled picker, saying who moves it", async () => {
    render(
      <SightProvider sight={{ all: null, clients: { c1: "admin" }, products: {} }}>
        <ClientSettings clientId="c1" />
      </SightProvider>,
    );
    const picker = screen.getByRole("combobox", { name: "Cell" });
    expect(picker.textContent).toContain("Fixture cell");
    expect(picker.hasAttribute("disabled") || picker.getAttribute("aria-disabled") === "true" || picker.hasAttribute("data-disabled")).toBe(true);
    expect(screen.getByText(/Only an Admin at All clients moves Fixture client to another cell\./)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "All clients › Cells" })).toBeNull();
    await expectAccessible(document.body, "ClientSettings cell at a client");
  });

  // AFK-9316: a client in no cell, read by anyone short of an Admin at All
  // clients, who is sent no cell but told that cells have joined.
  const inNoCell = (cellsJoined: boolean) =>
    ({ ...detail, client: { ...detail.client, cellId: null }, cells: [], cellsJoined }) as unknown as ClientDetail;

  for (const role of ["admin", "member"] as const) {
    it(`shows the client's own ${role === "admin" ? "Admin" : "Member"} a client in no cell as No cell in a disabled picker`, async () => {
      answer = inNoCell(true);
      render(
        <SightProvider sight={{ all: null, clients: { c1: role }, products: {} }}>
          <ClientSettings clientId="c1" />
        </SightProvider>,
      );
      const picker = screen.getByRole("combobox", { name: "Cell" });
      expect(picker.textContent).toContain("No cell");
      expect(picker.hasAttribute("disabled") || picker.getAttribute("aria-disabled") === "true" || picker.hasAttribute("data-disabled")).toBe(true);
      expect(screen.getByText(/Only an Admin at All clients moves Fixture client to another cell\./)).toBeTruthy();
      await expectAccessible(document.body, `ClientSettings no cell as ${role}`);
    });
  }

  it("says a move that never reached afk under the Cell picker, never in alert() (AFK-11246)", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    press.answer = async () => ({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." });
    answer = twoCells;
    render(
      <SightProvider sight={allClients}>
        <ClientSettings clientId="c1" />
      </SightProvider>,
    );
    await pick("Acme cell");
    const card = screen.getByRole("combobox", { name: "Cell" }).closest("section, [id=cell]") as HTMLElement;
    expect((await within(card).findByRole("alert")).textContent).toBe("Could not change the cell: afk couldn't be reached.");
    expect(said).not.toHaveBeenCalled();
  });

  it("reads Moving… until the client has been read back after the move (AFK-11246)", async () => {
    let landed: (() => void) | null = null;
    press.refresh = () => new Promise<void>((done) => (landed = done));
    answer = twoCells;
    render(
      <SightProvider sight={allClients}>
        <ClientSettings clientId="c1" />
      </SightProvider>,
    );
    await pick("Acme cell");
    await waitFor(() => expect(landed).not.toBeNull());
    expect(screen.getByRole("combobox", { name: "Cell" }).textContent).toContain("Moving…");
    await act(async () => landed!());
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Cell" }).textContent).not.toContain("Moving…"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows no Cell card where no cell has joined", () => {
    answer = inNoCell(false);
    render(<ClientSettings clientId="c1" />);
    expect(screen.queryByRole("combobox", { name: "Cell" })).toBeNull();
  });

  it("orders Client connections, Click-op platforms, Allow-list and Products' reach as row C1 gives (AFK-11817)", () => {
    const { container } = render(<ClientSettings clientId="c1" />);
    const sections = [...container.querySelectorAll("[data-section]")].map((s) => s.getAttribute("data-section"));
    // Products' reach draws once its read is in, after Grants and Reads by afk, which ReachCards draws first.
    const from = sections.indexOf("Connections");
    expect(sections.slice(from, from + 4)).toEqual(["Connections", "Click-op platforms", "Allow-list", "Grants"]);
  });
});
