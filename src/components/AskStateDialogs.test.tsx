// @vitest-environment jsdom
//
// AFK-14300. The two dialogs of a person's state (the person's state
// design's boards *Blocked on one of our people* and *Blocked on another
// team*), opened from the control's menu: who they list and what each sends.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonState } from "@/lib/domain/person-state";
import { expectAccessible } from "./test-a11y";
import { AT, JO, NAV, READS, TODO, sender } from "./AskState.fixture";

/** The reads that fail, by URL. */
const failing = new Set<string>();
vi.mock("@/lib/client-data", () => ({
  useDelayed: () => true,
  useReadOnce: (url: string | null) => (url && failing.has(url) ? { data: null, missing: false, failure: "afk couldn't be reached." } : { data: url ? (READS[url] ?? null) : null, missing: false, failure: null }),
}));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "jo", name: "Jo Bell", signIn: "jo", signOut: null }) }));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => NAV }));

const { StateControl } = await import("./AskState");
const { BlockTeamDialog } = await import("./AskStateDialogs");

afterEach(() => {
  cleanup();
  failing.clear();
});

describe("the state's dialogs (AFK-14300)", () => {
  it("blocks it on one of our people, the presser left out, with why", async () => {
    const { send, bodies } = sender();
    render(<StateControl todo={TODO} person={null} mode="ask" send={send} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /One of our people/ }));
    // Each person reads as their name and role, the avatar's initials left out, under the list's own Label.
    expect(screen.getByRole("radiogroup", { name: "Who · people who can act on this product" })).toBeTruthy();
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.getByRole("radio", { name: "Sam Okafor Admin at Acme Ltd" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mark it blocked" }).getAttribute("aria-disabled")).toBe("true");
    await expectAccessible(document.body, "AskStateDialogs");
    fireEvent.click(screen.getByRole("radio", { name: "Ana Ruiz Member at acme-shop" }));
    fireEvent.change(screen.getByLabelText("Why"), { target: { value: "Only Ana can open the provider's portal." } });
    fireEvent.click(screen.getByRole("button", { name: "Mark it blocked" }));
    await waitFor(() => expect(bodies).toEqual([{ person: { set: "blocked", on: "person", person: "ana", why: "Only Ana can open the provider's portal." } }]));
  });

  it("blocks it on another team, linking one of their open requests or sending what the person needs", async () => {
    const { send, bodies } = sender();
    render(<StateControl todo={TODO} person={null} mode="ask" send={send} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Another team/ }));
    expect(screen.getByText(/afk writes the request from what you say/)).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    await expectAccessible(document.body, "AskStateDialogs: blocked on a team");
  });

  // AFK-14975: with nobody else to name, the list says so rather than drawing an empty box.
  it("says nobody else can act on it where the presser is the only one", async () => {
    const had = READS["/api/todos/a1/owner"];
    READS["/api/todos/a1/owner"] = { current: null, heading: "", people: [{ id: "jo", name: "Jo Bell", role: "Member at acme-shop" }] };
    try {
      render(<StateControl todo={TODO} person={null} mode="ask" send={sender().send} onSaved={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /One of our people/ }));
      expect(screen.getByText("Nobody else can act on this product yet.")).toBeTruthy();
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(document.body.textContent).toContain("It stays yours. They see it in their Yours");
    } finally {
      READS["/api/todos/a1/owner"] = had;
    }
  });

  // AFK-14975: a read that fails reads muted in afk's words, never as a refusal beside the press.
  it("says in afk's words why who can act on it, or the client's teams, couldn't be read", async () => {
    failing.add("/api/todos/a1/owner").add("/api/clients/c1/teams");
    render(<StateControl todo={TODO} person={null} mode="ask" send={sender().send} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /One of our people/ }));
    expect(screen.getByRole("status").textContent).toBe("Who can act on it couldn't be read. afk couldn't be reached.");
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    render(<StateControl todo={TODO} person={null} mode="ask" send={sender().send} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Another team/ }));
    expect(screen.getByRole("status").textContent).toBe("The client's teams couldn't be read. afk couldn't be reached.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // AFK-14975: the picked team's open requests wait with Loading and fail muted in afk's words.
  it("says why the team's open requests couldn't be read", () => {
    failing.add("/api/teams/t1/brief");
    render(<BlockTeamDialog todo={TODO} send={sender().send} start={{ team: "t1", words: "", linking: true }} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByText("Their open requests to link")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Their open requests couldn't be read. afk couldn't be reached.");
    expect(screen.queryByRole("radio")).toBeNull();
  });
});
