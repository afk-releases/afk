// @vitest-environment jsdom
//
// You (AFK-978): the desk sidebar's foot opens a menu with your name, your
// sign-in and this device's push switch, with Sign out on a hub only; the
// switch subscribes and unsubscribes this browser as Settings' card did.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { You } from "@/lib/you";
import { initialsOf, leave, rolesCaption, UserMenu, YouSheet } from "./UserMenu";
import { YouProvider } from "./you-context";
import { readDraft, setFileShelf, writeDraft, writeDraftFiles, type DraftFile } from "@/lib/drafts";
import { expectAccessible } from "./test-a11y";

const MAC: You = { id: "p-1", name: "Avery Quinn", signIn: "avery@github", signOut: null };
const HUB: You = { id: "p-2", name: "avery@dev-squad.com", signIn: "avery@dev-squad.com", signOut: "/oauth2/logout" };

/** A browser that can take a push: a worker, a push manager and the permission, all stubbed. */
function pushBrowser() {
  let subscription: { endpoint: string; toJSON: () => unknown; unsubscribe: () => Promise<boolean> } | null = null;
  const pushManager = {
    getSubscription: vi.fn(async () => subscription),
    subscribe: vi.fn(async () => {
      subscription = {
        endpoint: "https://push.example/abc",
        toJSON: () => ({ endpoint: "https://push.example/abc", keys: { p256dh: "k", auth: "a" } }),
        unsubscribe: vi.fn(async () => {
          subscription = null;
          return true;
        }),
      };
      return subscription;
    }),
  };
  const registration = { pushManager };
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { register: vi.fn(async () => registration), ready: Promise.resolve(registration) },
  });
  vi.stubGlobal("PushManager", function PushManager() {});
  vi.stubGlobal("Notification", { permission: "default", requestPermission: vi.fn(async () => "granted") });
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/push" && !init) return new Response(JSON.stringify({ publicKey: "AQAB" }));
    return new Response("{}");
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, pushManager };
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function openMenu(you: You) {
  render(
    <YouProvider you={you}>
      <UserMenu />
    </YouProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: new RegExp(you.name) }));
  return screen.getByRole("dialog");
}

describe("the user menu", () => {
  it("draws your initials in place, from a name or a login", () => {
    expect(initialsOf("Avery")).toBe("A");
    expect(initialsOf("Avery Quinn")).toBe("AQ");
    expect(initialsOf("ada.lovelace@example.com")).toBe("AL");
    expect(initialsOf("")).toBe("?");
  });

  it("opens with your name, your sign-in and this device's switch, and no Sign out on a Mac", async () => {
    pushBrowser();
    const menu = openMenu(MAC);
    expect(menu.textContent).toContain("Avery Quinn");
    expect(menu.textContent).toContain("avery@github");
    expect(await screen.findByRole("switch")).toBeTruthy();
    expect(menu.textContent).toContain("Notifications on this device");
    expect(screen.queryByRole("link", { name: /Sign out/ })).toBeNull();
    expect(document.querySelector("img")).toBeNull();
  });

  it("carries Sign out on a hub, to the door's logout", async () => {
    pushBrowser();
    openMenu(HUB);
    expect(screen.getByRole("link", { name: /Sign out/ }).getAttribute("href")).toBe("/oauth2/logout");
  });

  it("clears your drafts, files included, before Sign out leaves for the door (AFK-3092)", async () => {
    pushBrowser();
    const kept = new Map<string, { files: DraftFile[]; at: number }>();
    setFileShelf({
      get: async (key) => kept.get(key) ?? null,
      put: async (key, value) => void kept.set(key, value),
      // The files' delete takes a moment, as IndexedDB's does.
      remove: (key) => new Promise((resolve) => setTimeout(() => resolve(void kept.delete(key)), 20)),
      entries: async () => [...kept].map(([key, v]) => ({ key, at: v.at })),
    });
    const to = vi.spyOn(leave, "to").mockImplementation(() => {});
    openMenu(HUB);
    writeDraft("session:s1", "half a thought");
    await writeDraftFiles("session:s1", [{ name: "a.png", mediaType: "image/png", data: "AAA", dataUrl: null }]);

    fireEvent.click(screen.getByRole("link", { name: /Sign out/ }));

    expect(to).not.toHaveBeenCalled();
    await waitFor(() => expect(to).toHaveBeenCalledWith("/oauth2/logout"));
    expect(readDraft("session:s1")).toBeNull();
    expect(kept.size).toBe(0);
    setFileShelf(null);
  });

  it("subscribes this browser and tells afk, then unsubscribes it and tells afk first", async () => {
    const { fetch, pushManager } = pushBrowser();
    openMenu(MAC);
    const toggle = await screen.findByRole("switch");
    await waitFor(() => expect(toggle.hasAttribute("data-disabled")).toBe(false));
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    await act(async () => fireEvent.click(toggle));
    await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true"));
    expect(pushManager.subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }));
    const post = fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(post?.[0]).toBe("/api/push");
    expect(JSON.parse(String(post?.[1]?.body)).endpoint).toBe("https://push.example/abc");

    await act(async () => fireEvent.click(screen.getByRole("switch")));
    await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false"));
    const del = fetch.mock.calls.find(([, init]) => init?.method === "DELETE");
    expect(JSON.parse(String(del?.[1]?.body))).toEqual({ endpoint: "https://push.example/abc" });
    expect(await pushManager.getSubscription()).toBeNull();
  });

  it("says why where this browser can't take a push, with no switch", async () => {
    vi.stubGlobal("isSecureContext", false);
    openMenu(MAC);
    expect(await screen.findByText(/need an https origin/)).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });
});

