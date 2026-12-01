// @vitest-environment jsdom
//
// AFK-2052, Q8. A client's reach on its Settings — products kept apart, the
// grants it gave and received, afk's reads of its work opened to a history
// query, and the Give a grant dialog — reads as accessible to axe.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientReach, ReachGrant } from "@/lib/domain/clients";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

const view: { data: ClientReach | null } = { data: null };
const sent: { url: string; body: unknown }[] = [];
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: view.data, refresh: () => reread() }),
  mutate: async (url: string, opts: { body?: unknown }) => {
    sent.push({ url, body: opts.body });
    await held;
    return answered;
  },
}));

/** What a write answers, and the read a press starts after it, which a test may hold. */
const took = { ok: true, status: 200, data: {} };
let answered: object = took;
let reread: () => unknown = () => {};

const { default: ReachCards } = await import("./ReachCards");

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;

afterEach(() => {
  cleanup();
  held = null;
  answered = took;
  reread = () => {};
  vi.restoreAllMocks();
});

const grant = (over: Partial<ReachGrant>): ReachGrant => ({
  id: "grant-1",
  readerProductId: "other-app",
  readerProductName: "Other app",
  readerClientId: "other-client",
  readerClientName: "Other client",
  ownerClientId: "fixture-client",
  ownerClientName: "Fixture client",
  width: "product",
  productId: "fixture-app",
  productName: "Fixture app",
  documentId: null,
  documentTitle: null,
  route: null,
  edit: true,
  givenBy: "Example Owner",
  givenAt: "2026-10-01T09:00:00.000Z",
  revokedBy: null,
  revokedAt: null,
  ...over,
});

const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

const reach = (): ClientReach => ({
  productsApart: true,
  productCount: 2,
  given: [
    grant({}),
    grant({ id: "grant-2", width: "document", productId: null, productName: null, documentId: "doc-1", documentTitle: "Fixture plan", edit: false }),
  ],
  received: [
    grant({
      id: "grant-3",
      width: "route",
      readerProductId: "fixture-app",
      readerProductName: "Fixture app",
      readerClientId: "fixture-client",
      readerClientName: "Fixture client",
      ownerClientId: "other-client",
      ownerClientName: "Other client",
      productId: "other-app",
      productName: "Other app",
      route: "sales",
      edit: false,
    }),
  ],
  readers: [{ id: "other-app", name: "Other app", clientId: "other-client", clientName: "Other client" }],
  products: [
    { id: "fixture-app", name: "Fixture app" },
    { id: "fixture-site", name: "Fixture site" },
  ],
  documents: [{ id: "doc-1", title: "Fixture plan", where: "Fixture app" }],
  reads: [
    {
      sessionId: "session-1",
      sessionLabel: "AFK-1",
      day: today,
      reads: 1,
      edits: 0,
      queries: 1,
      clones: 0,
      items: [
        { id: 2, at: now.toISOString(), sessionId: "session-1", sessionLabel: "AFK-1", kind: "history", what: "Queried the record", detail: "select 1" },
        { id: 1, at: now.toISOString(), sessionId: "session-1", sessionLabel: "AFK-1", kind: "read", what: "Read todo FIX-7", detail: null },
      ],
    },
    { sessionId: "session-2", sessionLabel: "AFK-2", day: "2026-10-01", reads: 0, edits: 1, queries: 0, clones: 2, items: [] },
  ],
  readsBefore: null,
  termsDocId: "terms-doc",
});

