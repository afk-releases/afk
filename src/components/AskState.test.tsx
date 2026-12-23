// @vitest-environment jsdom
//
// AFK-14300. The state control (the person's state design's board *The
// state control open*): what its menu offers on an Ask, a Guest's own Ask
// and a request, what a pick sends, and the words alone to a reader who
// can't steer it.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonState } from "@/lib/domain/person-state";
import { expectAccessible } from "./test-a11y";
import { AT, JO, TODO, sender } from "./AskState.fixture";

// The control opens no dialog here: AskStateDialogs.test.tsx opens them. It reads who is signed in, Jo.
vi.mock("./you-context", () => ({ useYou: () => ({ id: "jo", name: "Jo Bell", signIn: "jo", signOut: null }) }));

const { StateControl } = await import("./AskState");

afterEach(cleanup);

const menuItems = () => screen.getAllByRole("menuitem").map((m) => m.textContent);

describe("the state control (AFK-14300)", () => {
  it("offers an Ask's states, sets On it at once, and hands afk back the state it wrote", async () => {
    const onIt: PersonState = { state: "on_it", at: AT, by: JO, block: null, told: null, writing: null };
    const { send, bodies } = sender(onIt);
    let saved: PersonState | null | undefined;
    render(<StateControl todo={TODO} person={null} mode="ask" send={send} onSaved={(p) => (saved = p)} onSendBack={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    expect(await screen.findByRole("menuitem", { name: /On it/ })).toBeTruthy();
    expect(menuItems()).toEqual([
      "Not started",
      "On it",
      "afk: the steps are wrongCan't do this…: back to the ops manager with what happened",
      "One of our people…It stays yours, and shows in their Yours too",
      "Another team…Link a request to them, or say what you need",
    ]);
    await expectAccessible(document.body, "AskState");
    fireEvent.click(screen.getByRole("menuitem", { name: /On it/ }));
    await waitFor(() => expect(saved).toEqual(onIt));
    expect(bodies).toEqual([{ person: { set: "on_it" } }]);
  });

  // AFK-14975: while a press is out the control reads Setting… and stays focusable, locked.
  it("reads Setting… while a press is out, locked but focusable", async () => {
    const send = (() => new Promise(() => {})) as never;
    render(<StateControl todo={TODO} person={null} mode="ask" send={send} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /On it/ }));
    const control = await screen.findByRole("button", { name: "Where you stand: Not started" });
    await waitFor(() => expect(control.textContent).toContain("Setting…"));
    expect(control.getAttribute("aria-disabled")).toBe("true");
    expect(control.hasAttribute("disabled")).toBe(false);
  });

  it("opens Can't do this… for Blocked on afk, the one form for it", async () => {
    let sendBack = 0;
    render(<StateControl todo={TODO} person={null} mode="ask" send={sender().send} onSaved={() => {}} onSendBack={() => sendBack++} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /afk: the steps are wrong/ }));
    expect(sendBack).toBe(1);
  });

  it("gives a Guest Not started, On it and Can't do this… alone", async () => {
    render(<StateControl todo={TODO} person={null} mode="guest" send={sender().send} onSaved={() => {}} onSendBack={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    await screen.findByRole("menuitem", { name: /On it/ });
    expect(menuItems().map((m) => m?.split("Can't")[0])).toEqual(["Not started", "On it", "afk: the steps are wrong"]);
  });

  it("reads Raised on a raised request, whose menu offers one of our people alone to block it", async () => {
    render(<StateControl todo={TODO} person={null} mode="request" raised send={sender().send} onSaved={() => {}} onRaise={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Raised" }));
    await screen.findByRole("menuitem", { name: /Raised/ });
    expect(menuItems()).toEqual(["Raised", "One of our people…It stays yours, and shows in their Yours too"]);
  });

  it("opens Mark raised… from Raised on a request not raised yet", async () => {
    let raising = 0;
    render(<StateControl todo={TODO} person={null} mode="request" send={sender().send} onSaved={() => {}} onRaise={() => raising++} />);
    fireEvent.click(screen.getByRole("button", { name: "Where you stand: Not started" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Raised/ }));
    expect(raising).toBe(1);
  });

  it("names whose word it is where someone else set it, never saying you", async () => {
    const anas: PersonState = { state: "on_it", at: AT, by: { id: "ana", name: "Ana Ruiz" }, block: null, told: null, writing: null };
    render(<StateControl todo={TODO} person={anas} mode="ask" send={sender().send} onSaved={() => {}} onSendBack={() => {}} />);
    const button = screen.getByRole("button", { name: "Where Ana Ruiz stands: On it" });
    expect(button.textContent).toMatch(/^Ana Ruiz ·On it/);
    fireEvent.click(button);
    expect(await screen.findByText("Where Ana Ruiz stands")).toBeTruthy();
  });

  it("is words alone to a reader who can't steer it", () => {
    const blocked: PersonState = { state: "blocked", at: AT, by: JO, block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "Only Ana holds the merchant login." }, told: null, writing: null };
    render(<StateControl todo={TODO} person={blocked} mode="ask" send={null} onSaved={() => {}} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(document.body.textContent).toBe("Blocked on Ana Ruizsince today");
  });

});

