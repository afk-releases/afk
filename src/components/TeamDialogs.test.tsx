// @vitest-environment jsdom
//
// AFK-14294. The dialogs a team's record opens: each sends its one write at
// the team's client, hands afk's answer back, and says why afk refused one.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TeamChoices, TeamPayload, TeamRecordView } from "@/lib/domain/teams";
import { expectAccessible } from "./test-a11y";
import { SightProvider } from "./SightProvider";

const sent: { url: string; method?: string; body?: unknown }[] = [];
let answer: { ok: boolean; status: number; data: unknown; line?: string } = { ok: true, status: 200, data: {} };
let choices: TeamChoices | null = null;
/** Why the choices read failed, where it did. */
let readFailure: string | null = null;
vi.mock("@/lib/client-data", () => ({
  useDelayed: () => true,
  useReadOnce: () => ({ data: readFailure ? null : choices, missing: false, failure: readFailure }),
  mutate: async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    sent.push({ url, ...opts });
    return answer;
  },
}));
const pushed: string[] = [];
// A push goes through the history, as Next's does, so back.ts records how
// the page was arrived at.
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: (to: string) => {
      pushed.push(to);
      window.history.pushState(null, "", to);
    },
  }),
}));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "client", id: "c1", slug: "acme", name: "Acme Ltd" } }) }));

const { TeamDialog } = await import("./TeamDialogs");
const { backFrom, install, namePlace } = await import("@/lib/back");
install();
const entry = () => (window.history.state as { __afkBack?: string } | null)?.__afkBack ?? null;

afterEach(() => {
  cleanup();
  sent.length = 0;
  pushed.length = 0;
  answer = { ok: true, status: 200, data: {} };
  readFailure = null;
});

const team: TeamRecordView = {
  id: "t1",
  clientId: "c1",
  name: "Payments platform",
  people: [{ name: "Dev Patel", role: "Tech lead" }],
  holder: { id: "jo", name: "Jo Bell" },
  products: [],
  nextConversationAt: null,
  notes: [],
  notesOlder: 0,
  createdAt: "2026-11-27T10:00:00.000Z",
};
const data: TeamPayload = {
  client: { id: "c1", slug: "acme", name: "Acme Ltd" },
  team,
  steers: true,
  admin: true,
  edits: true,
  holds: false,
  apart: false,
};
choices = { candidates: [{ id: "jo", name: "Jo Bell", role: "Member at acme-shop" }, { id: "sam", name: "Sam Okafor", role: "Admin at Acme Ltd" }], unmanaged: [{ id: "p4", name: "ledger", teamId: "t9" }] };
const ADMIN = { all: null, clients: { c1: "admin" as const }, products: {} };
const at = { kind: "client" as const, id: "c1" };

function open(kind: Parameters<typeof TeamDialog>[0]["kind"], onSaved = vi.fn(), payload = data) {
  render(
    <SightProvider sight={ADMIN}>
      <TeamDialog kind={kind} data={payload} at={at} onClose={() => {}} onSaved={onSaved} />
    </SightProvider>,
  );
  return { dialog: screen.getByRole("dialog"), onSaved };
}

