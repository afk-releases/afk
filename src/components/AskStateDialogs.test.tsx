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

vi.mock("@/lib/client-data", () => ({ useReadOnce: (url: string | null) => ({ data: url ? (READS[url] ?? null) : null, missing: false, failure: null }) }));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "jo", name: "Jo Bell", signIn: "jo", signOut: null }) }));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => NAV }));

const { StateControl } = await import("./AskState");

afterEach(cleanup);

describe("the state's dialogs (AFK-14300)", () => {
  it("blocks it on one of our people, the presser left out, with why", async () => {
    const { send, bodies } = sender();
    render(<StateControl todo={TODO} person={null} mode="ask" send={send} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /One of our people/ }));
    expect(screen.getAllByRole("radio").map((r) => r.textContent)).toEqual(["Ana Ruiz · Member at acme-shop", "Sam Okafor · Admin at Acme Ltd"]);
    await expectAccessible(document.body, "AskStateDialogs");
    fireEvent.click(screen.getByRole("radio", { name: "Ana Ruiz · Member at acme-shop" }));
    fireEvent.change(screen.getByLabelText("Why"), { target: { value: "Only Ana can open the provider's portal." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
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
});
