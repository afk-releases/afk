// @vitest-environment jsdom
//
// AFK-9602. The fixture writer App under All clients › Apps and integrations, below the reader
// App's: nothing on a hub that leases no proof's steps; Loading; no App, with
// Create opening the organization field in a dialog; made, with its link and
// an install link; installed, with the organization's name. An Admin at All
// clients' control, so drawn here as well as by eye.

import { act as actOn, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";
import { expectNewTab } from "./test-link-marks";

const detail: { data: unknown; failure: unknown } = { data: undefined, failure: null };
const mutate = vi.fn(async (_url: string, _opts: { body?: unknown }) => {
  await held;
  return { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
});
/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: detail.data, failure: detail.failure, refresh: () => {}, setData: () => {} }),
  useDelayed: () => true,
}));
// The manifest goes through the route's sender (AFK-9812), recorded here by its URL as mutate's was.
vi.mock("./useWrite", async (actual) => ({ ...(await actual<typeof import("./useWrite")>()), useWrite: (_method: string, url: string) => (opts: { body?: unknown } = {}) => mutate(url, opts) }));
// A refused manifest reads beside its Create (AFK-11246): the browser's alert is never called.
const alert = vi.fn();
vi.stubGlobal("alert", alert);
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null }));

const { FixtureWriterSection } = await import("./GitHubApps");

const APP = { name: "afk-fixtures-acme", htmlUrl: "https://github.com/apps/afk-fixtures-acme", owner: "acme-fixtures" };

afterEach(() => {
  cleanup();
  mutate.mockClear();
  held = null;
});

describe("afk's fixture writer App in Settings › All clients › Apps and integrations", () => {
  it("draws nothing on a hub that leases no proof's steps", () => {
    detail.data = { leases: false };
    const { container } = render(<FixtureWriterSection />);
    expect(container.textContent).toBe("");
  });

  it("loads with no separator and no lead, since most hubs lease no proof's steps", () => {
    detail.data = undefined;
    const { container } = render(<FixtureWriterSection />);
    expect(screen.queryByText(/holds fixtures alone and is no client/)).toBeNull();
    expect(container.querySelector("[data-slot=separator]")).toBeNull();
    expect(container.textContent).not.toBe("");
  });

  it("says the organization holds fixtures alone once the hub leases steps", () => {
    detail.data = { leases: true, app: null };
    render(<FixtureWriterSection />);
    expect(screen.getByText(/holds fixtures alone and is no client/)).toBeTruthy();
  });

  it("offers Create while afk has none, naming the organization in a dialog before posting the manifest", async () => {
    detail.data = { leases: true, app: null };
    render(<FixtureWriterSection />);
    expect(screen.getByText("No fixture writer App yet")).toBeTruthy();
    await expectAccessible(document.body, "GitHubApps fixture writer, none yet");
    fireEvent.click(screen.getByRole("button", { name: "Create…" }));
    const create = screen.getByRole("button", { name: "Create on GitHub" });
    // Locked but focusable (AFK-10591), so it says so by aria-disabled rather than disabled.
    expect(create.getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(screen.getByLabelText("GitHub organization"), { target: { value: " acme-fixtures " } });
    await expectAccessible(document.body, "GitHubApps fixture writer, naming the organization");
    fireEvent.click(create);
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "/api/git-of-record/github-fixture-writer/manifest",
        expect.objectContaining({ body: { origin: window.location.origin, organization: "acme-fixtures" } }),
      ),
    );
  });

  it("links the App and offers its install once made, then names the organization once installed", async () => {
    detail.data = { leases: true, app: APP, installed: null, installUrl: `${APP.htmlUrl}/installations/new`, error: null };
    render(<FixtureWriterSection />);
    expectNewTab(screen.getByRole("link", { name: "afk-fixtures-acme" }));
    const install = screen.getByRole("link", { name: "Install on acme-fixtures" });
    expectNewTab(install);
    expect(install.getAttribute("href")).toBe(`${APP.htmlUrl}/installations/new`);
    await expectAccessible(document.body, "GitHubApps fixture writer, made");
    cleanup();
    detail.data = { leases: true, app: APP, installed: "acme-fixtures", installUrl: `${APP.htmlUrl}/installations/new`, error: null };
    render(<FixtureWriterSection />);
    expect(screen.queryByRole("link", { name: /Install on/ })).toBeNull();
    expect(screen.getByText("acme-fixtures")).toBeTruthy();
    await expectAccessible(document.body, "GitHubApps fixture writer, installed");
  });

  it("reads GitHub again as its tab comes back only while the App is made and not yet installed", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return Response.json({ leases: true });
    });
    for (const data of [{ leases: false }, { leases: true, app: null }, { leases: true, app: APP, installed: "acme-fixtures", installUrl: null, error: null }]) {
      detail.data = data;
      render(<FixtureWriterSection />);
      window.dispatchEvent(new Event("focus"));
      cleanup();
    }
    expect(asked).toEqual([]);
    detail.data = { leases: true, app: APP, installed: null, installUrl: `${APP.htmlUrl}/installations/new`, error: null };
    render(<FixtureWriterSection />);
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(asked).toEqual(["/api/git-of-record/github-fixture-writer?refresh=1"]));
    vi.unstubAllGlobals();
  });
});

// AFK-10591. Each press that sends turns to the act's own word while its
// write is out, locked but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("FixtureWriterSection, a press while its write is out (AFK-10591)", () => {
  let answer = () => {};
  const hold = () => {
    held = new Promise((resolve) => (answer = resolve));
  };
  async function press(button: HTMLElement, word: string, name: string) {
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await actOn(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `${name} ${word}`);
    await actOn(async () => answer());
  }

  it("reads Creating… on the dialog's Create on GitHub", async () => {
    hold();
    detail.data = { leases: true, app: null };
    render(<FixtureWriterSection />);
    fireEvent.click(screen.getByRole("button", { name: "Create…" }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText("GitHub organization"), { target: { value: "acme-fixtures" } });
    await press(screen.getByRole("button", { name: "Create on GitHub" }), "Creating…", "GitHubApps fixture writer");
  });

  it("reads a manifest afk never prepared inside the dialog, never in the browser's alert (AFK-11246)", async () => {
    detail.data = { leases: true, app: null };
    render(<FixtureWriterSection />);
    fireEvent.click(screen.getByRole("button", { name: "Create…" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText("GitHub organization"), { target: { value: "acme-fixtures" } });
    fireEvent.click(screen.getByRole("button", { name: "Create on GitHub" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not prepare the fixture writer App's manifest: afk couldn't be reached.");
    expect(dialog.contains(line)).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });
});