describe("a team's record's dialogs (AFK-14294)", () => {
  it("renames the team, handing back afk's answer, and reads as accessible to axe", async () => {
    answer = { ok: true, status: 200, data: { team: { ...team, name: "Payments" } } };
    const { dialog, onSaved } = open("rename");
    await expectAccessible(document.body, "TeamDialogs");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Payments" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ ...team, name: "Payments" }));
    expect(sent).toEqual([{ url: "/api/teams/t1", method: "PATCH", body: { name: "Payments" } }]);
  });

  it("says why afk refused a change, and keeps the dialog open", async () => {
    answer = { ok: false, status: 400, data: {}, line: "Payments is already a team of this client. Pick another name." };
    const { dialog, onSaved } = open("rename");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Payments" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
    expect(await within(dialog).findByRole("alert")).toHaveProperty("textContent", "Payments is already a team of this client. Pick another name.");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("sends the people, the next conversation, the holder and a tied product each to its own route", async () => {
    answer = { ok: true, status: 200, data: { team } };
    fireEvent.click(within(open("people").dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    cleanup();
    const next = open("next").dialog;
    fireEvent.change(within(next).getByLabelText("When"), { target: { value: "2027-01-07T10:00" } });
    fireEvent.click(within(next).getByRole("button", { name: "Set the date" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    cleanup();
    fireEvent.click(within(open("tie").dialog).getByRole("button", { name: "Tie it" }));
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent).toEqual([
      { url: "/api/teams/t1", method: "PATCH", body: { people: [{ name: "Dev Patel", role: "Tech lead" }] } },
      { url: "/api/teams/t1", method: "PATCH", body: { nextConversationAt: new Date("2027-01-07T10:00").toISOString() } },
      { url: "/api/teams/t1/products", method: "POST", body: { productIds: ["p4"] } },
    ]);
    cleanup();
    // The holder's Save waits for another pick than the one it holds.
    // It stays focusable while it can't be pressed (focusableWhenDisabled).
    expect(within(open("holder").dialog).getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe("true");
  });

  // AFK-14975: each footer opens with its dismiss and ends with its act, named for its verb; Next conversation takes the date off where the box is cleared.
  it("words each footer's dismiss first and its act last, and takes the date off where a set date is cleared", async () => {
    const footer = (d: HTMLElement) => within(d).getAllByRole("button").map((b) => b.textContent);
    expect(footer(open("remove").dialog)).toEqual(["Keep it", "Remove"]);
    cleanup();
    expect(footer(open("rename").dialog)).toEqual(["Cancel", "Rename"]);
    cleanup();
    expect(footer(open("tie").dialog).at(-1)).toBe("Tie it");
    cleanup();
    answer = { ok: true, status: 200, data: { team } };
    const next = open("next", vi.fn(), { ...data, team: { ...team, nextConversationAt: "2027-01-07T10:00:00.000Z" } }).dialog;
    // Locked while the box reads as it opened.
    expect(within(next).getByRole("button", { name: "Set the date" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(within(next).getByLabelText("When"), { target: { value: "" } });
    fireEvent.click(within(next).getByRole("button", { name: "Take the date off" }));
    await waitFor(() => expect(sent).toEqual([{ url: "/api/teams/t1", method: "PATCH", body: { nextConversationAt: null } }]));
    await expectAccessible(document.body, "TeamDialogs: Next conversation");
  });

  it("removes the team and goes back to Teams", async () => {
    window.history.replaceState(null, "", "/c/acme/teams/t1");
    namePlace(team.name);
    fireEvent.click(within(open("remove").dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(pushed).toEqual(["/c/acme/teams"]));
    expect(sent).toEqual([{ url: "/api/teams/t1", method: "DELETE", body: undefined }]);
    // Teams reads as arrived at cold: its back never names the team just
    // removed, whose record now answers 404 (AFK-14416).
    expect(backFrom(entry())).toBeNull();
  });

  it("leaves the next push's back alone where afk refused the removal", async () => {
    window.history.replaceState(null, "", "/c/acme/teams/t1");
    namePlace(team.name);
    answer = { ok: false, status: 409, data: null, line: "The team runs payments-api." };
    fireEvent.click(within(open("remove").dialog).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("The team runs payments-api.")).toBeTruthy();
    window.history.pushState(null, "", "/p/payments-api");
    expect(backFrom(entry())?.label).toBe(team.name);
  });

  it("says why who may hold it or what to tie couldn't be read, and offers no tie where nothing is left to tie", async () => {
    readFailure = "afk couldn't be reached.";
    expect((await within(open("holder").dialog).findByRole("status")).textContent).toMatch(/^Who may hold it couldn't be read\./);
    cleanup();
    expect((await within(open("tie").dialog).findByRole("status")).textContent).toMatch(/^The unmanaged products couldn't be read\./);
    cleanup();
    readFailure = null;
    const had = choices;
    choices = { candidates: [], unmanaged: [{ id: "p2", name: "payments-api", teamId: "t1" }] };
    const { dialog } = open("tie");
    expect(within(dialog).getByText("Acme Ltd has no other unmanaged product to tie.")).toBeTruthy();
    // Tie it is drawn locked, never hidden, where nothing is left to tie.
    expect(within(dialog).getByRole("button", { name: "Tie it" }).getAttribute("aria-disabled")).toBe("true");
    choices = had;
  });
});
