// @vitest-environment jsdom
//
// AFK-2650. The reader App under All clients › Apps and integrations: Create
// while afk has none, and the App's name, a link to GitHub marked ↗, once it
// has, with each installation and the client that bound it (AFK-9812). An
// Admin at All clients' control, so drawn here as well as by eye.

import { act as actOn, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

const detail: { data: unknown } = { data: { app: null } };
const mutate = vi.fn(async (_url: string, _opts: { body?: unknown }) => {
  await held;
  return { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
});
/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
vi.mock("@/lib/client-data", async (actual) => ({ ...(await actual<typeof import("@/lib/client-data")>()), useDetail: () => ({ data: detail.data, refresh: () => {}, setData: () => {} }) }));
// The manifest goes through the route's sender (AFK-9812), recorded here by its URL as mutate's was.
vi.mock("./useWrite", async (actual) => ({ ...(await actual<typeof import("./useWrite")>()), useWrite: (_method: string, url: string) => (opts: { body?: unknown } = {}) => mutate(url, opts) }));
// A refused manifest reads beside its Create (AFK-11246): the browser's alert is never called.
const alert = vi.fn();
vi.stubGlobal("alert", alert);
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null }));

const { ReaderAppSection } = await import("./GitHubApps");

afterEach(() => {
  cleanup();
  mutate.mockClear();
  held = null;
});

describe("afk's reader App in Settings › All clients › Apps and integrations", () => {
  it("offers Create while afk has none, posting the manifest from this origin", async () => {
    detail.data = { app: null };
    render(<ReaderAppSection />);
    expect(screen.getByText("No reader App yet")).toBeTruthy();
    await expectAccessible(document.body, "GitHubApps reader, none yet");
    fireEvent.click(screen.getByRole("button", { name: "Create the reader App" }));
    await waitFor(() => expect(mutate).toHaveBeenCalledWith("/api/git-of-record/github-reader/manifest", expect.objectContaining({ body: { origin: window.location.origin } })));
  });

  it("names the App once made, as a link to GitHub that says it opens a new tab", async () => {
    detail.data = { app: { name: "afk-reader-fixture", htmlUrl: "https://github.com/apps/afk-reader-fixture" } };
    render(<ReaderAppSection />);
    const link = screen.getByRole("link", { name: "afk-reader-fixture" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.querySelector("svg")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Create the reader App" })).toBeNull();
    await expectAccessible(document.body, "GitHubApps reader, made");
  });

  it("lists each installation with how many repos it was bound to and the client that holds it, Install on GitHub under ⋯ (AFK-9812)", async () => {
    detail.data = {
      app: { name: "afk-reader-fixture", slug: "afk-reader-fixture", htmlUrl: "https://github.com/apps/afk-reader-fixture" },
      installations: [{ owner: "acme", repos: 1, client: { id: "c1", name: "Acme" } }],
    };
    render(<ReaderAppSection />);
    expect(screen.getByText("Reads code and keeps issues on a product another team runs. Installed on 1 owner:")).toBeTruthy();
    const row = screen.getByText("acme").parentElement!;
    expect(row.textContent).toBe("acme1 repoAcme");
    expect(screen.getByRole("button", { name: "More for afk-reader-fixture" })).toBeTruthy();
    await expectAccessible(document.body, "GitHubApps reader, installed");
  });
});

// AFK-10591. Each press that sends turns to the act's own word while its
// write is out, locked but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("ReaderAppSection, a press while its write is out (AFK-10591)", () => {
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

  it("reads Creating… on Create the reader App", async () => {
    hold();
    detail.data = { app: null };
    render(<ReaderAppSection />);
    await press(screen.getByRole("button", { name: "Create the reader App" }), "Creating…", "GitHubApps reader");
  });

  it("reads a manifest afk never prepared beside Create, never in the browser's alert (AFK-11246)", async () => {
    detail.data = { app: null };
    render(<ReaderAppSection />);
    fireEvent.click(screen.getByRole("button", { name: "Create the reader App" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not prepare the reader App's manifest: afk couldn't be reached.");
    expect(line.previousElementSibling?.textContent).toContain("Create the reader App");
    expect(screen.getByRole("button", { name: "Create the reader App" }).getAttribute("aria-disabled")).not.toBe("true");
    expect(alert).not.toHaveBeenCalled();
  });
});
