// @vitest-environment jsdom
//
// AFK-14300. The box under the state control while it is blocked (the
// person's state design's boards *Blocked on Ana Ruiz*, *afk writing the
// request*, *afk couldn't file a request* and *The Ask's todo page*), and
// Done my part, the one press of the person it is blocked on (*Blocked on
// you*).

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonState } from "@/lib/domain/person-state";
import { expectAccessible } from "./test-a11y";
import { AT, JO, NAV, READS, TODO, sender } from "./AskState.fixture";

vi.mock("@/lib/client-data", () => ({ useReadOnce: (url: string | null) => ({ data: url ? (READS[url] ?? null) : null, missing: false, failure: null }) }));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "jo", name: "Jo Bell", signIn: "jo", signOut: null }) }));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => NAV }));

const { BlockedBox, BlockedOnYou } = await import("./AskStateBox");

afterEach(cleanup);

describe("the box while it is blocked (AFK-14300)", () => {
  const team = { id: "t1", name: "Payments platform" };
  const blockedOnTeam = (rest: Partial<Extract<PersonState["block"], { on: "team" }>>, writing: PersonState["writing"] = null): PersonState => ({
    state: "blocked",
    at: AT,
    by: JO,
    block: { on: "team", team, words: "Who countersigns the change form?", request: null, failed: null, ...rest },
    told: null,
    writing,
  });

  it("gives a block on one of our people its reason, where else it sits, and Set back to On it, which tells nobody", async () => {
    const { send, bodies } = sender();
    const person: PersonState = { state: "blocked", at: AT, by: JO, block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "Only Ana holds the merchant login." }, told: null, writing: null };
    render(<BlockedBox todo={TODO} person={person} mode="ask" send={send} onSaved={() => {}} />);
    expect(document.body.textContent).toContain("“Only Ana holds the merchant login.”");
    expect(document.body.textContent).toContain("In Ana Ruiz’s Yours until they press Done my part.");
    await expectAccessible(document.body, "AskStateBox");
    fireEvent.click(screen.getByRole("button", { name: "Set back to On it" }));
    await waitFor(() => expect(bodies).toEqual([{ person: { set: "on_it" } }]));
  });

  // AFK-14975: a request's block comes off under its own word, the press locked but focusable while the write is out.
  it("takes a request's block off, reading Taking the block off… while afk answers", async () => {
    let settle: (v: unknown) => void = () => {};
    const send = (() => new Promise((r) => (settle = r))) as unknown as Parameters<typeof BlockedBox>[0]["send"];
    const person: PersonState = { state: "blocked", at: AT, by: JO, block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "Only Ana holds the merchant login." }, told: null, writing: null };
    render(<BlockedBox todo={TODO} person={person} mode="request" send={send} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Take the block off" }));
    const press = await screen.findByRole("button", { name: "Taking the block off…" });
    expect(press.getAttribute("aria-disabled")).toBe("true");
    expect(press.hasAttribute("disabled")).toBe(false);
    settle({ ok: true, status: 200, data: { person: null } });
  });

  it("says afk is writing the request, quoting the person's words, while its session writes", async () => {
    const writing = { sessionId: "s1", at: AT, team, words: "Who countersigns the change form?" };
    render(<BlockedBox todo={TODO} person={blockedOnTeam({}, writing)} mode="ask" send={sender().send} onSaved={() => {}} />);
    expect(screen.getByRole("status").textContent).toBe("afk is writing the request from your words…");
    expect(document.body.textContent).toContain("Who countersigns the change form?");
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Set back to On it"]);
    await expectAccessible(document.body, "AskStateBox: afk writing");
  });

  it("gives the judge's reason where afk couldn't file one, with the three presses", async () => {
    const refused = blockedOnTeam({ words: "Ask them to email their architect.", failed: { at: AT, refused: "Means: it asks Payments platform to email their architect, which is a means." } });
    render(<BlockedBox todo={TODO} person={refused} mode="ask" send={sender().send} onSaved={() => {}} />);
    expect(screen.getByRole("status").textContent).toBe("afk couldn't file a request from your words: it asks Payments platform to email their architect, which is a means. Say what you need from Payments platform, to know or to have done.");
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Change your words…", "Link an open request…", "Set back to On it"]);
    await expectAccessible(document.body, "AskStateBox: afk couldn't");
  });

  it("changes the words from the box, afk writing again from the new ones", async () => {
    const { send, bodies } = sender();
    const refused = blockedOnTeam({ words: "Ask them to email their architect.", failed: { at: AT, refused: "Means: it asks for a means." } });
    render(<BlockedBox todo={TODO} person={refused} mode="ask" send={send} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Change your words…" }));
    const words = screen.getByLabelText("What you need from Payments platform") as HTMLTextAreaElement;
    expect(words.value).toBe("Ask them to email their architect.");
    fireEvent.change(words, { target: { value: "Who on their side countersigns the change form, and can it be this week?" } });
    fireEvent.click(screen.getByRole("button", { name: "Mark it blocked" }));
    await waitFor(() => expect(bodies).toEqual([{ person: { set: "blocked", on: "team", team: "t1", words: "Who on their side countersigns the change form, and can it be this week?" } }]));
  });

  it("links one of the team's open requests from the box", async () => {
    const { send, bodies } = sender();
    render(<BlockedBox todo={TODO} person={blockedOnTeam({ failed: { at: AT, refused: null } })} mode="ask" send={send} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Link an open request…" }));
    expect(screen.getAllByRole("radio").map((r) => r.textContent)).toEqual(["Which refund API version stays supported after March? (ACME-160)", "None of these: say what you need from them"]);
    fireEvent.click(screen.getByRole("radio", { name: /ACME-160/ }));
    fireEvent.click(screen.getByRole("button", { name: "Mark it blocked" }));
    await waitFor(() => expect(bodies).toEqual([{ person: { set: "blocked", on: "team", team: "t1", request: "r1" } }]));
  });

  it("says afk couldn't write it this time where its session ended with no refusal", () => {
    render(<BlockedBox todo={TODO} person={blockedOnTeam({ failed: { at: AT, refused: null } })} mode="ask" send={sender().send} onSaved={() => {}} />);
    expect(screen.getByRole("status").textContent).toBe("afk couldn't write the request this time.");
  });

  it("reads a writing whose session the read found gone as afk couldn't write it", () => {
    render(<BlockedBox todo={TODO} person={blockedOnTeam({})} mode="ask" send={sender().send} onSaved={() => {}} />);
    expect(screen.getByRole("status").textContent).toBe("afk couldn't write the request this time.");
  });

  it("names the request it waits on once one is linked or filed, and when it lifts", async () => {
    const { unmount } = render(<BlockedBox todo={TODO} person={blockedOnTeam({ request: { id: "r1", ref: "ACME-161", productId: "p1" } })} mode="ask" send={sender().send} onSaved={() => {}} />);
    expect(document.body.textContent).toContain("Waits on ACME-161, a request to Payments platform.");
    unmount();
    // A request on a product the reader can't open comes unnamed (`personFor`), and the box says so.
    render(<BlockedBox todo={TODO} person={blockedOnTeam({ request: { id: "hidden:r1", ref: "", productId: "" } })} mode="ask" send={sender().send} onSaved={() => {}} />);
    expect(document.body.textContent).toContain("Waits on a request to Payments platform, on a product you can't open.");
    expect(document.body.textContent).toContain("Lifts to On it once Payments platform answers.");
    expect(screen.getByRole("link", { name: "Open the team’s Inbox item" }).getAttribute("href")).toBe("/c/acme/inbox?item=team%3At1");
    await expectAccessible(document.body, "AskStateBox: a request linked");
  });

  it("draws nothing while it isn't blocked", () => {
    render(<BlockedBox todo={TODO} person={{ state: "on_it", at: AT, by: JO, block: null, told: null, writing: null }} mode="ask" send={null} onSaved={() => {}} />);
    expect(document.body.textContent).toBe("");
  });
});

describe("Done my part (AFK-14300)", () => {
  it("gives the person it is blocked on whose it is, why, and Done my part alone", async () => {
    const { send, bodies } = sender();
    const person: PersonState = { state: "blocked", at: AT, by: JO, block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "Only Ana holds the merchant login." }, told: null, writing: null };
    render(<BlockedOnYou person={person} send={send} onSaved={() => {}} />);
    expect(document.body.textContent).toContain("Jo Bell: “Only Ana holds the merchant login.”");
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Done my part"]);
    await expectAccessible(document.body, "AskStateBox: Done my part");
    fireEvent.click(screen.getByRole("button", { name: "Done my part" }));
    await waitFor(() => expect(bodies).toEqual([{ person: { set: "done_my_part" } }]));
  });

  // AFK-14975: Done my part reads Telling them… while afk answers, locked but focusable.
  it("reads Telling them… while Done my part is out", async () => {
    const person: PersonState = { state: "blocked", at: AT, by: JO, block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "Only Ana holds the merchant login." }, told: null, writing: null };
    render(<BlockedOnYou person={person} send={(() => new Promise(() => {})) as never} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Done my part" }));
    const press = await screen.findByRole("button", { name: "Telling them…" });
    expect(press.getAttribute("aria-disabled")).toBe("true");
    expect(press.hasAttribute("disabled")).toBe(false);
  });
});
