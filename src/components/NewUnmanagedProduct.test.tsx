// @vitest-environment jsdom
//
// New product for another team's product (AFK-2647): the name, who runs it,
// where it lives (AFK-2649), and Add, which makes it unmanaged with its
// uses and opens it. Where it lives picks one of the client's connections
// for each row, then the place, each row checked on the server (AFK-9810,
// `new-product.html`); the code's picker lists only connections that read
// code, and *Add a connection…* opens the client's dialog.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientConnectionView } from "@/lib/connections/connect";
import { expectAccessible } from "./test-a11y";

const view = (id: string, name: string, tool: ClientConnectionView["tool"], reach: string, signIn: string, kinds: ClientConnectionView["kinds"]): ClientConnectionView => ({
  id,
  clientId: "c1",
  tool,
  toolName: "GitHub",
  reach,
  name,
  signIn,
  identity: { kind: "app", name: "afk-reader" },
  identityLine: "afk-reader, an app installation",
  lapsesAt: null,
  checkedAt: new Date("2026-11-24T08:00:00.000").toISOString(),
  kinds,
  uses: [],
  inUse: null,
  deployKey: false,
  hostKey: null,
  lands: false,
});
const CONNECTIONS = [
  view("k-gh", "acme on GitHub", "github", "acme", "afk's reader App", ["code", "tracker"]),
  view("k-jira", "acme.atlassian.net on Jira", "jira", "acme.atlassian.net", "A service account", ["tracker"]),
];

// One sender stands in for every route: a check's body names a connection, Add's a name.
const send = vi.fn(async (opts: { body: Record<string, unknown> }) => {
  if ("name" in opts.body) return { ok: true, status: 201, data: { product: { slug: "team-api" } } };
  if (String(opts.body.place).startsWith("other/")) {
    const line = "other/team-api isn't under acme, which this connection reaches, so afk won't use it there.";
    return { ok: false, status: 409, data: { error: line }, line };
  }
  return { ok: true, status: 200, data: { place: opts.body.place, public: false, line: `afk's reader App can read ${opts.body.place}, and nothing else.` } };
});
vi.mock("./useWrite", () => ({ useWrite: () => (opts: { body: Record<string, unknown> }) => send(opts) }));
const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/c/acme/products/new" }));
vi.mock("./StatusProvider", () => ({ useStatusRefresh: () => () => {} }));
vi.mock("./PageHeader", () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }));
// The client's connections, answered as useDetail does: data null until the first answer, failure once that read failed.
const read = vi.hoisted(() => ({ data: null as unknown, failure: null as string | null }));
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDelayed: () => true,
  useDetail: () => ({ data: read.data, failure: read.failure, missing: false, refresh: async () => {}, setData: () => {} }),
}));

const { default: NewUnmanagedProduct } = await import("./NewUnmanagedProduct");

const ACME = { kind: "client" as const, id: "c1", slug: "acme", name: "Acme" };

afterEach(() => {
  cleanup();
  push.mockClear();
  send.mockClear();
  read.data = { connections: CONNECTIONS, githubInstall: false };
  read.failure = null;
});
read.data = { connections: CONNECTIONS, githubInstall: false };

async function pick(row: string, option: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("combobox", { name: row }));
  });
  // Base UI's select picks an option on the pointer's press and release, not a bare click.
  const it = await screen.findByRole("option", { name: option });
  await act(async () => {
    fireEvent.pointerDown(it, { pointerType: "mouse" });
    fireEvent.mouseDown(it);
    fireEvent.pointerUp(it, { pointerType: "mouse" });
    fireEvent.mouseUp(it);
    fireEvent.click(it);
  });
}