describe("the Reach cards", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    view.data = reach();
    render(<ReachCards clientId="fixture-client" clientName="Fixture client" />);
    expect(document.body.textContent).toContain("Grants · 3");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /AFK-1/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Show query" }));
    });
    expect(document.body.textContent).toContain("select 1");
    await expectAccessible(document.body, "ReachCards");
  });

  it("reads as accessible to axe with Give a grant open (Q8)", async () => {
    view.data = reach();
    render(<ReachCards clientId="fixture-client" clientName="Fixture client" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "+ Give a grant" }));
    });
    await screen.findByRole("dialog");
    await expectAccessible(document.body, "ReachCards");
    // A route grant draws its name field; a whole product its edit checkbox.
    for (const width of ["A route to data", "A whole product"]) {
      await act(async () => {
        fireEvent.click(screen.getByRole("combobox", { name: "What they read" }));
      });
      const option = await screen.findByRole("option", { name: width });
      // Base UI's select picks an option on the pointer's press and release, not a bare click.
      await act(async () => {
        fireEvent.pointerDown(option, { pointerType: "mouse" });
        fireEvent.mouseDown(option);
        fireEvent.pointerUp(option, { pointerType: "mouse" });
        fireEvent.mouseUp(option);
        fireEvent.click(option);
      });
      await expectAccessible(document.body, "ReachCards");
    }
    expect(screen.getByRole("checkbox")).toBeTruthy();
  });
});

// AFK-2034. Settings' fieldset disables a Member's native controls, but not
// the switch, which is no form element: it reads the route's need itself.
describe("keeping products apart", () => {
  const as = (role: "member" | "admin"): Sight => ({ all: null, clients: { "fixture-client": role }, products: {} });
  const apart = () => screen.getByRole("switch", { name: /products apart/ });

  it("is disabled for a Member, still showing it is on, with no Revoke", () => {
    view.data = reach();
    render(
      <SightProvider sight={as("member")}>
        <ReachCards clientId="fixture-client" clientName="Fixture client" />
      </SightProvider>,
    );
    expect(apart().getAttribute("aria-disabled")).toBe("true");
    expect(apart().getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  });

  it("is an Admin's to switch", () => {
    view.data = reach();
    render(
      <SightProvider sight={as("admin")}>
        <ReachCards clientId="fixture-client" clientName="Fixture client" />
      </SightProvider>,
    );
    expect(apart().getAttribute("aria-disabled")).not.toBe("true");
    expect(screen.getAllByRole("button", { name: "Revoke" }).length).toBeGreaterThan(0);
  });
});

// AFK-3787. The picker lists only the products its giver sees, so another
// client's product is named by the id its own Admin hands over. The picker
// and the id field set one reader, and the id goes out trimmed.
describe("giving a grant by a product's id", () => {
  async function pick(combobox: string, name: string) {
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: combobox }));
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

  async function open() {
    render(<ReachCards clientId="fixture-client" clientName="Fixture client" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "+ Give a grant" }));
    });
    await screen.findByRole("dialog");
    await pick("Which document", "Fixture plan · Fixture app");
  }

  const give = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Give grant" }));
    });
    return sent[sent.length - 1].body as { readerProductId: string };
  };

  it("gives by id from a dialog whose picker lists nothing", async () => {
    view.data = { ...reach(), readers: [] };
    await open();
    expect(screen.queryByRole("combobox", { name: "Who reads" })).toBeNull();
    expect((screen.getByRole("button", { name: "Give grant" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "The product’s id" }), { target: { value: "  4f0c2b9e-reader  " } });
    expect((await give()).readerProductId).toBe("4f0c2b9e-reader");
    await expectAccessible(document.body, "ReachCards");
  });

  it("takes the picker's product over a typed id, and a typed id over the picker's", async () => {
    view.data = reach();
    await open();
    const typed = () => screen.getByRole("textbox", { name: "Another product’s id" }) as HTMLInputElement;
    fireEvent.change(typed(), { target: { value: "4f0c2b9e-reader" } });
    await pick("Who reads", "Other app · Other client");
    expect(typed().value).toBe("");
    expect((await give()).readerProductId).toBe("other-app");
  });
});