describe("the user menu, to axe", () => {
  it("reads as accessible open on a hub, with your roles, the switch and Sign out (Q8)", async () => {
    pushBrowser();
    openMenu({
      ...HUB,
      roles: { roles: [{ role: "admin", scope: "All clients" }], from: "chart", provider: null, readAt: null },
    });
    expect(await screen.findByRole("switch")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Sign out/ })).toBeTruthy();
    await expectAccessible(document.body, "UserMenu open");
  });
});

describe("your own sheet, on a phone", () => {
  it("names you and carries this phone's switch, and Sign out only on a hub", async () => {
    pushBrowser();
    render(
      <YouProvider you={HUB}>
        <YouSheet />
      </YouProvider>,
    );
    expect(screen.getByRole("heading", { name: HUB.name })).toBeTruthy();
    expect(screen.getByText("Notifications on this phone")).toBeTruthy();
    expect(await screen.findByRole("switch")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Sign out/ })).toBeTruthy();
    cleanup();
    render(
      <YouProvider you={MAC}>
        <YouSheet />
      </YouProvider>,
    );
    expect(screen.queryByRole("link", { name: /Sign out/ })).toBeNull();
  });
});

describe("your roles (AFK-1037)", () => {
  it("lists each role with where it's held, and when the provider last said so", async () => {
    const readAt = new Date();
    readAt.setHours(8, 52, 0, 0);
    pushBrowser();
    openMenu({
      ...HUB,
      roles: {
        roles: [
          { role: "admin", scope: "All clients" },
          { role: "production", scope: "Acme Limited" },
        ],
        from: "provider",
        provider: "Entra",
        readAt: readAt.toISOString(),
      },
    });
    const list = await screen.findByLabelText("Your roles");
    expect(list.textContent).toContain("AdminAll clients");
    expect(list.textContent).toContain("Production approverAcme Limited");
    expect(list.textContent).toContain("From Entra, as of your sign-in at 08:52.");
  });

  it("says a Mac's roles are its one person's", () => {
    expect(rolesCaption({ roles: [], from: "mac", provider: null, readAt: null })).toBe("The one person on this Mac.");
    expect(rolesCaption({ roles: [], from: "chart", provider: "Entra", readAt: null })).toBe("From the hub's chart.");
  });
});