describe("New product, for another team", () => {
  it("reads as accessible to axe, with the name carried and Another team chosen (Q8)", async () => {
    render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Team API");
    expect((screen.getByRole("radio", { name: /^Another team/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/Each picks one of Acme’s connections\./)).toBeTruthy();
    await expectAccessible(document.body, "NewUnmanagedProduct");
  });

  it("lists only the client's connections that read code in the code's picker, with Add a connection…", async () => {
    render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Code" }));
    });
    const options = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(options).toEqual(["acme on GitHub · afk's reader App", "Add a connection…"]);
    await expectAccessible(document.body, "NewUnmanagedProduct, the code's picker open");
  });

  it("adds it unmanaged with its checked code, through the connection picked, and opens it", async () => {
    render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    const add = screen.getByRole("button", { name: "Add Team API" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await pick("Code", "acme on GitHub · afk's reader App");
    fireEvent.change(screen.getByLabelText("Repos"), { target: { value: "acme/team-api" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByText("afk's reader App can read acme/team-api, and nothing else.");
    expect(send).toHaveBeenLastCalledWith({ body: { connectionId: "k-gh", kind: "code", place: "acme/team-api", public: false } });
    await expectAccessible(document.body, "NewUnmanagedProduct, its code checked");
    expect(add.disabled).toBe(false);
    fireEvent.click(add);
    await waitFor(() => expect(push).toHaveBeenCalledWith("/p/team-api"));
    expect(send).toHaveBeenLastCalledWith({
      body: { name: "Team API", clientId: "c1", managed: false, connections: [{ connectionId: "k-gh", kind: "code", place: "acme/team-api", public: false }] },
    });
  });

  it("puts a tracker's project behind its connection's site", async () => {
    render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    await pick("Tracker", "acme.atlassian.net on Jira · A service account");
    fireEvent.change(screen.getByLabelText("Project"), { target: { value: "PAY" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await waitFor(() => expect(send).toHaveBeenLastCalledWith({ body: { connectionId: "k-jira", kind: "tracker", place: "acme.atlassian.net/PAY", public: false } }));
  });

  it("shows a place outside the connection refused on its row, and adds nothing", async () => {
    render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    await pick("Code", "acme on GitHub · afk's reader App");
    fireEvent.change(screen.getByLabelText("Repos"), { target: { value: "other/team-api" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect((await screen.findByRole("alert")).textContent).toBe("other/team-api isn't under acme, which this connection reaches, so afk won't use it there.");
    expect((screen.getByRole("button", { name: "Add Team API" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("opens the client's dialog from Add a connection…", async () => {
    render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    await pick("Code", "Add a connection…");
    expect(screen.getByRole("dialog", { name: "Add a connection for Acme" })).toBeTruthy();
  });

  it("goes back to the client's New product when afk is chosen, keeping the name", () => {
    render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    fireEvent.click(screen.getByRole("radio", { name: /^afk/ }));
    expect(push).toHaveBeenCalledWith("/c/acme?new=Team%20API");
  });

  it("says Loading… until the client's connections are read, and the shared line once that failed (AFK-8506)", () => {
    read.data = null;
    const { unmount } = render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Code" })).toBeNull();
    unmount();
    read.failure = "afk couldn't be reached.";
    render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    expect(screen.getByRole("status").textContent).toBe("Acme's connections couldn't be read. afk couldn't be reached.");
  });

  // AFK-11246: Adding… stands until afk answers, and a failure reads beside Add as role="alert", never the browser's alert().
  it("says beside Add, as an alert, that afk couldn't be reached, with Adding… until afk answers", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<NewUnmanagedProduct scope={ACME} name="Team API" />);
    await pick("Code", "acme on GitHub · afk's reader App");
    fireEvent.change(screen.getByLabelText("Repos"), { target: { value: "acme/team-api" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByText("afk's reader App can read acme/team-api, and nothing else.");
    let answer: () => void = () => {};
    send.mockImplementationOnce(() => new Promise((r) => (answer = () => r({ ok: false, status: 0, data: {} as never, line: "afk couldn't be reached." }))));
    fireEvent.click(screen.getByRole("button", { name: "Add Team API" }));
    expect(screen.getByRole("button", { name: "Adding…" })).toHaveProperty("disabled", true);
    answer();
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(line.parentElement!.contains(screen.getByRole("button", { name: "Add Team API" }))).toBe(true);
    expect(screen.getByRole("button", { name: "Add Team API" })).toHaveProperty("disabled", false);
    expect(push).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
  });
});