// AFK-10591. A switch whose write is out locks read-only, keeping focus and
// the stored value, with Saving… beside it, outside its name, until afk answers.
describe("keeping products apart while its write is out (AFK-10591)", () => {
  it("reads Saving… beside the switch, read-only, focused and named as before", async () => {
    let answer = () => {};
    held = new Promise((resolve) => (answer = resolve));
    view.data = reach();
    sent.length = 0;
    render(
      <SightProvider sight={{ all: null, clients: { "fixture-client": "admin" }, products: {} }}>
        <ReachCards clientId="fixture-client" clientName="Fixture client" />
      </SightProvider>,
    );
    const apart = screen.getByRole("switch", { name: "Keep Fixture client’s products apart" });
    apart.focus();
    await act(async () => {
      fireEvent.keyDown(apart, { key: "Enter" });
      fireEvent.click(apart);
      fireEvent.keyUp(apart, { key: "Enter" });
    });
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    expect(apart.getAttribute("aria-readonly")).toBe("true");
    expect(apart.getAttribute("aria-disabled")).not.toBe("true");
    expect(apart.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(apart);
    expect(screen.getByRole("switch", { name: "Keep Fixture client’s products apart" })).toBe(apart);
    // A press while it is out sends nothing more.
    await act(async () => fireEvent.click(apart));
    expect(sent).toEqual([{ url: "/api/clients/fixture-client", body: { productsApart: false } }]);
    await expectAccessible(document.body, "ReachCards Saving…");
    await act(async () => answer());
    expect(screen.queryByRole("status")).toBeNull();
  });
});

// AFK-11246. A press that fails reads beside its control as role="alert",
// never the browser's alert(): the switch's under its row, a revoke's on
// its grant, a dialog's inside the dialog. A press's word stands until the
// card's read after it has landed.
describe("a press that fails, and the read a press starts (AFK-11246)", () => {
  const unreached = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
  const admin: Sight = { all: null, clients: { "fixture-client": "admin" }, products: {} };
  const draw = () =>
    render(
      <SightProvider sight={admin}>
        <ReachCards clientId="fixture-client" clientName="Fixture client" />
      </SightProvider>,
    );
  const apart = () => screen.getByRole("switch", { name: "Keep Fixture client’s products apart" });
  function deferred() {
    let resolve = () => {};
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  }
  async function openGive() {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "+ Give a grant" }));
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: "Another product’s id" }), { target: { value: "other-app" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Which document" }));
    });
    const option = await screen.findByRole("option", { name: "Fixture plan · Fixture app" });
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.mouseDown(option);
      fireEvent.pointerUp(option, { pointerType: "mouse" });
      fireEvent.mouseUp(option);
      fireEvent.click(option);
    });
    return dialog;
  }

  it("reads the switch's failure beside it", async () => {
    view.data = reach();
    answered = unreached;
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    draw();
    fireEvent.click(apart());
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not change products' reach: afk couldn't be reached.");
    expect(line.previousElementSibling?.contains(apart())).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads a revoke's failure on its grant", async () => {
    view.data = reach();
    answered = unreached;
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    draw();
    fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[0]);
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not revoke the grant: afk couldn't be reached.");
    expect(line.closest("li")?.textContent).toContain("Other app reads and edits Fixture app");
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads Give grant's failure inside the dialog", async () => {
    view.data = reach();
    answered = unreached;
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    draw();
    const dialog = await openGive();
    fireEvent.click(screen.getByRole("button", { name: "Give grant" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(dialog.contains(line)).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads Saving… until the card's read after the switch lands", async () => {
    view.data = reach();
    const read = deferred();
    reread = () => read.promise;
    draw();
    await act(async () => fireEvent.click(apart()));
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    await act(async () => read.resolve());
    await vi.waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("reads Giving… in its dialog until the card's read after it lands", async () => {
    view.data = reach();
    const read = deferred();
    reread = () => read.promise;
    draw();
    await openGive();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Give grant" })));
    expect(screen.getByRole("button", { name: "Giving…" })).toBeTruthy();
    await act(async () => read.resolve());
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
